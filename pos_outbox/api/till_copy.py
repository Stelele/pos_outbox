"""Server-built till copy and asset stamp for offline selling."""

from datetime import UTC, date, datetime, timezone
from decimal import Decimal

import frappe
from erpnext.accounts.doctype.pos_profile.pos_profile import get_item_groups
from erpnext.selling.page.point_of_sale.point_of_sale import check_pos_profile_access
from frappe import _
from frappe.utils import cint, flt, getdate, today

from pos_outbox import __version__
from pos_outbox import settings as outbox_settings

SCHEMA = 1
CUSTOMER_LIMIT = 5000


def _captured_at_iso() -> str:
	"""UTC timestamp with millisecond precision (safe for browser Date.parse)."""
	return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


_ITEM_PRICE_FIELDS = [
	"item_code",
	"uom",
	"price_list_rate",
	"currency",
	"valid_from",
	"valid_upto",
]
_ITEM_ROW_SKIP = {
	"owner",
	"creation",
	"modified",
	"modified_by",
	"docstatus",
	"idx",
	"parent",
	"parenttype",
	"parentfield",
	"doctype",
	"name",
}


def _require_staff_user() -> None:
	user = frappe.session.user
	if not user or user == "Guest":
		frappe.throw(_("Only staff users can fetch the POS till copy."), frappe.PermissionError)
	if user == "Administrator":
		return
	user_row = frappe.db.get_value("User", user, ["enabled", "user_type"], as_dict=True)
	if not user_row or not cint(user_row.enabled) or user_row.user_type != "System User":
		frappe.throw(_("Only active staff users can fetch the POS till copy."), frappe.PermissionError)


def till_copy_stamp() -> dict:
	"""Stamp the till copy with the app build and POS bundle asset paths."""
	assets = frappe.utils.get_assets_json() or {}
	return {
		"app_build": __version__,
		"pos_asset_hash": assets.get("point-of-sale.bundle.js") or "",
		"outbox_asset_hash": assets.get("pos_outbox.bundle.js") or "",
	}


def _json_safe(value):
	if value is None or isinstance(value, (str, int, float, bool)):
		return value
	if isinstance(value, Decimal):
		return float(value)
	if isinstance(value, (datetime, date)):
		return value.isoformat()
	if isinstance(value, dict):
		return {str(key): _json_safe(item) for key, item in value.items()}
	if isinstance(value, (list, tuple)):
		return [_json_safe(item) for item in value]
	return str(value)


def _row_dict(row) -> dict:
	data = row.as_dict() if hasattr(row, "as_dict") else dict(row)
	return {
		key: _json_safe(value)
		for key, value in data.items()
		if key not in _ITEM_ROW_SKIP and not key.startswith("_")
	}


def _template_taxes(profile) -> list[dict]:
	name = profile.get("taxes_and_charges")
	if not name or not frappe.db.exists("Sales Taxes and Charges Template", name):
		return []
	template = frappe.get_cached_doc("Sales Taxes and Charges Template", name)
	return [_row_dict(row) for row in template.get("taxes") or []]


def _first_customer() -> str | None:
	return frappe.db.get_value("Customer", {"disabled": 0}, "name", order_by="name asc")


def _apply_set_missing_values(doc, profile) -> dict | None:
	"""Run set_missing_values on the in-memory template; log expected validation failures."""
	try:
		return doc.set_missing_values()
	except frappe.ValidationError:
		# A sparse profile still needs a usable template; fall back to profile fields.
		frappe.log_error(
			title="POS Outbox till copy template fallback",
			message=(
				f"POS Profile {profile.name}: set_missing_values failed; using profile fields\n"
				f"{frappe.get_traceback()}"
			),
		)
		return None


def _build_template(profile) -> dict:
	"""Build the offline POS Invoice template from an in-memory POS Invoice."""
	profile_taxes = _template_taxes(profile)
	doc = frappe.new_doc("POS Invoice")
	doc.is_pos = 1
	doc.pos_profile = profile.name
	doc.company = profile.company
	doc.customer = profile.get("customer") or _first_customer()
	doc.posting_date = today()
	for fieldname in (
		"currency",
		"selling_price_list",
		"price_list_currency",
		"plc_conversion_rate",
		"apply_discount_on",
		"taxes_and_charges",
		"update_stock",
		"tax_category",
		"write_off_account",
		"write_off_cost_center",
		"tc_name",
		"letter_head",
		"select_print_heading",
		"ignore_pricing_rule",
	):
		value = profile.get(fieldname)
		if value not in (None, ""):
			doc.set(fieldname, value)
	doc.set_warehouse = profile.get("warehouse")

	response = _apply_set_missing_values(doc, profile)

	doc_taxes = [_row_dict(row) for row in doc.get("taxes") or []]
	taxes = doc_taxes or profile_taxes

	def pick(fieldname, fallback=None):
		value = doc.get(fieldname)
		if value in (None, "") and profile.get(fieldname) not in (None, ""):
			value = profile.get(fieldname)
		if value in (None, ""):
			value = fallback
		return value

	currency = pick(
		"currency",
		profile.get("currency") or frappe.db.get_value("Company", profile.company, "default_currency"),
	)
	price_list_currency = pick("price_list_currency")
	if not price_list_currency:
		price_list_currency = (
			frappe.db.get_value("Price List", profile.get("selling_price_list"), "currency") or currency
		)

	response = response if isinstance(response, dict) else {}
	profile_default_payment = (
		response.get("set_default_payment")
		if "set_default_payment" in response
		else profile.get("set_grand_total_to_default_mop")
	)

	return {
		"company": pick("company", profile.company),
		"pos_profile": profile.name,
		"debit_to": pick("debit_to"),
		"party_account_currency": pick("party_account_currency"),
		"cost_center": pick("cost_center", profile.get("cost_center")),
		"account_for_change_amount": pick(
			"account_for_change_amount", profile.get("account_for_change_amount")
		),
		"currency": currency,
		"conversion_rate": flt(pick("conversion_rate")) or 1.0,
		"selling_price_list": pick("selling_price_list"),
		"price_list_currency": price_list_currency,
		"plc_conversion_rate": flt(pick("plc_conversion_rate")) or 1.0,
		"taxes_and_charges": pick("taxes_and_charges", profile.get("taxes_and_charges")),
		"taxes": taxes,
		"payments": [
			{**_row_dict(row), "doctype": "Sales Invoice Payment"} for row in doc.get("payments") or []
		],
		"apply_discount_on": pick("apply_discount_on", "Grand Total"),
		"update_stock": cint(pick("update_stock", profile.get("update_stock") or 0)),
		"set_warehouse": pick("set_warehouse", profile.get("warehouse")),
		"customer": pick("customer"),
		"tax_category": pick("tax_category", profile.get("tax_category")),
		"write_off_account": pick("write_off_account", profile.get("write_off_account")),
		"write_off_cost_center": pick("write_off_cost_center", profile.get("write_off_cost_center")),
		"tc_name": pick("tc_name", profile.get("tc_name")),
		"terms": pick("terms"),
		"letter_head": pick("letter_head", profile.get("letter_head")),
		"select_print_heading": pick("select_print_heading", profile.get("select_print_heading")),
		"ignore_pricing_rule": cint(pick("ignore_pricing_rule", profile.get("ignore_pricing_rule") or 0)),
		"response": {
			"print_format": response.get("print_format") or profile.get("print_format") or "POS Invoice",
			"utm_source": response.get("utm_source") or profile.get("utm_source"),
			"utm_campaign": response.get("utm_campaign") or profile.get("utm_campaign"),
			"utm_medium": response.get("utm_medium") or profile.get("utm_medium"),
			"allow_print_before_pay": bool(
				response.get("allow_print_before_pay")
				if "allow_print_before_pay" in response
				else profile.get("allow_print_before_pay")
			),
			"set_default_payment": bool(profile_default_payment),
		},
	}


def _mode_account(mode_of_payment: str, company: str, row=None) -> str | None:
	account = frappe.db.get_value(
		"Mode of Payment Account",
		{"parent": mode_of_payment, "company": company},
		"default_account",
	)
	if account:
		return account
	# Legacy/custom POS Payment Method rows may carry a default_account locally.
	return (row.get("default_account") if row is not None else None) or None


def _profile_payload(profile, template, item_groups) -> dict:
	payment_modes = []
	for row in profile.get("payments") or []:
		mode = row.get("mode_of_payment")
		if not mode:
			continue
		payment_modes.append(
			{
				"mode_of_payment": mode,
				"type": frappe.db.get_value("Mode of Payment", mode, "type") or "",
				"account": _mode_account(mode, profile.company, row),
			}
		)

	return {
		"company": profile.company,
		"currency": template.get("currency") or profile.get("currency"),
		"selling_price_list": template.get("selling_price_list") or profile.get("selling_price_list"),
		"price_list_currency": template.get("price_list_currency") or profile.get("price_list_currency"),
		"plc_conversion_rate": flt(template.get("plc_conversion_rate"))
		or flt(profile.get("plc_conversion_rate"))
		or 1.0,
		"warehouse": profile.get("warehouse"),
		"write_off_account": profile.get("write_off_account"),
		"write_off_cost_center": profile.get("write_off_cost_center"),
		"allow_rate_change": bool(cint(profile.get("allow_rate_change"))),
		"allow_discount_change": bool(cint(profile.get("allow_discount_change"))),
		"offline_device_slots": cint(profile.get("offline_device_slots")) or 1,
		"offline_time_limit_hours": float(outbox_settings.offline_time_limit_hours(profile.name)),
		"taxes_and_charges": profile.get("taxes_and_charges") or None,
		"tax_category": profile.get("tax_category") or None,
		"apply_discount_on": profile.get("apply_discount_on") or template.get("apply_discount_on"),
		"payment_modes": payment_modes,
		"item_groups": item_groups,
		"default_customer": profile.get("customer") or None,
	}


def _pick_item_tax(rows, tax_category):
	if not rows:
		return None
	today_date = getdate(today())
	candidates = []
	for row in rows:
		valid_from = row.get("valid_from")
		if valid_from and getdate(valid_from) > today_date:
			continue
		candidates.append(row)
	if not candidates:
		return None
	if tax_category:
		exact = [row for row in candidates if (row.get("tax_category") or "") == tax_category]
		no_category = [row for row in candidates if not row.get("tax_category")]
		candidates = exact or no_category or candidates
	else:
		no_category = [row for row in candidates if not row.get("tax_category")]
		candidates = no_category or candidates
	candidates.sort(key=lambda row: str(row.get("valid_from") or ""), reverse=True)
	return candidates[0].get("item_tax_template") or None


def _item_tax_template(
	item_code: str,
	item_group: str,
	item_taxes: dict,
	group_taxes: dict,
	group_parents: dict,
	tax_category,
):
	template = _pick_item_tax(item_taxes.get(item_code, []), tax_category)
	if template:
		return template
	group = item_group
	seen = set()
	while group and group not in seen:
		seen.add(group)
		template = _pick_item_tax(group_taxes.get(group, []), tax_category)
		if template:
			return template
		group = group_parents.get(group)
	return None


def _item_tax_rates(templates, company: str) -> dict:
	"""Map each Item Tax Template to its account-head rate map for this company."""
	templates = sorted({template for template in templates if template})
	if not templates:
		return {}
	rows = frappe.get_all(
		"Item Tax Template Detail",
		filters={"parent": ["in", templates], "parenttype": "Item Tax Template"},
		fields=["parent", "tax_type", "tax_rate", "not_applicable"],
		ignore_permissions=True,
	)
	accounts = sorted({row.tax_type for row in rows if row.tax_type})
	account_companies = {}
	if accounts:
		for account in frappe.get_all(
			"Account",
			filters={"name": ["in", accounts]},
			fields=["name", "company"],
			ignore_permissions=True,
		):
			account_companies[account.name] = account.company
	rates: dict[str, dict] = {template: {} for template in templates}
	for row in rows:
		if account_companies.get(row.tax_type) != company:
			continue
		rates[row.parent][row.tax_type] = "N/A" if cint(row.not_applicable) else flt(row.tax_rate)
	return rates


def _check_pos_profile_access(pos_profile: str) -> None:
	check_pos_profile_access(pos_profile)


def _items_payload(profile, item_groups, configured_groups) -> list[dict]:
	if configured_groups and not item_groups:
		return []
	filters = {
		"disabled": 0,
		"has_variants": 0,
		"is_sales_item": 1,
		"is_fixed_asset": 0,
	}
	if item_groups:
		filters["item_group"] = ["in", item_groups]

	items = frappe.get_all(
		"Item",
		filters=filters,
		fields=[
			"name",
			"item_name",
			"description",
			"item_group",
			"stock_uom",
			"is_stock_item",
			"has_batch_no",
			"has_serial_no",
			"max_discount",
		],
		order_by="name asc",
		ignore_permissions=True,
	)
	if not items:
		return []
	item_codes = [row.name for row in items]
	stock_uoms = {row.name: row.stock_uom for row in items}

	uoms_by_item: dict[str, list[dict]] = {}
	for row in frappe.get_all(
		"UOM Conversion Detail",
		filters={"parent": ["in", item_codes], "parenttype": "Item"},
		fields=["parent", "uom", "conversion_factor"],
		ignore_permissions=True,
	):
		uoms_by_item.setdefault(row.parent, []).append(
			{"uom": row.uom, "conversion_factor": flt(row.conversion_factor) or 1.0}
		)

	barcodes_by_item: dict[str, list[dict]] = {}
	for row in frappe.get_all(
		"Item Barcode",
		filters={"parent": ["in", item_codes], "parenttype": "Item"},
		fields=["parent", "barcode", "barcode_type", "uom"],
		ignore_permissions=True,
	):
		barcodes_by_item.setdefault(row.parent, []).append(
			{
				"barcode": row.barcode,
				"barcode_type": row.barcode_type,
				"uom": row.uom,
			}
		)

	defaults_by_item: dict[str, dict] = {}
	for row in frappe.get_all(
		"Item Default",
		filters={"parent": ["in", item_codes], "parenttype": "Item", "company": profile.company},
		fields=[
			"parent",
			"default_warehouse",
			"income_account",
			"expense_account",
			"selling_cost_center",
		],
		ignore_permissions=True,
	):
		defaults_by_item[row.parent] = row

	item_taxes: dict[str, list[dict]] = {}
	for row in frappe.get_all(
		"Item Tax",
		filters={"parent": ["in", item_codes], "parenttype": "Item"},
		fields=["parent", "item_tax_template", "tax_category", "valid_from"],
		ignore_permissions=True,
	):
		item_taxes.setdefault(row.parent, []).append(row)

	# Preload Item Group parents and tax rows once for every ancestor group used.
	group_parents: dict[str, str | None] = {}
	for row in frappe.get_all(
		"Item Group",
		fields=["name", "parent_item_group"],
		ignore_permissions=True,
	):
		group_parents[row.name] = row.parent_item_group or None
	group_names: set[str] = set()
	for row in items:
		group = row.item_group
		while group and group not in group_names:
			group_names.add(group)
			group = group_parents.get(group)
	group_taxes: dict[str, list[dict]] = {}
	if group_names:
		for row in frappe.get_all(
			"Item Tax",
			filters={
				"parent": ["in", sorted(group_names)],
				"parenttype": "Item Group",
			},
			fields=["parent", "item_tax_template", "tax_category", "valid_from"],
			ignore_permissions=True,
		):
			group_taxes.setdefault(row.parent, []).append(row)

	rates_by_item: dict[str, dict] = {}
	price_list = profile.get("selling_price_list")
	if price_list:
		prices = frappe.get_all(
			"Item Price",
			filters={
				"price_list": price_list,
				"item_code": ["in", item_codes],
				"selling": 1,
			},
			fields=_ITEM_PRICE_FIELDS,
			ignore_permissions=True,
		)
		prices.sort(key=lambda row: str(row.get("valid_from") or ""), reverse=True)
		today_date = getdate(today())
		for row in prices:
			if row.get("valid_from") and getdate(row.valid_from) > today_date:
				continue
			if row.get("valid_upto") and getdate(row.valid_upto) < today_date:
				continue
			bucket = rates_by_item.setdefault(row.item_code, {"rates": {}, "currency": None})
			uom = row.get("uom") or stock_uoms.get(row.item_code)
			if uom and uom not in bucket["rates"]:
				bucket["rates"][uom] = flt(row.price_list_rate)
			if not bucket["currency"] and row.get("currency"):
				bucket["currency"] = row.currency

	profile_currency = profile.get("currency") or frappe.db.get_value(
		"Company", profile.company, "default_currency"
	)
	company_defaults = (
		frappe.db.get_value(
			"Company",
			profile.company,
			["default_income_account", "default_expense_account", "cost_center"],
			as_dict=True,
		)
		or {}
	)
	profile_income = profile.get("income_account") or company_defaults.get("default_income_account")
	profile_expense = profile.get("expense_account") or company_defaults.get("default_expense_account")
	profile_cost_center = profile.get("cost_center") or company_defaults.get("cost_center")
	tax_category = profile.get("tax_category")

	payload = []
	for row in items:
		defaults = defaults_by_item.get(row.name) or {}
		bucket = rates_by_item.get(row.name) or {"rates": {}, "currency": None}
		rates = bucket["rates"]
		price_list_rate = rates.get(row.stock_uom)
		payload.append(
			{
				"item_code": row.name,
				"item_name": row.item_name or row.name,
				"description": row.description or row.item_name or row.name,
				"item_group": row.item_group,
				"stock_uom": row.stock_uom,
				"uoms": uoms_by_item.get(row.name, []),
				"barcodes": barcodes_by_item.get(row.name, []),
				"is_stock_item": cint(row.is_stock_item),
				"has_batch_no": cint(row.has_batch_no),
				"has_serial_no": cint(row.has_serial_no),
				"item_tax_template": _item_tax_template(
					row.name,
					row.item_group,
					item_taxes,
					group_taxes,
					group_parents,
					tax_category,
				),
				"income_account": defaults.get("income_account") or profile_income,
				"expense_account": defaults.get("expense_account") or profile_expense,
				"cost_center": defaults.get("selling_cost_center") or profile_cost_center,
				"max_discount": flt(row.max_discount),
				"price_list_rate_by_uom": rates,
				"price_list_rate": price_list_rate,
				"currency": bucket.get("currency") or profile_currency,
			}
		)
	return payload


def _stock_payload(profile, item_codes: list[str]) -> dict:
	warehouse = profile.get("warehouse")
	if not warehouse:
		return {}
	stock: dict[str, dict] = {warehouse: {}}
	if not item_codes:
		return stock
	code_set = set(item_codes)
	rows = frappe.get_all(
		"Bin",
		filters={"warehouse": warehouse, "item_code": ["in", sorted(code_set)]},
		fields=["item_code", "actual_qty"],
		ignore_permissions=True,
	)
	for row in rows:
		stock[warehouse][row.item_code] = flt(row.actual_qty)
	return stock


_CUSTOMER_FIELDS = [
	"name",
	"customer_name",
	"customer_group",
	"territory",
	"default_currency",
	"default_price_list",
	"default_warehouse",
]


def _customers_payload() -> list[dict]:
	meta = frappe.get_meta("Customer")
	fields = [field for field in _CUSTOMER_FIELDS if field == "name" or (meta and meta.has_field(field))]
	rows = frappe.get_all(
		"Customer",
		fields=fields,
		order_by="name asc",
		limit=CUSTOMER_LIMIT,
		ignore_permissions=True,
	)
	payload = []
	for row in rows:
		entry = {field: row.get(field) for field in _CUSTOMER_FIELDS}
		payload.append(entry)
	payload.sort(key=lambda row: row.get("name") or "")
	return payload


def _company_address(company: str) -> str | None:
	name = None
	try:
		from erpnext.setup.doctype.company.company import get_default_company_address

		name = get_default_company_address(company)
	except Exception:
		name = None
	if not name:
		rows = frappe.db.sql(
			"""select addr.name
			   from `tabAddress` addr
			   inner join `tabDynamic Link` dl on dl.parent = addr.name
			   where dl.link_doctype = 'Company' and dl.link_name = %s
			     and ifnull(addr.disabled, 0) = 0
			   order by addr.is_primary_address desc, addr.creation asc
			   limit 1""",
			(company,),
		)
		name = rows[0][0] if rows else None
	if not name:
		return None
	try:
		from frappe.contacts.doctype.address.address import get_address_display

		address = frappe.get_cached_doc("Address", name)
		return get_address_display(address.as_dict())
	except Exception:
		return name


def _company_payload(profile) -> dict:
	company = frappe.db.get_value(
		"Company",
		profile.company,
		["name", "company_name", "phone_no", "email", "company_logo", "company_description"],
		as_dict=True,
	) or {"name": profile.company}
	return {
		"name": company.get("name") or profile.company,
		"company_name": company.get("company_name") or company.get("name") or profile.company,
		"address": _company_address(profile.company),
		"phone": company.get("phone_no") or None,
		"email": company.get("email") or None,
		"logo": company.get("company_logo") or None,
		"footer": company.get("company_description") or None,
	}


@frappe.whitelist()
def get_till_copy(pos_profile: str) -> dict:
	"""Return the complete till copy for a POS Profile."""
	_require_staff_user()
	if not isinstance(pos_profile, str) or not pos_profile.strip():
		frappe.throw(_("POS Profile is required."))
	pos_profile = pos_profile.strip()
	if not frappe.db.exists("POS Profile", pos_profile):
		frappe.throw(_("POS Profile not found: {0}").format(pos_profile))
	_check_pos_profile_access(pos_profile)

	profile = frappe.get_cached_doc("POS Profile", pos_profile)
	configured_groups = [row.item_group for row in profile.get("item_groups") or [] if row.get("item_group")]
	item_groups = get_item_groups(profile.name)
	template = _build_template(profile)
	items = _items_payload(profile, item_groups, configured_groups)
	item_codes = [row["item_code"] for row in items]
	item_tax_rates = _item_tax_rates([row.get("item_tax_template") for row in items], profile.company)
	taxes = template.get("taxes") or []

	return {
		"schema": SCHEMA,
		"captured_at": _captured_at_iso(),
		"stamp": till_copy_stamp(),
		"pos_profile": profile.name,
		"profile": _profile_payload(profile, template, item_groups),
		"template": template,
		"items": items,
		"item_tax_rates": item_tax_rates,
		"taxes": taxes,
		"customers": _customers_payload(),
		"stock": _stock_payload(profile, item_codes),
		"company": _company_payload(profile),
	}
