import frappe
from frappe import _

MODE_OFF = "Off"
MODE_SAFE = "Safe"
MODE_OFFLINE = "Safe + offline selling"
DEFAULT_OFFLINE_TIME_LIMIT_HOURS = 4.0


def outbox_mode() -> str:
	return frappe.db.get_single_value("POS Settings", "outbox_mode") or "Off"


def offline_selling_enabled() -> bool:
	return outbox_mode() == MODE_OFFLINE


def offline_time_limit_hours(pos_profile: str | None = None) -> float:
	if pos_profile:
		profile_limit = frappe.db.get_value("POS Profile", pos_profile, "offline_time_limit_hours")
		if profile_limit and profile_limit > 0:
			return float(profile_limit)

	settings_limit = frappe.db.get_single_value("POS Settings", "offline_time_limit_hours")
	if settings_limit and settings_limit > 0:
		return float(settings_limit)

	return DEFAULT_OFFLINE_TIME_LIMIT_HOURS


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
