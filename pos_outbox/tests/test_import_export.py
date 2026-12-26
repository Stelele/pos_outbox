import random
import uuid

import frappe
from frappe.core.doctype.user_permission.test_user_permission import create_user

from pos_outbox.api.device import heartbeat
from pos_outbox.api.import_file import import_export
from pos_outbox.ingest.canonical import payload_hash
from pos_outbox.tests.ingest_bed import IngestFixtureBed


class TestImportExport(IngestFixtureBed):
	def setUp(self):
		super().setUp()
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

	def _export(self, entries):
		return {
			"schema_version": 1,
			"exported_at": "2026-12-26T10:00:00.000Z",
			"entries": entries,
		}

	def _offline_entry(self, seq=1, *, rate=10, paid=10.04):
		payload = self.snapshot()
		payload["items"][0]["rate"] = rate
		payload["payments"] = [{"mode_of_payment": "Cash", "amount": paid}]
		return self.make_entry(seq=seq, payload=payload, mode="offline")

	def test_import_export_accepts_once_and_replay_no_duplicate(self):
		entry = self._offline_entry(seq=1)
		export = self._export([entry])

		first = import_export(export)

		self.assertEqual(first["accepted"], 1)
		self.assertEqual(first["held"], 0)
		self.assertEqual(first["skipped"], 0)
		self.assertEqual(first["results"][0]["status"], "accepted")
		invoice_name = first["results"][0]["invoice"]
		self.assertTrue(frappe.db.exists("POS Invoice", invoice_name))
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 1)
		self.assertEqual(
			frappe.db.get_value("POS Outbox Entry", entry["uuid"], "status"), "accepted"
		)

		replay = import_export(frappe.as_json(export))

		self.assertEqual(replay["accepted"], 1)
		self.assertEqual(replay["results"][0]["status"], "accepted")
		self.assertEqual(replay["results"][0]["invoice"], invoice_name)
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 1)

	def test_accepts_raw_list_of_entries(self):
		entry = self._offline_entry(seq=1)

		result = import_export([entry])

		self.assertEqual(result["accepted"], 1)
		self.assertEqual(result["results"][0]["status"], "accepted")
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 1)

	def test_changed_payload_same_uuid_returns_stored_outcome_without_overwrite(self):
		entry = self._offline_entry(seq=1)
		first = import_export(self._export([entry]))
		self.assertEqual(first["accepted"], 1)

		changed_payload = self.snapshot(items=[(self.item_code, 2)])
		changed_payload["items"][0]["rate"] = 10
		changed_payload["payments"] = [{"mode_of_payment": "Cash", "amount": 20}]
		changed = dict(entry)
		changed["payload"] = changed_payload
		changed["payload_hash"] = payload_hash(changed_payload)

		second = import_export(self._export([changed]))

		self.assertEqual(second["duplicate_payload"], 1)
		self.assertEqual(second["results"][0]["status"], "duplicate_payload")
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 1)
		self.assertEqual(
			frappe.db.get_value("POS Outbox Entry", entry["uuid"], "payload_hash"),
			entry["payload_hash"],
		)

	def test_closed_opening_entry_is_held(self):
		entry = self._offline_entry(seq=1)
		frappe.db.set_value("POS Opening Entry", self.opening, "status", "Closed")
		frappe.db.commit()

		result = import_export(self._export([entry]))

		self.assertEqual(result["accepted"], 0)
		self.assertEqual(result["held"], 1)
		self.assertEqual(result["results"][0]["status"], "held")
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)

	def test_unknown_device_is_skipped_and_other_entries_continue(self):
		known = self._offline_entry(seq=1)
		unknown = dict(self._offline_entry(seq=2))
		unknown["uuid"] = str(uuid.uuid4())
		unknown["device"] = "missing-device-" + uuid.uuid4().hex[:8]

		result = import_export(self._export([unknown, known]))

		self.assertEqual(result["skipped"], 1)
		self.assertEqual(result["accepted"], 1)
		self.assertEqual(result["results"][0]["status"], "skipped")
		self.assertIn("Unknown device", result["results"][0]["message"])
		self.assertIn(unknown["device"], result["results"][0]["message"])
		self.assertEqual(result["results"][1]["status"], "accepted")
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": known["uuid"]}), 1)

	def test_non_manager_raises_permission_error(self):
		non_manager = create_user(
			f"pos_outbox_nomgr{random.randint(100000, 999999)}@example.com", "Accounts User"
		).name
		self.addCleanup(frappe.delete_doc, "User", non_manager, ignore_permissions=True, force=True)
		previous_user = frappe.session.user
		frappe.session.user = non_manager
		try:
			with self.assertRaises(frappe.PermissionError):
				import_export({"schema_version": 1, "entries": []})
		finally:
			frappe.session.user = previous_user

	def test_malformed_input_raises_validation_error(self):
		bad_inputs = [
			"not-json",
			{"schema_version": 2, "entries": []},
			{"schema_version": 1, "entries": "nope"},
			{"schema_version": 1},
		]
		for bad in bad_inputs:
			with self.assertRaises(frappe.ValidationError):
				import_export(bad)
