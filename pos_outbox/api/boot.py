"""Till boot configuration and self-check reporting."""

import frappe

from pos_outbox import __version__

MIN_BUILD = "0.0.1"


@frappe.whitelist()
def get_till_config() -> dict:
	"""Return the settings the browser needs to decide whether to activate."""
	return {
		"outbox_mode": frappe.db.get_single_value("POS Settings", "outbox_mode") or "Off",
		"build": __version__,
		"min_build": MIN_BUILD,
	}


@frappe.whitelist()
def report_self_check_failure(missing: list | str | None = None) -> dict:
	"""Record a boot self-check failure (the browser keeps full passthrough)."""
	if isinstance(missing, str):
		try:
			missing = frappe.parse_json(missing)
		except Exception:
			missing = [missing]
	if not isinstance(missing, (list, tuple)):
		missing = [missing] if missing else []
	missing = [str(item) for item in missing]
	message = (
		f"POS Outbox disabled: browser self-check failed. Missing: {', '.join(missing) or 'unknown'}\n"
		f"User: {frappe.session.user}"
	)
	frappe.log_error(title="POS Outbox self-check failed", message=message)
	return {"logged": True}
