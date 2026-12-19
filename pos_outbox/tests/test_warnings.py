import json
import uuid
from contextlib import contextmanager
from unittest.mock import patch

import frappe
from frappe.utils import add_to_date, now_datetime

from pos_outbox.tests.ingest_bed import IngestFixtureBed

MONEY_AT_RISK = {
	"seq_gap",
	"seq_reuse",
	"till_wiped",
	"device_clone",
	"device_extra",
	"held",
	"late_sale",
	"rule_violation",
	"void_after_ingest",
	"clock_tamper",
	"time_limit_approaching",
	"closing_blocked",
	"till_silent_with_waiting",
}
INFORMATION = {
	"negative_stock",
	"price_mismatch",
	"long_unsynced",
	"time_limit_reached",
}


@contextmanager
def alert_emails_setting(value):
	previous = frappe.db.get_single_value("POS Settings", "alert_emails")
	try:
		frappe.db.set_single_value("POS Settings", "alert_emails", value)
		yield
	finally:
		frappe.db.rollback()
		frappe.db.set_single_value("POS Settings", "alert_emails", previous or "")
		frappe.db.commit()


class TestWarnings(IngestFixtureBed):
	def _insert_accepted_entry(self, seq, age_minutes=45, status="accepted"):
		old = add_to_date(now_datetime(), minutes=-age_minutes)
		name = str(uuid.uuid4())
		frappe.db.sql(
			"""insert into `tabPOS Outbox Entry`
			(`name`, `creation`, `modified`, `modified_by`, `owner`, `docstatus`, `idx`,
			 `device`, `seq`, `till_receipt_no`, `user`, `opening_entry`, `pos_profile`,
			 `schema_version`, `payload_hash`, `payload`, `mode`, `status`, `attempts`,
			 `outcome_delivered`)
			values (%s, %s, %s, 'Administrator', 'Administrator', 0, 0, %s, %s, %s, %s, %s, %s,
			        1, %s, '{}', 'online', %s, 1, 1)""",
			(
				name,
				old,
				old,
				self.device_name,
				seq,
				f"{self.registration['code']}-{seq:06d}",
				self.cashier,
				self.opening,
				self.profile.name,
				f"hash-{seq}",
				status,
			),
		)
		return name

	def test_severity_table_matches_spec(self):
		from pos_outbox.warnings import SEVERITY

		self.assertEqual(
			{key for key, value in SEVERITY.items() if value == "money_at_risk"},
			MONEY_AT_RISK,
		)
		self.assertEqual(
			{key for key, value in SEVERITY.items() if value == "information"},
			INFORMATION,
		)
		self.assertEqual(set(SEVERITY), MONEY_AT_RISK | INFORMATION)

	def test_unknown_type_raises(self):
		from pos_outbox import warnings

		with self.assertRaises(ValueError):
			warnings.raise_warning("not_a_warning_type", message="x", what_to_do="y")

	def test_dedupe_returns_existing(self):
		from pos_outbox import warnings

		with alert_emails_setting(""):
			dedupe_key = f"seq_reuse:{self.device_name}:1"
			first = warnings.raise_warning(
				"seq_reuse",
				message="Sequence 1 was reused.",
				what_to_do="Check the till numbering.",
				pos_profile=self.profile.name,
				device=self.device_name,
				cashier=self.cashier,
				details={"seq": 1},
				dedupe_key=dedupe_key,
			)
			self.assertTrue(first)
			second = warnings.raise_warning(
				"seq_reuse",
				message="Sequence 1 was reused again.",
				what_to_do="Check the till numbering.",
				device=self.device_name,
				dedupe_key=dedupe_key,
			)
			self.assertEqual(second, first)
			self.assertEqual(frappe.db.count("POS Sync Warning", {"dedupe_key": dedupe_key}), 1)

			frappe.db.set_value("POS Sync Warning", first, "status", "checked")
			third = warnings.raise_warning(
				"seq_reuse",
				message="Sequence 1 was reused after the first warning closed.",
				what_to_do="Check the till numbering.",
				device=self.device_name,
				dedupe_key=dedupe_key,
			)
			self.assertTrue(third)
			self.assertNotEqual(third, first)
			self.assertEqual(frappe.db.count("POS Sync Warning", {"dedupe_key": dedupe_key}), 2)

			without_key_a = warnings.raise_warning(
				"held", message="Held one.", what_to_do="Review.", device=self.device_name
			)
			without_key_b = warnings.raise_warning(
				"held", message="Held two.", what_to_do="Review.", device=self.device_name
			)
			self.assertNotEqual(without_key_a, without_key_b)

	def test_money_at_risk_emails_once(self):
		from pos_outbox import warnings

		with alert_emails_setting("a@x.test\nb@x.test"), patch("frappe.sendmail") as sendmail:
			name = warnings.raise_warning(
				"held",
				message="Sale held at till.",
				what_to_do="Release the sale from the dashboard.",
				pos_profile=self.profile.name,
				device=self.device_name,
				cashier=self.cashier,
				amount=100.0,
				till_receipt_no=f"{self.registration['code']}-000001",
				dedupe_key=f"held:{self.device_name}:1",
			)
			self.assertTrue(name)
			sendmail.assert_not_called()

			frappe.db.commit()

			sendmail.assert_called_once()
			kwargs = sendmail.call_args.kwargs
			self.assertEqual(kwargs["recipients"], ["a@x.test", "b@x.test"])
			self.assertEqual(kwargs["subject"], "[POS] Sale held at till.")
			self.assertIs(kwargs["now"], False)
			self.assertIn("Release the sale from the dashboard.", kwargs["message"])
			self.assertEqual(frappe.db.get_value("POS Sync Warning", name, "emailed"), 1)

			# the same open warning again must not send a second email
			again = warnings.raise_warning(
				"held",
				message="Sale held at till (duplicate).",
				what_to_do="Release the sale from the dashboard.",
				pos_profile=self.profile.name,
				device=self.device_name,
				dedupe_key=f"held:{self.device_name}:1",
			)
			self.assertEqual(again, name)
			frappe.db.commit()
			sendmail.assert_called_once()

	def test_information_not_emailed(self):
		from pos_outbox import warnings

		with alert_emails_setting("a@x.test"), patch("frappe.sendmail") as sendmail:
			name = warnings.raise_warning(
				"long_unsynced",
				message="Till has sales waiting for 3 hours.",
				what_to_do="Check the till connection.",
				pos_profile=self.profile.name,
				device=self.device_name,
				amount=50.0,
			)
			self.assertTrue(name)
			frappe.db.commit()

			sendmail.assert_not_called()
			row = frappe.db.get_value(
				"POS Sync Warning", name, ["severity", "emailed", "status"], as_dict=True
			)
			self.assertEqual(row.severity, "information")
			self.assertEqual(row.emailed, 0)
			self.assertEqual(row.status, "open")

	def test_no_recipients_no_error(self):
		from pos_outbox import warnings

		with alert_emails_setting(""), patch("frappe.sendmail") as sendmail:
			name = warnings.raise_warning(
				"held",
				message="Sale held with no alert recipients.",
				what_to_do="Release the sale from the dashboard.",
				pos_profile=self.profile.name,
				device=self.device_name,
				cashier=self.cashier,
			)
			self.assertTrue(name)
			frappe.db.commit()
			sendmail.assert_not_called()
			self.assertEqual(frappe.db.get_value("POS Sync Warning", name, "emailed"), 0)

	def test_detect_seq_gaps(self):
		from pos_outbox import tasks

		with alert_emails_setting(""):
			# seq 2 is held and seq 3 is a voided (positive-seq) entry: both exist on
			# the server and must not be reported as gaps.
			self._insert_accepted_entry(1, age_minutes=45)
			self._insert_accepted_entry(2, age_minutes=45, status="held")
			self._insert_accepted_entry(3, age_minutes=45, status="voided")
			self._insert_accepted_entry(5, age_minutes=45)
			self._insert_accepted_entry(8, age_minutes=45)
			# seq 9 is missing but the next entry (seq 10) is newer than 30 minutes:
			# still inside the grace period, so only the genuinely absent old seqs
			# 4 and 6-7 may be reported.
			self._insert_accepted_entry(10, age_minutes=5)
			frappe.db.set_value("POS Till Device", self.device_name, "highest_seq_accepted", 10)

			tasks.detect_seq_gaps()

			rows = frappe.get_all(
				"POS Sync Warning",
				filters={"warning_type": "seq_gap", "device": self.device_name},
				fields=["name", "details", "dedupe_key", "severity", "message"],
			)
			missing_by_key = {}
			for row in rows:
				details = row.details
				if isinstance(details, str):
					details = json.loads(details)
				missing_by_key[row.dedupe_key] = details["missing"]
				self.assertEqual(row.severity, "money_at_risk")
				self.assertTrue(row.message)
			self.assertEqual(
				missing_by_key,
				{
					f"gap:{self.device_name}:4-4": [4],
					f"gap:{self.device_name}:6-7": [6, 7],
				},
			)
			reported = [seq for missing in missing_by_key.values() for seq in missing]
			self.assertNotIn(2, reported)
			self.assertNotIn(3, reported)

			# rerun must not create duplicate warnings for the same gaps
			tasks.detect_seq_gaps()
			self.assertEqual(
				frappe.db.count("POS Sync Warning", {"warning_type": "seq_gap", "device": self.device_name}),
				2,
			)

	def test_detect_long_unsynced(self):
		from pos_outbox import tasks

		with alert_emails_setting(""):
			frappe.get_doc(
				{
					"doctype": "POS Device Session",
					"device": self.device_name,
					"opening_entry": self.opening,
					"last_seen": now_datetime(),
					"waiting_count": 2,
					"waiting_amount": 250.0,
					"highest_seq_created": 2,
					"highest_seq_accepted": 0,
					"oldest_waiting": add_to_date(now_datetime(), hours=-3),
				}
			).insert(ignore_permissions=True)

			tasks.detect_long_unsynced()

			rows = frappe.get_all(
				"POS Sync Warning",
				filters={"warning_type": "long_unsynced", "device": self.device_name},
				fields=["name", "dedupe_key", "amount", "severity", "pos_profile"],
			)
			self.assertEqual(len(rows), 1)
			self.assertEqual(rows[0].dedupe_key, f"unsynced:{self.device_name}:{self.opening}")
			self.assertAlmostEqual(rows[0].amount, 250.0, places=2)
			self.assertEqual(rows[0].severity, "information")
			self.assertEqual(rows[0].pos_profile, self.profile.name)

			tasks.detect_long_unsynced()
			self.assertEqual(
				frappe.db.count(
					"POS Sync Warning", {"warning_type": "long_unsynced", "device": self.device_name}
				),
				1,
			)

	def test_digest_groups_and_autocloses(self):
		from pos_outbox import tasks, warnings

		second_profile = self.create_profile()
		with alert_emails_setting(""):
			p1 = self.profile.name
			p2 = second_profile.name
			long_p1 = warnings.raise_warning(
				"long_unsynced",
				message="Till still has one sale waiting.",
				what_to_do="Check the till connection.",
				pos_profile=p1,
				device=self.device_name,
			)
			long_p2 = warnings.raise_warning(
				"long_unsynced",
				message="Other till still has two sales waiting.",
				what_to_do="Check the till connection.",
				pos_profile=p2,
				device=self.device_name,
			)
			neg_p2 = warnings.raise_warning(
				"negative_stock",
				message="Sale went below zero stock.",
				what_to_do="Check the stock.",
				pos_profile=p2,
				device=self.device_name,
			)
			stale_info = warnings.raise_warning(
				"price_mismatch",
				message="Old price mismatch.",
				what_to_do="Check the price.",
				pos_profile=p1,
				device=self.device_name,
			)
			stale_money = warnings.raise_warning(
				"held",
				message="Old held sale.",
				what_to_do="Release the sale.",
				pos_profile=p1,
				device=self.device_name,
			)
			old_creation = add_to_date(now_datetime(), days=-15)
			for name in (stale_info, stale_money):
				frappe.db.sql(
					"update `tabPOS Sync Warning` set creation=%s where name=%s",
					(old_creation, name),
				)

			frappe.db.set_single_value("POS Settings", "alert_emails", "owner@x.test")
			with patch("frappe.sendmail") as sendmail:
				tasks.send_digest()
			sendmail.assert_called_once()
			kwargs = sendmail.call_args.kwargs
			self.assertEqual(kwargs["recipients"], ["owner@x.test"])
			self.assertIs(kwargs["now"], False)
			body = kwargs["message"]

			self.assertIn("long_unsynced", body)
			self.assertIn("negative_stock", body)
			self.assertNotIn("price_mismatch", body)
			self.assertLess(body.index("long_unsynced"), body.index("negative_stock"))
			long_section = body[body.index("long_unsynced") : body.index("negative_stock")]
			first_profile, second_profile_name = sorted([p1, p2])
			self.assertLess(long_section.index(first_profile), long_section.index(second_profile_name))

			self.assertEqual(frappe.db.get_value("POS Sync Warning", stale_info, "status"), "checked")
			self.assertEqual(
				frappe.db.get_value("POS Sync Warning", stale_info, "note"), "auto-closed after 14 days"
			)
			self.assertEqual(frappe.db.get_value("POS Sync Warning", stale_money, "status"), "open")
			self.assertEqual(frappe.db.get_value("POS Sync Warning", long_p1, "status"), "open")
			self.assertEqual(frappe.db.get_value("POS Sync Warning", long_p2, "status"), "open")
			self.assertEqual(frappe.db.get_value("POS Sync Warning", neg_p2, "status"), "open")
