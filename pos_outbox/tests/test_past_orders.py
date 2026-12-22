"""Till Past Orders searches also find a POS Invoice by its till receipt number."""

import frappe
from erpnext.selling.page.point_of_sale.point_of_sale import (
	get_past_order_list as original_get_past_order_list,
)

from pos_outbox.ingest.core import ingest_one
from pos_outbox.overrides.past_orders import get_past_order_list
from pos_outbox.tests.ingest_bed import IngestFixtureBed

ORIGINAL_FIELDS = {
	"doctype",
	"name",
	"grand_total",
	"currency",
	"customer",
	"customer_name",
	"posting_time",
	"posting_date",
}


class TestPastOrders(IngestFixtureBed):
	def _accepted_invoice(self, receipt, seq=1):
		entry = self.make_entry(seq=seq, till_receipt_no=receipt)
		result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(result["status"], "accepted")
		return result["invoice"]

	def test_past_orders_finds_till_receipt_no(self):
		invoice = self._accepted_invoice("T1-000012")

		for term in ("T1-000012", "T1-0000", "t1-000012"):
			rows = get_past_order_list(term, "Paid")
			names = [row["name"] for row in rows]
			self.assertIn(invoice, names, f"search {term!r} did not find receipt invoice")
			self.assertEqual(names.count(invoice), 1)

			row = next(row for row in rows if row["name"] == invoice)
			self.assertEqual(row["doctype"], "POS Invoice")
			self.assertEqual(set(row), ORIGINAL_FIELDS)
			self.assertEqual(row["customer"], self.customer)

		# Prefix match, not contains: a bare suffix must not find the invoice.
		suffix_rows = get_past_order_list("000012", "Paid")
		self.assertNotIn(invoice, [row["name"] for row in suffix_rows])

	def test_past_orders_plain_search_unchanged(self):
		invoice = self._accepted_invoice("T2-000456")

		expected = original_get_past_order_list(self.customer, "Paid")
		actual = get_past_order_list(self.customer, "Paid")

		self.assertEqual(actual, expected)
		self.assertIn(invoice, [row["name"] for row in actual])
		self.assertEqual(frappe.db.get_value("POS Invoice", invoice, "till_receipt_no"), "T2-000456")
