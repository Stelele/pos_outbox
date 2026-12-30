"""Owner actions for resolving POS sync warnings and held outbox entries."""

import time

import frappe
from frappe import _
from frappe.utils import cint, now_datetime

from pos_outbox import gate
from pos_outbox.ingest import build
from pos_outbox.ingest import core as ingest_core
from pos_outbox.ingest.core import ingest_one

MANAGER_ROLES = ("Accounts Manager", "System Manager")


def _require_manager():
	frappe.only_for(MANAGER_ROLES)


def _lock_warning(warning: str):
	rows = frappe.db.sql(
		"select * from `tabPOS Sync Warning` where name=%s for update",
		(warning,),
		as_dict=True,
	)
	if not rows:
		frappe.throw(f"POS Sync Warning not found: {warning}")
	return rows[0]


def _ensure_open(row):
	status = row.get("status")
	if status != "open":
		frappe.throw(f"Warning {row.get('name')} is already {status}.")


def _resolve_warning(warning: str, status: str, *, invoice=None, note=None):
	fields = {
		"status": status,
		"resolved_by": frappe.session.user,
		"resolved_at": now_datetime(),
	}
	if invoice is not None:
		fields["pos_invoice"] = invoice
	if note is not None:
		fields["note"] = note
	frappe.db.set_value("POS Sync Warning", warning, fields, update_modified=True)


def _parse_payload(raw):
	if isinstance(raw, str):
		try:
			return frappe.parse_json(raw)
		except Exception:
			return {}
	return raw if isinstance(raw, dict) else {}


def _entry_dict(row: dict) -> dict:
	payload = _parse_payload(row.get("payload"))
	return {
		"uuid": row.get("name"),
		"device": row.get("device"),
		"seq": cint(row.get("seq")),
		"till_receipt_no": row.get("till_receipt_no"),
		"user": row.get("user"),
		"opening_entry": row.get("opening_entry"),
		"pos_profile": row.get("pos_profile"),
		"schema_version": cint(row.get("schema_version") or 1),
		"payload_hash": row.get("payload_hash"),
		"payload": payload,
		"mode": row.get("mode") or "online",
		"sale_time": row.get("sale_time"),
		"kind": "void" if isinstance(payload, dict) and payload.get("voids") else "sale",
	}


def _load_entry(entry_uuid: str, lock: bool = False):
	lock_clause = " for update" if lock else ""
	# lock_clause is a fixed literal; the uuid is a bound parameter.
	# nosemgrep: frappe-semgrep-rules.rules.security.frappe-sql-format-injection
	rows = frappe.db.sql(
		f"select * from `tabPOS Outbox Entry` where name=%s{lock_clause}",
		(entry_uuid,),
		as_dict=True,
	)
	if not rows:
		frappe.throw(f"POS Outbox Entry not found: {entry_uuid}")
	return rows[0]


def _lock_warning_entry(locked):
	"""Lock the warning's outbox entry (the owner-action serialization point)."""
	entry_uuid = locked.get("outbox_entry")
	if not entry_uuid:
		return None
	entry_row = _load_entry(entry_uuid, lock=True)
	status = entry_row.get("status")
	if status == "processing" or (locked.get("warning_type") == "held" and status == "accepted"):
		frappe.db.rollback()
		if status == "accepted":
			frappe.throw(f"Outbox entry {entry_uuid} has already been accepted.")
		frappe.throw(f"Outbox entry {entry_uuid} is being processed by another action.")
	return entry_row


@frappe.whitelist(methods=["POST"])
def release_held(warning: str, accept_till_figures: int = 0) -> dict:
	"""Re-run ingest for a held entry, optionally accepting the till's figures."""
	_require_manager()
	locked = _lock_warning(warning)
	_ensure_open(locked)

	entry_uuid = locked.get("outbox_entry")
	if not entry_uuid:
		frappe.throw(f"Warning {warning} is not linked to an outbox entry.")
	entry_row = _load_entry(entry_uuid, lock=True)
	entry_status = entry_row.get("status")
	if entry_status not in ("held", "processing"):
		frappe.db.rollback()
		frappe.throw(f"Outbox entry {entry_uuid} is {entry_status} and cannot be released.")

	device = frappe.get_doc("POS Till Device", entry_row.get("device"))
	entry = _entry_dict(entry_row)
	accept_till_figures = bool(cint(accept_till_figures))
	frappe.db.sql(
		"update `tabPOS Outbox Entry` set `status`='processing', `modified`=%s where `name`=%s",
		(now_datetime(), entry_uuid),
	)
	result = ingest_one(
		entry,
		device,
		interactive=False,
		accept_till_figures=accept_till_figures,
		already_locked=True,
	)
	# A concurrent owner action can briefly hold the entry lock while it checks
	# the same row; retry in_progress briefly before reporting contention.
	retries = 0
	while result.get("status") == "in_progress" and retries < 5:
		retries += 1
		time.sleep(0.05)
		result = ingest_one(
			entry,
			device,
			interactive=False,
			accept_till_figures=accept_till_figures,
			already_locked=True,
		)
	if result.get("status") == "in_progress":
		# Never strand the entry in processing when contention outlasts the retries.
		frappe.db.sql(
			"update `tabPOS Outbox Entry` set `status`='held', `modified`=%s "
			"where `name`=%s and `status`='processing'",
			(now_datetime(), entry_uuid),
		)
		frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit

	if result.get("status") == "accepted":
		invoice_name = result.get("invoice")
		frappe.db.sql(
			"update `tabPOS Outbox Entry` set `outcome_delivered`=0, `modified`=%s where `name`=%s",
			(now_datetime(), entry_uuid),
		)
		current = _lock_warning(warning)
		_ensure_open(current)
		_resolve_warning(warning, "released", invoice=invoice_name)
		# One committed transaction per owner action (design §5.9/§5.10).
		frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
		return {
			"status": "released",
			"warning": warning,
			"invoice": invoice_name,
			"message": None,
		}

	message = result.get("message") or result.get("status")
	current = _lock_warning(warning)
	_ensure_open(current)
	frappe.db.set_value("POS Sync Warning", warning, {"message": message}, update_modified=True)
	# Record the attempt even when the entry stays open (design §5.10).
	frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
	return {"status": "open", "warning": warning, "invoice": None, "message": message}


@frappe.whitelist(methods=["POST"])
def post_into_today(warning: str) -> dict:
	"""Post a held or late sale into the profile's current open session."""
	_require_manager()
	locked = _lock_warning(warning)
	_ensure_open(locked)

	entry_uuid = locked.get("outbox_entry")
	if not entry_uuid:
		frappe.throw(f"Warning {warning} is not linked to an outbox entry.")
	entry_row = _load_entry(entry_uuid, lock=True)
	entry_status = entry_row.get("status")
	if entry_status != "held" or entry_row.get("pos_invoice"):
		frappe.db.rollback()
		if entry_status == "accepted" or entry_row.get("pos_invoice"):
			frappe.throw(f"Outbox entry {entry_uuid} has already been posted.")
		frappe.throw(f"Outbox entry {entry_uuid} is {entry_status} and cannot be posted.")

	profile_name = entry_row.get("pos_profile") or locked.get("pos_profile")
	opening = frappe.db.get_value(
		"POS Opening Entry",
		{"pos_profile": profile_name, "status": "Open"},
		["name", "user"],
		as_dict=True,
		order_by="period_start_date desc",
	)
	if not opening:
		frappe.db.rollback()
		frappe.throw(f"No open session for {profile_name}")

	entry = _entry_dict(entry_row)
	device = frappe.get_doc("POS Till Device", entry_row.get("device"))
	try:
		invoice = build.build_invoice(entry, posting_now=True, owner=opening.user, late_sale=True)
		invoice.submit()
	except Exception:
		frappe.db.rollback()
		raise

	ingest_core._mark_accepted(entry, device, invoice, outcome_delivered=0)
	_resolve_warning(warning, "posted", invoice=invoice.name)
	# Commit the posted invoice and its acceptance together (design §5.10).
	frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
	frappe.clear_messages()
	return {"status": "posted", "warning": warning, "invoice": invoice.name}


@frappe.whitelist(methods=["POST"])
def closing_blockers(opening_entry: str) -> dict:
	"""Return the tills that still block closing this opening (manager only)."""
	_require_manager()
	return gate.check_closing(opening_entry)


@frappe.whitelist(methods=["POST"])
def close_without_device(opening_entry: str, device: str, note: str) -> None:
	"""Release the closing gate for one silent till; a note is mandatory."""
	_require_manager()
	gate.close_without_device(opening_entry, device, note)
	# Commit the closing-gate release (design §5.11).
	frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit


@frappe.whitelist(methods=["POST"])
def mark_checked(warning: str, note: str | None = None) -> dict:
	"""Mark a warning as checked, optionally recording a note."""
	_require_manager()
	locked = _lock_warning(warning)
	_ensure_open(locked)
	_lock_warning_entry(locked)
	_resolve_warning(warning, "checked", note=note)
	# Commit the warning resolution (design §5.10).
	frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
	return {"status": "checked", "warning": warning}


@frappe.whitelist(methods=["POST"])
def add_note(warning: str, note: str) -> dict:
	"""Record an explanation for a warning (used by seq_gap) and close it as noted."""
	_require_manager()
	note = (note or "").strip()
	if not note:
		frappe.throw(_("A note is required."))
	locked = _lock_warning(warning)
	_ensure_open(locked)
	_lock_warning_entry(locked)
	_resolve_warning(warning, "noted", note=note)
	# Commit the note resolution (design §5.10).
	frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
	return {"status": "noted", "warning": warning}


@frappe.whitelist(methods=["POST"])
def free_device_slot(device: str, note: str | None = None) -> dict:
	"""Release a till's offline device slot so another till can take it over."""
	_require_manager()
	if not device or not frappe.db.exists("POS Till Device", device):
		frappe.throw(f"POS Till Device not found: {device}")
	frappe.db.set_value(
		"POS Till Device",
		device,
		{"offline_slot": 0, "slot_granted_at": None},
	)
	# Commit the slot release so the freed slot survives the next heartbeat.
	frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
	return {"device": device, "offline_slot": False}
