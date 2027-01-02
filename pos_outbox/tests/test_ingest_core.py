import threading
import time
from datetime import UTC, datetime
from unittest.mock import patch

import frappe
from erpnext.accounts.doctype.pos_closing_entry.pos_closing_entry import make_closing_entry_from_opening
from frappe.utils import get_datetime

from pos_outbox.api.ingest import ingest
from pos_outbox.ingest.canonical import payload_hash
from pos_outbox.ingest.core import ingest_one
from pos_outbox.tests.ingest_bed import IngestFixtureBed


class TestIngestCore(IngestFixtureBed):
	def test_accepts_sale_and_submits_invoice(self):
		entry = self.make_entry(seq=1)

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["uuid"], entry["uuid"])
		self.assertEqual(result["status"], "accepted")
		self.assertEqual(result["invoice"], result["doc"]["name"])
		invoice = frappe.get_doc("POS Invoice", result["invoice"])
		self.assertEqual(invoice.docstatus, 1)
		self.assertEqual(invoice.pos_outbox_id, entry["uuid"])
		self.assertEqual(invoice.till_receipt_no, "T1-000001")
		self.assertEqual(result["doc"]["name"], invoice.name)
		self.assertEqual(frappe.db.get_value("POS Till Device", self.device_name, "highest_seq_accepted"), 1)
		self.assertEqual(
			frappe.db.get_value(
				"POS Device Session",
				{"device": self.device_name, "opening_entry": self.opening},
				"highest_seq_accepted",
			),
			1,
		)

	def test_accepted_result_carries_server_resolved_at(self):
		entry = self.make_entry(seq=1)
		before = datetime.now(UTC)

		first = ingest_one(entry, self.device, interactive=False)
		second = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(first["status"], "accepted")
		self.assertEqual(second["status"], "accepted")
		first_at = datetime.fromisoformat(first["resolved_at"].replace("Z", "+00:00"))
		second_at = datetime.fromisoformat(second["resolved_at"].replace("Z", "+00:00"))
		self.assertLess(abs((first_at - before).total_seconds()), 120)
		self.assertLess(abs((second_at - first_at).total_seconds()), 120)

	def test_replay_returns_same_invoice(self):
		entry = self.make_entry(seq=1)

		first = ingest_one(entry, self.device, interactive=False)
		second = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(first["status"], "accepted")
		self.assertEqual(second["status"], "accepted")
		self.assertEqual(second["invoice"], first["invoice"])
		self.assertEqual(second["doc"]["name"], first["invoice"])
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 1)

	def test_same_uuid_different_payload(self):
		entry = self.make_entry(seq=1)
		first = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(first["status"], "accepted")

		changed_payload = self.snapshot(items=[(self.item_code, 2)])
		changed = dict(entry)
		changed["payload"] = changed_payload
		changed["payload_hash"] = payload_hash(changed_payload)
		second = ingest_one(changed, self.device, interactive=False)

		self.assertEqual(second["status"], "duplicate_payload")
		self.assertIsNone(second["invoice"])
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 1)
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", entry["uuid"], "status"), "accepted")

	def test_seq_reuse_is_held(self):
		first_entry = self.make_entry(seq=1)
		first = ingest_one(first_entry, self.device, interactive=False)
		self.assertEqual(first["status"], "accepted")

		second_entry = self.make_entry(seq=1)
		self.assertNotEqual(second_entry["uuid"], first_entry["uuid"])
		second = ingest_one(second_entry, self.device, interactive=False)

		self.assertEqual(second["status"], "held")
		self.assertIsNone(second["invoice"])
		self.assertIn("seq", (second["message"] or "").lower())
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": second_entry["uuid"]}), 0)
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": first_entry["uuid"]}), 1)
		warnings = frappe.get_all(
			"POS Sync Warning",
			filters={"warning_type": "seq_reuse", "device": self.device_name},
			fields=["name", "severity", "dedupe_key", "outbox_entry", "till_receipt_no", "pos_profile"],
		)
		self.assertEqual(len(warnings), 1)
		self.assertEqual(warnings[0].severity, "money_at_risk")
		self.assertEqual(warnings[0].dedupe_key, f"seq_reuse:{self.device_name}:1")
		self.assertIsNone(warnings[0].outbox_entry)
		self.assertEqual(warnings[0].till_receipt_no, f"{self.registration['code']}-000001")
		self.assertEqual(warnings[0].pos_profile, self.profile.name)

	def test_owner_is_entry_user(self):
		entry = self.make_entry(seq=1)
		previous_user = frappe.session.user
		try:
			frappe.session.user = "Administrator"
			result = ingest_one(entry, self.device, interactive=False)
		finally:
			frappe.session.user = previous_user

		self.assertEqual(result["status"], "accepted")
		invoice = frappe.get_doc("POS Invoice", result["invoice"])
		self.assertEqual(invoice.owner, self.cashier)

		opening = frappe.get_doc("POS Opening Entry", self.opening)
		closing = make_closing_entry_from_opening(opening)
		self.assertIn(invoice.name, [row.pos_invoice for row in closing.pos_invoices])

	def test_wrong_user_for_opening_rejected(self):
		interactive_entry = self.make_entry(seq=1, user="Administrator")
		interactive_result = ingest_one(interactive_entry, self.device, interactive=True)
		self.assertEqual(interactive_result["status"], "rejected")
		self.assertIsNone(interactive_result["invoice"])
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": interactive_entry["uuid"]}), 0)

		non_interactive_entry = self.make_entry(seq=2, user="Administrator")
		non_interactive_result = ingest_one(non_interactive_entry, self.device, interactive=False)
		self.assertEqual(non_interactive_result["status"], "held")
		self.assertIsNone(non_interactive_result["invoice"])
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": non_interactive_entry["uuid"]}), 0)

	def test_interactive_validation_rejects_without_warning(self):
		payload = self.snapshot(payments=[("Cash", 150)])
		entry = self.make_entry(seq=1, payload=payload)

		result = ingest_one(entry, self.device, interactive=True)

		self.assertEqual(result["status"], "rejected")
		self.assertIn("does not match", result["message"] or "")
		self.assertIsNone(result["invoice"])
		self.assertEqual(frappe.db.count("POS Sync Warning", {"device": self.device_name}), 0)
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)

	def test_non_interactive_validation_holds(self):
		payload = self.snapshot(payments=[("Cash", 150)])
		entry = self.make_entry(seq=1, payload=payload)

		result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "held")
		self.assertIn("does not match", result["message"] or "")
		self.assertIsNone(result["invoice"])
		rows = frappe.get_all(
			"POS Sync Warning",
			filters={"warning_type": "held", "device": self.device_name, "outbox_entry": entry["uuid"]},
			fields=["name", "severity", "message"],
		)
		self.assertEqual(len(rows), 1)
		self.assertEqual(rows[0].severity, "money_at_risk")
		self.assertIn("does not match", rows[0].message or "")
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", entry["uuid"], "warning"), rows[0].name)
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)
		row = frappe.db.get_value("POS Outbox Entry", entry["uuid"], ["status", "message"], as_dict=True)
		self.assertEqual(row.status, "held")
		self.assertIn("does not match", row.message or "")

	def test_transient_error_returns_retry(self):
		entry = self.make_entry(seq=1)
		deadlock = frappe.QueryDeadlockError("simulated deadlock")

		with patch("pos_outbox.ingest.build.build_invoice", side_effect=deadlock):
			first = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(first["status"], "retry")
		self.assertIsNone(first["invoice"])
		row = frappe.db.get_value(
			"POS Outbox Entry", entry["uuid"], ["status", "attempts", "pos_invoice"], as_dict=True
		)
		self.assertEqual(row.attempts, 1)
		self.assertFalse(row.pos_invoice)
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)

		with patch("pos_outbox.ingest.build.build_invoice", side_effect=deadlock):
			for _ in range(9):
				result = ingest_one(entry, self.device, interactive=False)

		self.assertEqual(result["status"], "held")
		row = frappe.db.get_value(
			"POS Outbox Entry", entry["uuid"], ["status", "attempts", "pos_invoice"], as_dict=True
		)
		self.assertEqual(row.status, "held")
		self.assertEqual(row.attempts, 10)
		self.assertFalse(row.pos_invoice)
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)

	def test_concurrent_duplicate_in_progress(self):
		entry = self.make_entry(seq=1)
		with patch(
			"pos_outbox.ingest.build.build_invoice",
			side_effect=frappe.QueryDeadlockError("leave row processing"),
		):
			setup_result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(setup_result["status"], "retry")

		lock_acquired = threading.Event()
		release = threading.Event()
		errors = []
		site = frappe.local.site

		def hold_lock():
			frappe.init(site)
			frappe.connect()
			try:
				frappe.db.sql(
					"select name from `tabPOS Outbox Entry` where name=%s for update",
					(entry["uuid"],),
				)
				lock_acquired.set()
				release.wait(timeout=5)
				frappe.db.rollback()
			except Exception as exc:
				errors.append(exc)
				lock_acquired.set()
			finally:
				try:
					frappe.db.close()
				finally:
					frappe.destroy()

		thread = threading.Thread(target=hold_lock)
		thread.start()
		try:
			self.assertTrue(lock_acquired.wait(timeout=5), "lock holder did not start")
			if errors:
				raise errors[0]
			started = time.monotonic()
			result = ingest_one(entry, self.device, interactive=False)
			elapsed = time.monotonic() - started
		finally:
			release.set()
			thread.join(timeout=10)

		self.assertEqual(result["status"], "in_progress")
		self.assertLess(elapsed, 2.0)

	def test_batch_limit(self):
		entries = [self.make_entry(seq=seq) for seq in range(1, 7)]

		with self.assertRaises(frappe.ValidationError):
			ingest(self.device_name, self.registration["secret"], entries)

		for entry in entries:
			self.assertFalse(frappe.db.exists("POS Outbox Entry", entry["uuid"]))
