import json
import uuid
from datetime import datetime, time, timedelta

import frappe
from frappe.utils import (
	add_to_date,
	convert_utc_to_system_timezone,
	get_datetime,
	getdate,
	now_datetime,
)

from pos_outbox import settings as outbox_settings
from pos_outbox import tasks
from pos_outbox.api.device import heartbeat, register_device, verify_device
from pos_outbox.ingest.canonical import payload_hash
from pos_outbox.tests.fixtures import OutboxFixtureBed

# sha256 of '{"a":"1","b":[{"x":"1.5","y":"z"}]}'
PAYLOAD_HASH_FIXTURE = "67329794277157d4420ba86e139830ec4e88708e9bb6b06819176719fb2fa5d0"


class TestDevice(OutboxFixtureBed):
	def _register(self, device_uuid, user_agent="pos_outbox-test", persisted=0):
		self.addCleanup(self._delete_device, device_uuid)
		return register_device(device_uuid, self.profile.name, user_agent, persisted)

	def _delete_device(self, device_uuid):
		# Roll back the test's uncommitted work first so cleanup never commits
		# devices that other tests left untracked in the same transaction.
		frappe.db.rollback()
		for table in ("POS Sync Warning", "POS Outbox Entry", "POS Device Session"):
			frappe.db.sql(f"delete from `tab{table}` where device=%s", (device_uuid,))
		frappe.db.sql("delete from `tabPOS Till Device` where name=%s", (device_uuid,))
		frappe.db.commit()

	@staticmethod
	def _new_uuid():
		return str(uuid.uuid4())

	def _next_code_number(self):
		existing = frappe.get_all("POS Till Device", filters={"company": self.profile.company}, pluck="code")
		numbers = []
		for code in existing:
			if code and code.startswith("T") and code[1:].isdigit():
				numbers.append(int(code[1:]))
		return max(numbers, default=0) + 1

	def _heartbeat(self, registration, opening_entry, secret=None, **overrides):
		args = {
			"device": registration["device"],
			"secret": secret or registration["secret"],
			"opening_entry": opening_entry,
			"waiting_count": 0,
			"waiting_amount": 0.0,
			"highest_seq_created": 0,
			"oldest_waiting": None,
			"build": "test-build",
			"schema_version": 1,
			"persisted": 0,
		}
		args.update(overrides)
		return heartbeat(**args)

	def test_register_assigns_sequential_codes(self):
		start = self._next_code_number()
		first_uuid = self._new_uuid()
		second_uuid = self._new_uuid()

		first = self._register(first_uuid)
		second = self._register(second_uuid)

		self.assertEqual(first["device"], first_uuid)
		self.assertEqual(second["device"], second_uuid)
		self.assertEqual(first["code"], f"T{start}")
		self.assertEqual(second["code"], f"T{start + 1}")
		self.assertEqual(first["highest_seq_accepted"], 0)
		self.assertEqual(second["highest_seq_accepted"], 0)
		self.assertTrue(first["secret"])
		self.assertTrue(second["secret"])

	def test_register_is_idempotent(self):
		device_uuid = self._new_uuid()
		first = self._register(device_uuid, user_agent="browser-one")
		second = self._register(device_uuid, user_agent="browser-two")

		self.assertEqual(first["device"], device_uuid)
		self.assertEqual(second["device"], device_uuid)
		self.assertEqual(second["code"], first["code"])
		self.assertNotEqual(second["secret"], first["secret"])
		self.assertEqual(frappe.db.count("POS Till Device", {"name": device_uuid}), 1)

	def test_reregister_existing_device_rotates_secret_without_warning(self):
		device_uuid = self._new_uuid()
		first = self._register(device_uuid, user_agent="browser-one")

		second = self._register(device_uuid, user_agent="browser-two")

		self.assertEqual(second["device"], first["device"])
		self.assertEqual(second["code"], first["code"])
		self.assertNotEqual(second["secret"], first["secret"])
		self.assertEqual(
			frappe.db.count("POS Sync Warning", {"warning_type": "device_clone", "device": device_uuid}),
			0,
		)

	def test_register_rejects_invalid_device_uuid(self):
		with self.assertRaises(frappe.ValidationError):
			self._register("not-a-uuid")

	def test_uuid_doctypes_use_portable_varchar_primary_keys(self):
		# autoname "UUID" asks MariaDB for a native uuid column (11.4+ only)
		# and fails the install on older MariaDB, e.g. Frappe Cloud benches.
		for doctype in ("POS Till Device", "POS Outbox Entry"):
			self.assertNotEqual(frappe.get_meta(doctype).autoname, "UUID")
			self.assertTrue(frappe.db.get_column_type(doctype, "name").startswith("varchar"))

	def test_register_device_rejects_guest_and_website_users(self):
		previous_user = frappe.session.user
		try:
			frappe.session.user = "Guest"
			with self.assertRaises(frappe.PermissionError):
				self._register(self._new_uuid())

			website_user = frappe.get_doc(
				{
					"doctype": "User",
					"email": f"pos_outbox_website_{uuid.uuid4().hex[:10]}@example.com",
					"first_name": "Website User",
				}
			).insert(ignore_permissions=True)
			self.addCleanup(
				frappe.delete_doc,
				"User",
				website_user.name,
				ignore_permissions=True,
				force=True,
			)
			self.assertEqual(website_user.user_type, "Website User")

			frappe.session.user = website_user.name
			with self.assertRaises(frappe.PermissionError):
				self._register(self._new_uuid())
		finally:
			frappe.session.user = previous_user

	def test_codes_never_reused(self):
		start = self._next_code_number()
		first = self._register(self._new_uuid())
		second = self._register(self._new_uuid())
		self.assertEqual(first["code"], f"T{start}")
		self.assertEqual(second["code"], f"T{start + 1}")

		frappe.db.set_value("POS Till Device", second["device"], "status", "Retired")
		third = self._register(self._new_uuid())

		self.assertEqual(third["code"], f"T{start + 2}")
		self.assertEqual(
			frappe.db.count(
				"POS Till Device",
				{"company": self.profile.company, "code": third["code"]},
			),
			1,
		)

	def test_two_companies_both_get_t1(self):
		second_company = "_Test Company 1"
		second_profile = self._create_profile_for_company(second_company)

		first = self._register(self._new_uuid())
		second = register_device(self._new_uuid(), second_profile.name, "pos_outbox-test")

		self.assertEqual(first["code"], "T1")
		self.assertEqual(second["code"], "T1")
		self.assertEqual(
			frappe.db.count("POS Till Device", {"company": self.profile.company, "code": "T1"}), 1
		)
		self.assertEqual(frappe.db.count("POS Till Device", {"company": second_company, "code": "T1"}), 1)

	def _create_profile_for_company(self, company):
		write_off = frappe.db.get_value(
			"Account",
			{"company": company, "is_group": 0, "root_type": "Expense", "disabled": 0},
			"name",
			order_by="creation",
		)
		profile_name = "OBOX Profile " + uuid.uuid4().hex[:10]
		return frappe.get_doc(
			{
				"doctype": "POS Profile",
				"name": profile_name,
				"pos_profile_name": profile_name,
				"company": company,
				"warehouse": frappe.db.get_value(
					"Warehouse",
					{"company": company, "is_group": 0, "disabled": 0},
					"name",
					order_by="creation",
				),
				"currency": frappe.db.get_value("Company", company, "default_currency"),
				"write_off_account": write_off,
				"write_off_cost_center": frappe.db.get_value(
					"Cost Center", {"company": company, "is_group": 0}, "name", order_by="creation"
				),
				"payments": [
					{
						"default": 1,
						"mode_of_payment": "Cash",
						"default_account": frappe.db.get_value(
							"Account",
							{"account_type": "Cash", "company": company, "is_group": 0},
							"name",
							order_by="creation",
						),
					}
				],
			}
		).insert(ignore_permissions=True)

	def test_verify_accepts_current_and_previous_secret(self):
		registration = self._register(self._new_uuid())
		opening_entry = self.open_pos()

		first_secret = registration["secret"]
		second_secret = self._heartbeat(registration, opening_entry, highest_seq_created=1)["secret"]
		self.assertNotEqual(second_secret, first_secret)

		self.assertEqual(verify_device(registration["device"], first_secret).name, registration["device"])
		self.assertEqual(verify_device(registration["device"], second_secret).name, registration["device"])

		third_secret = self._heartbeat(
			registration, opening_entry, secret=second_secret, highest_seq_created=1
		)["secret"]
		self.assertEqual(verify_device(registration["device"], second_secret).name, registration["device"])
		self.assertEqual(verify_device(registration["device"], third_secret).name, registration["device"])
		with self.assertRaises(frappe.AuthenticationError):
			verify_device(registration["device"], first_secret)

	def test_verify_rejects_stale_secret(self):
		registration = self._register(self._new_uuid())

		with self.assertRaises(frappe.AuthenticationError):
			verify_device(registration["device"], "not-the-real-secret")

	def test_verify_device_is_not_a_whitelisted_endpoint(self):
		self.assertNotIn(verify_device, frappe.whitelisted)

	def test_heartbeat_upserts_device_session(self):
		registration = self._register(self._new_uuid())
		opening_entry = self.open_pos()

		first = self._heartbeat(
			registration,
			opening_entry,
			waiting_count=1,
			waiting_amount=100.0,
			highest_seq_created=5,
			build="build-1",
			persisted=1,
		)
		self.assertIsInstance(first["server_time"], str)
		self.assertTrue(first["server_time"])
		self.assertEqual(first["stop_selling"], False)
		self.assertEqual(first["opening_status"], "Open")
		self.assertEqual(first["held_outcomes"], [])

		device_row = frappe.db.get_value(
			"POS Till Device",
			registration["device"],
			["highest_seq_created", "last_seen", "build", "persisted"],
			as_dict=True,
		)
		self.assertEqual(device_row.highest_seq_created, 5)
		self.assertIsNotNone(device_row.last_seen)
		self.assertEqual(device_row.build, "build-1")
		self.assertEqual(device_row.persisted, 1)

		oldest = "2026-12-19T10:00:00.000Z"
		second = self._heartbeat(
			registration,
			opening_entry,
			secret=first["secret"],
			waiting_count=2,
			waiting_amount=250.5,
			highest_seq_created=3,
			oldest_waiting=oldest,
			build="build-2",
			schema_version=1,
			persisted=1,
			storage_estimate={"usage": 1024},
		)
		self.assertEqual(second["opening_status"], "Open")

		sessions = frappe.get_all(
			"POS Device Session",
			filters={"device": registration["device"], "opening_entry": opening_entry},
			fields=[
				"name",
				"last_seen",
				"waiting_count",
				"waiting_amount",
				"highest_seq_created",
				"highest_seq_accepted",
				"oldest_waiting",
			],
		)
		self.assertEqual(len(sessions), 1)
		session = sessions[0]
		self.assertIsNotNone(session.last_seen)
		self.assertEqual(session.waiting_count, 2)
		self.assertEqual(session.waiting_amount, 250.5)
		self.assertEqual(session.highest_seq_created, 5)
		self.assertEqual(session.highest_seq_accepted, 0)
		self.assertEqual(
			session.oldest_waiting,
			convert_utc_to_system_timezone(get_datetime(oldest)).replace(tzinfo=None),
		)

		device_row = frappe.db.get_value(
			"POS Till Device",
			registration["device"],
			["highest_seq_created", "last_seen", "build"],
			as_dict=True,
		)
		self.assertEqual(device_row.highest_seq_created, 5)
		self.assertIsNotNone(device_row.last_seen)
		self.assertEqual(device_row.build, "build-2")

	def test_register_grants_free_slot(self):
		registration = self._register(self._new_uuid(), persisted=1)

		self.assertIs(registration["offline_slot"], True)
		row = frappe.db.get_value(
			"POS Till Device",
			registration["device"],
			["offline_slot", "slot_granted_at"],
			as_dict=True,
		)
		self.assertEqual(row.offline_slot, 1)
		self.assertIsNotNone(row.slot_granted_at)

	def test_first_registration_leaves_message_log_clean(self):
		previous_log = list(getattr(frappe.local, "message_log", []) or [])
		frappe.local.message_log = []
		self.addCleanup(setattr, frappe.local, "message_log", previous_log)

		device_uuid = self._new_uuid()
		registration = self._register(device_uuid)

		self.assertEqual(registration["device"], device_uuid)
		self.assertEqual(frappe.local.message_log, [])

	def test_no_slot_without_persistence(self):
		registration = self._register(self._new_uuid(), persisted=0)

		self.assertIs(registration["offline_slot"], False)
		self.assertEqual(frappe.db.get_value("POS Till Device", registration["device"], "offline_slot"), 0)
		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning",
				{"warning_type": "device_extra", "device": registration["device"]},
			),
			0,
		)

	def test_takeover_from_recent_clear_holder(self):
		opening = self.open_pos()
		holder = self._register(self._new_uuid(), persisted=1)
		self.assertIs(holder["offline_slot"], True)
		beat = self._heartbeat(holder, opening, persisted=1)
		self.assertIs(beat["offline_slot"], True)

		replacement = self._register(self._new_uuid(), persisted=1)

		self.assertIs(replacement["offline_slot"], True)
		self.assertEqual(frappe.db.get_value("POS Till Device", holder["device"], "offline_slot"), 0)
		self.assertEqual(frappe.db.get_value("POS Till Device", replacement["device"], "offline_slot"), 1)
		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning",
				{"warning_type": "device_extra", "device": replacement["device"]},
			),
			0,
		)

	def test_no_takeover_from_silent_or_waiting_holder(self):
		opening = self.open_pos()
		holder = self._register(self._new_uuid(), persisted=1)
		beat = self._heartbeat(holder, opening, persisted=1)

		frappe.db.set_value(
			"POS Till Device",
			holder["device"],
			"last_seen",
			add_to_date(now_datetime(), seconds=-600),
		)
		silent_new = self._register(self._new_uuid(), persisted=1)
		self.assertIs(silent_new["offline_slot"], False)
		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning",
				{"warning_type": "device_extra", "device": silent_new["device"]},
			),
			1,
		)
		repeat = self._register(silent_new["device"], persisted=1)
		self.assertIs(repeat["offline_slot"], False)
		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning",
				{"warning_type": "device_extra", "device": silent_new["device"]},
			),
			1,
		)
		self.assertEqual(frappe.db.get_value("POS Till Device", holder["device"], "offline_slot"), 1)

		waiting_beat = self._heartbeat(
			holder,
			opening,
			secret=beat["secret"],
			persisted=1,
			waiting_count=2,
			waiting_amount=200.0,
			highest_seq_created=2,
		)
		waiting_new = self._register(self._new_uuid(), persisted=1)
		self.assertIs(waiting_new["offline_slot"], False)
		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning",
				{"warning_type": "device_extra", "device": waiting_new["device"]},
			),
			1,
		)
		self.assertEqual(frappe.db.get_value("POS Till Device", holder["device"], "offline_slot"), 1)

		self._heartbeat(
			holder,
			opening,
			secret=waiting_beat["secret"],
			persisted=1,
			waiting_count=0,
			highest_seq_created=3,
		)
		unacked_new = self._register(self._new_uuid(), persisted=1)
		self.assertIs(unacked_new["offline_slot"], False)
		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning",
				{"warning_type": "device_extra", "device": unacked_new["device"]},
			),
			1,
		)
		self.assertEqual(frappe.db.get_value("POS Till Device", holder["device"], "offline_slot"), 1)

	def test_heartbeat_grants_slot_when_freed(self):
		from pos_outbox.api.actions import free_device_slot

		opening = self.open_pos()
		holder = self._register(self._new_uuid(), persisted=1)
		self.assertIs(holder["offline_slot"], True)
		online_only = self._register(self._new_uuid(), persisted=0)
		self.assertIs(online_only["offline_slot"], False)

		freed = free_device_slot(holder["device"])

		self.assertEqual(freed, {"device": holder["device"], "offline_slot": False})
		beat = self._heartbeat(online_only, opening, persisted=1)
		self.assertIs(beat["offline_slot"], True)
		self.assertEqual(frappe.db.get_value("POS Till Device", online_only["device"], "offline_slot"), 1)

	def test_persisted_zero_releases_slot(self):
		opening = self.open_pos()
		registration = self._register(self._new_uuid(), persisted=1)
		self.assertIs(registration["offline_slot"], True)
		beat = self._heartbeat(registration, opening, persisted=1)
		self.assertIs(beat["offline_slot"], True)

		released = self._heartbeat(registration, opening, secret=beat["secret"], persisted=0)

		self.assertIs(released["offline_slot"], False)
		row = frappe.db.get_value(
			"POS Till Device",
			registration["device"],
			["offline_slot", "slot_granted_at"],
			as_dict=True,
		)
		self.assertEqual(row.offline_slot, 0)
		self.assertIsNone(row.slot_granted_at)
		self.assertEqual(
			frappe.db.count(
				"POS Till Device",
				{"pos_profile": self.profile.name, "offline_slot": 1, "status": "Active"},
			),
			0,
		)

	def test_day_end_for_returns_next_midnight_after_opening_start(self):
		opening_entry = self.open_pos()
		frappe.db.set_value(
			"POS Opening Entry",
			opening_entry,
			"period_start_date",
			"2026-12-20 15:30:00",
			update_modified=False,
		)

		day_end = outbox_settings.day_end_for(opening_entry)

		self.assertIsInstance(day_end, datetime)
		self.assertEqual(day_end, datetime(2026, 12, 21, 0, 0))

	def test_heartbeat_returns_limit_day_end_and_anchor(self):
		previous_limit = frappe.db.get_value("POS Profile", self.profile.name, "offline_time_limit_hours")
		self.addCleanup(
			frappe.db.set_value,
			"POS Profile",
			self.profile.name,
			"offline_time_limit_hours",
			previous_limit,
		)
		frappe.db.set_value("POS Profile", self.profile.name, "offline_time_limit_hours", 2.0)

		registration = self._register(self._new_uuid())
		opening_entry = self.open_pos()
		opening_start = frappe.db.get_value("POS Opening Entry", opening_entry, "period_start_date")
		expected_day_end = datetime.combine(getdate(opening_start) + timedelta(days=1), time.min)

		beat = self._heartbeat(registration, opening_entry, persisted=1)

		self.assertEqual(beat["offline_limit_hours"], 2.0)
		self.assertEqual(datetime.fromisoformat(beat["day_end"]), expected_day_end)
		self.assertIsNotNone(beat["server_time"])

		session = frappe.db.get_value(
			"POS Device Session",
			{"device": registration["device"], "opening_entry": opening_entry},
			["time_limit_anchor", "delivered_limit_hours", "day_end"],
			as_dict=True,
		)
		self.assertEqual(get_datetime(session.time_limit_anchor), get_datetime(beat["server_time"]))
		self.assertEqual(session.delivered_limit_hours, 2.0)
		self.assertEqual(get_datetime(session.day_end), expected_day_end)

	def test_heartbeat_tolerates_opening_without_start_date(self):
		registration = self._register(self._new_uuid())
		opening_entry = self.open_pos()
		expected_limit = outbox_settings.offline_time_limit_hours(self.profile.name)
		frappe.db.set_value(
			"POS Opening Entry",
			opening_entry,
			"period_start_date",
			None,
			update_modified=False,
		)

		beat = self._heartbeat(registration, opening_entry, persisted=1)

		self.assertIsNone(beat["day_end"])
		self.assertEqual(beat["offline_limit_hours"], expected_limit)
		self.assertNotEqual(beat["secret"], registration["secret"])
		self.assertIsNotNone(beat["server_time"])
		self.assertEqual(beat["opening_status"], "Open")

		session = frappe.db.get_value(
			"POS Device Session",
			{"device": registration["device"], "opening_entry": opening_entry},
			["time_limit_anchor", "delivered_limit_hours", "day_end"],
			as_dict=True,
		)
		self.assertEqual(get_datetime(session.time_limit_anchor), get_datetime(beat["server_time"]))
		self.assertEqual(session.delivered_limit_hours, expected_limit)
		self.assertIsNone(session.day_end)

		device_row = frappe.db.get_value(
			"POS Till Device",
			registration["device"],
			["last_seen", "build"],
			as_dict=True,
		)
		self.assertEqual(get_datetime(device_row.last_seen), get_datetime(beat["server_time"]))
		self.assertEqual(device_row.build, "test-build")

		# A valid start date restores day_end on the next heartbeat.
		frappe.db.set_value(
			"POS Opening Entry",
			opening_entry,
			"period_start_date",
			now_datetime(),
			update_modified=False,
		)
		valid = self._heartbeat(registration, opening_entry, secret=beat["secret"], persisted=1)
		self.assertIsNotNone(valid["day_end"])
		self.assertEqual(datetime.fromisoformat(valid["day_end"]).hour, 0)
		self.assertEqual(datetime.fromisoformat(valid["day_end"]).minute, 0)

	def test_heartbeat_rejects_opening_of_another_profile(self):
		second_profile = self._create_profile_for_company("_Test Company 1")
		registration = self._register(self._new_uuid())
		opening = frappe.get_doc(
			{
				"doctype": "POS Opening Entry",
				"pos_profile": second_profile.name,
				"user": self.cashier,
				"company": "_Test Company 1",
				"period_start_date": get_datetime(),
				"balance_details": [{"mode_of_payment": "Cash"}],
			}
		).insert(ignore_permissions=True)
		self.addCleanup(
			frappe.delete_doc, "POS Opening Entry", opening.name, ignore_permissions=True, force=True
		)

		with self.assertRaises(frappe.ValidationError) as raised:
			self._heartbeat(registration, opening.name)
		self.assertIn("does not belong to this till's POS Profile", str(raised.exception))
		self.assertEqual(
			frappe.db.count(
				"POS Device Session",
				{"device": registration["device"], "opening_entry": opening.name},
			),
			0,
		)

	def test_heartbeat_clock_tamper_raises_warning_once(self):
		registration = self._register(self._new_uuid())
		opening_entry = self.open_pos()

		first = self._heartbeat(
			registration,
			opening_entry,
			client_events=[{"type": "clock_tamper", "at": "2026-12-26T10:00:00Z"}],
		)
		warnings = frappe.get_all(
			"POS Sync Warning",
			filters={"warning_type": "clock_tamper", "device": registration["device"]},
			fields=["name", "severity", "message", "what_to_do", "dedupe_key", "pos_profile"],
		)
		self.assertEqual(len(warnings), 1)
		warning = warnings[0]
		self.assertEqual(warning.severity, "money_at_risk")
		self.assertEqual(
			warning.message,
			f"Till {registration['code']} reported its clock was set back; offline selling stopped.",
		)
		self.assertTrue(warning.what_to_do)
		self.assertEqual(warning.dedupe_key, f"clock_tamper:{registration['device']}")
		self.assertEqual(warning.pos_profile, self.profile.name)

		second = self._heartbeat(
			registration,
			opening_entry,
			secret=first["secret"],
			client_events=json.dumps([{"type": "clock_tamper"}]),
		)
		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning",
				{"warning_type": "clock_tamper", "device": registration["device"]},
			),
			1,
		)

		# Unknown event types, non-dict items and malformed payloads never crash or duplicate.
		third = self._heartbeat(
			registration,
			opening_entry,
			secret=second["secret"],
			client_events=[{"type": "unknown_event"}, "not-a-dict", 42],
		)
		fourth = self._heartbeat(
			registration,
			opening_entry,
			secret=third["secret"],
			client_events="not valid json",
		)
		fifth = self._heartbeat(
			registration,
			opening_entry,
			secret=fourth["secret"],
			client_events=json.dumps({"type": "clock_tamper"}),
		)
		self.assertEqual(fifth["opening_status"], "Open")
		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning",
				{"warning_type": "clock_tamper", "device": registration["device"]},
			),
			1,
		)

	def test_detect_offline_time_limits_approaching_and_reached(self):
		registration = self._register(self._new_uuid(), persisted=1)
		opening_entry = self.open_pos()
		self.assertIs(registration["offline_slot"], True)

		self._heartbeat(
			registration,
			opening_entry,
			persisted=1,
			waiting_count=2,
			waiting_amount=150.0,
			highest_seq_created=2,
		)
		session_name = frappe.db.get_value(
			"POS Device Session",
			{"device": registration["device"], "opening_entry": opening_entry},
			"name",
		)
		self.assertTrue(session_name)
		self.assertEqual(frappe.db.get_value("POS Till Device", registration["device"], "offline_slot"), 1)

		# No anchor: the detector skips the session.
		frappe.db.set_value(
			"POS Device Session",
			session_name,
			{"time_limit_anchor": None, "delivered_limit_hours": 4.0},
			update_modified=False,
		)
		tasks.detect_offline_time_limits()
		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning",
				{"device": registration["device"], "warning_type": "time_limit_approaching"},
			),
			0,
		)
		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning",
				{"device": registration["device"], "warning_type": "time_limit_reached"},
			),
			0,
		)

		# Approaching: 20 minutes before the 4 h limit.
		frappe.db.set_value(
			"POS Device Session",
			session_name,
			{"time_limit_anchor": add_to_date(now_datetime(), hours=-3, minutes=-40)},
			update_modified=False,
		)
		tasks.detect_offline_time_limits()

		approaching = frappe.get_all(
			"POS Sync Warning",
			filters={
				"warning_type": "time_limit_approaching",
				"device": registration["device"],
			},
			fields=["name", "severity", "amount", "dedupe_key", "message", "what_to_do", "details"],
		)
		self.assertEqual(len(approaching), 1)
		self.assertEqual(approaching[0].severity, "money_at_risk")
		self.assertAlmostEqual(approaching[0].amount, 150.0, places=2)
		self.assertTrue(
			approaching[0].dedupe_key.startswith(
				f"time_limit_approaching:{registration['device']}:{opening_entry}:"
			)
		)
		self.assertTrue(approaching[0].message)
		self.assertTrue(approaching[0].what_to_do)

		# Repeat does not duplicate.
		tasks.detect_offline_time_limits()
		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning",
				{"device": registration["device"], "warning_type": "time_limit_approaching"},
			),
			1,
		)

		# Reached: at/after the 4 h limit.
		frappe.db.set_value(
			"POS Device Session",
			session_name,
			{"time_limit_anchor": add_to_date(now_datetime(), hours=-4, minutes=-1)},
			update_modified=False,
		)
		tasks.detect_offline_time_limits()

		reached = frappe.get_all(
			"POS Sync Warning",
			filters={
				"warning_type": "time_limit_reached",
				"device": registration["device"],
			},
			fields=["name", "severity", "dedupe_key", "message", "what_to_do"],
		)
		self.assertEqual(len(reached), 1)
		self.assertEqual(reached[0].severity, "information")
		self.assertTrue(
			reached[0].dedupe_key.startswith(f"time_limit_reached:{registration['device']}:{opening_entry}:")
		)
		self.assertTrue(reached[0].message)
		self.assertTrue(reached[0].what_to_do)

		tasks.detect_offline_time_limits()
		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning",
				{"device": registration["device"], "warning_type": "time_limit_reached"},
			),
			1,
		)
		self.assertEqual(
			frappe.db.count(
				"POS Sync Warning",
				{"device": registration["device"], "warning_type": "time_limit_approaching"},
			),
			1,
		)

	def test_payload_hash_is_key_order_independent(self):
		self.assertEqual(
			payload_hash({"a": 1, "b": [{"x": 1.5, "y": "z"}]}),
			PAYLOAD_HASH_FIXTURE,
		)
		self.assertEqual(
			payload_hash({"b": [{"y": "z", "x": 1.50}], "a": 1}),
			PAYLOAD_HASH_FIXTURE,
		)
