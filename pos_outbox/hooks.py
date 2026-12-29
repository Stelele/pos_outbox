app_name = "pos_outbox"
app_title = "POS Outbox"
app_publisher = "Gift Mugweni"
app_description = "Idempotent outbox and closing gate for the ERPNext POS on unstable internet"
app_email = "giftmugweni@gmail.com"
app_license = "mit"

# Apps
# ------------------

required_apps = ["erpnext"]

app_include_js = "pos_outbox.bundle.js"

# Each item in the list will be shown as an app in the apps page
# add_to_apps_screen = [
# 	{
# 		"name": "pos_outbox",
# 		"logo": "/assets/pos_outbox/logo.png",
# 		"title": "POS Outbox",
# 		"route": "/pos_outbox",
# 		"has_permission": "pos_outbox.api.permission.has_app_permission",
# 	}
# ]

# The dock, the rail down the left of the desk, is a document rather than a hook. Author it in
# Manage Dock on a developer-mode site and press Export to App, and it is written to
# `pos_outbox/dock/pos_outbox/pos_outbox.json` for git to carry. An app that ships none has no
# rail: its sidebar gets a switcher in the header instead.
#
# A companion app, one that extends a host app rather than standing on its own, says so with
# `mount_on` on that same record, and its entries are appended to the host's rail. Mounting keeps
# the companion off the apps screen, so it takes precedence over any add_to_apps_screen above.

# Includes in <head>
# ------------------

# include js, css files in header of desk.html
# app_include_css = "/assets/pos_outbox/css/pos_outbox.css"
# app_include_js = "/assets/pos_outbox/js/pos_outbox.js"

# include js, css files in header of web template
# web_include_css = "/assets/pos_outbox/css/pos_outbox.css"
# web_include_js = "/assets/pos_outbox/js/pos_outbox.js"

# include custom scss in every website theme (without file extension ".scss")
# website_theme_scss = "pos_outbox/public/scss/website"

# include js, css files in header of web form
# webform_include_js = {"doctype": "public/js/doctype.js"}
# webform_include_css = {"doctype": "public/css/doctype.css"}

# include js in page
# page_js = {"page" : "public/js/file.js"}

# include js in doctype views
# doctype_js = {"doctype" : "public/js/doctype.js"}
# doctype_list_js = {"doctype" : "public/js/doctype_list.js"}
# doctype_kanban_js = {"doctype" : "public/js/doctype_kanban.js"}
# doctype_tree_js = {"doctype" : "public/js/doctype_tree.js"}
# doctype_calendar_js = {"doctype" : "public/js/doctype_calendar.js"}

# Svg Icons
# ------------------
# include app icons in desk
# app_include_icons = "pos_outbox/public/icons.svg"

# Home Pages
# ----------

# application home page (will override Website Settings)
# home_page = "login"

# website user home page (by Role)
# role_home_page = {
# 	"Role": "home_page"
# }

# Generators
# ----------

# automatically create page for each record of this doctype
# website_generators = ["Web Page"]

# automatically load and sync documents of this doctype from downstream apps
# importable_doctypes = [doctype_1]

# Jinja
# ----------

# add methods and filters to jinja environment
# jinja = {
# 	"methods": "pos_outbox.utils.jinja_methods",
# 	"filters": "pos_outbox.utils.jinja_filters"
# }

# Installation
# ------------

# before_install = "pos_outbox.install.before_install"
after_install = "pos_outbox.setup.custom_fields.ensure_custom_fields"
after_migrate = "pos_outbox.setup.custom_fields.ensure_custom_fields"

# Uninstallation
# ------------

# before_uninstall = "pos_outbox.uninstall.before_uninstall"
# after_uninstall = "pos_outbox.uninstall.after_uninstall"

# Integration Setup
# ------------------
# To set up dependencies/integrations with other apps
# Name of the app being installed is passed as an argument

# before_app_install = "pos_outbox.utils.before_app_install"
# after_app_install = "pos_outbox.utils.after_app_install"

# Integration Cleanup
# -------------------
# To clean up dependencies/integrations with other apps
# Name of the app being uninstalled is passed as an argument

# before_app_uninstall = "pos_outbox.utils.before_app_uninstall"
# after_app_uninstall = "pos_outbox.utils.after_app_uninstall"

# Build
# ------------------
# To hook into the build process

# after_build = "pos_outbox.build.after_build"

# To hook into the build process of other apps
# The list of apps being built is passed as an argument

# after_app_build = "pos_outbox.build.after_app_build"

# Desk Notifications
# ------------------
# See frappe.core.notifications.get_notification_config

# notification_config = "pos_outbox.notifications.get_notification_config"

# Awesome Bar
# -----------
# Extra search results: list of dicts with label, description, route, index.
# route: ["List", "ToDo"], "/desk/docs/some/page", or "https://example.com"
# awesomebar_search = ["pos_outbox.search.awesomebar_results"]

# Permissions
# -----------
# Permissions evaluated in scripted ways

# permission_query_conditions = {
# 	"Event": "frappe.desk.doctype.event.event.get_permission_query_conditions",
# }
#
# has_permission = {
# 	"Event": "frappe.desk.doctype.event.event.has_permission",
# }

# Document Events
# ---------------
# Hook on document methods and events

doc_events = {
	"POS Settings": {
		"validate": "pos_outbox.settings.validate_pos_settings",
	},
	"POS Invoice": {
		"before_insert": "pos_outbox.settings.clear_outbox_fields_on_amend",
	},
	"POS Closing Entry": {
		"validate": "pos_outbox.gate.validate_closing",
	},
	"POS Opening Entry": {
		"before_cancel": "pos_outbox.gate.prevent_cancel_while_blocked",
	},
}

# Scheduled Tasks
# ---------------

# scheduler_events = {
# 	"all": [
# 		"pos_outbox.tasks.all"
# 	],
# 	"daily": [
# 		"pos_outbox.tasks.daily"
# 	],
# 	"hourly": [
# 		"pos_outbox.tasks.hourly"
# 	],
# 	"weekly": [
# 		"pos_outbox.tasks.weekly"
# 	],
# 	"monthly": [
# 		"pos_outbox.tasks.monthly"
# 	],
# }

scheduler_events = {
	"cron": {
		"*/10 * * * *": [
			"pos_outbox.tasks.detect_seq_gaps",
			"pos_outbox.tasks.detect_long_unsynced",
			"pos_outbox.tasks.alert_blocked_closings",
			"pos_outbox.tasks.detect_offline_time_limits",
		],
	},
	"daily": [
		"pos_outbox.tasks.send_digest",
	],
}

# Testing
# -------

# before_tests = "pos_outbox.install.before_tests"

# Extend DocType Class
# ------------------------------
#
# Specify custom mixins to extend the standard doctype controller.
# extend_doctype_class = {
# 	"Task": "pos_outbox.custom.task.CustomTaskMixin"
# }

# Overriding Methods
# ------------------------------

override_whitelisted_methods = {
	"erpnext.selling.page.point_of_sale.point_of_sale.get_past_order_list": "pos_outbox.overrides.past_orders.get_past_order_list"
}
#
# each overriding function accepts a `data` argument;
# generated from the base implementation of the doctype dashboard,
# along with any modifications made in other Frappe apps
# override_doctype_dashboards = {
# 	"Task": "pos_outbox.task.get_dashboard_data"
# }

# exempt linked doctypes from being automatically cancelled
#
# auto_cancel_exempted_doctypes = ["Auto Repeat"]

# Ignore links to specified DocTypes when deleting documents
# -----------------------------------------------------------

# ignore_links_on_delete = ["Communication", "ToDo"]

# Request Events
# ----------------
# before_request = ["pos_outbox.utils.before_request"]
# after_request = ["pos_outbox.utils.after_request"]

# Job Events
# ----------
# before_job = ["pos_outbox.utils.before_job"]
# after_job = ["pos_outbox.utils.after_job"]

# User Data Protection
# --------------------

# user_data_fields = [
# 	{
# 		"doctype": "{doctype_1}",
# 		"filter_by": "{filter_by}",
# 		"redact_fields": ["{field_1}", "{field_2}"],
# 		"partial": 1,
# 	},
# 	{
# 		"doctype": "{doctype_2}",
# 		"filter_by": "{filter_by}",
# 		"partial": 1,
# 	},
# 	{
# 		"doctype": "{doctype_3}",
# 		"strict": False,
# 	},
# 	{
# 		"doctype": "{doctype_4}"
# 	}
# ]

# Authentication and authorization
# --------------------------------

# auth_hooks = [
# 	"pos_outbox.auth.validate"
# ]

# on_social_login = "pos_outbox.auth.on_social_login"

# Automatically update python controller files with type annotations for this app.
# export_python_type_annotations = True

# default_log_clearing_doctypes = {
# 	"Logging DocType Name": 30  # days to retain logs
# }

# Translation
# ------------
# List of apps whose translatable strings should be excluded from this app's translations.
# ignore_translatable_strings_from = []
