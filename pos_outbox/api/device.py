"""Till device registration, authentication and heartbeat endpoints."""

import hashlib
import secrets

import frappe
from frappe.utils import cint, flt, get_datetime, now, now_datetime

from pos_outbox import warnings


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


def _require_staff_user() -> None:
	user = frappe.session.user
	if not user or user == "Guest":
		frappe.throw("Only staff users can register a POS till device.", frappe.PermissionError)
	if user == "Administrator":
		return
	user_row = frappe.db.get_value("User", user, ["enabled", "user_type"], as_dict=True)
	if not user_row or not cint(user_row.enabled) or user_row.user_type != "System User":
		frappe.throw("Only active staff users can register a POS till device.", frappe.PermissionError)


@frappe.whitelist()
def register_device(device_uuid: str, pos_profile: str, user_agent: str) -> dict:
	"""Register a till device (idempotent per client device UUID).

	The code is allocated per company as max existing numeric suffix + 1;
	retired devices keep their code so codes are never reused. Every call rotates
	the device secret.
	"""
	_require_staff_user()
	pos_profile = (pos_profile or "").strip()
	company = frappe.db.get_value("POS Profile", pos_profile, "company")
	if not company:
		frappe.throw(f"POS Profile not found: {pos_profile}")

	secret = _new_secret()
	secret_hash = _hash_secret(secret)

	if frappe.db.exists("POS Till Device", device_uuid):
		doc = frappe.get_doc("POS Till Device", device_uuid)
		doc.previous_secret_hash = doc.secret_hash
		doc.secret_hash = secret_hash
		doc.user_agent = user_agent
		doc.registered_by = frappe.session.user
		doc.save(ignore_permissions=True)
		warnings.raise_warning(
			"device_clone",
			message=f"Device {doc.code} re-registered and its secret was rotated.",
			what_to_do=(
				"Confirm this till was intentionally re-registered; check whether its browser "
				"profile was copied, wiped or restored from a backup."
			),
			device=device_uuid,
			pos_profile=doc.pos_profile or pos_profile,
			dedupe_key=f"device_reregister:{device_uuid}",
		)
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

	return {
		"device": doc.name,
		"code": doc.code,
		"secret": secret,
		"highest_seq_accepted": cint(doc.highest_seq_accepted),
	}


@frappe.whitelist()
def verify_device(device: str, secret: str):
	"""Return the POS Till Device for a valid current or previous secret."""
	if not device or not frappe.db.exists("POS Till Device", device):
		frappe.throw("Invalid device credentials", frappe.AuthenticationError)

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
		frappe.throw("Invalid device credentials", frappe.AuthenticationError)

	return doc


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
) -> dict:
	"""Record device state for an opening and rotate the device secret."""
	device_doc = verify_device(device, secret)

	server_time = now()
	waiting_count = cint(waiting_count)
	waiting_amount = flt(waiting_amount)
	highest_seq_created = cint(highest_seq_created)
	persisted = cint(persisted)
	oldest_waiting = oldest_waiting or None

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
		existing_created = cint(
			frappe.db.get_value("POS Device Session", session_name, "highest_seq_created")
		)
		session_values = {
			"last_seen": server_time,
			"waiting_count": waiting_count,
			"waiting_amount": waiting_amount,
			"highest_seq_created": max(existing_created, highest_seq_created),
			"highest_seq_accepted": highest_seq_accepted,
			"oldest_waiting": oldest_waiting,
		}
		if acked_stop_at:
			session_values["acked_stop_at"] = acked_stop_at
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
		}
		if acked_stop_at:
			session_values["acked_stop_at"] = acked_stop_at
		frappe.get_doc(session_values).insert(ignore_permissions=True)

	opening_status = frappe.db.get_value("POS Opening Entry", opening_entry, "status") or ""

	held_rows = _pending_held_outcomes(device)
	held_outcomes = [
		{
			"uuid": row.name,
			"status": row.status,
			"invoice": row.pos_invoice or None,
		}
		for row in held_rows
	]
	_mark_held_outcomes_delivered(held_rows)

	return {
		"server_time": server_time,
		"secret": new_secret,
		"stop_selling": stop_selling,
		"opening_status": opening_status,
		"held_outcomes": held_outcomes,
	}


def _pending_held_outcomes(device: str) -> list:
	return frappe.db.sql(
		"""select name, status, pos_invoice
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
	frappe.db.sql(
		f"""update `tabPOS Outbox Entry`
		    set outcome_delivered=1, modified=%s
		    where name in ({placeholders})""",
		(now_datetime(), *names),
	)
