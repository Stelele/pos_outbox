"""Two-phase closing gate: request a close, wait for tills to confirm, then allow it.

A device session is the till's claim on an opening. A session blocks closing until the till has
no unsynced sales and has confirmed it stopped selling. A session can end:

- when the opening is submitted for closing and the till is online and fully synced
  (`end_reason = "closed"`), so a live till does not block its own closing;
- when a manager releases a dead till (`close_without_device`, `end_reason =
  "closed_without_device"`).

Ended sessions stay for audit but no longer block the gate. If an ended till heartbeats again
with unsynced sales, `heartbeat` reopens its session so the gate protects those sales.
"""

import json

import frappe
from frappe import _
from frappe.utils import add_to_date, cint, get_datetime, now, now_datetime

from pos_outbox.settings import outbox_mode

# A till counts as online when its last heartbeat is this recent.
RECENT_ONLINE_SECONDS = 90
# Outbox statuses that mean a sale is not yet recorded on the server.
UNSYNCED_ENTRY_STATUSES = ("pending", "processing")


def _closed_without(opening_entry: str) -> list[dict]:
	raw = frappe.db.get_value("POS Opening Entry", opening_entry, "outbox_closed_without")
	if not raw:
		return []
	if isinstance(raw, list):
		return raw
	try:
		entries = json.loads(raw)
	except (TypeError, ValueError):
		return []
	return entries if isinstance(entries, list) else []


def request_close(opening_entry: str) -> None:
	"""Mark the opening as closing-requested; keep the first request time."""
	if not opening_entry:
		return
	existing = frappe.db.get_value("POS Opening Entry", opening_entry, "outbox_closing_requested_at")
	if existing:
		return
	frappe.db.set_value(
		"POS Opening Entry",
		opening_entry,
		"outbox_closing_requested_at",
		now(),
		update_modified=False,
	)
	# Commit the closing request so the gate blocks from the first attempt (design §5.11).
	frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit


def _latest_sessions(opening_entry: str, *, include_ended: bool = False) -> dict[str, dict]:
	"""Latest session per device for the opening; ended sessions are skipped by default."""
	filters = {"opening_entry": opening_entry}
	if not include_ended:
		filters["ended_at"] = ["is", "not set"]
	sessions = frappe.get_all(
		"POS Device Session",
		filters=filters,
		fields=[
			"name",
			"device",
			"last_seen",
			"waiting_count",
			"highest_seq_created",
			"highest_seq_accepted",
			"acked_stop_at",
			"ended_at",
			"end_reason",
		],
		order_by="last_seen desc, name desc",
	)
	latest: dict[str, dict] = {}
	for session in sessions:
		latest.setdefault(session.device, session)
	return latest


def _has_unsynced_outbox(opening_entry: str, device: str) -> bool:
	"""True when the server still holds a pending or processing sale for this device."""
	return bool(
		frappe.db.count(
			"POS Outbox Entry",
			{
				"opening_entry": opening_entry,
				"device": device,
				"status": ["in", UNSYNCED_ENTRY_STATUSES],
			},
		)
	)


def _is_synced(session: dict, opening_entry: str) -> bool:
	waiting_count = cint(session.waiting_count)
	created = cint(session.highest_seq_created)
	accepted = cint(session.highest_seq_accepted)
	if waiting_count != 0 or created != accepted:
		return False
	return not _has_unsynced_outbox(opening_entry, session.device)


def _is_recently_online(session: dict, now_dt) -> bool:
	if not session.last_seen:
		return False
	return get_datetime(session.last_seen) >= add_to_date(now_dt, seconds=-RECENT_ONLINE_SECONDS)


def _end_session(session_name: str, reason: str) -> None:
	frappe.db.set_value(
		"POS Device Session",
		session_name,
		{"ended_at": now(), "end_reason": reason},
		update_modified=False,
	)


def end_synced_sessions(opening_entry: str, reason: str = "closed") -> list[str]:
	"""End every online till session on this opening that has no unsynced sales.

	Returns the POS Device Session names whose sessions were ended. A shared opening ends
	every device that is online and synced; any till still sending sales is left to block the
	gate.
	"""
	ended = []
	now_dt = now_datetime()
	for _device_name, session in _latest_sessions(opening_entry).items():
		if not _is_recently_online(session, now_dt):
			continue
		if not _is_synced(session, opening_entry):
			continue
		_end_session(session.name, reason)
		ended.append(session.name)
	return ended


def restore_sessions(session_names: list[str]) -> None:
	"""Undo provisional session ends when a closing check still has blockers."""
	for name in session_names or []:
		frappe.db.set_value(
			"POS Device Session",
			name,
			{"ended_at": None, "end_reason": None},
			update_modified=False,
		)


def check_closing(opening_entry: str) -> dict:
	"""Return `{"clear": bool, "blocking": [...]}` for this opening."""
	opening = frappe.db.get_value(
		"POS Opening Entry",
		opening_entry,
		["outbox_closing_requested_at", "outbox_closed_without"],
		as_dict=True,
	)
	if not opening:
		frappe.throw(_("POS Opening Entry {0} not found.").format(opening_entry))

	if not opening.outbox_closing_requested_at:
		# Read-only: without a close request the gate is not active.
		return {"clear": True, "blocking": []}
	requested_at = get_datetime(opening.outbox_closing_requested_at)

	closed_without = {
		entry.get("device")
		for entry in _closed_without(opening_entry)
		if isinstance(entry, dict) and entry.get("device")
	}

	latest = _latest_sessions(opening_entry)

	codes = {}
	if latest:
		for device in frappe.get_all(
			"POS Till Device",
			filters={"name": ["in", list(latest)]},
			fields=["name", "code"],
		):
			codes[device.name] = device.code or device.name

	blocking = []
	for device_name, session in latest.items():
		if device_name in closed_without:
			continue

		code = codes.get(device_name) or device_name
		waiting_count = cint(session.waiting_count)
		created = cint(session.highest_seq_created)
		accepted = cint(session.highest_seq_accepted)
		acked_at = get_datetime(session.acked_stop_at) if session.acked_stop_at else None
		acked_after_request = bool(acked_at and requested_at and acked_at >= requested_at)

		if waiting_count == 0 and created == accepted and acked_after_request:
			continue

		if waiting_count > 0:
			reason = _("Till {0} has {1} sales waiting to sync").format(code, waiting_count)
		elif _has_unsynced_outbox(opening_entry, device_name):
			reason = _("Till {0} has sales waiting to sync").format(code)
		else:
			last_seen = session.last_seen or _("never")
			reason = _("Till {0} last seen {1} — has not confirmed it stopped selling").format(
				code, last_seen
			)
		blocking.append({"device": device_name, "code": code, "reason": reason})

	return {"clear": not blocking, "blocking": blocking}


def validate_closing(doc, method=None) -> None:
	"""POS Closing Entry.validate hook: refuse while any till is still sending sales.

	On submit (never on a draft save), tills that are online and fully synced have their
	sessions ended, because every sale they made on this opening is recorded on the server.
	Tills that are still sending sales, or silent tills that cannot be verified, still block.
	"""
	if outbox_mode() == "Off":
		return
	# Draft saves must stay side-effect free: do not request the close or
	# block a draft. The gate runs only when the closing entry is submitted.
	if cint(doc.get("docstatus")) != 1:
		return

	opening_entry = doc.get("pos_opening_entry")
	if not opening_entry:
		return
	request_close(opening_entry)
	end_synced_sessions(opening_entry)
	result = check_closing(opening_entry)
	if result["clear"]:
		return

	reasons = "\n".join(item["reason"] for item in result["blocking"])
	frappe.throw(reasons, title=_("Tills still sending sales"))


def prevent_cancel_while_blocked(doc, method=None) -> None:
	"""POS Opening Entry.before_cancel hook: refuse cancelling a blocked closing."""
	requested_at = doc.get("outbox_closing_requested_at")
	if not requested_at and doc.get("name"):
		requested_at = frappe.db.get_value(
			"POS Opening Entry", doc.get("name"), "outbox_closing_requested_at"
		)
	if not requested_at:
		return

	result = check_closing(doc.get("name"))
	if result["clear"]:
		return

	reasons = "\n".join(item["reason"] for item in result["blocking"])
	frappe.throw(reasons, title=_("Tills still sending sales"))


def close_without_device(opening_entry: str, device: str, note: str) -> None:
	"""Explicitly release the closing gate for one device with a mandatory note.

	Also ends that device's session for the opening, so a stale or dead till stops blocking
	future closing attempts and shows as ended for audit.
	"""
	note = (note or "").strip()
	if not note:
		frappe.throw(_("A note is required to close without a till."))

	entries = _closed_without(opening_entry)
	already_released = any(isinstance(entry, dict) and entry.get("device") == device for entry in entries)
	if not already_released:
		entries.append(
			{
				"device": device,
				"user": frappe.session.user,
				"note": note,
				"at": now(),
			}
		)
		frappe.db.set_value(
			"POS Opening Entry",
			opening_entry,
			"outbox_closed_without",
			json.dumps(entries),
			update_modified=False,
		)

	for session in frappe.get_all(
		"POS Device Session",
		filters={"opening_entry": opening_entry, "device": device, "ended_at": ["is", "not set"]},
		pluck="name",
	):
		_end_session(session, "closed_without_device")
