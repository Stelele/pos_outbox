"""Shared fixture helper for outbox ingest tests (no tests of its own)."""

import uuid

import frappe
from frappe.utils import now_datetime

from pos_outbox.api.device import register_device
from pos_outbox.ingest.canonical import payload_hash
from pos_outbox.tests.fixtures import OutboxFixtureBed


class IngestFixtureBed(OutboxFixtureBed):
	"""An open session and a registered device on top of the shared fixture bed."""

	def setUp(self):
		super().setUp()
		self.opening = self.open_pos()
		self.device_name = str(uuid.uuid4())
		self.registration = register_device(self.device_name, self.profile.name, "pos_outbox-ingest-test")
		self.device = frappe.get_doc("POS Till Device", self.device_name)
		self._pricing_rules = []

	def _cleanup_this_test(self):
		super()._cleanup_this_test()
		device = getattr(self, "device_name", None)
		for name in getattr(self, "_pricing_rules", []):
			try:
				if frappe.db.exists("Pricing Rule", name):
					frappe.delete_doc("Pricing Rule", name, ignore_permissions=True, force=True)
			except Exception:
				frappe.db.rollback()
		frappe.db.sql("delete from `tabItem Price` where item_code=%s", (self.item_code,))
		if device:
			if frappe.db.table_exists("POS Sync Warning"):
				frappe.db.sql("delete from `tabPOS Sync Warning` where device=%s", (device,))
			for table in ("POS Outbox Entry", "POS Device Session"):
				frappe.db.sql(f"delete from `tab{table}` where device=%s", (device,))
			frappe.db.sql("delete from `tabPOS Till Device` where name=%s", (device,))
		frappe.db.commit()

	def make_entry(
		self,
		*,
		seq=1,
		uuid_value=None,
		user=None,
		opening_entry=None,
		pos_profile=None,
		payload=None,
		mode="online",
		sale_time=None,
		till_receipt_no=None,
		schema_version=1,
		**overrides,
	):
		payload = payload if payload is not None else self.snapshot()
		entry_uuid = uuid_value or str(uuid.uuid4())
		seq = int(seq)
		entry = {
			"uuid": entry_uuid,
			"device": self.device_name,
			"seq": seq,
			"till_receipt_no": till_receipt_no or f"{self.registration['code']}-{seq:06d}",
			"user": user or self.cashier,
			"opening_entry": opening_entry or self.opening,
			"pos_profile": pos_profile or self.profile.name,
			"schema_version": schema_version,
			"payload_hash": payload_hash(payload),
			"payload": payload,
			"mode": mode,
			"sale_time": sale_time or now_datetime().strftime("%Y-%m-%d %H:%M:%S.%f"),
			"kind": "sale",
		}
		entry.update(overrides)
		return entry

	def make_item_price(self, rate=100):
		company = self.profile.company
		return frappe.get_doc(
			{
				"doctype": "Item Price",
				"item_code": self.item_code,
				"price_list": self.profile.selling_price_list or "Standard Selling",
				"price_list_rate": rate,
				"currency": frappe.db.get_value("Company", company, "default_currency"),
				"uom": frappe.db.get_value("Item", self.item_code, "stock_uom") or "Nos",
			}
		).insert(ignore_permissions=True)

	def make_pricing_rule(self, discount_percentage=10, item_code=None):
		company = self.profile.company
		rule = frappe.get_doc(
			{
				"doctype": "Pricing Rule",
				"title": f"OBOX Pricing {uuid.uuid4().hex[:8]}",
				"apply_on": "Item Code",
				"items": [{"item_code": item_code or self.item_code}],
				"selling": 1,
				"company": company,
				"currency": frappe.db.get_value("Company", company, "default_currency"),
				"price_or_product_discount": "Price",
				"rate_or_discount": "Discount Percentage",
				"discount_percentage": discount_percentage,
				"priority": 1,
			}
		).insert(ignore_permissions=True)
		self._pricing_rules.append(rule.name)
		return rule
