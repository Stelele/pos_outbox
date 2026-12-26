"""Server-side import of an exported POS outbox file (manager only)."""

import frappe
from frappe import _
from frappe.utils import cint

from pos_outbox.ingest.core import ingest_one

MANAGER_ROLES = ("Accounts Manager", "System Manager")


def _require_manager():
	frappe.only_for(MANAGER_ROLES)


def _parse_entries(export_json):
	if isinstance(export_json, str):
		try:
			export_json = frappe.parse_json(export_json)
		except Exception:
			frappe.throw(_("Invalid export file."))
	if isinstance(export_json, list):
		return export_json
	if not isinstance(export_json, dict):
		frappe.throw(_("Invalid export file."))
	if cint(export_json.get("schema_version")) != 1 or not isinstance(
		export_json.get("entries"), list
	):
		frappe.throw(_("Invalid export file."))
	return export_json.get("entries")


def _normalise_entry(raw):
	return {
		"uuid": raw.get("uuid"),
		"device": raw.get("device"),
		"seq": raw.get("seq"),
		"till_receipt_no": raw.get("till_receipt_no"),
		"user": raw.get("user"),
		"opening_entry": raw.get("opening_entry"),
		"pos_profile": raw.get("pos_profile"),
		"schema_version": raw.get("schema_version", 1),
		"payload_hash": raw.get("payload_hash"),
		"payload": raw.get("payload"),
		"mode": raw.get("mode") or "online",
		"sale_time": raw.get("sale_time"),
		"kind": raw.get("kind") or "sale",
		"reprint_count": cint(raw.get("reprint_count")),
	}


@frappe.whitelist()
def import_export(export_json: str | list | dict) -> dict:
	"""Ingest entries from an exported outbox file; idempotent per entry UUID."""
	_require_manager()
	entries = _parse_entries(export_json)
	results = []
	counts = {
		"accepted": 0,
		"held": 0,
		"rejected": 0,
		"voided": 0,
		"duplicate_payload": 0,
		"other": 0,
	}
	skipped = 0
	for raw in entries:
		if not isinstance(raw, dict):
			skipped += 1
			results.append({"uuid": None, "status": "skipped", "message": "Invalid entry."})
			continue
		entry_uuid = raw.get("uuid")
		device_name = raw.get("device")
		if not device_name or not frappe.db.exists("POS Till Device", device_name):
			skipped += 1
			results.append(
				{
					"uuid": entry_uuid,
					"device": device_name,
					"status": "skipped",
					"message": f"Unknown device {device_name}",
				}
			)
			continue
		device_doc = frappe.get_doc("POS Till Device", device_name)
		entry = _normalise_entry(raw)
		result = ingest_one(entry, device_doc, interactive=False)
		results.append(result)
		status = result.get("status")
		if status in counts:
			counts[status] += 1
		else:
			counts["other"] += 1
	return {
		"results": results,
		"accepted": counts["accepted"],
		"held": counts["held"],
		"rejected": counts["rejected"],
		"voided": counts["voided"],
		"duplicate_payload": counts["duplicate_payload"],
		"other": counts["other"],
		"skipped": skipped,
	}
