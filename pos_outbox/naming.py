"""Portable document naming for client-generated UUID keys.

Frappe v16's ``autoname: "UUID"`` creates a native MariaDB ``uuid`` column,
which only exists on MariaDB 11.4+. Frappe Cloud and older benches run older
MariaDB releases, so these doctypes keep a regular ``varchar`` primary key and
store the client UUID string in it via a controller ``autoname`` method.
"""

from uuid import UUID, uuid7

import frappe
from frappe import _
from frappe.model.naming import InvalidUUIDValue


def remember_client_name(doc):
	"""Keep a name supplied by the caller until ``set_uuid_name`` runs.

	Frappe clears ``doc.name`` before calling the controller's ``autoname``
	method for doctypes that do not set the ``autoname`` property.
	"""
	doc.flags.client_name = doc.name


def set_uuid_name(doc):
	client_name = doc.flags.get("client_name")
	if not client_name:
		doc.name = str(uuid7())
		return
	try:
		UUID(client_name)
	except (AttributeError, TypeError, ValueError):
		frappe.throw(
			_("Invalid value specified for UUID: {0}").format(client_name),
			InvalidUUIDValue,
		)
	doc.name = client_name
