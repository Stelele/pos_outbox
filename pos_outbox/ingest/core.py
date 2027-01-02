"""Idempotent per-entry ingest into POS Invoice."""

import json
from datetime import UTC, datetime
from zoneinfo import ZoneInfo

import frappe
from frappe import _
from frappe.utils import cint, flt, get_datetime, get_system_timezone, now_datetime

from pos_outbox import warnings
from pos_outbox.ingest import build
from pos_outbox.ingest.errors import classify

FINAL_STATUSES = ("accepted", "rejected", "held", "voided")
MAX_ATTEMPTS = 10
LOCK_ERRNOS = {1205, 3572}

_ENTRY_TABLE = "`tabPOS Outbox Entry`"
_UPDATEABLE_FIELDS = (
	"status",
	"pos_invoice",
	"message",
	"attempts",
	"warning",
	"voids",
	"outcome_delivered",
	"reprint_count",
)


def utc_now_iso() -> str:
	"""UTC timestamp with millisecond precision, comparable with till-copy `captured_at`."""
	return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def system_datetime_to_utc_iso(value) -> str | None:
	"""Convert a stored site-timezone datetime to the same UTC format as `captured_at`."""
	if not value:
		return None
	try:
		parsed = get_datetime(value)
	except Exception:
		return None
	if parsed is None:
		return None
	if parsed.tzinfo is None:
		parsed = parsed.replace(tzinfo=ZoneInfo(get_system_timezone()))
	return parsed.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _result(uuid, status, invoice=None, doc=None, message=None, resolved_at=None):
	result = {
		"uuid": uuid,
		"status": status,
		"invoice": invoice,
		"doc": doc,
		"message": message,
	}
	if resolved_at:
		result["resolved_at"] = resolved_at
	return result


def _db_errno(exc):
	current = exc
	seen = set()
	while current is not None and id(current) not in seen:
		seen.add(id(current))
		code = getattr(current, "errno", None)
		if code is None and current.args and isinstance(current.args[0], int):
			code = current.args[0]
		if code is not None:
			try:
				return int(code)
			except (TypeError, ValueError):
				pass
		current = current.__cause__ or current.__context__
	return None


def _is_lock_error(exc):
	if _db_errno(exc) in LOCK_ERRNOS:
		return True
	text = str(exc).lower()
	return "lock(s) could not be acquired" in text or "lock wait timeout" in text or "nowait" in text


def _payload_dict(entry):
	payload = entry.get("payload")
	if isinstance(payload, str):
		payload = frappe.parse_json(payload)
	return payload if isinstance(payload, dict) else {}


def _entry_amount(entry):
	payments = _payload_dict(entry).get("payments") or []
	return sum(flt(row.get("amount")) for row in payments)


def _update_entry(uuid, **fields):
	updates = []
	values = []
	for name in _UPDATEABLE_FIELDS:
		if name in fields:
			updates.append(f"`{name}`=%s")
			values.append(fields[name])
	updates.append("`modified`=%s")
	values.append(now_datetime())
	values.append(uuid)
	# Only the fixed _ENTRY_TABLE name and the _UPDATEABLE_FIELDS allowlist are
	# interpolated; every value is a bound parameter.
	# nosemgrep: frappe-semgrep-rules.rules.security.frappe-sql-format-injection
	frappe.db.sql(f"update {_ENTRY_TABLE} set {', '.join(updates)} where name=%s", values)


def _insert_processing(entry, user):
	now = now_datetime()
	payload = entry.get("payload")
	payload_json = payload if isinstance(payload, str) else json.dumps(payload or {}, default=str)
	# Only the fixed _ENTRY_TABLE name is interpolated; every value is a bound parameter.
	# nosemgrep: frappe-semgrep-rules.rules.security.frappe-sql-format-injection
	frappe.db.sql(
		f"""insert ignore into {_ENTRY_TABLE}
		(`name`, `creation`, `modified`, `modified_by`, `owner`, `docstatus`, `idx`,
		 `device`, `seq`, `till_receipt_no`, `user`, `opening_entry`, `pos_profile`,
		 `schema_version`, `payload_hash`, `payload`, `mode`, `sale_time`,
		 `status`, `attempts`, `outcome_delivered`, `reprint_count`)
		values (%s, %s, %s, %s, %s, 0, 0, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,
		        'processing', 0, 1, %s)""",
		(
			entry.get("uuid"),
			now,
			now,
			user,
			user,
			entry.get("device"),
			cint(entry.get("seq")),
			entry.get("till_receipt_no"),
			entry.get("user"),
			entry.get("opening_entry"),
			entry.get("pos_profile"),
			cint(entry.get("schema_version") or 1),
			entry.get("payload_hash"),
			payload_json,
			entry.get("mode") or "online",
			build.localize_sale_time(entry.get("sale_time")),
			cint(entry.get("reprint_count")),
		),
	)


def _stored_outcome(row):
	status = row.get("status")
	invoice = row.get("pos_invoice") or None
	doc = None
	if status == "accepted" and invoice:
		try:
			doc = frappe.get_doc("POS Invoice", invoice).as_dict()
		except frappe.DoesNotExistError:
			doc = None
	resolved_at = None
	if status == "accepted":
		# The row's modified time is when it was accepted; a replay keeps that instant.
		resolved_at = system_datetime_to_utc_iso(row.get("modified")) or utc_now_iso()
	return _result(
		row.get("name"),
		status,
		invoice=invoice if status == "accepted" else None,
		doc=doc,
		message=row.get("message"),
		resolved_at=resolved_at,
	)


def _handle_duplicate_payload(entry, row, device, uuid, commit=True):
	if commit:
		frappe.db.rollback()
	if not row.get("warning"):
		warning_name = warnings.raise_warning(
			"held",
			message=f"Entry {uuid} was replayed with a different payload.",
			what_to_do="Check the till for duplicate or edited outbox entries.",
			pos_profile=row.get("pos_profile") or entry.get("pos_profile"),
			device=device.name,
			cashier=row.get("user") or entry.get("user"),
			amount=_entry_amount(entry),
			till_receipt_no=row.get("till_receipt_no") or entry.get("till_receipt_no"),
			pos_invoice=row.get("pos_invoice"),
			outbox_entry=uuid,
			details={
				"stored_hash": row.get("payload_hash"),
				"incoming_hash": entry.get("payload_hash"),
			},
			dedupe_key=f"duplicate_payload:{uuid}",
		)
		if warning_name:
			_update_entry(uuid, warning=warning_name)
	# Commit the recorded duplicate outcome (design §5.9).
	if commit:
		frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
	return _result(uuid, "duplicate_payload", message="Payload does not match the stored entry.")


def _validate_entry(entry, device, row):
	if entry.get("device") != device.name:
		frappe.throw(_("Entry device does not match the authenticated device."))

	opening_name = entry.get("opening_entry")
	opening = (
		frappe.db.get_value(
			"POS Opening Entry",
			opening_name,
			["name", "user", "pos_profile", "status", "period_start_date", "company"],
			as_dict=True,
		)
		if opening_name
		else None
	)
	if not opening:
		frappe.throw(f"POS Opening Entry not found: {opening_name}")
	if opening.status != "Open":
		frappe.throw(f"POS Opening Entry {opening_name} is not open.")
	if opening.pos_profile != entry.get("pos_profile"):
		frappe.throw(
			f"POS Opening Entry {opening_name} does not belong to POS Profile {entry.get('pos_profile')}."
		)
	if entry.get("user") != opening.user:
		frappe.throw(f"User {entry.get('user')} does not match the opening entry user {opening.user}.")

	current_open = frappe.db.get_value(
		"POS Opening Entry",
		{"pos_profile": entry.get("pos_profile"), "status": "Open"},
		"name",
		order_by="period_start_date desc",
	)
	if current_open != opening_name:
		frappe.throw(
			f"POS Opening Entry {opening_name} is not the current open entry for POS Profile "
			f"{entry.get('pos_profile')}."
		)

	profile = frappe.db.get_value("POS Profile", entry.get("pos_profile"), ["name", "company"], as_dict=True)
	if not profile:
		frappe.throw(f"POS Profile not found: {entry.get('pos_profile')}")
	if device.company != profile.company:
		frappe.throw(f"Device company {device.company} does not match POS Profile company {profile.company}.")
	if getattr(device, "pos_profile", None) and device.pos_profile != entry.get("pos_profile"):
		frappe.throw(_("Entry POS Profile does not match the device's POS Profile."))

	if row.get("device") and row.get("device") != device.name:
		frappe.throw(_("Stored entry device does not match the authenticated device."))
	if row.get("seq") != cint(entry.get("seq")):
		frappe.throw(_("Stored entry sequence does not match."))


def _mark_accepted(entry, device, invoice=None, **extra_fields):
	uuid = entry.get("uuid")
	seq = cint(entry.get("seq"))
	stored_reprints = cint(frappe.db.get_value("POS Outbox Entry", uuid, "reprint_count"))
	fields = {
		"status": "accepted",
		"pos_invoice": invoice.name if invoice else None,
		"message": None,
		"reprint_count": max(stored_reprints, cint(entry.get("reprint_count"))),
		**extra_fields,
	}
	_update_entry(uuid, **fields)

	current_device_seq = cint(frappe.db.get_value("POS Till Device", device.name, "highest_seq_accepted"))
	new_device_seq = max(current_device_seq, seq)
	frappe.db.set_value(
		"POS Till Device", device.name, "highest_seq_accepted", new_device_seq, update_modified=False
	)

	opening = entry.get("opening_entry")
	session_name = frappe.db.get_value(
		"POS Device Session", {"device": device.name, "opening_entry": opening}, "name"
	)
	if session_name:
		current_session_seq = cint(
			frappe.db.get_value("POS Device Session", session_name, "highest_seq_accepted")
		)
		frappe.db.set_value(
			"POS Device Session",
			session_name,
			"highest_seq_accepted",
			max(current_session_seq, seq),
			update_modified=False,
		)
	else:
		frappe.get_doc(
			{
				"doctype": "POS Device Session",
				"device": device.name,
				"opening_entry": opening,
				"last_seen": now_datetime(),
				"highest_seq_created": seq,
				"highest_seq_accepted": seq,
			}
		).insert(ignore_permissions=True)


def _validate_void_entry(entry, device, row):
	if entry.get("device") != device.name:
		frappe.throw(_("Entry device does not match the authenticated device."))
	if row.get("device") and row.get("device") != device.name:
		frappe.throw(_("Stored entry device does not match the authenticated device."))
	if row.get("seq") != cint(entry.get("seq")):
		frappe.throw(_("Stored entry sequence does not match."))

	opening_name = entry.get("opening_entry")
	opening = (
		frappe.db.get_value(
			"POS Opening Entry",
			opening_name,
			["name", "user", "pos_profile", "company"],
			as_dict=True,
		)
		if opening_name
		else None
	)
	if not opening:
		frappe.throw(f"POS Opening Entry not found: {opening_name}")
	if opening.pos_profile != entry.get("pos_profile"):
		frappe.throw(
			f"POS Opening Entry {opening_name} does not belong to POS Profile {entry.get('pos_profile')}."
		)
	if entry.get("user") != opening.user:
		frappe.throw(f"User {entry.get('user')} does not match the opening entry user {opening.user}.")

	# A void for a sale whose session has already closed must still be recorded,
	# so unlike a sale this does not require the opening entry to still be Open.
	profile = frappe.db.get_value("POS Profile", entry.get("pos_profile"), ["name", "company"], as_dict=True)
	if not profile:
		frappe.throw(f"POS Profile not found: {entry.get('pos_profile')}")
	if device.company != profile.company:
		frappe.throw(f"Device company {device.company} does not match POS Profile company {profile.company}.")
	if getattr(device, "pos_profile", None) and device.pos_profile != entry.get("pos_profile"):
		frappe.throw(_("Entry POS Profile does not match the device's POS Profile."))


def _void_target_uuid(entry):
	target_uuid = _payload_dict(entry).get("voids")
	if not isinstance(target_uuid, str) or not target_uuid:
		frappe.throw(_("Void entry payload must contain the uuid of the entry it voids."))
	if target_uuid == entry.get("uuid"):
		frappe.throw(_("Void entry cannot void itself."))
	return target_uuid


def _insert_voided_target(target_uuid, entry, user):
	now = now_datetime()
	# The tombstone is the voided sale's own row (named by target_uuid), so it
	# must carry that sale's real seq from the void payload; a synthetic seq
	# would leave a permanent false seq_gap.
	seq = cint(_payload_dict(entry).get("seq"))
	if seq <= 0:
		frappe.throw(_("Void entry payload must contain the positive seq of the entry it voids."))
	# Only the fixed _ENTRY_TABLE name is interpolated; every value is a bound parameter.
	# nosemgrep: frappe-semgrep-rules.rules.security.frappe-sql-format-injection
	frappe.db.sql(
		f"""insert into {_ENTRY_TABLE}
		(`name`, `creation`, `modified`, `modified_by`, `owner`, `docstatus`, `idx`,
		 `device`, `seq`, `user`, `opening_entry`, `pos_profile`, `schema_version`,
		 `mode`, `status`, `message`, `attempts`, `outcome_delivered`)
		values (%s, %s, %s, %s, %s, 0, 0, %s, %s, %s, %s, %s, 1, %s, 'voided', %s, 0, 1)""",
		(
			target_uuid,
			now,
			now,
			user,
			user,
			entry.get("device"),
			seq,
			entry.get("user"),
			entry.get("opening_entry"),
			entry.get("pos_profile"),
			entry.get("mode") or "online",
			"Voided before the sale reached the server.",
		),
	)


def _void_accepted_invoice(entry, device, target, invoice_name, uuid):
	invoice = frappe.get_doc("POS Invoice", invoice_name)
	opening_status = frappe.db.get_value("POS Opening Entry", target.get("opening_entry"), "status")

	if invoice.docstatus == 2:
		_update_entry(target.get("name"), status="voided", message=f"Cancelled by void entry {uuid}.")
		return

	if invoice.docstatus == 1 and opening_status == "Open":
		invoice.flags.ignore_permissions = True
		invoice.cancel()
		_update_entry(target.get("name"), status="voided", message=f"Cancelled by void entry {uuid}.")
		return

	warning_name = warnings.raise_warning(
		"void_after_ingest",
		message=(
			f"Void entry {uuid} targets sale {target.get('name')}, which was already posted as "
			f"{invoice_name}; the POS session is closed so the invoice was kept."
		),
		what_to_do="Review the invoice; if the sale did not happen, issue a return or credit note.",
		pos_profile=target.get("pos_profile") or entry.get("pos_profile"),
		device=device.name,
		cashier=target.get("user") or entry.get("user"),
		amount=_entry_amount(target),
		till_receipt_no=target.get("till_receipt_no") or entry.get("till_receipt_no"),
		pos_invoice=invoice_name,
		outbox_entry=target.get("name"),
		details={
			"void_entry": uuid,
			"target_entry": target.get("name"),
			"invoice_docstatus": invoice.docstatus,
			"opening_status": opening_status,
		},
		dedupe_key=f"void_after_ingest:{target.get('name')}",
	)
	if warning_name:
		_update_entry(target.get("name"), warning=warning_name)


def _load_void_target(target_uuid, lock=False):
	lock_clause = " for update" if lock else ""
	# Only the fixed _ENTRY_TABLE name and lock_clause literal are interpolated.
	# nosemgrep: frappe-semgrep-rules.rules.security.frappe-sql-format-injection
	rows = frappe.db.sql(
		f"select * from {_ENTRY_TABLE} where name=%s{lock_clause}", (target_uuid,), as_dict=True
	)
	return rows[0] if rows else None


def _validate_void_target(entry, device, target):
	target_name = target.get("name")
	if target.get("device") != entry.get("device"):
		frappe.throw(f"Void entry cannot target entry {target_name} because it belongs to another device.")
	if target.get("pos_profile") != entry.get("pos_profile"):
		frappe.throw(
			f"Void entry cannot target entry {target_name} because it belongs to another POS Profile."
		)
	target_company = frappe.db.get_value("POS Profile", target.get("pos_profile"), "company")
	if target_company != device.company:
		frappe.throw(f"Void entry cannot target entry {target_name} because it belongs to another company.")


def _apply_void(entry, device, target, uuid):
	target_uuid = target.get("name")
	status = target.get("status")
	if status == "voided":
		return
	if status == "accepted":
		if target.get("pos_invoice"):
			_void_accepted_invoice(entry, device, target, target.get("pos_invoice"), uuid)
		return
	_update_entry(
		target_uuid,
		status="voided",
		message=f"Voided by entry {uuid} before an invoice was created.",
	)


def _handle_void(entry, device, user, uuid):
	target_uuid = _void_target_uuid(entry)
	target = _load_void_target(target_uuid)
	if target is None:
		try:
			_insert_voided_target(target_uuid, entry, user)
		except Exception as exc:
			if not (isinstance(exc, frappe.DuplicateEntryError) or frappe.db.is_duplicate_entry(exc)):
				raise
			# The original arrived (or a peer voided this target) between the
			# lookup and the insert; re-read it and take the normal path.
			target = _load_void_target(target_uuid, lock=True)
			if target is None:
				raise
		else:
			_mark_accepted(entry, device, voids=target_uuid)
			return
	else:
		target = _load_void_target(target_uuid, lock=True)
		if target is None:
			frappe.throw(f"Outbox entry {target_uuid} disappeared while voiding.")

	_validate_void_target(entry, device, target)
	_apply_void(entry, device, target, uuid)
	_mark_accepted(entry, device, voids=target_uuid)


def _handle_transient(entry, device, exc, uuid, commit=True):
	message = str(exc) or exc.__class__.__name__
	current_attempts = cint(frappe.db.get_value("POS Outbox Entry", uuid, "attempts"))
	attempts = current_attempts + 1

	if attempts >= MAX_ATTEMPTS:
		warning_name = warnings.raise_warning(
			"held",
			message=f"Entry {uuid} failed after {attempts} attempts: {message}",
			what_to_do="Check database health, then release the held sale from the dashboard.",
			pos_profile=entry.get("pos_profile"),
			device=device.name,
			cashier=entry.get("user"),
			amount=_entry_amount(entry),
			till_receipt_no=entry.get("till_receipt_no"),
			outbox_entry=uuid,
			details={"attempts": attempts, "error": message},
			dedupe_key=f"held:{uuid}",
		)
		fields = {"status": "held", "message": message, "attempts": attempts}
		if warning_name:
			fields["warning"] = warning_name
		_update_entry(uuid, **fields)
		# Commit the held outcome before acking (design §5.9).
		if commit:
			frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
		return _result(uuid, "held", message=message)

	_update_entry(uuid, attempts=attempts)
	# Commit the attempt count so a crash does not replay endless retries (design §5.9).
	if commit:
		frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
	return _result(uuid, "retry", message=message)


def _handle_permanent(entry, device, exc, interactive, uuid, commit=True):
	message = str(exc) or exc.__class__.__name__

	if interactive:
		_update_entry(uuid, status="rejected", message=message)
		# Commit the rejection before acking it (design §5.9).
		if commit:
			frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
		return _result(uuid, "rejected", message=message)

	warning_name = warnings.raise_warning(
		"held",
		message=message,
		what_to_do="Review the held sale from the dashboard and release or correct it.",
		pos_profile=entry.get("pos_profile"),
		device=device.name,
		cashier=entry.get("user"),
		amount=_entry_amount(entry),
		till_receipt_no=entry.get("till_receipt_no"),
		outbox_entry=uuid,
		details={"reason": message},
		dedupe_key=f"held:{uuid}",
	)
	fields = {"status": "held", "message": message}
	if warning_name:
		fields["warning"] = warning_name
	_update_entry(uuid, **fields)

	if isinstance(exc, build.PriceChangeNotAllowed):
		undercharge = flt(getattr(exc, "undercharge", 0.0))
		warnings.raise_warning(
			"rule_violation",
			message=message,
			what_to_do="Check the till's price and discount permissions with the cashier.",
			pos_profile=entry.get("pos_profile"),
			device=device.name,
			cashier=entry.get("user"),
			amount=undercharge,
			till_receipt_no=entry.get("till_receipt_no"),
			outbox_entry=uuid,
			details={"undercharge": undercharge},
		)
	# Commit the permanent-failure outcome before acking (design §5.9).
	if commit:
		frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
	return _result(uuid, "held", message=message)


def _record_offline_warnings(entry, device, invoice, uuid) -> None:
	profile = frappe.get_cached_doc("POS Profile", entry.get("pos_profile"))
	mismatches = build.offline_price_mismatches(invoice, profile)
	if mismatches:
		total = sum(flt(item.get("amount")) for item in mismatches)
		warnings.raise_warning(
			"price_mismatch",
			message=f"Offline sale {entry.get('till_receipt_no')} differs from the price list",
			what_to_do="Review the price difference; the sale was kept as charged.",
			pos_profile=entry.get("pos_profile"),
			device=device.name,
			cashier=entry.get("user"),
			amount=total,
			till_receipt_no=entry.get("till_receipt_no"),
			pos_invoice=invoice.name,
			outbox_entry=uuid,
			details={"items": mismatches, "total": total},
			dedupe_key=f"price_mismatch:{uuid}",
		)
	negative_items = build.offline_negative_stock_items(invoice)
	if negative_items:
		warnings.raise_warning(
			"negative_stock",
			message=f"Offline sale {entry.get('till_receipt_no')} left stock negative",
			what_to_do="Check stock for the items listed; adjust if needed.",
			pos_profile=entry.get("pos_profile"),
			device=device.name,
			cashier=entry.get("user"),
			till_receipt_no=entry.get("till_receipt_no"),
			pos_invoice=invoice.name,
			outbox_entry=uuid,
			details={"items": negative_items},
			dedupe_key=f"negative_stock:{uuid}",
		)


def ingest_one(
	entry: dict,
	device,
	interactive: bool,
	accept_till_figures: bool = False,
	already_locked: bool = False,
) -> dict:
	"""Ingest a single outbox entry, committing it in its own transaction.

	With already_locked=True the caller holds the entry row lock and owns the
	transaction. This function then neither commits nor rolls back the outer
	transaction: it uses a savepoint for the invoice attempt and leaves the
	final commit to the caller.
	"""
	uuid = entry.get("uuid")
	user = frappe.session.user or "Administrator"
	caller_transaction = already_locked

	if not already_locked:
		# 1. Claim the UUID (or leave an existing row untouched); commit so the row
		# survives a rollback of the invoice transaction and locks are released.
		# A plain read lets a retry of an already-committed entry skip INSERT IGNORE,
		# which would otherwise wait on another worker's FOR UPDATE row lock.
		# Only the fixed _ENTRY_TABLE name is interpolated; the uuid is a bound parameter.
		# nosemgrep: frappe-semgrep-rules.rules.security.frappe-sql-format-injection
		exists = frappe.db.sql(f"select name from {_ENTRY_TABLE} where name=%s", (uuid,))
		if not exists:
			_insert_processing(entry, user)
		# Commit the claim row so it survives an invoice rollback (design §5.9).
		frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit

		# 2. Lock the entry row without waiting; a concurrent worker is still on it.
		try:
			# Only the fixed _ENTRY_TABLE name is interpolated; the uuid is a bound parameter.
			# nosemgrep: frappe-semgrep-rules.rules.security.frappe-sql-format-injection
			rows = frappe.db.sql(
				f"select * from {_ENTRY_TABLE} where name=%s for update nowait", (uuid,), as_dict=True
			)
		except Exception as exc:
			if _is_lock_error(exc):
				frappe.db.rollback()
				return _result(uuid, "in_progress", message="Entry is being processed; retry later.")
			raise
	else:
		# The caller already holds the FOR UPDATE lock on this row in its
		# transaction (release_held). Do not commit it away.
		# Only the fixed _ENTRY_TABLE name is interpolated; the uuid is a bound parameter.
		# nosemgrep: frappe-semgrep-rules.rules.security.frappe-sql-format-injection
		rows = frappe.db.sql(f"select * from {_ENTRY_TABLE} where name=%s", (uuid,), as_dict=True)

	if not rows:
		conflict = frappe.db.sql(
			f"select name, pos_profile, device, user, till_receipt_no from {_ENTRY_TABLE} "
			"where device=%s and seq=%s limit 1",
			(entry.get("device"), cint(entry.get("seq"))),
			as_dict=True,
		)
		if not caller_transaction:
			frappe.db.rollback()
		if not conflict:
			return _result(uuid, "held", message="Entry could not be stored.")
		conflict_row = conflict[0]
		message = (
			f"Sequence {entry.get('seq')} for device {entry.get('device')} "
			f"was already used by entry {conflict_row.name}."
		)
		warnings.raise_warning(
			"seq_reuse",
			message=message,
			what_to_do="Check the till's receipt numbering and storage.",
			pos_profile=entry.get("pos_profile") or conflict_row.get("pos_profile"),
			device=device.name,
			cashier=entry.get("user") or conflict_row.get("user"),
			till_receipt_no=entry.get("till_receipt_no") or conflict_row.get("till_receipt_no"),
			outbox_entry=None,
			details={
				"seq": cint(entry.get("seq")),
				"existing_entry": conflict_row.name,
				"colliding_uuid": uuid,
			},
			dedupe_key=f"seq_reuse:{device.name}:{cint(entry.get('seq'))}",
		)
		# Commit the seq_reuse warning before acking held (design §5.9/§5.10).
		if not caller_transaction:
			frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
		return _result(uuid, "held", message=message)

	row = rows[0]

	# 3. Final entries are immutable: a matching fingerprint replays the stored
	# outcome, a different one is a duplicate-UUID conflict. A voided tombstone
	# has no authoritative payload yet, so a late original always reads voided.
	if row.get("status") == "voided":
		if not caller_transaction:
			frappe.db.rollback()
		return _stored_outcome(row)

	if row.get("payload_hash") != entry.get("payload_hash"):
		return _handle_duplicate_payload(entry, row, device, uuid, commit=not caller_transaction)

	if row.get("status") in FINAL_STATUSES:
		if row.get("status") == "accepted":
			stored_reprints = cint(row.get("reprint_count"))
			incoming_reprints = cint(entry.get("reprint_count"))
			if incoming_reprints > stored_reprints:
				_update_entry(uuid, reprint_count=incoming_reprints)
				if not caller_transaction:
					frappe.db.commit()  # nosemgrep: frappe-semgrep-rules.rules.frappe-manual-commit
				return _stored_outcome(dict(row, reprint_count=incoming_reprints))
		if not caller_transaction:
			frappe.db.rollback()
		return _stored_outcome(row)

	# 4-5. Validate, build, submit and record the accepted outcome atomically.
	save_point = None
	if caller_transaction:
		# Keep the caller's row lock and processing status while undoing any
		# partial invoice work from a failed attempt.
		save_point = "pos_outbox_ingest"
		frappe.db.savepoint(save_point)
	try:
		if entry.get("kind") == "void":
			# Take the device lock before any plain read after step 1's commit:
			# the transaction's snapshot then includes prior tombstones, and
			# MariaDB cannot raise 1020 ("record has changed since last read")
			# when this void waits for a concurrent void on the same device.
			frappe.db.sql(
				"select name from `tabPOS Till Device` where name=%s for update",
				(device.name,),
			)
			_validate_void_entry(entry, device, row)
			_handle_void(entry, device, user, uuid)
			if not caller_transaction:
				frappe.db.commit()
			frappe.clear_messages()
			return _result(uuid, "accepted", resolved_at=utc_now_iso())

		_validate_entry(entry, device, row)
		if entry.get("mode") == "offline":
			build.validate_offline_window(entry)
		invoice = build.build_invoice(entry, accept_till_figures=accept_till_figures)
		invoice.submit()
		_mark_accepted(entry, device, invoice)
		if entry.get("mode") == "offline":
			_record_offline_warnings(entry, device, invoice, uuid)
		doc = invoice.as_dict()
		invoice_name = invoice.name
		if not caller_transaction:
			frappe.db.commit()
		frappe.clear_messages()
		return _result(uuid, "accepted", invoice=invoice_name, doc=doc, resolved_at=utc_now_iso())
	except Exception as exc:
		if caller_transaction:
			frappe.db.rollback(save_point=save_point)
		else:
			frappe.db.rollback()
		kind = classify(exc)
		if kind == "auth":
			raise
		if kind == "transient":
			return _handle_transient(entry, device, exc, uuid, commit=not caller_transaction)
		return _handle_permanent(entry, device, exc, interactive, uuid, commit=not caller_transaction)
