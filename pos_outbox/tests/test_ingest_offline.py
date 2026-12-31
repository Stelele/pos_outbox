import json
import random
from datetime import timedelta

import frappe
from frappe.utils import add_to_date, flt, get_datetime, now_datetime

from pos_outbox import settings as outbox_settings
from pos_outbox.api.device import heartbeat
from pos_outbox.ingest.core import ingest_one
from pos_outbox.tests.fixtures import COMPANY
from pos_outbox.tests.ingest_bed import IngestFixtureBed


def _details(row):
	details = row.get("details") if isinstance(row, dict) else row.details
	if isinstance(details, str):
		try:
			return json.loads(details)
		except ValueError:
			return details
	return details


class TestIngestOffline(IngestFixtureBed):
	def setUp(self):
		super().setUp()
		self._limit_previous = frappe.db.get_single_value("POS Settings", "offline_time_limit_hours")
		self._limit_changed = False
		self._mops = []
		heartbeat(
			device=self.device_name,
			secret=self.registration["secret"],
			opening_entry=self.opening,
			waiting_count=0,
			waiting_amount=0.0,
			highest_seq_created=0,
			oldest_waiting=None,
			build="test-build",
			schema_version=1,
			persisted=1,
		)
		frappe.db.commit()

	def _cleanup_this_test(self):
		if self._limit_changed:
			frappe.db.set_single_value(
				"POS Settings",
				"offline_time_limit_hours",
				flt(self._limit_previous) or 0.0,
			)
		super()._cleanup_this_test()
		for name in getattr(self, "_mops", []):
			if frappe.db.exists("Mode of Payment", name):
				frappe.delete_doc("Mode of Payment", name, ignore_permissions=True, force=True)
		frappe.db.commit()

	def _session_name(self):
		return frappe.db.get_value(
			"POS Device Session",
			{"device": self.device_name, "opening_entry": self.opening},
			"name",
		)

	def _set_session(self, **fields):
		frappe.db.set_value("POS Device Session", self._session_name(), fields, update_modified=False)
		frappe.db.commit()

	def _set_settings_limit(self, hours):
		self._limit_changed = True
		frappe.db.set_single_value("POS Settings", "offline_time_limit_hours", hours)
		frappe.db.commit()

	def _restore_item_max_discount(self, value):
		frappe.db.set_value("Item", self.item_code, "max_discount", value)
		frappe.db.commit()

	def _warnings(self, uuid, warning_type=None):
		filters = {"device": self.device_name, "outbox_entry": uuid}
		if warning_type:
			filters["warning_type"] = warning_type
		return frappe.get_all(
			"POS Sync Warning",
			filters=filters,
			fields=["name", "warning_type", "severity", "message", "amount", "details", "dedupe_key"],
		)

	def _offline_entry(self, seq=1, *, qty=1, rate=None, paid=None, payload=None, **overrides):
		payload = payload if payload is not None else self.snapshot(items=[(self.item_code, qty)])
		if rate is not None:
			payload["items"][0]["rate"] = rate
		if paid is not None:
			payload["payments"] = [{"mode_of_payment": "Cash", "amount": paid}]
		return self.make_entry(seq=seq, payload=payload, mode="offline", **overrides)

	def _non_cash_mop(self):
		name = f"OBOX Card {random.randint(100000, 999999)}"
		account = frappe.db.get_value(
			"Account", {"company": COMPANY, "account_type": "Cash"}, "name"
		) or frappe.db.get_value("Account", {"company": COMPANY, "is_group": 0}, "name")
		frappe.get_doc(
			{
				"doctype": "Mode of Payment",
				"mode_of_payment": name,
				"type": "General",
				"enabled": 1,
				"accounts": [{"company": COMPANY, "default_account": account}],
			}
		).insert(ignore_permissions=True)
		self._mops.append(name)
		self.profile.append("payments", {"mode_of_payment": name, "default": 0})
		self.profile.save(ignore_permissions=True)
		return name

	def test_offline_negative_stock_accepted_and_flagged(self):
		self.stock_in(self.item_code, 1)
		entry = self._offline_entry(seq=1, qty=3)

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "accepted")
		self.assertIsNotNone(result["invoice"])
		invoice = frappe.get_doc("POS Invoice", result["invoice"])
		self.assertEqual(invoice.docstatus, 1)
		self.assertEqual(invoice.offline_sale, 1)
		rows = self._warnings(entry["uuid"], "negative_stock")
		self.assertEqual(len(rows), 1)
		self.assertEqual(rows[0].severity, "information")
		self.assertEqual(rows[0].dedupe_key, f"negative_stock:{entry['uuid']}")
		self.assertIn("left stock negative", rows[0].message)
		details = _details(rows[0])
		items = details.get("items") if isinstance(details, dict) else details
		self.assertEqual(len(items), 1)
		self.assertEqual(items[0]["item_code"], self.item_code)
		self.assertEqual(items[0]["warehouse"], invoice.items[0].warehouse)
		self.assertLess(items[0]["actual_qty"], 0)

	def test_offline_price_overcharge_kept_and_flagged(self):
		self.stock_in(self.item_code, 5)
		self.make_item_price(rate=100)
		entry = self._offline_entry(seq=1, rate=120, paid=120)

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "accepted")
		invoice = frappe.get_doc("POS Invoice", result["invoice"])
		self.assertAlmostEqual(invoice.items[0].rate, 120.0, places=2)
		rows = self._warnings(entry["uuid"], "price_mismatch")
		self.assertEqual(len(rows), 1)
		self.assertEqual(rows[0].severity, "information")
		self.assertEqual(rows[0].dedupe_key, f"price_mismatch:{entry['uuid']}")
		self.assertIn("differs from the price list", rows[0].message)
		self.assertAlmostEqual(flt(rows[0].amount), 20.0, places=2)
		details = _details(rows[0])
		items = details["items"] if isinstance(details, dict) else details
		self.assertEqual(len(items), 1)
		self.assertEqual(items[0]["direction"], "overcharge")
		self.assertAlmostEqual(flt(items[0]["charged_rate"]), 120.0, places=2)
		self.assertAlmostEqual(flt(items[0]["list_rate"]), 100.0, places=2)
		self.assertAlmostEqual(flt(items[0]["amount"]), 20.0, places=2)
		self.assertEqual(self._warnings(entry["uuid"], "negative_stock"), [])

	def test_offline_sale_uses_till_copy_price_after_list_price_change(self):
		self.stock_in(self.item_code, 5)
		frappe.db.set_value("POS Profile", self.profile.name, "allow_rate_change", 0)
		payload = self.snapshot()
		payload["items"][0]["price_list_rate"] = 100
		self.make_item_price(rate=120)
		entry = self._offline_entry(seq=1, payload=payload)

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "accepted")
		invoice = frappe.get_doc("POS Invoice", result["invoice"])
		self.assertAlmostEqual(invoice.items[0].rate, 100.0, places=2)
		rows = self._warnings(entry["uuid"], "price_mismatch")
		self.assertEqual(len(rows), 1)
		details = _details(rows[0])
		items = details["items"] if isinstance(details, dict) else details
		self.assertEqual(items[0]["direction"], "undercharge")
		self.assertAlmostEqual(flt(items[0]["amount"]), 20.0, places=2)
		self.assertEqual(self._warnings(entry["uuid"], "rule_violation"), [])

	def test_offline_missing_captured_price_skips_live_list_limit(self):
		self.stock_in(self.item_code, 5)
		self.make_item_price(rate=100)
		frappe.db.set_value("POS Profile", self.profile.name, "allow_rate_change", 0)
		payload = self.snapshot()
		entry = self._offline_entry(seq=1, rate=50, paid=50, payload=payload)

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "accepted")
		self.assertEqual(self._warnings(entry["uuid"], "rule_violation"), [])
		rows = self._warnings(entry["uuid"], "price_mismatch")
		self.assertEqual(len(rows), 1)
		details = _details(rows[0])
		items = details["items"] if isinstance(details, dict) else details
		self.assertEqual(items[0]["direction"], "undercharge")

	def test_offline_uses_captured_max_discount_after_item_change(self):
		self.stock_in(self.item_code, 5)
		self.make_item_price(rate=100)
		previous_max_discount = flt(
			frappe.db.get_value("Item", self.item_code, "max_discount")
		)
		self.addCleanup(self._restore_item_max_discount, previous_max_discount)
		frappe.db.set_value("Item", self.item_code, "max_discount", 5)
		frappe.db.set_value(
			"POS Profile",
			self.profile.name,
			{"allow_rate_change": 1, "allow_discount_change": 1},
		)
		payload = self.snapshot()
		payload["items"][0]["price_list_rate"] = 100
		payload["items"][0]["max_discount"] = 20
		entry = self._offline_entry(seq=1, rate=80, paid=80, payload=payload)

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "accepted")
		self.assertEqual(self._warnings(entry["uuid"], "rule_violation"), [])

	def test_offline_undercharge_with_no_rate_change_held(self):
		self.make_item_price(rate=100)
		frappe.db.set_value("POS Profile", self.profile.name, "allow_rate_change", 0)
		payload = self.snapshot()
		payload["items"][0]["price_list_rate"] = 100
		entry = self._offline_entry(seq=1, rate=90, paid=90, payload=payload)

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "held")
		self.assertIsNone(result["invoice"])
		self.assertIn("Price change not allowed", result["message"] or "")
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)
		rule_rows = self._warnings(entry["uuid"], "rule_violation")
		self.assertEqual(len(rule_rows), 1)
		self.assertEqual(rule_rows[0].severity, "money_at_risk")
		self.assertAlmostEqual(flt(rule_rows[0].amount), 10.0, places=2)
		self.assertEqual(self._warnings(entry["uuid"], "price_mismatch"), [])
		self.assertEqual(self._warnings(entry["uuid"], "negative_stock"), [])

	def test_offline_cash_rounding_within_tolerance_accepted(self):
		entry = self._offline_entry(seq=1, rate=10, paid=10.04)

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "accepted")
		invoice = frappe.get_doc("POS Invoice", result["invoice"])
		self.assertEqual(invoice.docstatus, 1)
		# Signed difference: paid 0.04 over the total reconciles as a -0.04 write-off.
		self.assertAlmostEqual(flt(invoice.write_off_amount), -0.04, places=2)
		self.assertEqual(invoice.write_off_account, self.profile.write_off_account)

	def test_offline_paid_beyond_tolerance_held(self):
		entry = self._offline_entry(seq=1, rate=10, paid=10.2)

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "held")
		self.assertIsNone(result["invoice"])
		self.assertIn("does not match", (result["message"] or "").lower())
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)
		self.assertEqual(len(self._warnings(entry["uuid"], "held")), 1)

	def test_offline_non_cash_payment_held(self):
		mop = self._non_cash_mop()
		payload = self.snapshot()
		payload["payments"] = [{"mode_of_payment": mop, "amount": 100}]
		entry = self.make_entry(seq=1, payload=payload, mode="offline")

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "held")
		self.assertIsNone(result["invoice"])
		self.assertIn("Card and EcoCash need internet — take cash or wait.", result["message"] or "")
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)
		self.assertEqual(len(self._warnings(entry["uuid"], "held")), 1)

	def test_offline_after_time_limit_held(self):
		self._set_session(
			time_limit_anchor=add_to_date(now_datetime(), hours=-5),
			delivered_limit_hours=4.0,
		)
		entry = self._offline_entry(seq=1)

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "held")
		self.assertIsNone(result["invoice"])
		self.assertIn("time limit", (result["message"] or "").lower())
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)
		self.assertEqual(len(self._warnings(entry["uuid"], "held")), 1)

	def test_offline_uses_max_delivered_limit(self):
		self._set_settings_limit(1.0)
		self.assertEqual(float(outbox_settings.offline_time_limit_hours(self.profile.name)), 1.0)
		self._set_session(
			time_limit_anchor=add_to_date(now_datetime(), hours=-3),
			delivered_limit_hours=4.0,
		)
		entry = self._offline_entry(seq=1)

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "accepted")
		self.assertIsNotNone(result["invoice"])

	def test_offline_after_day_boundary_held(self):
		opening = frappe.get_doc("POS Opening Entry", self.opening)
		day_after = get_datetime(opening.period_start_date) + timedelta(days=1)
		day_after = day_after.replace(hour=1, minute=0, second=0, microsecond=0)
		entry = self._offline_entry(seq=1, sale_time=str(day_after))

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "held")
		self.assertIsNone(result["invoice"])
		self.assertIn("day boundary", (result["message"] or "").lower())
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)
		self.assertEqual(len(self._warnings(entry["uuid"], "held")), 1)

	def test_online_entry_rules_unchanged(self):
		self.make_item_price(rate=100)
		self.make_pricing_rule(discount_percentage=10)
		overcharged = self.snapshot()
		overcharged["items"][0]["rate"] = 120
		overcharged["payments"] = [{"mode_of_payment": "Cash", "amount": 120}]
		entry = self.make_entry(seq=1, payload=overcharged, mode="online")

		result = ingest_one(entry, self.device, interactive=True)

		self.assertEqual(result["status"], "rejected")
		self.assertIsNone(result["invoice"])
		self.assertIn("does not match", result["message"] or "")
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)
		self.assertEqual(frappe.db.count("POS Sync Warning", {"device": self.device_name}), 0)

	def test_offline_ignore_pricing_rule(self):
		self.stock_in(self.item_code, 5)
		self.make_item_price(rate=100)
		self.make_pricing_rule(discount_percentage=10)
		entry = self._offline_entry(seq=1, rate=100, paid=100)

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "accepted")
		invoice = frappe.get_doc("POS Invoice", result["invoice"])
		self.assertAlmostEqual(invoice.items[0].rate, 100.0, places=2)
		self.assertEqual(invoice.ignore_pricing_rule, 1)
		self.assertEqual(self._warnings(entry["uuid"]), [])

	def test_reprint_count_synced_and_never_decreases(self):
		entry = self._offline_entry(seq=1)
		entry["reprint_count"] = 1

		first = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(first["status"], "accepted")
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", entry["uuid"], "reprint_count"), 1)

		replay_zero = dict(entry, reprint_count=0)
		second = ingest_one(replay_zero, self.device, interactive=False)
		self.assertEqual(second["status"], "accepted")
		self.assertEqual(second["invoice"], first["invoice"])
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", entry["uuid"], "reprint_count"), 1)

		replay_three = dict(entry, reprint_count=3)
		third = ingest_one(replay_three, self.device, interactive=False)
		self.assertEqual(third["status"], "accepted")
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", entry["uuid"], "reprint_count"), 3)

		replay_one = dict(entry, reprint_count=1)
		fourth = ingest_one(replay_one, self.device, interactive=False)
		self.assertEqual(fourth["status"], "accepted")
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", entry["uuid"], "reprint_count"), 3)
