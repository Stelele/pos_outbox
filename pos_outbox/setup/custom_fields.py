import frappe
from frappe.custom.doctype.custom_field.custom_field import create_custom_fields

CUSTOM_FIELDS = {
	"POS Settings": [
		{
			"fieldname": "pos_outbox_section",
			"label": "POS Outbox",
			"fieldtype": "Section Break",
			"insert_after": "post_change_gl_entries",
		},
		{
			"fieldname": "outbox_mode",
			"label": "Outbox Mode",
			"fieldtype": "Select",
			"options": "Off\nSafe\nSafe + offline selling",
			"default": "Off",
			"insert_after": "pos_outbox_section",
		},
		{
			"fieldname": "offline_time_limit_hours",
			"label": "Offline Time Limit Hours",
			"fieldtype": "Float",
			"default": "4",
			"insert_after": "outbox_mode",
		},
		{
			"fieldname": "alert_emails",
			"label": "Alert Emails",
			"fieldtype": "Small Text",
			"description": "One email address per line",
			"insert_after": "offline_time_limit_hours",
		},
	],
	"POS Profile": [
		{
			"fieldname": "offline_time_limit_hours",
			"label": "Offline Time Limit Hours",
			"fieldtype": "Float",
			"insert_after": "allow_discount_change",
		},
		{
			"fieldname": "offline_device_slots",
			"label": "Offline Device Slots",
			"fieldtype": "Int",
			"default": "1",
			"insert_after": "offline_time_limit_hours",
		},
	],
	"POS Invoice": [
		{
			"fieldname": "pos_outbox_id",
			"label": "POS Outbox ID",
			"fieldtype": "Data",
			"read_only": 1,
			"no_copy": 1,
			"insert_after": "pos_profile",
		},
		{
			"fieldname": "till_receipt_no",
			"label": "Till Receipt No",
			"fieldtype": "Data",
			"read_only": 1,
			"no_copy": 1,
			"search_index": 1,
			"in_standard_filter": 1,
			"insert_after": "pos_outbox_id",
		},
		{
			"fieldname": "offline_sale",
			"label": "Offline Sale",
			"fieldtype": "Check",
			"read_only": 1,
			"no_copy": 1,
			"insert_after": "till_receipt_no",
		},
		{
			"fieldname": "till_sale_time",
			"label": "Till Sale Time",
			"fieldtype": "Datetime",
			"read_only": 1,
			"no_copy": 1,
			"insert_after": "offline_sale",
		},
		{
			"fieldname": "late_sale",
			"label": "Late Sale",
			"fieldtype": "Check",
			"read_only": 1,
			"no_copy": 1,
			"insert_after": "till_sale_time",
		},
	],
	"POS Opening Entry": [
		{
			"fieldname": "outbox_section",
			"label": "POS Outbox",
			"fieldtype": "Section Break",
			"insert_after": "balance_details",
		},
		{
			"fieldname": "outbox_closing_requested_at",
			"label": "Outbox Closing Requested At",
			"fieldtype": "Datetime",
			"read_only": 1,
			"no_copy": 1,
			"insert_after": "outbox_section",
		},
		{
			"fieldname": "outbox_closed_without",
			"label": "Outbox Closed Without",
			"fieldtype": "Small Text",
			"no_copy": 1,
			"insert_after": "outbox_closing_requested_at",
		},
	],
}


def ensure_custom_fields() -> None:
	create_custom_fields(CUSTOM_FIELDS)
