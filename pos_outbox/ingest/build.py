"""Build a POS Invoice from a till snapshot."""

from datetime import datetime, timedelta

import frappe
from erpnext.stock.get_item_details import get_price_list_rate_for
from frappe import _
from frappe.model.document import Document
from frappe.utils import (
	cint,
	convert_utc_to_system_timezone,
	flt,
	get_datetime,
	getdate,
	now_datetime,
)

from pos_outbox import settings as outbox_settings

PRICE_CHANGE_NOT_ALLOWED = "Price change not allowed on this till"
PAID_MISMATCH = "Paid amount does not match the server total"
OFFLINE_NON_CASH = "Card and EcoCash need internet — take cash or wait."
CASH_ROUNDING_TOLERANCE = 0.05
OFFLINE_TIME_GRACE_MINUTES = 5
OFFLINE_DAY_BOUNDARY = "Offline sale is after the session's day boundary"
OFFLINE_TIME_LIMIT = "Offline sale is beyond the offline time limit"


class PriceChangeNotAllowed(frappe.ValidationError):
	def __init__(self, message=PRICE_CHANGE_NOT_ALLOWED, undercharge=0.0):
		super().__init__(message)
		self.undercharge = flt(undercharge)


def localize_sale_time(value) -> datetime:
	"""Convert an ISO timestamp with offset to site time, as a naive datetime."""
	when = get_datetime(value)
	if when is not None and when.tzinfo is not None:
		when = convert_utc_to_system_timezone(when).replace(tzinfo=None)
	return when


def clamp_sale_time(sale_time: str, opening_entry=None) -> datetime:
	"""Clamp a till sale time between the opening start and server now."""
	when = localize_sale_time(sale_time)
	now = now_datetime()
	if when > now:
		when = now

	if opening_entry:
		opening_name = getattr(opening_entry, "name", opening_entry)
		period_start = frappe.db.get_value("POS Opening Entry", opening_name, "period_start_date")
		if period_start:
			period_start = get_datetime(period_start)
			if when < period_start:
				when = period_start
	return when


def _price_list_rate(doc, item, profile):
	price_list = profile.get("selling_price_list")
	if not price_list or not item.get("item_code"):
		return 0.0
	stock_uom = frappe.db.get_value("Item", item.item_code, "stock_uom") or item.get("uom")
	ctx = frappe._dict(
		{
			"price_list": price_list,
			"customer": doc.get("customer"),
			"uom": item.get("uom") or stock_uom,
			"stock_uom": stock_uom,
			"conversion_factor": flt(item.get("conversion_factor")) or 1.0,
			"transaction_date": doc.get("posting_date"),
			"qty": item.get("qty"),
			"batch_no": item.get("batch_no"),
		}
	)
	return flt(get_price_list_rate_for(ctx, item.item_code))


def _validate_price_limits(doc, profile, payload_items, offline=False):
	allow_rate_change = cint(profile.get("allow_rate_change"))
	allow_discount_change = cint(profile.get("allow_discount_change"))
	undercharge = 0.0
	violation = False
	item_max_discounts = []

	for row, payload_item in zip(doc.items, payload_items, strict=False):
		item_code = row.item_code
		qty = flt(row.qty)
		rate = flt(row.rate)
		if offline:
			# Offline sales were priced from the server-built till copy. The
			# authenticated device sends that captured list rate and max discount
			# in the payload; the payload is the trust boundary for this historical
			# baseline. Do not re-read live pricing here: a price or max_discount
			# change made while the till was offline must not hold an already-
			# completed sale. Any difference from the live price list is reported
			# separately as a price_mismatch warning.
			captured_rate = payload_item.get("price_list_rate")
			list_rate = flt(captured_rate) if captured_rate is not None else 0.0
			max_discount = flt(payload_item.get("max_discount"))
		else:
			list_rate = _price_list_rate(doc, row, profile)
			max_discount = flt(frappe.db.get_value("Item", item_code, "max_discount"))
		if max_discount:
			item_max_discounts.append(max_discount)

		if list_rate and rate < list_rate - 1e-6:
			discount_pct = (list_rate - rate) / list_rate * 100.0
			shortfall = (list_rate - rate) * qty
			if not allow_rate_change:
				violation = True
				undercharge += shortfall
			elif max_discount and discount_pct > max_discount + 1e-6:
				violation = True
				undercharge += shortfall

		item_discount_pct = flt(payload_item.get("discount_percentage"))
		item_discount_amt = flt(payload_item.get("discount_amount"))
		if item_discount_pct or item_discount_amt:
			item_shortfall = item_discount_amt or (list_rate * qty * item_discount_pct / 100.0)
			if not allow_discount_change:
				violation = True
				undercharge += item_shortfall
			elif max_discount and item_discount_pct > max_discount + 1e-6:
				violation = True
				undercharge += item_shortfall

	invoice_discount_pct = flt(doc.get("additional_discount_percentage"))
	invoice_discount_amt = flt(doc.get("discount_amount"))
	if invoice_discount_pct or invoice_discount_amt:
		base_total = sum(flt(row.amount) for row in doc.items)
		invoice_shortfall = invoice_discount_amt or (base_total * invoice_discount_pct / 100.0)
		effective_pct = invoice_discount_pct or (
			invoice_discount_amt / base_total * 100.0 if base_total else 0.0
		)
		if not allow_discount_change:
			violation = True
			undercharge += invoice_shortfall
		elif item_max_discounts and effective_pct > min(item_max_discounts) + 1e-6:
			violation = True
			undercharge += invoice_shortfall

	if violation:
		raise PriceChangeNotAllowed(PRICE_CHANGE_NOT_ALLOWED, undercharge=undercharge)


def _validate_payments_match_total(doc, tolerance: float = 0.0):
	precision = doc.precision("grand_total")
	server_total = flt(doc.rounded_total) or flt(doc.grand_total)
	paid_total = sum(flt(row.amount) for row in doc.get("payments") or [])
	difference = abs(flt(server_total, precision) - flt(paid_total, precision))
	if difference > flt(tolerance, precision) + 1e-9:
		raise frappe.ValidationError(PAID_MISMATCH)


def _validate_offline_payments(doc, profile) -> None:
	profile_modes = {row.mode_of_payment for row in profile.get("payments") or []}
	cash_modes: dict[str, bool] = {}
	for payment in doc.get("payments") or []:
		mode = payment.get("mode_of_payment")
		if not mode:
			raise frappe.ValidationError(OFFLINE_NON_CASH)
		if mode not in cash_modes:
			cash_modes[mode] = (
				mode in profile_modes
				and (frappe.db.get_value("Mode of Payment", mode, "type") or "") == "Cash"
			)
		if not cash_modes[mode]:
			raise frappe.ValidationError(OFFLINE_NON_CASH)


def validate_offline_window(entry: dict) -> None:
	"""Reject offline sales after the session's day boundary or offline time limit."""
	sale_time = localize_sale_time(entry.get("sale_time"))
	opening_entry = entry.get("opening_entry")
	day_end = outbox_settings.day_end_for(opening_entry)
	if sale_time >= day_end:
		raise frappe.ValidationError(OFFLINE_DAY_BOUNDARY)

	session = (
		frappe.db.get_value(
			"POS Device Session",
			{"device": entry.get("device"), "opening_entry": opening_entry},
			["time_limit_anchor", "delivered_limit_hours"],
			as_dict=True,
		)
		or {}
	)
	anchor = session.get("time_limit_anchor")
	if not anchor:
		raise frappe.ValidationError(OFFLINE_TIME_LIMIT)
	effective = max(
		flt(session.get("delivered_limit_hours")),
		flt(outbox_settings.offline_time_limit_hours(entry.get("pos_profile"))),
	)
	deadline = get_datetime(anchor) + timedelta(hours=effective, minutes=OFFLINE_TIME_GRACE_MINUTES)
	if sale_time > deadline:
		raise frappe.ValidationError(OFFLINE_TIME_LIMIT)


def offline_price_mismatches(doc, profile) -> list[dict]:
	"""Compare each charged offline rate with the profile price list."""
	mismatches = []
	for row in doc.get("items") or []:
		list_rate = flt(_price_list_rate(doc, row, profile))
		if not list_rate:
			continue
		charged_rate = flt(row.rate)
		diff = charged_rate - list_rate
		if abs(diff) <= 1e-6:
			continue
		mismatches.append(
			{
				"item_code": row.item_code,
				"charged_rate": charged_rate,
				"list_rate": list_rate,
				"direction": "overcharge" if diff > 0 else "undercharge",
				"amount": abs(diff) * flt(row.qty),
			}
		)
	return mismatches


def _unconsolidated_pos_qty(doc, item_code, warehouse) -> float:
	"""Stock qty sold on submitted POS Invoices not yet consolidated into Bin."""
	# POS Invoices update stock when the POS Closing Entry consolidates them,
	# so Bin does not include them yet. Subtract them to get the real projection.
	rows = frappe.db.sql(
		"""select coalesce(sum(pii.stock_qty), 0)
		from `tabPOS Invoice Item` pii
		join `tabPOS Invoice` pi on pi.name = pii.parent
		where pi.docstatus = 1 and ifnull(pi.consolidated_invoice, '') = ''
		  and pi.company = %s and pii.item_code = %s and pii.warehouse = %s""",
		(doc.get("company"), item_code, warehouse),
	)
	return flt(rows[0][0]) if rows else 0.0


def offline_negative_stock_items(doc) -> list[dict]:
	"""List items whose projected warehouse stock is negative after this sale."""
	seen = set()
	items = []
	for row in doc.get("items") or []:
		warehouse = row.get("warehouse") or doc.get("set_warehouse")
		if not warehouse:
			continue
		key = (row.item_code, warehouse)
		if key in seen:
			continue
		seen.add(key)
		bin_qty = flt(
			frappe.db.get_value("Bin", {"item_code": row.item_code, "warehouse": warehouse}, "actual_qty")
		)
		projected = bin_qty - _unconsolidated_pos_qty(doc, row.item_code, warehouse)
		if projected < 0:
			items.append(
				{
					"item_code": row.item_code,
					"warehouse": warehouse,
					"actual_qty": flt(projected),
				}
			)
	return items


def _apply_write_off_for_difference(doc, profile):
	precision = doc.precision("grand_total")
	server_total = flt(doc.rounded_total) or flt(doc.grand_total)
	paid_total = sum(flt(row.amount) for row in doc.get("payments") or [])
	difference = flt(server_total - paid_total, precision)
	if difference:
		doc.write_off_amount = difference
		doc.write_off_account = profile.get("write_off_account") or doc.get("write_off_account")
		doc.write_off_cost_center = profile.get("write_off_cost_center") or doc.get("write_off_cost_center")


def build_invoice(
	entry: dict,
	accept_till_figures: bool = False,
	posting_now: bool = False,
	owner: str | None = None,
	late_sale: bool = False,
) -> Document:
	payload = entry.get("payload")
	if isinstance(payload, str):
		payload = frappe.parse_json(payload)
	if not isinstance(payload, dict):
		frappe.throw(_("POS Outbox entry has no invoice payload"))

	profile = frappe.get_doc("POS Profile", entry.get("pos_profile"))
	offline = entry.get("mode") == "offline"
	if posting_now:
		posting_at = now_datetime()
	else:
		posting_at = clamp_sale_time(entry.get("sale_time"), entry.get("opening_entry"))
	invoice_owner = owner or entry.get("user")

	doc = frappe.get_doc(payload)
	doc.pos_profile = entry.get("pos_profile")
	if not doc.get("company"):
		doc.company = profile.company
	doc.is_pos = 1
	doc.set_posting_time = 1
	doc.posting_date = getdate(posting_at)
	doc.posting_time = posting_at.strftime("%H:%M:%S.%f")
	doc.pos_outbox_id = entry.get("uuid")
	doc.till_receipt_no = entry.get("till_receipt_no")
	doc.offline_sale = 1 if entry.get("mode") == "offline" else 0
	doc.till_sale_time = localize_sale_time(entry.get("sale_time"))
	doc.late_sale = 1 if late_sale else 0
	doc.owner = invoice_owner
	doc.flags.ignore_permissions = True

	# Offline snapshots were priced from the till copy; pricing rules are not
	# re-applied unless the till attached them. Online entries always re-price.
	if offline and not any(item.get("pricing_rules") for item in payload.get("items") or []):
		doc.ignore_pricing_rule = 1

	if offline:
		_validate_offline_payments(doc, profile)
		# Offline price limits enforce the till copy's captured max_discount in
		# _validate_price_limits; skip ERPNext's live Item.max_discount check so
		# a change made while the till was offline cannot hold the sale.
		doc.validate_max_discount = lambda: None

	_validate_price_limits(doc, profile, payload.get("items") or [], offline=offline)

	doc.insert(ignore_permissions=True)
	# Frappe overwrites owner with the session user on insert; ERPNext's POS
	# Closing Entry collects invoices by owner, so restore the invoice owner
	# (the till's cashier, or the target opening's user for a late sale).
	if doc.owner != invoice_owner:
		doc.db_set("owner", invoice_owner, update_modified=False)

	if offline:
		_validate_payments_match_total(doc, CASH_ROUNDING_TOLERANCE)
		_apply_write_off_for_difference(doc, profile)
	elif accept_till_figures:
		_apply_write_off_for_difference(doc, profile)
	else:
		_validate_payments_match_total(doc)
	return doc
