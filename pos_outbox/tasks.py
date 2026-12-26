"""Scheduled POS outbox detectors, digest emails and closing alerts."""

from datetime import timedelta
from html import escape

import frappe
from frappe.utils import cint, flt, get_datetime, now_datetime

from pos_outbox import gate, warnings

SEQ_GAP_GRACE_MINUTES = 30
LONG_UNSYNCED_HOURS = 2
BLOCKED_CLOSING_HOURS = 2
TIME_LIMIT_APPROACH_SECONDS = 30 * 60
DIGEST_AUTO_CLOSE_DAYS = 14
AUTO_CLOSE_NOTE = "auto-closed after 14 days"


def _device_info(device: str) -> dict:
	info = frappe.db.get_value("POS Till Device", device, ["code", "pos_profile", "company"], as_dict=True)
	return info or frappe._dict()


def detect_seq_gaps() -> None:
	"""Raise `seq_gap` warnings for accepted sequence numbers missing > 30 minutes.

	Inside each device's accepted sequence range, a missing run is reported once
	the next known entry after it is older than the grace period. Any existing
	positive-seq entry (any status: accepted, held, rejected, voided) counts as
	present; only a seq the server never saw is a gap. Each contiguous run becomes
	one warning keyed `gap:{device}:{start}-{end}`.
	"""
	cutoff = now_datetime() - timedelta(minutes=SEQ_GAP_GRACE_MINUTES)
	devices = frappe.get_all(
		"POS Till Device",
		fields=["name", "code", "pos_profile", "highest_seq_accepted"],
	)
	for device in devices:
		highest = cint(device.highest_seq_accepted)
		if highest <= 0:
			continue

		rows = frappe.db.sql(
			"""select seq, creation, modified
			   from `tabPOS Outbox Entry`
			   where device=%s and seq > 0
			   order by seq""",
			(device.name,),
			as_dict=True,
		)
		present: dict[int, dict] = {}
		for row in rows:
			present.setdefault(cint(row.seq), row)

		last_present_at = None
		for row in present.values():
			stamp = get_datetime(row.modified or row.creation)
			if stamp and (last_present_at is None or stamp > last_present_at):
				last_present_at = stamp

		runs: list[tuple[int, int, int | None]] = []
		run_start = None
		for seq in range(1, highest + 1):
			if seq in present:
				if run_start is not None:
					runs.append((run_start, seq - 1, seq))
					run_start = None
			elif run_start is None:
				run_start = seq
		if run_start is not None:
			runs.append((run_start, highest, None))

		for start, end, next_seq in runs:
			reference_row = present.get(next_seq) if next_seq is not None else None
			reference_at = (
				get_datetime(reference_row.modified or reference_row.creation)
				if reference_row
				else last_present_at
			)
			if reference_at is None or reference_at > cutoff:
				continue

			missing = list(range(start, end + 1))
			code = device.code or device.name
			warnings.raise_warning(
				"seq_gap",
				message=(
					f"Till {code} is missing accepted sequence(s) {start}-{end} "
					f"({len(missing)} missing below highest accepted {highest})."
				),
				what_to_do=(
					"Ask the cashier for the missing till receipt number(s), check the till's "
					"outbox, then add a note explaining the gap."
				),
				pos_profile=device.pos_profile,
				device=device.name,
				till_receipt_no=f"{code}-{start:06d}" if start == end else None,
				details={
					"missing": missing,
					"start": start,
					"end": end,
					"highest_seq_accepted": highest,
				},
				dedupe_key=f"gap:{device.name}:{start}-{end}",
			)


def detect_long_unsynced() -> None:
	"""Raise `long_unsynced` for device sessions whose oldest waiting sale is > 2 h old."""
	cutoff = now_datetime() - timedelta(hours=LONG_UNSYNCED_HOURS)
	sessions = frappe.get_all(
		"POS Device Session",
		filters={"oldest_waiting": ["<", cutoff]},
		fields=[
			"name",
			"device",
			"opening_entry",
			"last_seen",
			"oldest_waiting",
			"waiting_count",
			"waiting_amount",
		],
	)
	for session in sessions:
		device = _device_info(session.device)
		code = device.get("code") or session.device
		count = cint(session.waiting_count)
		amount = flt(session.waiting_amount)
		warnings.raise_warning(
			"long_unsynced",
			message=(
				f"Till {code} has been waiting to sync since {session.oldest_waiting} "
				f"({count} sale(s), {amount})."
			),
			what_to_do=(
				"Check the till is powered on and connected to the internet; sales send by themselves."
			),
			pos_profile=device.get("pos_profile"),
			device=session.device,
			amount=amount,
			details={
				"opening_entry": session.opening_entry,
				"waiting_count": count,
				"waiting_amount": amount,
				"oldest_waiting": str(session.oldest_waiting or "") or None,
				"last_seen": str(session.last_seen or "") or None,
			},
			dedupe_key=f"unsynced:{session.device}:{session.opening_entry}",
		)


def detect_offline_time_limits() -> None:
	"""Raise approaching/reached warnings for slotted offline sessions past their limit."""
	now = now_datetime()
	sessions = frappe.db.sql(
		"""select s.name, s.device, s.opening_entry, s.time_limit_anchor,
		          s.delivered_limit_hours, s.waiting_count, s.waiting_amount,
		          o.pos_profile
		   from `tabPOS Device Session` s
		   inner join `tabPOS Opening Entry` o on o.name = s.opening_entry
		   inner join `tabPOS Till Device` d on d.name = s.device
		   where o.status = 'Open' and d.offline_slot = 1""",
		as_dict=True,
	)
	for session in sessions:
		if not session.time_limit_anchor:
			continue
		anchor = get_datetime(session.time_limit_anchor)
		limit_hours = flt(session.delivered_limit_hours)
		if not anchor or limit_hours <= 0:
			continue

		age_seconds = (now - anchor).total_seconds()
		limit_seconds = limit_hours * 3600
		if age_seconds >= limit_seconds:
			kind = "time_limit_reached"
		elif age_seconds > limit_seconds - TIME_LIMIT_APPROACH_SECONDS:
			kind = "time_limit_approaching"
		else:
			continue

		device = _device_info(session.device)
		code = device.get("code") or session.device
		waiting_count = cint(session.waiting_count)
		waiting_amount = flt(session.waiting_amount)
		pos_profile = session.pos_profile or device.get("pos_profile")
		anchor_key = str(anchor)
		details = {
			"opening_entry": session.opening_entry,
			"device": session.device,
			"code": code,
			"anchor": anchor_key,
			"age_seconds": age_seconds,
			"limit_hours": limit_hours,
			"waiting_count": waiting_count,
			"waiting_amount": waiting_amount,
		}
		dedupe_base = f"{session.device}:{session.opening_entry}:{anchor_key}"

		if kind == "time_limit_approaching":
			minutes_left = max(0, int((limit_seconds - age_seconds) // 60))
			warnings.raise_warning(
				"time_limit_approaching",
				message=(
					f"Till {code} is approaching its {limit_hours:g} h offline time limit "
					f"({minutes_left} min left; {waiting_count} sale(s) waiting, {waiting_amount})."
				),
				what_to_do=(
					"Connect the till to the internet so it can sync and re-anchor before "
					"offline selling stops."
				),
				pos_profile=pos_profile,
				device=session.device,
				amount=waiting_amount,
				details=details,
				dedupe_key=f"time_limit_approaching:{dedupe_base}",
			)
		else:
			warnings.raise_warning(
				"time_limit_reached",
				message=(
					f"Till {code} has reached its {limit_hours:g} h offline time limit; "
					"offline selling has stopped."
				),
				what_to_do=(
					"Connect the till to the internet to sync waiting sales and resume offline selling."
				),
				pos_profile=pos_profile,
				device=session.device,
				amount=waiting_amount,
				details=details,
				dedupe_key=f"time_limit_reached:{dedupe_base}",
			)


def send_digest() -> None:
	"""Auto-close stale information warnings and email a grouped daily digest."""
	now = now_datetime()
	cutoff = now - timedelta(days=DIGEST_AUTO_CLOSE_DAYS)
	stale = frappe.get_all(
		"POS Sync Warning",
		filters={"severity": "information", "status": "open", "creation": ["<", cutoff]},
		pluck="name",
	)
	for name in stale:
		frappe.db.set_value(
			"POS Sync Warning",
			name,
			{
				"status": "checked",
				"note": AUTO_CLOSE_NOTE,
				"resolved_by": "Administrator",
				"resolved_at": now,
			},
			update_modified=False,
		)

	recipients = warnings.alert_recipients()
	if not recipients:
		return

	open_warnings = frappe.get_all(
		"POS Sync Warning",
		filters={"severity": "information", "status": "open"},
		fields=[
			"name",
			"warning_type",
			"pos_profile",
			"device",
			"amount",
			"till_receipt_no",
			"message",
			"creation",
		],
		order_by="warning_type asc, pos_profile asc, creation asc",
	)
	if not open_warnings:
		return

	groups: dict[str, dict[str, list]] = {}
	for row in open_warnings:
		groups.setdefault(row.warning_type, {}).setdefault(row.pos_profile or "—", []).append(row)

	parts = ["<p>Open POS sync warnings (information):</p>"]
	for warning_type in sorted(groups):
		parts.append(f"<h3>{escape(warning_type)}</h3>")
		for pos_profile in sorted(groups[warning_type]):
			parts.append(f"<h4>{escape(pos_profile)}</h4><ul>")
			for row in groups[warning_type][pos_profile]:
				receipt = f" ({row.till_receipt_no})" if row.till_receipt_no else ""
				parts.append(f"<li>{escape(row.name)}{escape(receipt)}: {escape(row.message or '')}</li>")
			parts.append("</ul>")

	frappe.sendmail(
		recipients=recipients,
		subject="[POS] Daily sync warning digest",
		message="".join(parts),
		now=False,
	)


def alert_blocked_closings() -> None:
	"""Alert on closings still blocked by tills more than 2 h after the close request."""
	cutoff = now_datetime() - timedelta(hours=BLOCKED_CLOSING_HOURS)
	openings = frappe.get_all(
		"POS Opening Entry",
		filters={
			"outbox_closing_requested_at": ["<", cutoff],
			"status": "Open",
			"docstatus": 1,
		},
		fields=["name", "pos_profile", "outbox_closing_requested_at"],
	)
	for opening in openings:
		result = gate.check_closing(opening.name)
		if result["clear"]:
			continue

		for item in result["blocking"]:
			device = item["device"]
			code = item["code"]
			session = (
				frappe.db.get_value(
					"POS Device Session",
					{"device": device, "opening_entry": opening.name},
					["waiting_count", "waiting_amount", "last_seen"],
					as_dict=True,
					order_by="last_seen desc, name desc",
				)
				or frappe._dict()
			)
			waiting_count = cint(session.get("waiting_count"))
			waiting_amount = flt(session.get("waiting_amount"))
			details = {
				"opening_entry": opening.name,
				"device": device,
				"code": code,
				"waiting_count": waiting_count,
				"waiting_amount": waiting_amount,
				"last_seen": str(session.get("last_seen") or "") or None,
				"reason": item["reason"],
				"closing_requested_at": str(opening.outbox_closing_requested_at or "") or None,
			}
			warnings.raise_warning(
				"closing_blocked",
				message=f"Closing {opening.name} is blocked: {item['reason']}.",
				what_to_do=(
					"Wait for the till to sync and confirm it stopped selling, or use "
					"Close without this till with a note."
				),
				pos_profile=opening.pos_profile,
				device=device,
				amount=waiting_amount,
				details=details,
				dedupe_key=f"blocked:{opening.name}:{device}",
			)
			if waiting_count > 0:
				warnings.raise_warning(
					"till_silent_with_waiting",
					message=(
						f"Till {code} is silent with {waiting_count} sale(s) waiting to sync "
						f"({waiting_amount}) and is blocking closing {opening.name}."
					),
					what_to_do=(
						"Check the till is powered on and connected to the internet; sales send "
						"by themselves, or close without this till with a note."
					),
					pos_profile=opening.pos_profile,
					device=device,
					amount=waiting_amount,
					details=details,
					dedupe_key=f"blocked:{opening.name}:{device}:silent",
				)
