import frappe
from frappe.model.document import Document


class POSOutboxEntry(Document):
	pass


def on_doctype_update():
	frappe.db.add_unique("POS Outbox Entry", ["device", "seq"])
