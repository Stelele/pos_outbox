import frappe
from frappe import _
from frappe.model.document import Document


class POSDeviceSession(Document):
	def validate(self):
		duplicate = frappe.db.exists(
			"POS Device Session",
			{
				"device": self.device,
				"opening_entry": self.opening_entry,
				"name": ["!=", self.name],
			},
		)
		if duplicate:
			frappe.throw(
				_("A POS Device Session for device {0} and opening entry {1} already exists.").format(
					frappe.bold(self.device), frappe.bold(self.opening_entry)
				)
			)
