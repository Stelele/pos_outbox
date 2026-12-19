"""Batch ingest endpoint for the browser outbox."""

import frappe
from frappe import _
from frappe.utils import cint

from pos_outbox.api.device import verify_device
from pos_outbox.ingest.core import ingest_one
from pos_outbox.ingest.errors import classify

MAX_BATCH_SIZE = 5
MAX_CONCURRENT_INGEST = 20
RETRY_AFTER_SECONDS = 5
INFLIGHT_KEY = "pos_outbox:ingest:inflight"


def _acquire_slot():
	if frappe.cache.incrby(INFLIGHT_KEY, 1) > MAX_CONCURRENT_INGEST:
		frappe.cache.decrby(INFLIGHT_KEY, 1)
		if hasattr(frappe.local, "response_headers"):
			frappe.local.response_headers.set("Retry-After", str(RETRY_AFTER_SECONDS))
		raise frappe.RateLimitExceededError("Too many concurrent ingest requests")
	return True


@frappe.whitelist()
def ingest(device: str, secret: str, entries: list | str, interactive: int = 0) -> dict:
	"""Ingest 1-5 outbox entries in order, one committed transaction each."""
	_acquire_slot()
	try:
		device_doc = verify_device(device, secret)

		if isinstance(entries, str):
			entries = frappe.parse_json(entries)
		entries = entries or []
		if not isinstance(entries, list):
			frappe.throw(_("Entries must be a list."))
		if len(entries) > MAX_BATCH_SIZE:
			frappe.throw(_("A batch may contain at most {0} entries.").format(MAX_BATCH_SIZE))

		interactive = bool(cint(interactive))
		results = []
		for entry in entries:
			try:
				result = ingest_one(entry, device_doc, interactive=interactive)
			except Exception as exc:
				if classify(exc) == "transient":
					break
				raise
			results.append(result)
			if result.get("status") == "retry":
				break
		return {"results": results}
	finally:
		frappe.cache.decrby(INFLIGHT_KEY, 1)
