import frappe
from frappe.model.document import Document

from pos_outbox.naming import remember_client_name, set_uuid_name


class POSOutboxEntry(Document):
	def before_naming(self):
		remember_client_name(self)

	def autoname(self):
		set_uuid_name(self)


def on_doctype_update():
	frappe.db.add_unique("POS Outbox Entry", ["device", "seq"])
