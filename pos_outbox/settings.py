import frappe
from frappe import _


def outbox_mode() -> str:
	return frappe.db.get_single_value("POS Settings", "outbox_mode") or "Off"


def validate_pos_settings(doc, method=None) -> None:
	mode = doc.get("outbox_mode") or "Off"
	if mode == "Off":
		return

	if doc.get("invoice_type") != "POS Invoice":
		frappe.throw(
			_("POS Outbox mode {0} requires Invoice Type to be POS Invoice.").format(mode),
			title=_("POS Outbox Configuration"),
		)

	if not frappe.db.get_single_value("Stock Settings", "allow_negative_stock"):
		frappe.throw(
			_("POS Outbox mode {0} requires allow negative stock in Stock Settings.").format(mode),
			title=_("POS Outbox Configuration"),
		)


def clear_outbox_fields_on_amend(doc, method=None) -> None:
	if not doc.get("amended_from"):
		return

	if isinstance(doc, dict):
		doc["pos_outbox_id"] = None
		doc["till_receipt_no"] = None
	else:
		doc.pos_outbox_id = None
		doc.till_receipt_no = None
