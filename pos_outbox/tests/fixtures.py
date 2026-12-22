"""Shared fixture bed for pos_outbox server tests (no tests of its own).

Builds the throwaway world a POS Invoice needs to validate: a _Test-company item
and customer, a POS profile with a Cash payment leg, a cashier user and an open
POS Opening Entry — and strips every committed leftover afterwards.

Runs on the erpnext `_Test` fixtures (`bench run-tests` scaffolds them); self-skips
where they are missing.
"""

import random
import unittest

import frappe
from frappe.tests import IntegrationTestCase
from frappe.utils import cint, get_datetime

from pos_outbox.setup.custom_fields import ensure_custom_fields

COMPANY = "_Test Company"
WAREHOUSE = "Stores - _TC"
ROLES = ("Accounts Manager", "Accounts User", "Sales Manager", "Stock User", "Item Manager")
DEFAULT_RATE = 100


class OutboxFixtureBed(IntegrationTestCase):
	"""Shared fixture bed for pos_outbox server tests (no tests of its own)."""

	@classmethod
	def setUpClass(cls):
		super().setUpClass()
		if not frappe.db.exists("Company", COMPANY):
			raise unittest.SkipTest(
				"requires the erpnext _Test company fixtures that bench run-tests sets up on the site"
			)

		ensure_custom_fields()

		cls._previous_settings = {
			("POS Settings", "invoice_type"): frappe.db.get_single_value("POS Settings", "invoice_type"),
			("POS Settings", "outbox_mode"): frappe.db.get_single_value("POS Settings", "outbox_mode"),
			("Stock Settings", "allow_negative_stock"): frappe.db.get_single_value(
				"Stock Settings", "allow_negative_stock"
			),
		}
		# set directly: POS Settings refuses an invoice_type change while an opening
		# entry is open, and the bed wants to own the guard's preconditions
		frappe.db.set_single_value("POS Settings", "invoice_type", "POS Invoice")
		frappe.db.set_single_value("POS Settings", "outbox_mode", "Safe")
		frappe.db.set_single_value("Stock Settings", "allow_negative_stock", 1)

		cls.item_code = "OBOX-Item-" + str(random.randint(100000, 999999))
		cls.customer = "OBOX Customer " + str(random.randint(100000, 999999))

		currency = frappe.db.get_value("Company", COMPANY, "default_currency")
		frappe.get_doc(
			{
				"doctype": "Customer",
				"customer_name": cls.customer,
				"customer_type": "Individual",
				"customer_group": "Commercial",
				"territory": "All Territories",
				"default_currency": currency,
			}
		).insert(ignore_permissions=True)

		frappe.get_doc(
			{
				"doctype": "Item",
				"item_code": cls.item_code,
				"item_name": cls.item_code,
				"item_group": "All Item Groups",
				"is_stock_item": 1,
			}
		).insert(ignore_permissions=True)
		frappe.db.commit()
		# some tests commit POS invoices on a second connection; roll those back so
		# the site is left as it was
		cls.addClassCleanup(cls._cleanup_committed_docs)

	@classmethod
	def _cancel_delete(cls, doctype, filters):
		for name in frappe.get_all(doctype, filters=filters, pluck="name"):
			try:
				doc = frappe.get_doc(doctype, name)
				if doc.docstatus == 1:
					doc.cancel()
				frappe.delete_doc(doctype, name, ignore_permissions=True, force=True)
				# commit per doc: a later failure's rollback must not resurrect the
				# docs already cleaned earlier in this loop
				frappe.db.commit()
			except Exception:
				# cancel/delete failed (e.g. a linked closing entry blocks cancel):
				# leave the doc in place rather than force-deleting a submitted
				# voucher and orphaning its GL/SLE rows on the shared test site
				frappe.db.rollback()
				frappe.log_error(
					title="POS outbox fixture cleanup failed",
					message=(
						f"could not cancel/delete {doctype} {name}; left in place\n{frappe.get_traceback()}"
					),
				)

	@classmethod
	def _cleanup_committed_docs(cls):
		try:
			frappe.init(cls.TEST_SITE)
			if not frappe.local.db:
				frappe.connect()
			cls._cancel_delete("POS Invoice", {"customer": cls.customer})
			cls._cancel_delete(
				"Stock Entry",
				{
					"name": [
						"in",
						frappe.get_all(
							"Stock Entry Detail", filters={"item_code": cls.item_code}, pluck="parent"
						),
					]
				},
			)
			cls._cancel_delete("POS Opening Entry", {"pos_profile": ("like", "OBOX Profile%")})
			# filter on name: POS Profile is autoname=Prompt and has no
			# pos_profile_name column
			for name in frappe.get_all(
				"POS Profile", filters={"name": ("like", "OBOX Profile%")}, pluck="name"
			):
				frappe.delete_doc("POS Profile", name, ignore_permissions=True, force=True)
			cls._cancel_delete("User", {"name": ("like", "pos_outbox_cashier%@example.com")})
			# the class fixtures themselves are committed in setUpClass
			cls._cancel_delete("Customer", {"name": cls.customer})
			cls._cancel_delete("Item", {"name": cls.item_code})
			frappe.db.commit()
		except Exception:
			frappe.db.rollback()
			frappe.log_error(
				title="POS outbox fixture class cleanup failed",
				message=frappe.get_traceback(),
			)

		try:
			for (doctype, fieldname), value in cls._previous_settings.items():
				frappe.db.set_single_value(
					doctype, fieldname, cls._restore_setting_value(doctype, fieldname, value)
				)
			frappe.db.commit()
		except Exception:
			frappe.db.rollback()
			frappe.log_error(
				title="POS outbox fixture settings restore failed",
				message=frappe.get_traceback(),
			)

	@staticmethod
	def _restore_setting_value(doctype, fieldname, value):
		if doctype == "POS Settings" and fieldname == "invoice_type":
			return value or "Sales Invoice"
		if doctype == "POS Settings" and fieldname == "outbox_mode":
			return value or "Off"
		return cint(value)

	def setUp(self):
		super().setUp()
		# cleanup order matters (addCleanup is LIFO): first roll back the test's
		# uncommitted state, then strip whatever it committed
		self.addCleanup(self._cleanup_this_test)
		self.addCleanup(frappe.db.rollback)

		# a cashier can hold only one open POS session and a profile only one open
		# opening entry, so each test owns a throwaway profile + cashier
		from frappe.core.doctype.user_permission.test_user_permission import create_user

		self.cashier = create_user(
			f"pos_outbox_cashier{random.randint(100000, 999999)}@example.com", *ROLES
		).name
		frappe.db.commit()
		self.profile = self.create_profile()
		frappe.db.commit()

	def _cleanup_this_test(self):
		"""Strip committed leftovers of one test (invoices, stock, session)."""
		self._cancel_delete("POS Invoice", {"customer": self.customer})
		self._cancel_delete(
			"Stock Entry",
			{
				"name": (
					"in",
					frappe.get_all(
						"Stock Entry Detail", filters={"item_code": self.item_code}, pluck="parent"
					),
				)
			},
		)
		if getattr(self, "profile", None):
			self._cancel_delete("POS Opening Entry", {"pos_profile": self.profile.name})
			frappe.delete_doc("POS Profile", self.profile.name, ignore_permissions=True, force=True)
		if getattr(self, "cashier", None):
			frappe.delete_doc("User", self.cashier, ignore_permissions=True, force=True)
		frappe.db.commit()

	def create_profile(self):
		write_off = frappe.db.get_value(
			"Account",
			{"company": COMPANY, "is_group": 0, "root_type": "Expense", "disabled": 0},
			"name",
			order_by="creation",
		)
		if not write_off:
			raise unittest.SkipTest("no expense account available for the POS profile write-off field")
		profile_name = "OBOX Profile " + str(random.randint(100000, 999999))
		return frappe.get_doc(
			{
				"doctype": "POS Profile",
				"name": profile_name,
				"pos_profile_name": profile_name,
				"company": COMPANY,
				"warehouse": WAREHOUSE,
				"currency": frappe.db.get_value("Company", COMPANY, "default_currency"),
				"selling_price_list": "Standard Selling",
				"write_off_account": write_off,
				"write_off_cost_center": frappe.db.get_value(
					"Cost Center", {"company": COMPANY, "is_group": 0}, "name", order_by="creation"
				),
				"payments": [
					{
						"default": 1,
						"mode_of_payment": "Cash",
						"default_account": frappe.db.get_value(
							"Account", {"account_type": "Cash", "company": COMPANY}, "name"
						),
					}
				],
			}
		).insert(ignore_permissions=True)

	def stock_in(self, item, qty):
		from erpnext.stock.doctype.stock_entry.stock_entry_utils import make_stock_entry

		make_stock_entry(item_code=item, target=WAREHOUSE, qty=qty, basic_rate=DEFAULT_RATE)

	def open_pos(self, user=None) -> str:
		poe = frappe.new_doc("POS Opening Entry")
		poe.pos_profile = self.profile.name
		poe.user = user or self.cashier
		poe.company = COMPANY
		poe.period_start_date = get_datetime()
		poe.append("balance_details", {"mode_of_payment": "Cash"})
		poe.save(ignore_permissions=True)
		poe.submit()
		return poe.name

	def snapshot(self, items=None, payments=None) -> dict:
		items = items if items is not None else [(self.item_code, 1)]
		rows = []
		for item_code, qty in items:
			uom = frappe.db.get_value("Item", item_code, "stock_uom") or "Nos"
			rows.append(
				{
					"item_code": item_code,
					"qty": qty,
					"rate": DEFAULT_RATE,
					"uom": uom,
					"conversion_factor": 1,
					"warehouse": WAREHOUSE,
					"pricing_rules": "",
				}
			)

		if payments is None:
			payments = [("Cash", sum(DEFAULT_RATE * qty for _, qty in items))]

		return {
			"doctype": "POS Invoice",
			"customer": self.customer,
			"company": COMPANY,
			"pos_profile": self.profile.name,
			"is_pos": 1,
			"update_stock": 1,
			"items": rows,
			"payments": [
				{"mode_of_payment": mode_of_payment, "amount": amount} for mode_of_payment, amount in payments
			],
			"taxes_and_charges": None,
			"additional_discount_percentage": 0,
			"discount_amount": 0,
		}
