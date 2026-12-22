"""POS sync warnings, severity tiers and immediate money-at-risk email alerts."""

from html import escape

import frappe
from frappe.utils import flt

SEVERITY: dict[str, str] = {
	"seq_gap": "money_at_risk",
	"seq_reuse": "money_at_risk",
	"till_wiped": "money_at_risk",
	"device_clone": "money_at_risk",
	"device_extra": "money_at_risk",
	"held": "money_at_risk",
	"late_sale": "money_at_risk",
	"rule_violation": "money_at_risk",
	"void_after_ingest": "money_at_risk",
	"clock_tamper": "money_at_risk",
	"time_limit_approaching": "money_at_risk",
	"closing_blocked": "money_at_risk",
	"till_silent_with_waiting": "money_at_risk",
	"negative_stock": "information",
	"price_mismatch": "information",
	"long_unsynced": "information",
	"time_limit_reached": "information",
}


def alert_recipients() -> list[str]:
	"""Addresses from POS Settings `alert_emails`, one per line (comma tolerated)."""
	raw = frappe.db.get_single_value("POS Settings", "alert_emails") or ""
	recipients: list[str] = []
	for chunk in str(raw).replace(",", "\n").splitlines():
		address = chunk.strip()
		if address and address not in recipients:
			recipients.append(address)
	return recipients


def _alert_body(doc) -> str:
	rows = [
		("Warning", doc.name),
		("Type", doc.warning_type),
		("Severity", doc.severity),
		("Message", doc.message),
		("What to do", doc.what_to_do),
	]
	for label, fieldname in (
		("POS Profile", "pos_profile"),
		("Device", "device"),
		("Cashier", "cashier"),
		("Amount", "amount"),
		("Till Receipt No", "till_receipt_no"),
		("POS Invoice", "pos_invoice"),
		("Outbox Entry", "outbox_entry"),
	):
		value = doc.get(fieldname)
		if value not in (None, "", 0):
			rows.append((label, value))
	return "<br>".join(f"<b>{escape(str(label))}:</b> {escape(str(value))}" for label, value in rows)


def raise_warning(
	warning_type: str,
	*,
	message: str,
	what_to_do: str,
	pos_profile: str | None = None,
	device: str | None = None,
	cashier: str | None = None,
	amount: float | None = None,
	till_receipt_no: str | None = None,
	pos_invoice: str | None = None,
	outbox_entry: str | None = None,
	details: dict | None = None,
	dedupe_key: str | None = None,
) -> str | None:
	"""Create a POS Sync Warning, deduplicating open warnings by `dedupe_key`.

	Money-at-risk warnings are emailed to POS Settings `alert_emails` once the
	transaction commits. Information warnings only appear in the daily digest.
	"""
	if warning_type not in SEVERITY:
		raise ValueError(f"Unknown POS sync warning type: {warning_type}")

	severity = SEVERITY[warning_type]

	if dedupe_key:
		existing = frappe.db.get_value(
			"POS Sync Warning",
			{"dedupe_key": dedupe_key, "status": "open"},
			"name",
			order_by="creation asc",
		)
		if existing:
			return existing

	recipients = alert_recipients() if severity == "money_at_risk" else []
	will_email = bool(recipients)

	doc = frappe.get_doc(
		{
			"doctype": "POS Sync Warning",
			"warning_type": warning_type,
			"severity": severity,
			"pos_profile": pos_profile or None,
			"device": device or None,
			"cashier": cashier or None,
			"amount": flt(amount) if amount is not None else 0,
			"till_receipt_no": till_receipt_no or None,
			"pos_invoice": pos_invoice or None,
			"outbox_entry": outbox_entry or None,
			"message": message,
			"what_to_do": what_to_do,
			"details": details if details is not None else {},
			"status": "open",
			"emailed": 1 if will_email else 0,
			"dedupe_key": dedupe_key or None,
		}
	)
	doc.insert(ignore_permissions=True)

	if will_email:
		recipients = list(recipients)
		subject = f"[POS] {message}"
		body = _alert_body(doc)
		frappe.db.after_commit.add(
			lambda recipients=recipients, subject=subject, body=body: frappe.sendmail(
				recipients=recipients, subject=subject, message=body, now=False
			)
		)

	return doc.name
