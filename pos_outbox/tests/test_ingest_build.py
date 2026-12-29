import copy
import json

import frappe
from erpnext.accounts.doctype.pos_closing_entry.pos_closing_entry import make_closing_entry_from_opening
from erpnext.accounts.doctype.pos_invoice.pos_invoice import make_sales_return
from frappe.utils import (
	add_to_date,
	convert_utc_to_system_timezone,
	get_datetime,
	now_datetime,
)

from pos_outbox.ingest.core import ingest_one
from pos_outbox.tests.ingest_bed import IngestFixtureBed


class TestIngestBuild(IngestFixtureBed):
	def test_iso_utc_sale_time_is_localized(self):
		from pos_outbox.ingest.build import localize_sale_time

		raw = "2026-12-26T16:07:29.787Z"
		expected = convert_utc_to_system_timezone(get_datetime(raw)).replace(tzinfo=None)
		self.assertEqual(localize_sale_time(raw), expected)
		self.assertEqual(localize_sale_time("2026-12-26 16:07:29"), get_datetime("2026-12-26 16:07:29"))

	def _posting_at(self, invoice_name):
		return frappe.db.sql(
			"select timestamp(posting_date, posting_time) from `tabPOS Invoice` where name=%s",
			(invoice_name,),
		)[0][0]

	def _closing_invoices(self):
		opening = frappe.get_doc("POS Opening Entry", self.opening)
		closing = make_closing_entry_from_opening(opening)
		return [row.pos_invoice for row in closing.pos_invoices]

	def test_future_sale_time_clamped(self):
		opening = frappe.get_doc("POS Opening Entry", self.opening)
		opening_start = get_datetime(opening.period_start_date)
		future_sale_time = add_to_date(now_datetime(), hours=3)
		entry = self.make_entry(seq=1, sale_time=str(future_sale_time))

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "accepted")
		posting_at = self._posting_at(result["invoice"])
		self.assertLessEqual(posting_at, now_datetime())
		self.assertGreaterEqual(posting_at, opening_start)
		self.assertIn(result["invoice"], self._closing_invoices())

	def test_sale_time_before_opening_clamped_to_opening(self):
		opening = frappe.get_doc("POS Opening Entry", self.opening)
		opening_start = get_datetime(opening.period_start_date)
		early_sale_time = add_to_date(opening_start, hours=-2)
		entry = self.make_entry(seq=1, sale_time=str(early_sale_time))

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "accepted")
		self.assertEqual(self._posting_at(result["invoice"]), opening_start)
		self.assertIn(result["invoice"], self._closing_invoices())

	def test_online_entry_keeps_server_pricing(self):
		self.make_item_price(rate=100)
		self.make_pricing_rule(discount_percentage=10)

		server_total_payload = self.snapshot()
		server_total_payload["payments"] = [{"mode_of_payment": "Cash", "amount": 90}]
		accepted_entry = self.make_entry(seq=1, payload=server_total_payload, mode="online")
		accepted = ingest_one(accepted_entry, self.device, interactive=True)
		self.assertEqual(accepted["status"], "accepted")
		invoice = frappe.get_doc("POS Invoice", accepted["invoice"])
		self.assertAlmostEqual(invoice.items[0].rate, 90.0, places=2)
		self.assertAlmostEqual(invoice.grand_total, 90.0, places=2)

		list_rate_payments = self.snapshot()
		rejected_entry = self.make_entry(seq=2, payload=list_rate_payments, mode="online")
		rejected = ingest_one(rejected_entry, self.device, interactive=True)
		self.assertEqual(rejected["status"], "rejected")
		self.assertIn("does not match", rejected["message"] or "")
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": rejected_entry["uuid"]}), 0)

	def test_rate_change_not_allowed_rejected(self):
		self.make_item_price(rate=100)
		frappe.db.set_value("POS Profile", self.profile.name, "allow_rate_change", 0)

		undercharged_payload = self.snapshot()
		undercharged_payload["items"][0]["rate"] = 80
		undercharged_payload["payments"] = [{"mode_of_payment": "Cash", "amount": 80}]

		interactive_entry = self.make_entry(seq=1, payload=undercharged_payload, mode="online")
		interactive_result = ingest_one(interactive_entry, self.device, interactive=True)
		self.assertEqual(interactive_result["status"], "rejected")
		self.assertIn("Price change not allowed", interactive_result["message"] or "")
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": interactive_entry["uuid"]}), 0)

		held_payload = copy.deepcopy(undercharged_payload)
		held_entry = self.make_entry(seq=2, payload=held_payload, mode="online")
		held_result = ingest_one(held_entry, self.device, interactive=False)
		self.assertEqual(held_result["status"], "held")
		self.assertIn("Price change not allowed", held_result["message"] or "")
		rows = frappe.get_all(
			"POS Sync Warning",
			filters={"device": self.device_name, "outbox_entry": held_entry["uuid"]},
			fields=["name", "warning_type", "severity", "amount", "details"],
		)
		self.assertEqual(sorted(row.warning_type for row in rows), ["held", "rule_violation"])
		rule_rows = [row for row in rows if row.warning_type == "rule_violation"]
		self.assertEqual(len(rule_rows), 1)
		self.assertEqual(rule_rows[0].severity, "money_at_risk")
		self.assertAlmostEqual(rule_rows[0].amount, 20.0, places=2)
		details = rule_rows[0].details
		if isinstance(details, str):
			details = json.loads(details)
		self.assertAlmostEqual(details["undercharge"], 20.0, places=2)
		self.assertIsNotNone(frappe.db.get_value("POS Outbox Entry", held_entry["uuid"], "warning"))
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": held_entry["uuid"]}), 0)

	def test_fields_no_copy_on_return(self):
		entry = self.make_entry(seq=1)
		result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(result["status"], "accepted")

		return_doc = make_sales_return(result["invoice"])
		self.assertFalse(return_doc.pos_outbox_id)
		self.assertFalse(return_doc.till_receipt_no)
		return_doc.insert(ignore_permissions=True)
		return_doc.submit()
		self.assertEqual(return_doc.docstatus, 1)
