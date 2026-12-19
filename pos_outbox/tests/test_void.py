import threading
import uuid
from unittest.mock import patch

import frappe
from frappe.utils import add_to_date, now_datetime

from pos_outbox.ingest.core import ingest_one
from pos_outbox.tests.ingest_bed import IngestFixtureBed


class TestVoid(IngestFixtureBed):
	def make_void(self, target_uuid, seq=2, target_seq=None, **overrides):
		payload = {"voids": target_uuid}
		if target_seq is not None:
			payload["seq"] = target_seq
		return self.make_entry(seq=seq, payload=payload, kind="void", **overrides)

	def test_void_before_ingest_blocks_original(self):
		sale = self.make_entry(seq=1)
		void = self.make_void(sale["uuid"], seq=2, target_seq=sale["seq"])

		void_result = ingest_one(void, self.device, interactive=False)

		self.assertEqual(void_result["status"], "accepted")
		self.assertIsNone(void_result["invoice"])
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", sale["uuid"], "status"), "voided")

		sale_result = ingest_one(sale, self.device, interactive=False)

		self.assertEqual(sale_result["status"], "voided")
		self.assertIsNone(sale_result["invoice"])
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": sale["uuid"]}), 0)
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": void["uuid"]}), 0)

	def test_void_before_ingest_does_not_report_seq_gap(self):
		from pos_outbox import tasks

		sale = self.make_entry(seq=1)
		void = self.make_void(sale["uuid"], seq=2, target_seq=sale["seq"])
		void_result = ingest_one(void, self.device, interactive=False)
		self.assertEqual(void_result["status"], "accepted")

		tombstone = frappe.db.get_value(
			"POS Outbox Entry", sale["uuid"], ["status", "seq"], as_dict=True
		)
		self.assertEqual(tombstone.status, "voided")
		self.assertEqual(tombstone.seq, sale["seq"])

		# Age both rows past the 30-minute grace period so a missing sale seq
		# would be reported as a money-at-risk seq_gap if the tombstone were
		# stamped with a synthetic negative seq instead of the real one.
		old = add_to_date(now_datetime(), minutes=-45)
		frappe.db.sql(
			"""update `tabPOS Outbox Entry`
			   set creation=%s, modified=%s
			   where device=%s and name in (%s, %s)""",
			(old, old, self.device_name, sale["uuid"], void["uuid"]),
		)
		tasks.detect_seq_gaps()

		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning", {"warning_type": "seq_gap", "device": self.device_name}
			),
			0,
		)

	def test_void_after_ingest_cancels_invoice(self):
		sale = self.make_entry(seq=1)
		sale_result = ingest_one(sale, self.device, interactive=False)
		self.assertEqual(sale_result["status"], "accepted")

		void = self.make_void(sale["uuid"], seq=2, target_seq=sale["seq"])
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

		void = self.make_void(sale["uuid"], seq=2, target_seq=sale["seq"])
		void_result = ingest_one(void, self.device, interactive=False)

		self.assertEqual(void_result["status"], "accepted")
		self.assertIsNone(void_result["invoice"])
		invoice = frappe.get_doc("POS Invoice", sale_result["invoice"])
		self.assertEqual(invoice.docstatus, 1)
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", sale["uuid"], "status"), "accepted")
		rows = frappe.get_all(
			"POS Sync Warning",
			filters={
				"warning_type": "void_after_ingest",
				"outbox_entry": sale["uuid"],
				"device": self.device_name,
			},
			fields=[
				"name",
				"severity",
				"pos_invoice",
				"pos_profile",
				"cashier",
				"amount",
				"dedupe_key",
			],
		)
		self.assertEqual(len(rows), 1)
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", sale["uuid"], "warning"), rows[0].name)
		self.assertEqual(rows[0].severity, "money_at_risk")
		self.assertEqual(rows[0].pos_invoice, sale_result["invoice"])
		self.assertEqual(rows[0].pos_profile, self.profile.name)
		self.assertEqual(rows[0].cashier, self.cashier)
		self.assertAlmostEqual(rows[0].amount, 100.0, places=2)
		self.assertEqual(rows[0].dedupe_key, f"void_after_ingest:{sale['uuid']}")

	def test_void_cross_profile_target_is_held(self):
		sale = self.make_entry(seq=1)
		sale_result = ingest_one(sale, self.device, interactive=False)
		self.assertEqual(sale_result["status"], "accepted")

		other_profile = self.create_profile()
		frappe.db.set_value("POS Outbox Entry", sale["uuid"], "pos_profile", other_profile.name)
		frappe.db.commit()

		void = self.make_void(sale["uuid"], seq=2, target_seq=sale["seq"])
		result = ingest_one(void, self.device, interactive=False)

		self.assertEqual(result["status"], "held")
		self.assertIsNone(result["invoice"])
		self.assertIn("POS Profile", result["message"] or "")
		invoice = frappe.get_doc("POS Invoice", sale_result["invoice"])
		self.assertEqual(invoice.docstatus, 1)
		target = frappe.db.get_value(
			"POS Outbox Entry", sale["uuid"], ["status", "pos_invoice"], as_dict=True
		)
		self.assertEqual(target.status, "accepted")
		self.assertEqual(target.pos_invoice, sale_result["invoice"])
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", void["uuid"], "status"), "held")
		self.assertFalse(frappe.db.get_value("POS Outbox Entry", void["uuid"], "voids"))

	def test_concurrent_void_tombstones_do_not_collide(self):
		targets = [str(uuid.uuid4()), str(uuid.uuid4())]
		target_seqs = [100, 101]
		voids = [
			self.make_void(targets[0], seq=1, target_seq=target_seqs[0]),
			self.make_void(targets[1], seq=2, target_seq=target_seqs[1]),
		]
		frappe.db.commit()

		barrier = threading.Barrier(2)
		results = [None, None]
		errors = []
		site = frappe.local.site

		def run_void(index, entry):
			frappe.init(site)
			frappe.connect()
			try:
				frappe.session.user = "Administrator"
				device = frappe.get_doc("POS Till Device", self.device_name)
				barrier.wait(timeout=10)
				results[index] = ingest_one(entry, device, interactive=False)
			except Exception as exc:
				errors.append(exc)
			finally:
				try:
					frappe.db.close()
				finally:
					frappe.destroy()

		threads = [
			threading.Thread(target=run_void, args=(index, entry)) for index, entry in enumerate(voids)
		]
		for thread in threads:
			thread.start()
		for thread in threads:
			thread.join(timeout=30)

		self.assertFalse(errors, errors)
		self.assertTrue(all(not thread.is_alive() for thread in threads))
		self.assertEqual([result["status"] for result in results], ["accepted", "accepted"])
		frappe.db.commit()
		rows = [
			frappe.db.get_value("POS Outbox Entry", target, ["status", "seq"], as_dict=True)
			for target in targets
		]
		for row, target_seq in zip(rows, target_seqs):
			self.assertEqual(row.status, "voided")
			self.assertEqual(row.seq, target_seq)
		self.assertNotEqual(rows[0].seq, rows[1].seq)

	def test_void_target_insert_race_rereads_existing_target(self):
		from pos_outbox.ingest import core as ingest_core

		target_uuid = str(uuid.uuid4())
		void = self.make_void(target_uuid, seq=1, target_seq=2)
		frappe.db.commit()
		original_insert = ingest_core._insert_voided_target

		def racing_insert(target, entry, user):
			now = now_datetime()
			frappe.db.sql(
				"""insert into `tabPOS Outbox Entry`
				(`name`, `creation`, `modified`, `modified_by`, `owner`, `docstatus`, `idx`,
				 `device`, `seq`, `user`, `opening_entry`, `pos_profile`, `schema_version`,
				 `mode`, `status`, `attempts`, `outcome_delivered`)
				values (%s, %s, %s, 'Administrator', 'Administrator', 0, 0, %s, %s, %s, %s, %s,
				        1, 'online', 'processing', 0, 1)""",
				(
					target,
					now,
					now,
					self.device_name,
					99,
					self.cashier,
					self.opening,
					self.profile.name,
				),
			)
			return original_insert(target, entry, user)

		with patch("pos_outbox.ingest.core._insert_voided_target", side_effect=racing_insert):
			result = ingest_one(void, self.device, interactive=False)

		self.assertEqual(result["status"], "accepted")
		target_row = frappe.db.get_value("POS Outbox Entry", target_uuid, ["status", "seq"], as_dict=True)
		self.assertEqual(target_row.status, "voided")
		self.assertEqual(target_row.seq, 99)
		self.assertEqual(
			frappe.db.count("POS Invoice", {"pos_outbox_id": target_uuid}),
			0,
		)
