import frappe
from frappe import _
from frappe.model.document import Document


class POSTillDevice(Document):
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
