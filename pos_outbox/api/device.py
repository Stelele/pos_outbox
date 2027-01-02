"""Till device registration, authentication and heartbeat endpoints."""

import hashlib
import json
import secrets
from datetime import timedelta

import frappe
from frappe import _
from frappe.utils import (
	cint,
	convert_utc_to_system_timezone,
	flt,
	get_datetime,
	now,
	now_datetime,
)

from pos_outbox import settings as outbox_settings
from pos_outbox import warnings
from pos_outbox.ingest.core import system_datetime_to_utc_iso

SLOT_RECENT_SECONDS = 90


def _hash_secret(secret: str) -> str:
	return hashlib.sha256(secret.encode("utf-8")).hexdigest()


def _new_secret() -> str:
	return secrets.token_urlsafe(32)


def _next_code(company: str) -> str:
	codes = frappe.get_all("POS Till Device", filters={"company": company}, pluck="code")
	highest = 0
	for code in codes:
		if code and code.startswith("T") and code[1:].isdigit():
			highest = max(highest, int(code[1:]))
	return f"T{highest + 1}"


def _lock_profile(pos_profile: str) -> dict:
	"""Lock the POS Profile row, serializing slot assignment for that profile."""
	rows = frappe.db.sql(
		"select name, offline_device_slots from `tabPOS Profile` where name=%s for update",
		(pos_profile,),
		as_dict=True,
	)
	if not rows:
		frappe.throw(f"POS Profile not found: {pos_profile}")
	return rows[0]


def _lock_device_row(device: str) -> dict | None:
	"""Read a device's fresh committed slot state under a row lock."""
	rows = frappe.db.sql(
		"""select name, code, offline_slot, persisted, status, pos_profile
		   from `tabPOS Till Device` where name=%s for update""",
		(device,),
		as_dict=True,
	)
	return rows[0] if rows else None


def _latest_profile_session(device: str, pos_profile: str):
	"""Latest POS Device Session of a device that belongs to this profile's opening."""
	rows = frappe.db.sql(
		"""select s.waiting_count, s.highest_seq_created, s.highest_seq_accepted
		   from `tabPOS Device Session` s
		   inner join `tabPOS Opening Entry` o on o.name = s.opening_entry
		   where s.device=%s and o.pos_profile=%s
		   order by s.last_seen desc, s.creation desc
		   limit 1 for update""",
		(device, pos_profile),
		as_dict=True,
	)
	return rows[0] if rows else None


def _grant_slot(device: str, *, already_holding: bool = False) -> None:
	values = {"offline_slot": 1}
	if not already_holding:
		values["slot_granted_at"] = now_datetime()
	frappe.db.set_value("POS Till Device", device, values, update_modified=False)


def _release_slot(device: str) -> None:
	frappe.db.set_value(
		"POS Till Device",
		device,
		{"offline_slot": 0, "slot_granted_at": None},
		update_modified=False,
	)


def _assign_slot(device_doc, persisted: bool) -> bool:
	"""Assign (or keep) this device's offline slot; return whether it holds one.

	A device that is not locally persisted never holds a slot. Free slots are
	granted in order; when full, the slot of a recent active holder whose latest
	session for this profile is fully synced is taken over safely. Otherwise the
	device gets no slot and a `device_extra` warning is raised.

	The caller must hold the POS Profile row lock (acquired here if not); all
	reads and writes below use fresh locked state so concurrent requests serialize.
	"""
	pos_profile = device_doc.pos_profile
	profile = _lock_profile(pos_profile)
	device = _lock_device_row(device_doc.name)
	if not device:
		return False
	if device.pos_profile and device.pos_profile != pos_profile:
		pos_profile = device.pos_profile
		profile = _lock_profile(pos_profile)
	already_holding = bool(cint(device.offline_slot))
	if not persisted:
		if already_holding:
			_release_slot(device.name)
		return False
	if already_holding:
		return True

	slots = cint(profile.offline_device_slots) or 1
	holders = frappe.db.sql(
		"""select name, code, last_seen
		   from `tabPOS Till Device`
		   where pos_profile=%s and status='Active' and offline_slot=1 and name != %s
		   order by last_seen desc
		   for update""",
		(pos_profile, device.name),
		as_dict=True,
	)

	if len(holders) < slots:
		_grant_slot(device.name)
		return True

	cutoff = now_datetime() - timedelta(seconds=SLOT_RECENT_SECONDS)
	for holder in holders:
		if not holder.last_seen or get_datetime(holder.last_seen) < cutoff:
			continue
		session = _latest_profile_session(holder.name, pos_profile)
		if not session:
			continue
		if cint(session.waiting_count) != 0:
			continue
		if cint(session.highest_seq_created) != cint(session.highest_seq_accepted):
			continue
		_release_slot(holder.name)
		_grant_slot(device.name)
		return True

	_release_slot(device.name)
	holder_codes = ", ".join(row.code for row in holders if row.code) or "none"
	slot_word = "slot" if slots == 1 else "slots"
	warnings.raise_warning(
		"device_extra",
		message=(
			f"POS Profile {pos_profile} has {slots} offline device {slot_word}, "
			f"all held by {holder_codes}; device {device.code} has no offline slot."
		),
		what_to_do="An owner can free a slot from the dashboard if this till replaces an old one.",
		device=device.name,
		pos_profile=pos_profile,
		dedupe_key=f"device_extra:{device.name}:{pos_profile}",
	)
	return False


def _require_staff_user() -> None:
	user = frappe.session.user
	if not user or user == "Guest":
		frappe.throw(_("Only staff users can register a POS till device."), frappe.PermissionError)
	if user == "Administrator":
		return
	user_row = frappe.db.get_value("User", user, ["enabled", "user_type"], as_dict=True)
	if not user_row or not cint(user_row.enabled) or user_row.user_type != "System User":
		frappe.throw(_("Only active staff users can register a POS till device."), frappe.PermissionError)


@frappe.whitelist()
def register_device(device_uuid: str, pos_profile: str, user_agent: str, persisted: int = 0) -> dict:
	"""Register a till device (idempotent per client device UUID).

	The code is allocated per company as max existing numeric suffix + 1;
	retired devices keep their code so codes are never reused. Every call rotates
	the device secret and re-evaluates the profile's offline device slot.
	"""
	_require_staff_user()
	pos_profile = (pos_profile or "").strip()
	company = frappe.db.get_value("POS Profile", pos_profile, "company")
	if not company:
		frappe.throw(f"POS Profile not found: {pos_profile}")

	secret = _new_secret()
	secret_hash = _hash_secret(secret)

	# Lock the profile (then the device row) before any device write so
	# concurrent registrations serialize on slot assignment.
	existing_profile = frappe.db.get_value("POS Till Device", device_uuid, "pos_profile")
	locked_profile = _lock_profile(existing_profile or pos_profile)
	doc = None
	if _lock_device_row(device_uuid):
		doc = frappe.get_doc("POS Till Device", device_uuid, for_update=True)

	if doc is not None:
		if doc.pos_profile and doc.pos_profile != locked_profile.name:
			_lock_profile(doc.pos_profile)
		doc.previous_secret_hash = doc.secret_hash
		doc.secret_hash = secret_hash
		doc.user_agent = user_agent
		doc.registered_by = frappe.session.user
		doc.save(ignore_permissions=True)
	else:
		doc = frappe.get_doc(
			{
				"doctype": "POS Till Device",
				"name": device_uuid,
				"code": _next_code(company),
				"company": company,
				"pos_profile": pos_profile,
				"registered_by": frappe.session.user,
				"user_agent": user_agent,
				"secret_hash": secret_hash,
				"status": "Active",
			}
		)
		doc.insert(ignore_permissions=True)

	offline_slot = _assign_slot(doc, bool(cint(persisted)))
	return {
		"device": doc.name,
		"code": doc.code,
		"secret": secret,
		"highest_seq_accepted": cint(doc.highest_seq_accepted),
		"offline_slot": offline_slot,
	}


def verify_device(device: str, secret: str):
	"""Return the POS Till Device for a valid current or previous secret."""
	if not device or not frappe.db.exists("POS Till Device", device):
		frappe.throw(_("Invalid device credentials"), frappe.AuthenticationError)

	doc = frappe.get_doc("POS Till Device", device)
	provided = _hash_secret(str(secret or ""))
	known_hashes = (doc.secret_hash, doc.previous_secret_hash)
	if not any(known and secrets.compare_digest(provided, known) for known in known_hashes):
		warnings.raise_warning(
			"device_clone",
			message=f"Device {doc.code} presented an invalid secret.",
			what_to_do="Check whether this till's browser profile was copied or restored from a backup.",
			device=device,
			pos_profile=doc.pos_profile,
		)
		frappe.throw(_("Invalid device credentials"), frappe.AuthenticationError)

	return doc


def _parse_client_events(raw) -> list[dict]:
	"""Parse heartbeat client events from a JSON string or a list; ignore garbage."""
	if raw is None:
		return []
	events = raw
	if isinstance(raw, str):
		try:
			events = json.loads(raw)
		except TypeError, ValueError:
			return []
	if not isinstance(events, list):
		return []
	return [event for event in events if isinstance(event, dict)]


@frappe.whitelist()
def heartbeat(
	device: str,
	secret: str,
	opening_entry: str,
	waiting_count: int,
	waiting_amount: float,
	highest_seq_created: int,
	oldest_waiting: str | None,
	build: str,
	schema_version: int,
	persisted: int,
	storage_estimate: dict | None = None,
	client_events: list | str | None = None,
) -> dict:
	"""Record device state for an opening and rotate the device secret."""
	device_doc = verify_device(device, secret)
	opening_profile = (
		frappe.db.get_value("POS Opening Entry", opening_entry, "pos_profile") if opening_entry else None
	)
	if opening_profile and opening_profile != device_doc.pos_profile:
		frappe.throw(
			_("Opening Entry {0} does not belong to this till's POS Profile.").format(opening_entry),
			frappe.ValidationError,
		)
	# Serialize with other slot assignments for this profile; lock the profile
	# before writing the device row (consistent lock order: profile -> device).
	_lock_profile(device_doc.pos_profile)
	fresh_device = _lock_device_row(device) or device_doc

	server_time = now()
	offline_limit_hours = float(outbox_settings.offline_time_limit_hours(device_doc.pos_profile))
	# Tolerate a missing opening or blank start date: the heartbeat must still
	# record the device, rotate the secret and re-anchor the time limit.
	if frappe.db.get_value("POS Opening Entry", opening_entry, "period_start_date"):
		day_end_dt = outbox_settings.day_end_for(opening_entry)
		day_end = day_end_dt.isoformat()
	else:
		day_end_dt = None
		day_end = None
	waiting_count = cint(waiting_count)
	waiting_amount = flt(waiting_amount)
	highest_seq_created = cint(highest_seq_created)
	persisted = cint(persisted)
	oldest_waiting = oldest_waiting or None
	if oldest_waiting:
		parsed_oldest = get_datetime(oldest_waiting)
		if parsed_oldest.tzinfo is not None:
			parsed_oldest = convert_utc_to_system_timezone(parsed_oldest).replace(tzinfo=None)
		oldest_waiting = parsed_oldest

	stored_seq = cint(device_doc.highest_seq_created)
	if highest_seq_created < stored_seq:
		last_session = (
			frappe.db.get_value(
				"POS Device Session",
				{"device": device},
				["opening_entry", "waiting_count", "waiting_amount", "last_seen"],
				as_dict=True,
				order_by="last_seen desc",
			)
			or {}
		)
		warnings.raise_warning(
			"till_wiped",
			message=(
				f"Device {device_doc.code} reported highest seq {highest_seq_created}, "
				f"lower than stored {stored_seq}."
			),
			what_to_do="Check the till for lost sales or a cleared browser cache.",
			device=device,
			pos_profile=device_doc.pos_profile,
			amount=flt(last_session.get("waiting_amount")),
			details={
				"reported": highest_seq_created,
				"stored": stored_seq,
				"waiting_count": cint(last_session.get("waiting_count")),
				"waiting_amount": flt(last_session.get("waiting_amount")),
				"last_seen": str(last_session.get("last_seen") or "") or None,
				"opening_entry": last_session.get("opening_entry"),
			},
			dedupe_key=f"till_wiped:{device}",
		)
	highest_seq_created = max(stored_seq, highest_seq_created)

	new_secret = _new_secret()
	previous_secret_hash = device_doc.secret_hash
	secret_hash = _hash_secret(new_secret)
	highest_seq_accepted = cint(device_doc.highest_seq_accepted)
	offline_slot = bool(cint(fresh_device.offline_slot))
	persisted_changed = persisted != cint(fresh_device.persisted)

	frappe.db.set_value(
		"POS Till Device",
		device,
		{
			"secret_hash": secret_hash,
			"previous_secret_hash": previous_secret_hash,
			"highest_seq_created": highest_seq_created,
			"last_seen": server_time,
			"persisted": persisted,
			"build": build,
		},
		update_modified=False,
	)

	if persisted_changed or (persisted == 1 and not offline_slot):
		offline_slot = _assign_slot(device_doc, bool(persisted))

	closing_requested_at = frappe.db.get_value(
		"POS Opening Entry", opening_entry, "outbox_closing_requested_at"
	)
	stop_selling = bool(closing_requested_at)
	acked_stop_at = None
	if (
		stop_selling
		and waiting_count == 0
		and get_datetime(server_time) >= get_datetime(closing_requested_at)
	):
		acked_stop_at = server_time

	session_name = frappe.db.exists("POS Device Session", {"device": device, "opening_entry": opening_entry})
	if session_name:
		existing_session = frappe.db.get_value(
			"POS Device Session",
			session_name,
			["highest_seq_created", "ended_at"],
			as_dict=True,
		)
		existing_created = cint(existing_session.highest_seq_created)
		new_created = max(existing_created, highest_seq_created)
		session_values = {
			"last_seen": server_time,
			"waiting_count": waiting_count,
			"waiting_amount": waiting_amount,
			"highest_seq_created": new_created,
			"highest_seq_accepted": highest_seq_accepted,
			"oldest_waiting": oldest_waiting,
			"time_limit_anchor": server_time,
			"delivered_limit_hours": offline_limit_hours,
			"day_end": day_end_dt,
		}
		if acked_stop_at:
			session_values["acked_stop_at"] = acked_stop_at
		# An ended till that is still selling must block the gate again.
		if existing_session.ended_at and (waiting_count > 0 or new_created != highest_seq_accepted):
			session_values["ended_at"] = None
			session_values["end_reason"] = None
		frappe.db.set_value(
			"POS Device Session",
			session_name,
			session_values,
			update_modified=False,
		)
	else:
		session_values = {
			"doctype": "POS Device Session",
			"device": device,
			"opening_entry": opening_entry,
			"last_seen": server_time,
			"waiting_count": waiting_count,
			"waiting_amount": waiting_amount,
			"highest_seq_created": highest_seq_created,
			"highest_seq_accepted": highest_seq_accepted,
			"oldest_waiting": oldest_waiting,
			"time_limit_anchor": server_time,
			"delivered_limit_hours": offline_limit_hours,
			"day_end": day_end_dt,
		}
		if acked_stop_at:
			session_values["acked_stop_at"] = acked_stop_at
		frappe.get_doc(session_values).insert(ignore_permissions=True)

	opening_status = frappe.db.get_value("POS Opening Entry", opening_entry, "status") or ""

	for event in _parse_client_events(client_events):
		if event.get("type") != "clock_tamper":
			continue
		warnings.raise_warning(
			"clock_tamper",
			message=f"Till {device_doc.code} reported its clock was set back; offline selling stopped.",
			what_to_do=(
				"Check the till's date and time settings; offline selling resumes after "
				"the next successful heartbeat."
			),
			device=device,
			pos_profile=device_doc.pos_profile,
			details={"at": str(event.get("at"))} if event.get("at") is not None else None,
			dedupe_key=f"clock_tamper:{device}",
		)

	held_rows = _pending_held_outcomes(device)
	held_outcomes = []
	for row in held_rows:
		outcome = {
			"uuid": row.name,
			"status": row.status,
			"invoice": row.pos_invoice or None,
		}
		if row.status == "accepted":
			resolved_at = system_datetime_to_utc_iso(row.modified)
			if resolved_at:
				outcome["resolved_at"] = resolved_at
		held_outcomes.append(outcome)
	_mark_held_outcomes_delivered(held_rows)

	return {
		"server_time": server_time,
		"secret": new_secret,
		"stop_selling": stop_selling,
		"opening_status": opening_status,
		"held_outcomes": held_outcomes,
		"offline_slot": offline_slot,
		"offline_limit_hours": offline_limit_hours,
		"day_end": day_end,
	}


def _pending_held_outcomes(device: str) -> list:
	return frappe.db.sql(
		"""select name, status, pos_invoice, modified
		   from `tabPOS Outbox Entry`
		   where device=%s and outcome_delivered=0
		   order by seq asc, creation asc""",
		(device,),
		as_dict=True,
	)


def _mark_held_outcomes_delivered(rows) -> None:
	"""Mark exactly the rows selected for this heartbeat response as delivered."""
	if not rows:
		return
	names = [row.name for row in rows]
	placeholders = ", ".join(["%s"] * len(names))
	# placeholders is a generated list of %s markers; every name is a bound parameter.
	# nosemgrep: frappe-semgrep-rules.rules.security.frappe-sql-format-injection
	frappe.db.sql(
		f"""update `tabPOS Outbox Entry`
		    set outcome_delivered=1, modified=%s
		    where name in ({placeholders})""",
		(now_datetime(), *names),
	)
