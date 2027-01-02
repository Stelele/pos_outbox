import json
import random
import threading
import uuid
from unittest.mock import patch

import frappe
from erpnext.accounts.doctype.pos_closing_entry.pos_closing_entry import make_closing_entry_from_opening
from frappe.utils import get_datetime, getdate, now_datetime

from pos_outbox import gate
from pos_outbox import warnings as warnings_lib
from pos_outbox.api import actions
from pos_outbox.api import device as device_api
from pos_outbox.api import warnings as warnings_api
from pos_outbox.api.device import heartbeat
from pos_outbox.ingest.core import ingest_one
from pos_outbox.tests.fixtures import ROLES
from pos_outbox.tests.ingest_bed import IngestFixtureBed


class TestActions(IngestFixtureBed):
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

	def _held_warning(self, entry):
		row = frappe.db.get_value("POS Outbox Entry", entry["uuid"], ["warning", "status"], as_dict=True)
		self.assertEqual(row.status, "held")
		self.assertTrue(row.warning)
		return row.warning

	def _close_opening_directly(self):
		frappe.db.set_value("POS Opening Entry", self.opening, "status", "Closed")
		frappe.db.commit()

	def test_release_after_fix_creates_one_invoice(self):
		frappe.db.set_value("Item", self.item_code, "disabled", 1)
		self.addCleanup(self._enable_item)
		entry = self.make_entry(seq=1)

		result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(result["status"], "held")
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)
		warning = self._held_warning(entry)

		detail = warnings_api.get_sync_warning_detail(warning)
		self.assertEqual(detail["name"], warning)
		held = detail["held_entry"]
		self.assertEqual(held["uuid"], entry["uuid"])
		self.assertEqual([item["item_code"] for item in held["items"]], [self.item_code])
		self.assertAlmostEqual(held["items"][0]["qty"], 1.0)
		self.assertEqual(held["payments"][0]["mode_of_payment"], "Cash")
		self.assertAlmostEqual(held["payments"][0]["amount"], 100.0)
		self.assertAlmostEqual(held["totals"]["total"], 100.0)
		self.assertAlmostEqual(held["totals"]["paid"], 100.0)

		frappe.db.set_value("Item", self.item_code, "disabled", 0)
		frappe.db.commit()

		released = actions.release_held(warning)
		self.assertEqual(released["status"], "released")
		invoice_name = released["invoice"]
		self.assertTrue(invoice_name)
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 1)
		invoice = frappe.get_doc("POS Invoice", invoice_name)
		self.assertEqual(invoice.docstatus, 1)

		row = frappe.db.get_value(
			"POS Sync Warning",
			warning,
			["status", "resolved_by", "resolved_at", "pos_invoice"],
			as_dict=True,
		)
		self.assertEqual(row.status, "released")
		self.assertEqual(row.resolved_by, frappe.session.user)
		self.assertIsNotNone(row.resolved_at)
		self.assertEqual(row.pos_invoice, invoice_name)

		entry_row = frappe.db.get_value(
			"POS Outbox Entry",
			entry["uuid"],
			["status", "pos_invoice", "outcome_delivered"],
			as_dict=True,
		)
		self.assertEqual(entry_row.status, "accepted")
		self.assertEqual(entry_row.pos_invoice, invoice_name)
		self.assertEqual(entry_row.outcome_delivered, 0)

		with self.assertRaises(frappe.ValidationError) as raised:
			actions.release_held(warning)
		self.assertIn("already released", str(raised.exception))
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 1)

	def _enable_item(self):
		frappe.db.set_value("Item", self.item_code, "disabled", 0)
		frappe.db.commit()

	def test_release_accepting_till_figures(self):
		payload = self.snapshot(payments=[("Cash", 90)])
		entry = self.make_entry(seq=1, payload=payload)

		result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(result["status"], "held")
		self.assertIn("does not match", result["message"] or "")
		warning = self._held_warning(entry)

		released = actions.release_held(warning, accept_till_figures=1)
		self.assertEqual(released["status"], "released")
		invoice = frappe.get_doc("POS Invoice", released["invoice"])
		self.assertEqual(invoice.docstatus, 1)
		self.assertAlmostEqual(invoice.write_off_amount, 10.0, places=2)
		self.assertEqual(invoice.write_off_account, self.profile.write_off_account)
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 1)
		self.assertEqual(frappe.db.get_value("POS Sync Warning", warning, "status"), "released")

	def test_post_into_today_after_session_closed(self):
		entry = self.make_entry(seq=1)
		self._close_opening_directly()
		result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(result["status"], "held")
		self.assertIn("not open", (result["message"] or "").lower())
		warning = self._held_warning(entry)

		from frappe.core.doctype.user_permission.test_user_permission import create_user

		new_cashier = create_user(
			f"pos_outbox_cashier{random.randint(100000, 999999)}@example.com", *ROLES
		).name
		frappe.db.commit()
		self.assertNotEqual(new_cashier, self.cashier)
		new_opening = self.open_pos(user=new_cashier)
		frappe.db.commit()

		posted = actions.post_into_today(warning)
		self.assertEqual(posted["status"], "posted")
		invoice = frappe.get_doc("POS Invoice", posted["invoice"])
		self.assertEqual(invoice.docstatus, 1)
		self.assertEqual(invoice.late_sale, 1)
		self.assertEqual(invoice.till_receipt_no, entry["till_receipt_no"])
		self.assertEqual(get_datetime(invoice.till_sale_time), get_datetime(entry["sale_time"]))
		self.assertEqual(invoice.owner, new_cashier)
		self.assertEqual(invoice.pos_outbox_id, entry["uuid"])
		self.assertEqual(getdate(invoice.posting_date), getdate(now_datetime()))

		closing = make_closing_entry_from_opening(frappe.get_doc("POS Opening Entry", new_opening))
		self.assertIn(invoice.name, [row.pos_invoice for row in closing.pos_invoices])

		entry_row = frappe.db.get_value(
			"POS Outbox Entry",
			entry["uuid"],
			["status", "pos_invoice", "outcome_delivered"],
			as_dict=True,
		)
		self.assertEqual(entry_row.status, "accepted")
		self.assertEqual(entry_row.pos_invoice, invoice.name)
		self.assertEqual(entry_row.outcome_delivered, 0)
		warning_row = frappe.db.get_value(
			"POS Sync Warning",
			warning,
			["status", "resolved_by", "resolved_at", "pos_invoice"],
			as_dict=True,
		)
		self.assertEqual(warning_row.status, "posted")
		self.assertEqual(warning_row.resolved_by, frappe.session.user)
		self.assertIsNotNone(warning_row.resolved_at)
		self.assertEqual(warning_row.pos_invoice, invoice.name)

	def test_release_held_keeps_entry_lock(self):
		frappe.db.set_value("Item", self.item_code, "disabled", 1)
		self.addCleanup(self._enable_item)
		entry = self.make_entry(seq=1)
		result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(result["status"], "held")
		warning = self._held_warning(entry)
		frappe.db.set_value("Item", self.item_code, "disabled", 0)
		frappe.db.commit()

		with patch.object(actions, "ingest_one", wraps=ingest_one) as wrapped:
			released = actions.release_held(warning)

		self.assertEqual(released["status"], "released")
		self.assertTrue(wrapped.call_args.kwargs["already_locked"])

	def test_release_held_restores_held_without_retrying_locked_entry(self):
		frappe.db.set_value("Item", self.item_code, "disabled", 1)
		self.addCleanup(self._enable_item)
		entry = self.make_entry(seq=1)
		result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(result["status"], "held")
		warning = self._held_warning(entry)

		in_progress = {"uuid": entry["uuid"], "status": "in_progress", "message": "busy"}
		with patch.object(actions, "ingest_one", return_value=in_progress) as mocked:
			result = actions.release_held(warning)

		self.assertEqual(mocked.call_count, 1)
		self.assertEqual(result["status"], "open")
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", entry["uuid"], "status"), "held")
		self.assertEqual(frappe.db.get_value("POS Sync Warning", warning, "status"), "open")

	def test_release_held_failure_keeps_warning_open_and_entry_held(self):
		frappe.db.set_value("Item", self.item_code, "disabled", 1)
		self.addCleanup(self._enable_item)
		entry = self.make_entry(seq=1)
		result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(result["status"], "held")
		warning = self._held_warning(entry)

		# The item stays disabled, so the release attempt fails again.
		result = actions.release_held(warning)

		self.assertEqual(result["status"], "open")
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", entry["uuid"], "status"), "held")
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)
		self.assertEqual(frappe.db.get_value("POS Sync Warning", warning, "status"), "open")

	def test_post_without_open_session_errors(self):
		entry = self.make_entry(seq=1)
		self._close_opening_directly()
		result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(result["status"], "held")
		warning = self._held_warning(entry)

		with self.assertRaises(frappe.ValidationError) as raised:
			actions.post_into_today(warning)
		self.assertIn(f"No open session for {self.profile.name}", str(raised.exception))
		self.assertEqual(frappe.db.get_value("POS Sync Warning", warning, "status"), "open")
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", entry["uuid"], "status"), "held")
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)
		frappe.db.rollback()

	def test_closing_blockers_lists_blocking_till(self):
		gate.request_close(self.opening)
		self._heartbeat(waiting_count=1, waiting_amount=100.0, highest_seq_created=1)

		result = actions.closing_blockers(self.opening)
		self.assertFalse(result["clear"])
		self.assertEqual(len(result["blocking"]), 1)
		blocking = result["blocking"][0]
		self.assertEqual(blocking["device"], self.device_name)
		self.assertEqual(blocking["code"], self.registration["code"])
		self.assertIn("1 sales waiting", blocking["reason"])

	def test_closing_blockers_does_not_request_close(self):
		self.addCleanup(self._clear_close_request)
		self._heartbeat(waiting_count=1, waiting_amount=100.0, highest_seq_created=1)
		self.assertIsNone(
			frappe.db.get_value("POS Opening Entry", self.opening, "outbox_closing_requested_at")
		)

		result = actions.closing_blockers(self.opening)
		self.assertEqual(result, {"clear": True, "blocking": []})
		self.assertIsNone(
			frappe.db.get_value("POS Opening Entry", self.opening, "outbox_closing_requested_at")
		)

	def test_closing_blockers_requires_manager_role(self):
		from frappe.core.doctype.user_permission.test_user_permission import create_user

		non_manager = create_user(
			f"pos_outbox_nomgr{random.randint(100000, 999999)}@example.com", "Accounts User"
		).name
		self.addCleanup(frappe.delete_doc, "User", non_manager, ignore_permissions=True, force=True)
		previous_user = frappe.session.user
		frappe.session.user = non_manager
		try:
			with self.assertRaises(frappe.PermissionError):
				actions.closing_blockers(self.opening)
		finally:
			frappe.session.user = previous_user

	def test_close_without_device_requires_note(self):
		with self.assertRaises(frappe.ValidationError):
			actions.close_without_device(self.opening, self.device_name, "   ")

		result = actions.close_without_device(self.opening, self.device_name, "Till broken, sales noted")
		self.assertIsNone(result)
		frappe.db.rollback()
		entries = json.loads(frappe.db.get_value("POS Opening Entry", self.opening, "outbox_closed_without"))
		self.assertEqual(len(entries), 1)
		self.assertEqual(entries[0]["device"], self.device_name)
		self.assertEqual(entries[0]["user"], frappe.session.user)
		self.assertEqual(entries[0]["note"], "Till broken, sales noted")
		self.assertTrue(entries[0]["at"])

	def test_actions_require_manager_role(self):
		from frappe.core.doctype.user_permission.test_user_permission import create_user

		payload = self.snapshot(payments=[("Cash", 90)])
		entry = self.make_entry(seq=1, payload=payload)
		result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(result["status"], "held")
		warning = self._held_warning(entry)

		non_manager = create_user(
			f"pos_outbox_nomgr{random.randint(100000, 999999)}@example.com", "Accounts User"
		).name
		self.addCleanup(frappe.delete_doc, "User", non_manager, ignore_permissions=True, force=True)
		previous_user = frappe.session.user
		frappe.session.user = non_manager
		try:
			with self.assertRaises(frappe.PermissionError):
				actions.release_held(warning)
			with self.assertRaises(frappe.PermissionError):
				actions.post_into_today(warning)
			with self.assertRaises(frappe.PermissionError):
				actions.close_without_device(self.opening, self.device_name, "note")
			with self.assertRaises(frappe.PermissionError):
				actions.mark_checked(warning, "checked")
			with self.assertRaises(frappe.PermissionError):
				actions.add_note(warning, "noted")
			with self.assertRaises(frappe.PermissionError):
				warnings_api.get_sync_warnings(self.profile.company)
		finally:
			frappe.session.user = previous_user

	def test_free_device_slot_requires_manager(self):
		from frappe.core.doctype.user_permission.test_user_permission import create_user

		frappe.db.set_value(
			"POS Till Device",
			self.device_name,
			{"offline_slot": 1, "slot_granted_at": now_datetime()},
		)
		frappe.db.commit()
		non_manager = create_user(
			f"pos_outbox_nomgr{random.randint(100000, 999999)}@example.com", "Accounts User"
		).name
		self.addCleanup(frappe.delete_doc, "User", non_manager, ignore_permissions=True, force=True)
		previous_user = frappe.session.user
		frappe.session.user = non_manager
		try:
			with self.assertRaises(frappe.PermissionError):
				actions.free_device_slot(self.device_name)
			self.assertEqual(frappe.db.get_value("POS Till Device", self.device_name, "offline_slot"), 1)
		finally:
			frappe.session.user = previous_user

		result = actions.free_device_slot(self.device_name, "Old till replaced")

		self.assertEqual(result, {"device": self.device_name, "offline_slot": False})
		row = frappe.db.get_value(
			"POS Till Device",
			self.device_name,
			["offline_slot", "slot_granted_at"],
			as_dict=True,
		)
		self.assertEqual(row.offline_slot, 0)
		self.assertIsNone(row.slot_granted_at)

	def test_till_sync_status_shape(self):
		oldest = "2026-12-19 10:00:00"
		gate.request_close(self.opening)
		self.addCleanup(self._clear_close_request)
		self._heartbeat(
			waiting_count=2,
			waiting_amount=250.0,
			highest_seq_created=2,
			oldest_waiting=oldest,
		)
		warning = warnings_lib.raise_warning(
			"long_unsynced",
			message="Till T1 still has sales waiting.",
			what_to_do="Check the till connection.",
			pos_profile=self.profile.name,
			device=self.device_name,
			amount=250.0,
		)

		statuses = warnings_api.get_till_sync_status(self.profile.company)
		row = next(item for item in statuses if item["device"] == self.device_name)
		self.assertEqual(row["code"], self.registration["code"])
		self.assertEqual(row["profile"], self.profile.name)
		self.assertIsNotNone(row["last_seen"])
		self.assertEqual(row["waiting_count"], 2)
		self.assertAlmostEqual(row["waiting_amount"], 250.0, places=2)
		self.assertEqual(get_datetime(row["oldest_waiting"]), get_datetime(oldest))
		self.assertEqual(len(row["blocked_openings"]), 1)
		blocked = row["blocked_openings"][0]
		self.assertEqual(blocked["opening_entry"], self.opening)
		self.assertIn("2 sales waiting", blocked["reason"])

		listing = warnings_api.get_sync_warnings(self.profile.company)
		self.assertIn(warning, [item["name"] for item in listing["warnings"]])
		self.assertGreaterEqual(listing["counts"]["open"], 1)
		listed = next(item for item in listing["warnings"] if item["name"] == warning)
		self.assertEqual(listed["device_code"], self.registration["code"])
		self.assertEqual(listed["pos_profile"], self.profile.name)
		filtered = warnings_api.get_sync_warnings(
			self.profile.company, status="checked", warning_type="long_unsynced"
		)
		self.assertNotIn(warning, [item["name"] for item in filtered["warnings"]])
		self.assertIn("open", filtered["counts"])

		checked = actions.mark_checked(warning, "Checked the till")
		self.assertEqual(checked["status"], "checked")
		checked_row = frappe.db.get_value(
			"POS Sync Warning",
			warning,
			["status", "note", "resolved_by", "resolved_at"],
			as_dict=True,
		)
		self.assertEqual(checked_row.status, "checked")
		self.assertEqual(checked_row.note, "Checked the till")
		self.assertEqual(checked_row.resolved_by, frappe.session.user)
		self.assertIsNotNone(checked_row.resolved_at)

		note_warning = warnings_lib.raise_warning(
			"seq_gap",
			message="Till T1 is missing a receipt number.",
			what_to_do="Add a note explaining the gap.",
			pos_profile=self.profile.name,
			device=self.device_name,
			dedupe_key=f"gap:{self.device_name}:9-9",
		)
		noted = actions.add_note(note_warning, "  Receipt lost, sale voided at till.  ")
		self.assertEqual(noted["status"], "noted")
		noted_row = frappe.db.get_value(
			"POS Sync Warning",
			note_warning,
			["status", "note", "resolved_by", "resolved_at"],
			as_dict=True,
		)
		self.assertEqual(noted_row.status, "noted")
		self.assertEqual(noted_row.note, "Receipt lost, sale voided at till.")
		self.assertEqual(noted_row.resolved_by, frappe.session.user)
		self.assertIsNotNone(noted_row.resolved_at)
		with self.assertRaises(frappe.ValidationError):
			actions.add_note(warning, "   ")

	def _clear_close_request(self):
		frappe.db.set_value("POS Opening Entry", self.opening, "outbox_closing_requested_at", None)
		frappe.db.commit()

	def test_heartbeat_delivers_held_outcome_once(self):
		payload = self.snapshot(payments=[("Cash", 90)])
		entry = self.make_entry(seq=1, payload=payload)
		result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(result["status"], "held")
		warning = self._held_warning(entry)

		released = actions.release_held(warning, accept_till_figures=1)
		self.assertEqual(released["status"], "released")

		first = self._heartbeat()
		self.assertEqual(len(first["held_outcomes"]), 1)
		outcome = first["held_outcomes"][0]
		self.assertEqual(outcome["uuid"], entry["uuid"])
		self.assertEqual(outcome["status"], "accepted")
		self.assertEqual(outcome["invoice"], released["invoice"])
		self.assertTrue(outcome.get("resolved_at"))
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", entry["uuid"], "outcome_delivered"), 1)

		second = self._heartbeat()
		self.assertEqual(second["held_outcomes"], [])

	def test_post_into_today_rejects_non_held_entry(self):
		payload = self.snapshot(payments=[("Cash", 90)])
		entry = self.make_entry(seq=1, payload=payload)
		result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(result["status"], "held")
		warning = self._held_warning(entry)

		frappe.db.set_value("POS Outbox Entry", entry["uuid"], "status", "processing")
		frappe.db.commit()
		with self.assertRaises(frappe.ValidationError) as raised:
			actions.post_into_today(warning)
		self.assertIn("processing", str(raised.exception))
		self.assertIn("cannot be posted", str(raised.exception))
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)
		self.assertEqual(frappe.db.get_value("POS Sync Warning", warning, "status"), "open")

		frappe.db.set_value("POS Outbox Entry", entry["uuid"], "status", "accepted")
		frappe.db.commit()
		with self.assertRaises(frappe.ValidationError) as raised:
			actions.post_into_today(warning)
		self.assertIn("already been posted", str(raised.exception))
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 0)

	def test_concurrent_release_and_post_create_one_invoice(self):
		frappe.db.set_value("Item", self.item_code, "disabled", 1)
		self.addCleanup(self._enable_item)
		entry = self.make_entry(seq=1)
		result = ingest_one(entry, self.device, interactive=False)
		self.assertEqual(result["status"], "held")
		warning = self._held_warning(entry)
		frappe.db.set_value("Item", self.item_code, "disabled", 0)
		frappe.db.commit()

		barrier = threading.Barrier(2)
		site = frappe.local.site
		results = []
		errors = []
		collect_lock = threading.Lock()

		def run_action(action, *args):
			frappe.init(site)
			frappe.connect()
			try:
				frappe.session.user = "Administrator"
				barrier.wait(timeout=10)
				action_result = action(*args)
				with collect_lock:
					results.append(action_result)
			except Exception as exc:
				with collect_lock:
					errors.append(exc)
			finally:
				try:
					frappe.db.rollback()
				finally:
					try:
						frappe.db.close()
					finally:
						frappe.destroy()

		threads = [
			threading.Thread(target=run_action, args=(actions.release_held, warning)),
			threading.Thread(target=run_action, args=(actions.post_into_today, warning)),
		]
		for thread in threads:
			thread.start()
		for thread in threads:
			thread.join(timeout=30)

		self.assertTrue(all(not thread.is_alive() for thread in threads))
		self.assertEqual(len(results), 1, errors)
		self.assertEqual(len(errors), 1, errors)
		self.assertIsInstance(errors[0], frappe.ValidationError)
		self.assertIn(results[0]["status"], ("released", "posted"))

		frappe.db.commit()
		entry_row = frappe.db.get_value(
			"POS Outbox Entry",
			entry["uuid"],
			["status", "pos_invoice"],
			as_dict=True,
		)
		self.assertEqual(entry_row.status, "accepted")
		self.assertEqual(entry_row.pos_invoice, results[0]["invoice"])
		self.assertEqual(frappe.db.count("POS Invoice", {"pos_outbox_id": entry["uuid"]}), 1)
		self.assertEqual(
			frappe.db.get_value("POS Sync Warning", warning, "status"),
			results[0]["status"],
		)

	def test_heartbeat_delivers_only_selected_outcomes(self):
		first_entry = str(uuid.uuid4())
		second_entry = str(uuid.uuid4())
		now = now_datetime()
		for name, seq, delivered in (
			(first_entry, 1, 0),
			(second_entry, 2, 1),
		):
			frappe.db.sql(
				"""insert into `tabPOS Outbox Entry`
				(`name`, `creation`, `modified`, `modified_by`, `owner`, `docstatus`, `idx`,
				 `device`, `seq`, `till_receipt_no`, `user`, `opening_entry`, `pos_profile`,
				 `schema_version`, `payload_hash`, `payload`, `mode`, `sale_time`,
				 `status`, `attempts`, `outcome_delivered`)
				values (%s, %s, %s, 'Administrator', 'Administrator', 0, 0, %s, %s, %s, %s, %s,
				        %s, 1, %s, '{}', 'online', %s, 'held', 0, %s)""",
				(
					name,
					now,
					now,
					self.device_name,
					seq,
					f"{self.registration['code']}-{seq:06d}",
					self.cashier,
					self.opening,
					self.profile.name,
					f"hash-{seq}",
					now,
					delivered,
				),
			)
		frappe.db.commit()

		original_select = device_api._pending_held_outcomes

		def racing_select(device):
			rows = original_select(device)
			# A new outcome becomes undelivered after the SELECT snapshot, before
			# the heartbeat writes delivered flags; it must wait for the next beat.
			frappe.db.sql(
				"""update `tabPOS Outbox Entry`
				   set outcome_delivered=0, modified=%s where name=%s""",
				(now_datetime(), second_entry),
			)
			return rows

		with patch("pos_outbox.api.device._pending_held_outcomes", side_effect=racing_select):
			first = self._heartbeat()
		self.assertEqual(
			first["held_outcomes"],
			[{"uuid": first_entry, "status": "held", "invoice": None}],
		)
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", first_entry, "outcome_delivered"), 1)
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", second_entry, "outcome_delivered"), 0)

		second = self._heartbeat()
		self.assertEqual(
			second["held_outcomes"],
			[{"uuid": second_entry, "status": "held", "invoice": None}],
		)
		self.assertEqual(frappe.db.get_value("POS Outbox Entry", second_entry, "outcome_delivered"), 1)
