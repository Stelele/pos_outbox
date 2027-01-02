import json
import uuid

import frappe
from frappe.utils import add_to_date, get_datetime, now_datetime

from pos_outbox import gate, tasks
from pos_outbox.api.device import heartbeat, register_device
from pos_outbox.api.gate import can_close
from pos_outbox.tests.ingest_bed import IngestFixtureBed


class TestGate(IngestFixtureBed):
	def _heartbeat(self, **overrides):
		args = {
			"device": self.device_name,
			"secret": self.registration["secret"],
			"opening_entry": self.opening,
			"waiting_count": 0,
			"waiting_amount": 0.0,
			"highest_seq_created": 0,
			"oldest_waiting": None,
			"build": "test-build",
			"schema_version": 1,
			"persisted": 0,
		}
		args.update(overrides)
		response = heartbeat(**args)
		self.registration["secret"] = response["secret"]
		return response

	def _session(self, device=None):
		return frappe.db.get_value(
			"POS Device Session",
			{"device": device or self.device_name, "opening_entry": self.opening},
			[
				"name",
				"acked_stop_at",
				"waiting_count",
				"highest_seq_created",
				"highest_seq_accepted",
				"ended_at",
				"end_reason",
			],
			as_dict=True,
		)

	def _add_outbox_entry(self, status="processing", seq=1):
		entry_uuid = str(uuid.uuid4())
		frappe.get_doc(
			{
				"doctype": "POS Outbox Entry",
				"name": entry_uuid,
				"device": self.device_name,
				"seq": seq,
				"till_receipt_no": f"{self.registration['code']}-{seq:06d}",
				"user": "Administrator",
				"opening_entry": self.opening,
				"pos_profile": self.profile.name,
				"schema_version": 1,
				"payload_hash": "0" * 64,
				"payload": frappe.as_json(self.snapshot()),
				"mode": "online",
				"sale_time": now_datetime(),
				"kind": "sale",
				"status": status,
			}
		).insert(ignore_permissions=True)
		return entry_uuid

	def _register_other_device(self):
		device_name = str(uuid.uuid4())
		registration = register_device(device_name, self.profile.name, "pos_outbox-gate-test")

		def cleanup():
			frappe.db.rollback()
			for table in ("POS Sync Warning", "POS Outbox Entry", "POS Device Session"):
				frappe.db.sql(f"delete from `tab{table}` where device=%s", (device_name,))
			frappe.db.sql("delete from `tabPOS Till Device` where name=%s", (device_name,))
			frappe.db.commit()

		self.addCleanup(cleanup)
		return registration

	def _heartbeat_device(self, registration, **overrides):
		args = {
			"device": registration["device"],
			"secret": registration["secret"],
			"opening_entry": self.opening,
			"waiting_count": 0,
			"waiting_amount": 0.0,
			"highest_seq_created": 0,
			"oldest_waiting": None,
			"build": "test-build",
			"schema_version": 1,
			"persisted": 0,
		}
		args.update(overrides)
		response = heartbeat(**args)
		registration["secret"] = response["secret"]
		return response

	def test_no_devices_is_clear(self):
		meta = frappe.get_meta("POS Opening Entry")
		requested_field = meta.get_field("outbox_closing_requested_at")
		self.assertIsNotNone(requested_field)
		self.assertEqual(requested_field.fieldtype, "Datetime")
		self.assertEqual(requested_field.read_only, 1)
		closed_without_field = meta.get_field("outbox_closed_without")
		self.assertIsNotNone(closed_without_field)
		self.assertEqual(closed_without_field.fieldtype, "Small Text")

		gate.request_close(self.opening)

		self.assertEqual(gate.check_closing(self.opening), {"clear": True, "blocking": []})
		self.assertTrue(frappe.db.get_value("POS Opening Entry", self.opening, "outbox_closing_requested_at"))

	def test_check_closing_without_request_is_read_only(self):
		self.assertIsNone(
			frappe.db.get_value("POS Opening Entry", self.opening, "outbox_closing_requested_at")
		)
		self.assertEqual(gate.check_closing(self.opening), {"clear": True, "blocking": []})
		self.assertIsNone(
			frappe.db.get_value("POS Opening Entry", self.opening, "outbox_closing_requested_at")
		)

	def test_close_without_device_is_idempotent(self):
		gate.request_close(self.opening)
		gate.close_without_device(self.opening, self.device_name, "First note")
		gate.close_without_device(self.opening, self.device_name, "Second note")
		entries = json.loads(frappe.db.get_value("POS Opening Entry", self.opening, "outbox_closed_without"))
		self.assertEqual(len(entries), 1)
		self.assertEqual(entries[0]["note"], "First note")

	def test_request_close_survives_rollback(self):
		gate.request_close(self.opening)
		frappe.db.rollback()

		self.assertTrue(frappe.db.get_value("POS Opening Entry", self.opening, "outbox_closing_requested_at"))

	def test_draft_save_does_not_request_close_or_block(self):
		self._heartbeat(waiting_count=2, waiting_amount=200.0, highest_seq_created=2)

		gate.validate_closing(frappe._dict(pos_opening_entry=self.opening, docstatus=0))

		self.assertIsNone(
			frappe.db.get_value("POS Opening Entry", self.opening, "outbox_closing_requested_at")
		)

	def test_waiting_blocks_close(self):
		self._heartbeat(waiting_count=2, waiting_amount=200.0, highest_seq_created=2)

		with self.assertRaises(frappe.ValidationError) as raised:
			gate.validate_closing(frappe._dict(pos_opening_entry=self.opening, docstatus=1))
		self.assertIn("2 sales waiting", str(raised.exception))

		result = gate.check_closing(self.opening)
		self.assertFalse(result["clear"])
		self.assertEqual(len(result["blocking"]), 1)
		blocking = result["blocking"][0]
		self.assertEqual(blocking["device"], self.device_name)
		self.assertEqual(blocking["code"], self.registration["code"])
		self.assertIn("2 sales waiting", blocking["reason"])

	def test_stale_clear_does_not_count(self):
		self._heartbeat(waiting_count=0, waiting_amount=0.0, highest_seq_created=0)
		session = self._session()
		self.assertIsNone(session.acked_stop_at)

		# even an explicit ack from before the close request must not clear the till
		frappe.db.set_value(
			"POS Device Session",
			session.name,
			"acked_stop_at",
			add_to_date(now_datetime(), minutes=-5),
			update_modified=False,
		)
		gate.request_close(self.opening)

		result = gate.check_closing(self.opening)
		self.assertFalse(result["clear"])
		self.assertEqual(len(result["blocking"]), 1)
		self.assertIn("has not confirmed it stopped selling", result["blocking"][0]["reason"])

	def test_ack_after_request_clears(self):
		gate.request_close(self.opening)
		self._heartbeat(waiting_count=0, waiting_amount=0.0, highest_seq_created=0)

		requested_at = frappe.db.get_value("POS Opening Entry", self.opening, "outbox_closing_requested_at")
		session = self._session()
		self.assertIsNotNone(session.acked_stop_at)
		self.assertGreaterEqual(get_datetime(session.acked_stop_at), get_datetime(requested_at))

		self.assertEqual(gate.check_closing(self.opening), {"clear": True, "blocking": []})

	def test_heartbeat_returns_stop_selling_after_request(self):
		before = self._heartbeat(waiting_count=0, waiting_amount=0.0, highest_seq_created=0)
		self.assertFalse(before["stop_selling"])

		gate.request_close(self.opening)

		after = self._heartbeat(waiting_count=0, waiting_amount=0.0, highest_seq_created=0)
		self.assertTrue(after["stop_selling"])

	def test_close_without_device_unblocks(self):
		gate.request_close(self.opening)
		self._heartbeat(waiting_count=2, waiting_amount=200.0, highest_seq_created=2)
		self.assertFalse(gate.check_closing(self.opening)["clear"])

		with self.assertRaises(frappe.ValidationError):
			gate.close_without_device(self.opening, self.device_name, "   ")

		gate.close_without_device(self.opening, self.device_name, "Till broken, sales noted")

		self.assertEqual(gate.check_closing(self.opening), {"clear": True, "blocking": []})
		entries = json.loads(frappe.db.get_value("POS Opening Entry", self.opening, "outbox_closed_without"))
		self.assertEqual(len(entries), 1)
		self.assertEqual(entries[0]["device"], self.device_name)
		self.assertEqual(entries[0]["user"], frappe.session.user)
		self.assertEqual(entries[0]["note"], "Till broken, sales noted")
		self.assertTrue(entries[0]["at"])

	def test_cancel_refused_while_blocked(self):
		gate.request_close(self.opening)
		self._heartbeat(waiting_count=1, waiting_amount=100.0, highest_seq_created=1)

		opening = frappe.get_doc("POS Opening Entry", self.opening)
		with self.assertRaises(frappe.ValidationError) as raised:
			opening.cancel()
		self.assertIn("sales waiting", str(raised.exception))
		self.assertEqual(frappe.db.get_value("POS Opening Entry", self.opening, "status"), "Open")

	def test_off_mode_skips_gate(self):
		frappe.db.set_single_value("POS Settings", "outbox_mode", "Off")
		try:
			self._heartbeat(waiting_count=2, waiting_amount=200.0, highest_seq_created=2)
			gate.validate_closing(frappe._dict(pos_opening_entry=self.opening, docstatus=1))
			self.assertIsNone(
				frappe.db.get_value("POS Opening Entry", self.opening, "outbox_closing_requested_at")
			)
		finally:
			frappe.db.set_single_value("POS Settings", "outbox_mode", "Safe")

	def test_alert_blocked_closings_after_two_hours(self):
		previous_emails = frappe.db.get_single_value("POS Settings", "alert_emails")
		frappe.db.set_single_value("POS Settings", "alert_emails", "")
		try:
			gate.request_close(self.opening)
			self._heartbeat(waiting_count=2, waiting_amount=250.0, highest_seq_created=2)

			# requested moments ago: too early to alert
			tasks.alert_blocked_closings()
			self.assertEqual(frappe.db.count("POS Sync Warning", {"device": self.device_name}), 0)

			frappe.db.set_value(
				"POS Opening Entry",
				self.opening,
				"outbox_closing_requested_at",
				add_to_date(now_datetime(), hours=-3),
				update_modified=False,
			)
			tasks.alert_blocked_closings()

			rows = frappe.get_all(
				"POS Sync Warning",
				filters={"device": self.device_name},
				fields=["warning_type", "dedupe_key", "amount", "severity", "pos_profile"],
			)
			by_type = {row.warning_type: row for row in rows}
			self.assertIn("closing_blocked", by_type)
			self.assertIn("till_silent_with_waiting", by_type)
			blocked = by_type["closing_blocked"]
			self.assertEqual(blocked.dedupe_key, f"blocked:{self.opening}:{self.device_name}")
			self.assertAlmostEqual(blocked.amount, 250.0, places=2)
			self.assertEqual(blocked.severity, "money_at_risk")
			self.assertEqual(blocked.pos_profile, self.profile.name)
			silent = by_type["till_silent_with_waiting"]
			self.assertAlmostEqual(silent.amount, 250.0, places=2)
			self.assertEqual(silent.severity, "money_at_risk")

			# rerun must not duplicate the open warnings
			tasks.alert_blocked_closings()
			self.assertEqual(frappe.db.count("POS Sync Warning", {"device": self.device_name}), len(rows))
		finally:
			frappe.db.set_single_value("POS Settings", "alert_emails", previous_emails or "")

	def test_submit_ends_synced_online_session_and_allows_close(self):
		self._heartbeat(waiting_count=0, waiting_amount=0.0, highest_seq_created=0)

		gate.validate_closing(frappe._dict(pos_opening_entry=self.opening, docstatus=1))

		session = self._session()
		self.assertIsNotNone(session.ended_at)
		self.assertEqual(session.end_reason, "closed")
		self.assertEqual(gate.check_closing(self.opening), {"clear": True, "blocking": []})

	def test_submit_blocks_when_unsynced_outbox_entry_exists(self):
		self._heartbeat(waiting_count=0, waiting_amount=0.0, highest_seq_created=0)
		self._add_outbox_entry(status="processing")

		with self.assertRaises(frappe.ValidationError) as raised:
			gate.validate_closing(frappe._dict(pos_opening_entry=self.opening, docstatus=1))
		self.assertIn("sales waiting to sync", str(raised.exception))
		self.assertIsNone(self._session().ended_at)

	def test_end_synced_sessions_skips_silent_device(self):
		self._heartbeat(waiting_count=0, waiting_amount=0.0, highest_seq_created=0)
		frappe.db.set_value(
			"POS Device Session",
			self._session().name,
			"last_seen",
			add_to_date(now_datetime(), minutes=-10),
			update_modified=False,
		)

		with self.assertRaises(frappe.ValidationError) as raised:
			gate.validate_closing(frappe._dict(pos_opening_entry=self.opening, docstatus=1))
		self.assertIn("has not confirmed it stopped selling", str(raised.exception))
		self.assertIsNone(self._session().ended_at)

	def test_can_close_restores_sessions_when_another_till_blocks(self):
		self._heartbeat(waiting_count=0, waiting_amount=0.0, highest_seq_created=0)
		other = self._register_other_device()
		self._heartbeat_device(other, waiting_count=1, waiting_amount=50.0, highest_seq_created=1)

		self.assertFalse(can_close(self.opening))

		self.assertIsNone(self._session().ended_at)
		self.assertIsNone(self._session(other["device"]).ended_at)
		self.assertFalse(gate.check_closing(self.opening)["clear"])

	def test_can_close_ends_sessions_when_clear(self):
		self._heartbeat(waiting_count=0, waiting_amount=0.0, highest_seq_created=0)

		self.assertTrue(can_close(self.opening))

		self.assertIsNotNone(self._session().ended_at)
		self.assertEqual(gate.check_closing(self.opening), {"clear": True, "blocking": []})

	def test_submit_ends_shared_opening_sessions_when_all_synced(self):
		self._heartbeat(waiting_count=0, waiting_amount=0.0, highest_seq_created=0)
		other = self._register_other_device()
		self._heartbeat_device(other, waiting_count=0, highest_seq_created=0)

		gate.validate_closing(frappe._dict(pos_opening_entry=self.opening, docstatus=1))

		self.assertIsNotNone(self._session().ended_at)
		self.assertIsNotNone(self._session(other["device"]).ended_at)
		self.assertEqual(gate.check_closing(self.opening), {"clear": True, "blocking": []})

	def test_shared_opening_one_waiting_till_blocks(self):
		self._heartbeat(waiting_count=0, waiting_amount=0.0, highest_seq_created=0)
		other = self._register_other_device()
		self._heartbeat_device(other, waiting_count=1, waiting_amount=50.0, highest_seq_created=1)

		with self.assertRaises(frappe.ValidationError) as raised:
			gate.validate_closing(frappe._dict(pos_opening_entry=self.opening, docstatus=1))
		self.assertIn("sales waiting to sync", str(raised.exception))
		self.assertFalse(gate.check_closing(self.opening)["clear"])

	def test_close_without_device_ends_session(self):
		gate.request_close(self.opening)
		self._heartbeat(waiting_count=2, waiting_amount=200.0, highest_seq_created=2)

		gate.close_without_device(self.opening, self.device_name, "Till broken, sales noted")

		session = self._session()
		self.assertIsNotNone(session.ended_at)
		self.assertEqual(session.end_reason, "closed_without_device")
		self.assertEqual(gate.check_closing(self.opening), {"clear": True, "blocking": []})

	def test_heartbeat_reopens_ended_session_with_waiting_sales(self):
		gate.request_close(self.opening)
		self._heartbeat(waiting_count=0, waiting_amount=0.0, highest_seq_created=0)
		gate.validate_closing(frappe._dict(pos_opening_entry=self.opening, docstatus=1))
		self.assertIsNotNone(self._session().ended_at)

		self._heartbeat(waiting_count=1, waiting_amount=100.0, highest_seq_created=1)

		session = self._session()
		self.assertIsNone(session.ended_at)
		self.assertFalse(gate.check_closing(self.opening)["clear"])
