"""Dashboard-facing reads for POS sync warnings and till status."""

import frappe
from frappe.utils import cint, flt, get_datetime

from pos_outbox import gate

MANAGER_ROLES = ("Accounts Manager", "System Manager")
WARNING_STATUSES = ("open", "checked", "released", "posted", "noted")

_WARNING_FROM = """from `tabPOS Sync Warning` w
	left join `tabPOS Profile` p on p.name = w.pos_profile
	left join `tabPOS Till Device` d on d.name = w.device"""


def _require_manager():
	frappe.only_for(MANAGER_ROLES)


def _date_bound(value, *, end: bool = False):
	text = str(value).strip()
	parsed = get_datetime(value)
	if len(text) <= 10:
		if end:
			parsed = parsed.replace(hour=23, minute=59, second=59, microsecond=999999)
		else:
			parsed = parsed.replace(hour=0, minute=0, second=0, microsecond=0)
	return parsed


def _scope_conditions(company, from_date=None, to_date=None, warning_type=None):
	conditions = ["coalesce(p.company, d.company) = %s"]
	values = [company]
	if warning_type:
		conditions.append("w.warning_type = %s")
		values.append(warning_type)
	if from_date:
		conditions.append("w.creation >= %s")
		values.append(_date_bound(from_date, end=False))
	if to_date:
		conditions.append("w.creation <= %s")
		values.append(_date_bound(to_date, end=True))
	return conditions, values


def _parse_payload(raw):
	if isinstance(raw, str):
		try:
			return frappe.parse_json(raw)
		except Exception:
			return {}
	return raw if isinstance(raw, dict) else {}


def _summarise_entry(row: dict) -> dict:
	payload = _parse_payload(row.get("payload"))
	items = []
	subtotal = 0.0
	item_discount = 0.0
	for item in payload.get("items") or []:
		qty = flt(item.get("qty"))
		rate = flt(item.get("rate"))
		amount = flt(item.get("amount")) or qty * rate
		subtotal += amount
		item_discount += flt(item.get("discount_amount"))
		items.append(
			{
				"item_code": item.get("item_code"),
				"qty": qty,
				"rate": rate,
				"uom": item.get("uom"),
				"warehouse": item.get("warehouse"),
				"amount": amount,
				"discount_percentage": flt(item.get("discount_percentage")),
				"discount_amount": flt(item.get("discount_amount")),
			}
		)

	payments = []
	paid = 0.0
	for payment in payload.get("payments") or []:
		amount = flt(payment.get("amount"))
		paid += amount
		payments.append({"mode_of_payment": payment.get("mode_of_payment"), "amount": amount})

	invoice_discount = flt(payload.get("discount_amount"))
	percentage = flt(payload.get("additional_discount_percentage"))
	if not invoice_discount and percentage:
		invoice_discount = subtotal * percentage / 100.0
	discount = item_discount + invoice_discount
	total = subtotal - discount

	return {
		"uuid": row.get("name"),
		"seq": cint(row.get("seq")),
		"status": row.get("status"),
		"mode": row.get("mode"),
		"till_receipt_no": row.get("till_receipt_no"),
		"sale_time": row.get("sale_time"),
		"user": row.get("user"),
		"opening_entry": row.get("opening_entry"),
		"pos_profile": row.get("pos_profile"),
		"items": items,
		"payments": payments,
		"totals": {
			"subtotal": subtotal,
			"discount": discount,
			"total": total,
			"paid": paid,
			"difference": total - paid,
		},
	}


@frappe.whitelist()
def get_sync_warnings(
	company: str,
	status: str | None = None,
	from_date: str | None = None,
	to_date: str | None = None,
	warning_type: str | None = None,
) -> dict:
	"""List company warnings with per-status counts for the dashboard badge."""
	_require_manager()
	conditions, values = _scope_conditions(
		company, from_date=from_date, to_date=to_date, warning_type=warning_type
	)

	list_conditions = list(conditions)
	list_values = list(values)
	if status:
		list_conditions.append("w.status = %s")
		list_values.append(status)

	# Only fixed SQL fragments are interpolated; every value is a bound parameter.
	# nosemgrep: frappe-semgrep-rules.rules.security.frappe-sql-format-injection
	rows = frappe.db.sql(
		f"""select w.name, w.warning_type, w.severity, w.pos_profile,
		           w.device, d.code as device_code, w.cashier, w.amount,
		           w.till_receipt_no, w.pos_invoice, w.outbox_entry, w.status,
		           w.message, w.what_to_do, w.creation, w.resolved_by,
		           w.resolved_at, w.note
		    {_WARNING_FROM}
		    where {" and ".join(list_conditions)}
		    order by field(w.status, 'open', 'checked', 'released', 'posted', 'noted'),
		             field(w.severity, 'money_at_risk', 'information'),
		             w.creation desc""",
		tuple(list_values),
		as_dict=True,
	)
	for row in rows:
		row["amount"] = flt(row.get("amount"))

	counts = {name: 0 for name in WARNING_STATUSES}
	# Only fixed SQL fragments are interpolated; every value is a bound parameter.
	# nosemgrep: frappe-semgrep-rules.rules.security.frappe-sql-format-injection
	grouped = frappe.db.sql(
		f"""select w.status, count(*) as total
		    {_WARNING_FROM}
		    where {" and ".join(conditions)}
		    group by w.status""",
		tuple(values),
		as_dict=True,
	)
	for row in grouped:
		if row.get("status"):
			counts[row.get("status")] = cint(row.get("total"))

	return {"warnings": [dict(row) for row in rows], "counts": counts}


@frappe.whitelist()
def get_sync_warning_detail(name: str) -> dict:
	"""Return one warning with its details and stored sale summary when present."""
	_require_manager()
	if not frappe.db.exists("POS Sync Warning", name):
		frappe.throw(f"POS Sync Warning not found: {name}")
	doc = frappe.get_doc("POS Sync Warning", name)
	detail = doc.as_dict()
	details = detail.get("details")
	if isinstance(details, str):
		try:
			detail["details"] = frappe.parse_json(details) if details else {}
		except Exception:
			detail["details"] = {}
	elif details is None:
		detail["details"] = {}

	detail["held_entry"] = None
	entry_uuid = doc.get("outbox_entry")
	if entry_uuid:
		rows = frappe.db.sql(
			"select * from `tabPOS Outbox Entry` where name=%s",
			(entry_uuid,),
			as_dict=True,
		)
		if rows:
			detail["held_entry"] = _summarise_entry(rows[0])
	return detail


@frappe.whitelist()
def get_till_sync_status(company: str) -> list:
	"""Return per-till sync freshness, waiting totals and blocking openings."""
	_require_manager()
	devices = frappe.get_all(
		"POS Till Device",
		filters={"company": company},
		fields=["name", "code", "pos_profile", "last_seen", "status"],
		order_by="code asc, name asc",
	)
	openings = [
		opening
		for opening in frappe.get_all(
			"POS Opening Entry",
			filters={"status": "Open", "docstatus": 1},
			fields=["name", "pos_profile", "outbox_closing_requested_at"],
		)
		if opening.outbox_closing_requested_at
	]

	closing_cache = {}
	result = []
	for device in devices:
		session = (
			frappe.db.get_value(
				"POS Device Session",
				{"device": device.name},
				[
					"opening_entry",
					"last_seen",
					"waiting_count",
					"waiting_amount",
					"oldest_waiting",
				],
				as_dict=True,
				order_by="last_seen desc, name desc",
			)
			or frappe._dict()
		)

		blocked = []
		for opening in openings:
			if opening.pos_profile != device.pos_profile:
				continue
			if opening.name not in closing_cache:
				closing_cache[opening.name] = gate.check_closing(opening.name)
			for item in closing_cache[opening.name].get("blocking") or []:
				if item.get("device") == device.name:
					blocked.append({"opening_entry": opening.name, "reason": item.get("reason")})

		result.append(
			{
				"device": device.name,
				"code": device.code,
				"profile": device.pos_profile,
				"status": device.status,
				"last_seen": session.get("last_seen") or device.last_seen,
				"waiting_count": cint(session.get("waiting_count")),
				"waiting_amount": flt(session.get("waiting_amount")),
				"oldest_waiting": session.get("oldest_waiting"),
				"blocked_openings": blocked,
			}
		)
	return result
