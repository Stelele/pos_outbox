import frappe
from frappe.tests import IntegrationTestCase
from frappe.utils import cint

from pos_outbox import settings as outbox_settings
from pos_outbox.settings import clear_outbox_fields_on_amend
from pos_outbox.setup.custom_fields import ensure_custom_fields

EXPECTED_FIELDS = {
	"POS Settings": ("outbox_mode", "offline_time_limit_hours", "alert_emails"),
	"POS Profile": ("offline_time_limit_hours", "offline_device_slots"),
	"POS Invoice": (
		"pos_outbox_id",
		"till_receipt_no",
		"offline_sale",
		"till_sale_time",
		"late_sale",
	),
}


class TestSettings(IntegrationTestCase):
	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		ensure_custom_fields()

	def setUp(self):
		super().setUp()
		self._previous_settings = {
			"invoice_type": frappe.db.get_single_value("POS Settings", "invoice_type"),
			"outbox_mode": frappe.db.get_single_value("POS Settings", "outbox_mode"),
			"offline_time_limit_hours": frappe.db.get_single_value(
				"POS Settings", "offline_time_limit_hours"
			),
			"allow_negative_stock": frappe.db.get_single_value("Stock Settings", "allow_negative_stock"),
		}

	def tearDown(self):
		frappe.db.set_single_value(
			"POS Settings", "invoice_type", self._previous_settings["invoice_type"] or "Sales Invoice"
		)
		frappe.db.set_single_value(
			"POS Settings", "outbox_mode", self._previous_settings["outbox_mode"] or "Off"
		)
		frappe.db.set_single_value(
			"POS Settings",
			"offline_time_limit_hours",
			self._previous_settings["offline_time_limit_hours"],
		)
		frappe.db.set_single_value(
			"Stock Settings",
			"allow_negative_stock",
			cint(self._previous_settings["allow_negative_stock"]),
		)
		super().tearDown()

	def test_custom_fields_exist(self):
		ensure_custom_fields()

		invoice_meta = frappe.get_meta("POS Invoice")
		till_receipt_no = invoice_meta.get_field("till_receipt_no")
		self.assertEqual(till_receipt_no.no_copy, 1)
		self.assertEqual(till_receipt_no.search_index, 1)
		self.assertEqual(till_receipt_no.in_standard_filter, 1)
		self.assertEqual(invoice_meta.get_field("pos_outbox_id").no_copy, 1)
		for fieldname in (
			"pos_outbox_id",
			"till_receipt_no",
			"offline_sale",
			"till_sale_time",
			"late_sale",
		):
			field = invoice_meta.get_field(fieldname)
			self.assertIsNotNone(field, msg=f"POS Invoice missing custom field {fieldname}")
			self.assertEqual(field.no_copy, 1)
			self.assertEqual(field.read_only, 1)

		self.assertEqual(
			frappe.get_meta("POS Settings").get_field("outbox_mode").options,
			"Off\nSafe\nSafe + offline selling",
		)
		self.assertEqual(frappe.get_meta("POS Settings").get_field("outbox_mode").default, "Off")
		self.assertIsNotNone(frappe.get_meta("POS Settings").get_field("offline_time_limit_hours"))
		self.assertIsNotNone(frappe.get_meta("POS Settings").get_field("alert_emails"))
		self.assertIsNotNone(frappe.get_meta("POS Profile").get_field("offline_time_limit_hours"))
		self.assertEqual(frappe.get_meta("POS Profile").get_field("offline_device_slots").default, "1")

	def test_ensure_is_idempotent(self):
		ensure_custom_fields()
		ensure_custom_fields()

		for doctype, fieldnames in EXPECTED_FIELDS.items():
			for fieldname in fieldnames:
				count = frappe.db.count("Custom Field", {"dt": doctype, "fieldname": fieldname})
				self.assertEqual(
					count,
					1,
					msg=f"expected one Custom Field for {doctype}.{fieldname}, found {count}",
				)

	def test_safe_requires_pos_invoice(self):
		frappe.db.set_single_value("POS Settings", "invoice_type", "Sales Invoice")
		frappe.db.set_single_value("Stock Settings", "allow_negative_stock", 1)

		doc = frappe.get_single("POS Settings")
		doc.invoice_type = "Sales Invoice"
		doc.outbox_mode = "Safe"
		with self.assertRaises(frappe.ValidationError) as raised:
			doc.save(ignore_permissions=True)
		self.assertIn("POS Invoice", str(raised.exception))

	def test_safe_requires_negative_stock(self):
		frappe.db.set_single_value("POS Settings", "invoice_type", "POS Invoice")
		frappe.db.set_single_value("Stock Settings", "allow_negative_stock", 0)

		doc = frappe.get_single("POS Settings")
		doc.invoice_type = "POS Invoice"
		doc.outbox_mode = "Safe"
		with self.assertRaises(frappe.ValidationError) as raised:
			doc.save(ignore_permissions=True)
		self.assertIn("negative stock", str(raised.exception))

	def test_off_never_blocked(self):
		for invoice_type in ("Sales Invoice", "POS Invoice"):
			for allow_negative_stock in (0, 1):
				with self.subTest(invoice_type=invoice_type, allow_negative_stock=allow_negative_stock):
					frappe.db.set_single_value("POS Settings", "invoice_type", invoice_type)
					frappe.db.set_single_value("Stock Settings", "allow_negative_stock", allow_negative_stock)

					doc = frappe.get_single("POS Settings")
					doc.invoice_type = invoice_type
					doc.outbox_mode = "Off"
					doc.save(ignore_permissions=True)

	def test_amend_clears_outbox_fields(self):
		doc = frappe._dict(
			{
				"doctype": "POS Invoice",
				"amended_from": "POS-INV-0001",
				"pos_outbox_id": "x",
				"till_receipt_no": "T1-000001",
			}
		)

		clear_outbox_fields_on_amend(doc)

		self.assertFalse(doc.pos_outbox_id)
		self.assertFalse(doc.till_receipt_no)

	def test_outbox_mode_options_include_offline_selling(self):
		self.assertEqual(
			frappe.get_meta("POS Settings").get_field("outbox_mode").options,
			"Off\nSafe\nSafe + offline selling",
		)

	def test_existing_custom_field_gains_offline_option(self):
		frappe.db.set_value(
			"Custom Field",
			{"dt": "POS Settings", "fieldname": "outbox_mode"},
			"options",
			"Off\nSafe",
		)
		frappe.clear_cache(doctype="POS Settings")

		ensure_custom_fields()

		self.assertEqual(
			frappe.db.get_value(
				"Custom Field", {"dt": "POS Settings", "fieldname": "outbox_mode"}, "options"
			),
			"Off\nSafe\nSafe + offline selling",
		)
		self.assertEqual(
			frappe.get_meta("POS Settings").get_field("outbox_mode").options,
			"Off\nSafe\nSafe + offline selling",
		)

	def test_offline_selling_requires_pos_invoice_and_negative_stock(self):
		frappe.db.set_single_value("Stock Settings", "allow_negative_stock", 1)
		frappe.db.set_single_value("POS Settings", "invoice_type", "Sales Invoice")
		doc = frappe.get_single("POS Settings")
		doc.invoice_type = "Sales Invoice"
		doc.outbox_mode = "Safe + offline selling"
		with self.assertRaises(frappe.ValidationError) as raised:
			doc.save(ignore_permissions=True)
		self.assertIn("POS Invoice", str(raised.exception))

		frappe.db.set_single_value("POS Settings", "invoice_type", "POS Invoice")
		frappe.db.set_single_value("Stock Settings", "allow_negative_stock", 0)
		doc = frappe.get_single("POS Settings")
		doc.invoice_type = "POS Invoice"
		doc.outbox_mode = "Safe + offline selling"
		with self.assertRaises(frappe.ValidationError) as raised:
			doc.save(ignore_permissions=True)
		self.assertIn("negative stock", str(raised.exception))

		frappe.db.set_single_value("Stock Settings", "allow_negative_stock", 1)
		doc = frappe.get_single("POS Settings")
		doc.invoice_type = "POS Invoice"
		doc.outbox_mode = "Safe + offline selling"
		doc.save(ignore_permissions=True)
		self.assertTrue(outbox_settings.offline_selling_enabled())

		doc = frappe.get_single("POS Settings")
		doc.invoice_type = "POS Invoice"
		doc.outbox_mode = "Safe"
		doc.save(ignore_permissions=True)
		self.assertFalse(outbox_settings.offline_selling_enabled())

		doc = frappe.get_single("POS Settings")
		doc.invoice_type = "POS Invoice"
		doc.outbox_mode = "Off"
		doc.save(ignore_permissions=True)
		self.assertFalse(outbox_settings.offline_selling_enabled())

	def test_offline_time_limit_hours_precedence(self):
		if not frappe.db.exists("Company", "_Test Company"):
			self.skipTest(
				"requires the erpnext _Test company fixtures that bench run-tests sets up on the site"
			)
		frappe.db.set_single_value("POS Settings", "offline_time_limit_hours", 6.0)
		self.assertEqual(outbox_settings.offline_time_limit_hours(), 6.0)
		profile_name = "OBOX Settings Profile " + frappe.generate_hash(length=8)
		company = "_Test Company"
		profile = frappe.get_doc(
			{
				"doctype": "POS Profile",
				"name": profile_name,
				"pos_profile_name": profile_name,
				"company": company,
				"warehouse": "Stores - _TC",
				"currency": frappe.db.get_value("Company", company, "default_currency"),
				"selling_price_list": "Standard Selling",
				"write_off_account": frappe.db.get_value(
					"Account",
					{"company": company, "is_group": 0, "root_type": "Expense", "disabled": 0},
					"name",
					order_by="creation",
				),
				"write_off_cost_center": frappe.db.get_value(
					"Cost Center", {"company": company, "is_group": 0}, "name", order_by="creation"
				),
				"payments": [
					{
						"default": 1,
						"mode_of_payment": "Cash",
						"default_account": frappe.db.get_value(
							"Account", {"account_type": "Cash", "company": company}, "name"
						),
					}
				],
			}
		).insert(ignore_permissions=True)

		try:
			self.assertEqual(outbox_settings.offline_time_limit_hours(profile.name), 6.0)

			frappe.db.set_value("POS Profile", profile.name, "offline_time_limit_hours", 1.5)
			self.assertEqual(outbox_settings.offline_time_limit_hours(profile.name), 1.5)

			frappe.db.set_value("POS Profile", profile.name, "offline_time_limit_hours", 0)
			frappe.db.set_single_value("POS Settings", "offline_time_limit_hours", 0)
			self.assertEqual(outbox_settings.offline_time_limit_hours(profile.name), 4.0)
			self.assertEqual(outbox_settings.offline_time_limit_hours(), 4.0)
		finally:
			frappe.delete_doc("POS Profile", profile.name, ignore_permissions=True, force=True)
