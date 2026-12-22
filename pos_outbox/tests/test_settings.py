import frappe
from frappe.tests import IntegrationTestCase
from frappe.utils import cint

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

		self.assertEqual(frappe.get_meta("POS Settings").get_field("outbox_mode").options, "Off\nSafe")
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
