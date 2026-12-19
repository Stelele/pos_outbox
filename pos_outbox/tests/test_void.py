from unittest.mock import patch

import frappe

from pos_outbox.ingest.core import ingest_one
from pos_outbox.tests.ingest_bed import IngestFixtureBed


class TestVoid(IngestFixtureBed):
	def make_void(self, target_uuid, seq=2, **overrides):
		return self.make_entry(seq=seq, payload={"voids": target_uuid}, kind="void", **overrides)

	def test_void_before_ingest_blocks_original(self):
		sale = self.make_entry(seq=1)
		void = self.make_void(sale["uuid"], seq=2)

		void_result = ingest_one(void, self.device, interactive=False)

		self.assertEqual(void_result["status"], "accepted")
		self.assertIsNone(void_result["invoice"])
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", sale["uuid"], "status"), "voided")

		sale_result = ingest_one(sale, self.device, interactive=False)

		self.assertEqual(sale_result["status"], "voided")
		self.assertIsNone(sale_result["invoice"])
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": sale["uuid"]}), 0)
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": void["uuid"]}), 0)

	def test_void_after_ingest_cancels_invoice(self):
		sale = self.make_entry(seq=1)
		sale_result = ingest_one(sale, self.device, interactive=False)
		self.assertEqual(sale_result["status"], "accepted")

		void = self.make_void(sale["uuid"], seq=2)
		void_result = ingest_one(void, self.device, interactive=False)

		self.assertEqual(void_result["status"], "accepted")
		self.assertIsNone(void_result["invoice"])
		invoice = frappe.get_doc("POS Invoice", sale_result["invoice"])
		self.assertEqual(invoice.docstatus, 2)
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", sale["uuid"], "status"), "voided")
		self.assertEqual(frappe.db.get_value("POS Till Device", self.device_name, "highest_seq_accepted"), 2)

	def test_void_after_closing_raises_warning(self):
		sale = self.make_entry(seq=1)
		sale_result = ingest_one(sale, self.device, interactive=False)
		self.assertEqual(sale_result["status"], "accepted")

		# close the session directly so the test does not trigger invoice consolidation
		frappe.db.set_value("POS Opening Entry", self.opening, "status", "Closed")
		frappe.db.commit()

		void = self.make_void(sale["uuid"], seq=2)
		with patch("pos_outbox.warnings.raise_warning") as warn:
			void_result = ingest_one(void, self.device, interactive=False)

		self.assertEqual(void_result["status"], "accepted")
		self.assertIsNone(void_result["invoice"])
		invoice = frappe.get_doc("POS Invoice", sale_result["invoice"])
		self.assertEqual(invoice.docstatus, 1)
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", sale["uuid"], "status"), "accepted")
		void_warnings = [
			call for call in warn.call_args_list if call.args and call.args[0] == "void_after_ingest"
		]
		self.assertEqual(len(void_warnings), 1)
