"""Two-phase closing gate: request a close, wait for tills to confirm, then allow it."""

import json

import frappe
from frappe import _
from frappe.utils import cint, get_datetime, now

from pos_outbox.settings import outbox_mode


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

	sessions = frappe.get_all(
		"POS Device Session",
		filters={"opening_entry": opening_entry},
		fields=[
			"device",
			"last_seen",
			"waiting_count",
			"highest_seq_created",
			"highest_seq_accepted",
			"acked_stop_at",
		],
		order_by="last_seen desc, name desc",
	)
	latest: dict[str, dict] = {}
	for session in sessions:
		latest.setdefault(session.device, session)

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
		else:
			last_seen = session.last_seen or _("never")
			reason = _("Till {0} last seen {1} — has not confirmed it stopped selling").format(
				code, last_seen
			)
		blocking.append({"device": device_name, "code": code, "reason": reason})

	return {"clear": not blocking, "blocking": blocking}


def validate_closing(doc, method=None) -> None:
	"""POS Closing Entry.validate hook: refuse while any till is still sending sales."""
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
	"""Explicitly release the closing gate for one device with a mandatory note."""
	note = (note or "").strip()
	if not note:
		frappe.throw(_("A note is required to close without a till."))

	entries = _closed_without(opening_entry)
	if any(isinstance(entry, dict) and entry.get("device") == device for entry in entries):
		return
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
