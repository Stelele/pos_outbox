import frappe
from frappe import _
from frappe.model.document import Document

from pos_outbox.naming import remember_client_name, set_uuid_name


class POSTillDevice(Document):
	def before_naming(self):
		remember_client_name(self)

	def autoname(self):
		set_uuid_name(self)

	def validate(self):
		duplicate = frappe.db.exists(
			"POS Till Device",
			{
				"company": self.company,
				"code": self.code,
				"name": ["!=", self.name],
			},
		)
		if duplicate:
			frappe.throw(
				_("Device code {0} is already used in company {1}.").format(
					frappe.bold(self.code), frappe.bold(self.company)
				)
			)
