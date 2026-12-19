"""Override ERPNext's Till Past Orders search to also match the till receipt number."""

import re

import frappe
from erpnext.selling.page.point_of_sale.point_of_sale import (
	add_doctype_to_results,
	get_invoice_filters,
	order_results_by_posting_date,
)
from erpnext.selling.page.point_of_sale.point_of_sale import (
	get_past_order_list as original_get_past_order_list,
)

ORIGINAL_FIELDS = [
	"name",
	"grand_total",
	"currency",
	"customer",
	"customer_name",
	"posting_time",
	"posting_date",
]

TILL_RECEIPT_NO_RE = re.compile(r"^T\d+-\d+$", re.IGNORECASE)
TILL_RECEIPT_PREFIX_RE = re.compile(r"^T(\d+(-\d*)?)?$", re.IGNORECASE)


def _looks_like_till_receipt(term: str) -> bool:
	return bool(TILL_RECEIPT_NO_RE.match(term) or TILL_RECEIPT_PREFIX_RE.match(term))


def get_past_order_list(search_term: str, status: str, limit: int = 20) -> list:
	"""Return the native Past Orders results plus till-receipt-number matches.

	The original search is always run first; a receipt-number search (exact
	``T1-000123`` or any prefix such as ``T1-0000``) then adds POS Invoices whose
	``till_receipt_no`` starts with the term, deduped by name and shaped exactly
	like the original rows.
	"""
	results = original_get_past_order_list(search_term, status, limit=limit)

	term = (search_term or "").strip()
	if not term or not status or not _looks_like_till_receipt(term):
		return results
	if not frappe.get_meta("POS Invoice").has_field("till_receipt_no"):
		return results

	filters = get_invoice_filters("POS Invoice", status)
	filters["till_receipt_no"] = ["like", f"{term.upper()}%"]

	matched = frappe.db.get_list(
		"POS Invoice",
		filters=filters,
		fields=ORIGINAL_FIELDS,
		order_by="posting_date desc, posting_time desc",
		limit=limit,
	)

	seen = {row.get("name") for row in results}
	new_rows = []
	for row in matched:
		if row.get("name") in seen:
			continue
		seen.add(row.get("name"))
		new_rows.append(row)

	if not new_rows:
		return results

	add_doctype_to_results("POS Invoice", new_rows)
	return order_results_by_posting_date([*results, *new_rows])
