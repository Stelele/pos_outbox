import random
import uuid
from datetime import UTC, datetime, timedelta, timezone
from unittest.mock import patch

import frappe
from frappe.utils import add_days, flt, get_datetime, today

from pos_outbox import __version__
from pos_outbox import settings as outbox_settings
from pos_outbox.api.boot import get_till_config
from pos_outbox.api.till_copy import _pick_item_tax, get_till_copy, till_copy_stamp
from pos_outbox.tests.fixtures import COMPANY, WAREHOUSE, OutboxFixtureBed


class TestTillCopy(OutboxFixtureBed):
	def _unique(self, prefix):
		return f"{prefix} {random.randint(100000, 999999)}"

	def _create_item_group(self, parent="All Item Groups"):
		name = self._unique("OBOX Group")
		doc = frappe.get_doc(
			{
				"doctype": "Item Group",
				"item_group_name": name,
				"parent_item_group": parent,
				"is_group": 0,
			}
		).insert(ignore_permissions=True)
		self.addCleanup(
			frappe.delete_doc,
			"Item Group",
			doc.name,
			ignore_permissions=True,
			force=True,
		)
		return doc.name

	def _ensure_uom(self, name="OBOX Box"):
		if not frappe.db.exists("UOM", name):
			frappe.get_doc({"doctype": "UOM", "uom_name": name}).insert(ignore_permissions=True)
			self.addCleanup(frappe.delete_doc, "UOM", name, ignore_permissions=True, force=True)
		return name

	def _create_item(self, item_group, uoms=None, taxes=None):
		item_code = self._unique("OBOX-TC-Item")
		frappe.get_doc(
			{
				"doctype": "Item",
				"item_code": item_code,
				"item_name": item_code,
				"item_group": item_group,
				"stock_uom": "Nos",
				"is_stock_item": 1,
				"is_sales_item": 1,
				"uoms": uoms or [],
				"taxes": taxes or [],
			}
		).insert(ignore_permissions=True)
		self.addCleanup(
			frappe.delete_doc,
			"Item",
			item_code,
			ignore_permissions=True,
			force=True,
		)
		return item_code

	def _create_item_price(self, item_code, rate=75, uom="Nos"):
		doc = frappe.get_doc(
			{
				"doctype": "Item Price",
				"item_code": item_code,
				"price_list": "Standard Selling",
				"uom": uom,
				"price_list_rate": rate,
				"selling": 1,
				"currency": "USD",
			}
		).insert(ignore_permissions=True)
		self.addCleanup(
			frappe.delete_doc,
			"Item Price",
			doc.name,
			ignore_permissions=True,
			force=True,
		)

	def _create_item_tax_template(self, rate=5):
		account = frappe.db.get_value(
			"Account",
			{"company": COMPANY, "is_group": 0, "account_type": "Tax", "disabled": 0},
			"name",
		) or frappe.db.get_value(
			"Account",
			{"company": COMPANY, "is_group": 0, "root_type": "Expense", "disabled": 0},
			"name",
			order_by="creation",
		)
		doc = frappe.get_doc(
			{
				"doctype": "Item Tax Template",
				"title": self._unique("OBOX Item Tax Template"),
				"company": COMPANY,
				"taxes": [{"tax_type": account, "tax_rate": rate}],
			}
		).insert(ignore_permissions=True)
		self.addCleanup(
			frappe.delete_doc,
			"Item Tax Template",
			doc.name,
			ignore_permissions=True,
			force=True,
		)
		return doc.name, account

	def _create_tax_template(self):
		account = frappe.db.get_value(
			"Account",
			{"company": COMPANY, "is_group": 0, "root_type": "Liability", "disabled": 0},
			"name",
			order_by="creation",
		)
		cost_center = frappe.db.get_value(
			"Cost Center", {"company": COMPANY, "is_group": 0}, "name", order_by="creation"
		)
		title = self._unique("OBOX Tax Template")
		doc = frappe.get_doc(
			{
				"doctype": "Sales Taxes and Charges Template",
				"title": title,
				"company": COMPANY,
				"taxes": [
					{
						"charge_type": "On Net Total",
						"account_head": account,
						"cost_center": cost_center,
						"description": "OBOX Tax",
						"rate": 5,
					}
				],
			}
		).insert(ignore_permissions=True)
		self.addCleanup(
			frappe.delete_doc,
			"Sales Taxes and Charges Template",
			doc.name,
			ignore_permissions=True,
			force=True,
		)
		return doc.name

	def test_get_till_copy_shape_and_stamp(self):
		copy = get_till_copy(self.profile.name)

		self.assertEqual(copy["schema"], 1)
		captured = copy["captured_at"]
		self.assertIsInstance(captured, str)
		self.assertTrue(captured.endswith("Z"), captured)
		parsed = datetime.fromisoformat(captured.replace("Z", "+00:00"))
		self.assertEqual(parsed.utcoffset(), timedelta(0))
		self.assertIsInstance(get_datetime(captured), object)
		self.assertLess(abs((datetime.now(UTC) - parsed).total_seconds()), 120)

		stamp = copy["stamp"]
		self.assertEqual(stamp, till_copy_stamp())
		self.assertEqual(stamp["app_build"], __version__)
		self.assertIn("point-of-sale.bundle", stamp["pos_asset_hash"])
		self.assertIn("pos_outbox.bundle", stamp["outbox_asset_hash"])

		self.assertEqual(copy["pos_profile"], self.profile.name)
		profile = copy["profile"]
		for key in (
			"company",
			"currency",
			"selling_price_list",
			"price_list_currency",
			"plc_conversion_rate",
			"warehouse",
			"write_off_account",
			"write_off_cost_center",
			"allow_rate_change",
			"allow_discount_change",
			"offline_device_slots",
			"offline_time_limit_hours",
			"taxes_and_charges",
			"tax_category",
			"apply_discount_on",
			"payment_modes",
			"item_groups",
			"default_customer",
		):
			self.assertIn(key, profile)
		self.assertEqual(profile["company"], COMPANY)
		self.assertEqual(profile["selling_price_list"], "Standard Selling")
		self.assertEqual(profile["warehouse"], WAREHOUSE)
		self.assertEqual(profile["write_off_account"], self.profile.write_off_account)
		self.assertEqual(profile["offline_device_slots"], 1)
		self.assertEqual(
			profile["offline_time_limit_hours"],
			float(outbox_settings.offline_time_limit_hours(self.profile.name)),
		)
		self.assertEqual(
			profile["payment_modes"],
			[{"mode_of_payment": "Cash", "type": "Cash", "account": "Cash - _TC"}],
		)

		template = copy["template"]
		for key in (
			"company",
			"currency",
			"conversion_rate",
			"selling_price_list",
			"price_list_currency",
			"plc_conversion_rate",
			"taxes_and_charges",
			"taxes",
			"apply_discount_on",
			"update_stock",
			"set_warehouse",
			"response",
		):
			self.assertIn(key, template)
		self.assertEqual(template["company"], COMPANY)
		self.assertEqual(template["pos_profile"], self.profile.name)
		self.assertEqual(template["debit_to"], "Debtors - _TC")
		self.assertEqual(template["party_account_currency"], self.profile.currency)
		self.assertEqual(template["cost_center"], self.profile.get("cost_center"))
		self.assertEqual(template["account_for_change_amount"], "Cash - _TC")
		self.assertEqual(template["selling_price_list"], "Standard Selling")
		response = template["response"]
		for key in (
			"print_format",
			"utm_source",
			"utm_campaign",
			"utm_medium",
			"allow_print_before_pay",
			"set_default_payment",
		):
			self.assertIn(key, response)
		self.assertTrue(response["print_format"])

		self.assertIsInstance(copy["taxes"], list)
		self.assertEqual(copy["taxes"], template["taxes"])
		self.assertIsInstance(template["payments"], list)
		self.assertEqual(
			[(row["mode_of_payment"], row["account"], row["type"]) for row in template["payments"]],
			[("Cash", "Cash - _TC", "Cash")],
		)

		company = copy["company"]
		for key in ("name", "company_name", "address", "phone", "email", "logo", "footer"):
			self.assertIn(key, company)
		self.assertEqual(company["name"], COMPANY)
		self.assertEqual(company["company_name"], "_Test Company")

		item_codes = {row["item_code"] for row in copy["items"]}
		self.assertIn(self.item_code, item_codes)
		item = next(row for row in copy["items"] if row["item_code"] == self.item_code)
		for key in (
			"item_code",
			"item_name",
			"description",
			"item_group",
			"stock_uom",
			"uoms",
			"barcodes",
			"is_stock_item",
			"has_batch_no",
			"has_serial_no",
			"item_tax_template",
			"income_account",
			"expense_account",
			"cost_center",
			"max_discount",
			"price_list_rate_by_uom",
			"currency",
		):
			self.assertIn(key, item)
		company_defaults = (
			frappe.db.get_value(
				"Company",
				COMPANY,
				["default_income_account", "default_expense_account", "cost_center"],
				as_dict=True,
			)
			or {}
		)
		self.assertTrue(item["income_account"])
		self.assertTrue(item["expense_account"])
		self.assertTrue(item["cost_center"])
		self.assertEqual(
			item["income_account"],
			self.profile.get("income_account") or company_defaults.get("default_income_account"),
		)
		self.assertEqual(
			item["expense_account"],
			self.profile.get("expense_account") or company_defaults.get("default_expense_account"),
		)
		self.assertEqual(
			item["cost_center"],
			self.profile.get("cost_center") or company_defaults.get("cost_center"),
		)

		customers = copy["customers"]
		customer_names = [row["name"] for row in customers]
		self.assertEqual(customer_names, sorted(customer_names))
		self.assertIn(self.customer, customer_names)
		fixture_customer = next(row for row in customers if row["name"] == self.customer)
		for key in (
			"name",
			"customer_name",
			"customer_group",
			"territory",
			"default_currency",
			"default_price_list",
			"default_warehouse",
		):
			self.assertIn(key, fixture_customer)

		self.assertIn(WAREHOUSE, copy["stock"])
		self.assertIsInstance(copy["stock"][WAREHOUSE], dict)

	def test_till_copy_items_filtered_by_profile_item_groups_and_priced(self):
		group_a = self._create_item_group()
		group_b = self._create_item_group()
		item_a = self._create_item(group_a)
		item_b = self._create_item(group_b)
		self._create_item_price(item_a, rate=75)

		self.profile.append("item_groups", {"item_group": group_a})
		self.profile.save(ignore_permissions=True)

		copy = get_till_copy(self.profile.name)
		item_codes = {row["item_code"] for row in copy["items"]}

		self.assertIn(item_a, item_codes)
		self.assertNotIn(item_b, item_codes)
		self.assertNotIn(self.item_code, item_codes)
		self.assertIn(group_a, copy["profile"]["item_groups"])

		item = next(row for row in copy["items"] if row["item_code"] == item_a)
		self.assertEqual(item["item_name"], item_a)
		self.assertEqual(item["item_group"], group_a)
		self.assertEqual(item["stock_uom"], "Nos")
		self.assertIsInstance(item["uoms"], list)
		self.assertIsInstance(item["barcodes"], list)
		self.assertEqual(item["price_list_rate_by_uom"], {"Nos": 75.0})
		self.assertEqual(flt(item["price_list_rate"]), 75.0)
		self.assertEqual(item["currency"], "USD")

	def test_till_copy_taxes_template_and_customers(self):
		template_name = self._create_tax_template()
		self.profile.taxes_and_charges = template_name
		self.profile.save(ignore_permissions=True)

		copy = get_till_copy(self.profile.name)

		self.assertEqual(copy["profile"]["taxes_and_charges"], template_name)
		self.assertEqual(copy["template"]["taxes_and_charges"], template_name)
		self.assertEqual(len(copy["taxes"]), 1)
		row = copy["taxes"][0]
		self.assertEqual(row["charge_type"], "On Net Total")
		self.assertEqual(row["description"], "OBOX Tax")
		self.assertEqual(flt(row["rate"]), 5.0)
		self.assertEqual(row["account_head"], self.profile.taxes_and_charges and row["account_head"])
		self.assertTrue(row["account_head"])
		self.assertEqual(copy["template"]["taxes"], copy["taxes"])
		# JSON-safe: the whole response must serialise cleanly.
		frappe.as_json(copy)

	def test_till_copy_includes_item_tax_template_rate_map(self):
		template, account = self._create_item_tax_template(rate=5)
		group = self._create_item_group()
		item = self._create_item(group, taxes=[{"item_tax_template": template}])
		self.profile.append("item_groups", {"item_group": group})
		self.profile.save(ignore_permissions=True)

		copy = get_till_copy(self.profile.name)
		row = next(entry for entry in copy["items"] if entry["item_code"] == item)

		self.assertEqual(row["item_tax_template"], template)
		self.assertEqual(copy["item_tax_rates"][template], {account: 5.0})
		frappe.as_json(copy)

	def test_till_copy_stock_snapshot(self):
		self.stock_in(self.item_code, 7)

		copy = get_till_copy(self.profile.name)

		self.assertEqual(copy["stock"][WAREHOUSE][self.item_code], 7.0)

	def test_till_copy_rejects_non_string_pos_profile(self):
		# Frappe's whitelist layer rejects non-string JSON args before the handler.
		for bad in (None, 123, [self.profile.name], {"name": self.profile.name}):
			with self.assertRaises(frappe.FrappeTypeError):
				get_till_copy(bad)
		for blank in ("", "   "):
			with self.assertRaises(frappe.ValidationError):
				get_till_copy(blank)

	def test_till_copy_price_list_rate_requires_stock_uom_price(self):
		group = self._create_item_group()
		box_uom = self._ensure_uom("OBOX Box")
		item = self._create_item(group, uoms=[{"uom": box_uom, "conversion_factor": 12}])
		self._create_item_price(item, rate=900, uom=box_uom)
		self.profile.append("item_groups", {"item_group": group})
		self.profile.save(ignore_permissions=True)

		copy = get_till_copy(self.profile.name)
		row = next(entry for entry in copy["items"] if entry["item_code"] == item)

		self.assertEqual(row["price_list_rate_by_uom"], {box_uom: 900.0})
		self.assertIsNone(row["price_list_rate"])

	def test_pick_item_tax_skips_future_rows(self):
		tomorrow = add_days(today(), 1)
		yesterday = add_days(today(), -1)
		self.assertIsNone(_pick_item_tax([{"item_tax_template": "Future", "valid_from": tomorrow}], None))
		self.assertEqual(
			_pick_item_tax(
				[
					{"item_tax_template": "Old", "valid_from": yesterday},
					{"item_tax_template": "Future", "valid_from": tomorrow},
				],
				None,
			),
			"Old",
		)

	def test_till_copy_template_falls_back_and_logs_validation_error(self):
		doc_cls = type(frappe.new_doc("POS Invoice"))
		with patch.object(doc_cls, "set_missing_values", side_effect=frappe.ValidationError("boom")):
			with patch.object(frappe, "log_error") as log_error:
				copy = get_till_copy(self.profile.name)

		self.assertEqual(copy["template"]["company"], COMPANY)
		self.assertEqual(copy["template"]["selling_price_list"], "Standard Selling")
		self.assertTrue(log_error.called)
		self.assertEqual(log_error.call_args.kwargs["title"], "POS Outbox till copy template fallback")

	def test_till_copy_template_unexpected_error_propagates(self):
		doc_cls = type(frappe.new_doc("POS Invoice"))
		with patch.object(doc_cls, "set_missing_values", side_effect=RuntimeError("boom")):
			with self.assertRaises(RuntimeError):
				get_till_copy(self.profile.name)

	def test_boot_config_includes_stamp_and_limit(self):
		config = get_till_config()

		self.assertIn("outbox_mode", config)
		self.assertEqual(config["build"], __version__)
		self.assertIn("min_build", config)
		self.assertEqual(config["till_copy_stamp"], till_copy_stamp())
		self.assertEqual(
			config["till_copy_stamp"],
			{
				"app_build": __version__,
				"pos_asset_hash": till_copy_stamp()["pos_asset_hash"],
				"outbox_asset_hash": till_copy_stamp()["outbox_asset_hash"],
			},
		)
		self.assertEqual(
			config["offline_time_limit_hours"],
			float(outbox_settings.offline_time_limit_hours()),
		)

	def test_till_copy_requires_profile_access(self):
		# sanity: Administrator has access
		self.assertEqual(get_till_copy(self.profile.name)["pos_profile"], self.profile.name)

		previous_user = frappe.session.user
		try:
			frappe.session.user = "Guest"
			with self.assertRaises(frappe.PermissionError):
				get_till_copy(self.profile.name)

			website_user = frappe.get_doc(
				{
					"doctype": "User",
					"email": f"pos_outbox_website_{uuid.uuid4().hex[:10]}@example.com",
					"first_name": "Website User",
				}
			).insert(ignore_permissions=True)
			self.addCleanup(
				frappe.delete_doc,
				"User",
				website_user.name,
				ignore_permissions=True,
				force=True,
			)
			self.assertEqual(website_user.user_type, "Website User")
			frappe.session.user = website_user.name
			with self.assertRaises(frappe.PermissionError):
				get_till_copy(self.profile.name)

			staff_user = frappe.get_doc(
				{
					"doctype": "User",
					"email": f"pos_outbox_norole_{uuid.uuid4().hex[:10]}@example.com",
					"first_name": "No Role Staff",
					"user_type": "System User",
					"enabled": 1,
				}
			).insert(ignore_permissions=True)
			self.addCleanup(
				frappe.delete_doc,
				"User",
				staff_user.name,
				ignore_permissions=True,
				force=True,
			)
			frappe.session.user = staff_user.name
			with self.assertRaises(frappe.PermissionError):
				get_till_copy(self.profile.name)
		finally:
			frappe.session.user = previous_user
