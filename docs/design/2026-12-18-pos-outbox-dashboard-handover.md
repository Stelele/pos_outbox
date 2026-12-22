# Handover: POS offline sales and sync warnings on the Njeremoto Dashboard (2026-12-18)

For whoever builds the dashboard side (`erpnext-dashboard` Vue app + `awesome_dashboard` Frappe
endpoints). The POS side is specified in `2026-12-18-pos-outbox-design.md` (same folder); read
§2, §5.9–§5.12 there for context.

## Status (2026-12-19): implemented in release 1a

The POS side is live. Whitelisted `pos_outbox` endpoints available now (all audited; manager/role
checks where noted in code):

| Endpoint | Purpose |
|---|---|
| `pos_outbox.api.warnings.get_sync_warnings` | list warnings with per-status counts (company-scoped, filters for status/date/type) |
| `pos_outbox.api.warnings.get_sync_warning_detail` | one warning with details and the stored held entry when present |
| `pos_outbox.api.warnings.get_till_sync_status` | per-till freshness, waiting totals and blocking openings |
| `pos_outbox.api.actions.release_held` | release a held sale (optionally accepting the till's figures) |
| `pos_outbox.api.actions.post_into_today` | post a held or late sale into today's open session |
| `pos_outbox.api.actions.close_without_device` | close a session without a silent till (note required) |
| `pos_outbox.api.actions.mark_checked` | mark a warning checked (optional note) |
| `pos_outbox.api.actions.add_note` | add a note / mark noted |
| `pos_outbox.api.device.register_device` | idempotent till registration, returns device code and secret |
| `pos_outbox.api.device.verify_device` | verify a till secret (used by ingest/heartbeat) |
| `pos_outbox.api.device.heartbeat` | till state, waiting count/amount and stop-selling flag |
| `pos_outbox.api.ingest.ingest` | idempotent batch ingest, 1–5 entries per call |
| `pos_outbox.api.boot.get_till_config` | `outbox_mode` and build/min-build for the browser bundle |
| `pos_outbox.api.boot.report_self_check_failure` | log a boot self-check failure to Error Log |

`pos_outbox.api.gate.can_close` exists and is called from `pos_auto_close`, but is **internal and
not whitelisted** — the dashboard should read blocking state from `get_till_sync_status` instead.

The dashboard's own `api.pos_sync.*` endpoints in the table below are **not built yet**; they
belong to the `awesome_dashboard` work and can now wrap the live `pos_outbox` actions above. The
Vue views and the refunds-search additions are likewise still to do.

## Why

The new `pos_outbox` app lets tills keep selling through bad and missing internet. Sales made
while offline sync later, and anything unusual during sync becomes a **warning**. The owner runs
the business from the dashboard, so both must show there, and the owner must be able to **act**:
release a held sale, mark a warning checked, note what happened with a missing receipt number.
Warnings should be rare; when they happen they must not be missed.

## What the POS side provides (Frappe data)

- **POS Invoice** custom fields: `till_receipt_no` (e.g. `T1-000123`), `offline_sale` (check),
  `pos_outbox_id` (UUID). Offline sales are normal submitted POS Invoices with the real sale time
  (`posting_date`/`posting_time`), not the sync time.
- **POS Sync Warning** doctype: `name`, `warning_type`, `severity` (`money_at_risk` /
  `information`), `pos_profile`, `device`, `cashier`, `amount`, `till_receipt_no`, `pos_invoice`
  (may be empty for held sales), `outbox_entry`, `message` (human text), `what_to_do`, `details`
  (JSON), `creation`, `status` (`open` / `checked` / `released` / `posted` / `noted`),
  `resolved_by`, `resolved_at`, `note`.
- **Money at risk** (also emailed at once by `pos_outbox`): `seq_gap`, `seq_reuse`, `till_wiped`,
  `device_clone`, `device_extra`, `held`, `late_sale`, `rule_violation`, `void_after_ingest`,
  `clock_tamper`, `time_limit_approaching`, `closing_blocked`, `till_silent_with_waiting`.
  **Information** (daily digest email; auto-close after N days): `negative_stock`,
  `price_mismatch`, `long_unsynced`, `time_limit_reached`.
- Server actions in `pos_outbox` (whitelisted, audited): release held entry; release accepting
  the till's figures; post a held/late sale into today's session; close a session without a
  silent till; mark checked; add note.
- Emails are sent by `pos_outbox` itself (POS Settings `alert_emails`); the dashboard does not
  send them.

## Asked of `awesome_dashboard` (Frappe side)

Follow the existing pattern (`api/refunds.py`): thin whitelisted endpoints, company-scoped,
permission-checked. **If `pos_outbox` is not installed, every endpoint returns an empty result**
(soft dependency — the dashboard must never break).

| Endpoint (suggested) | Returns / does |
|---|---|
| `api.pos_sync.get_sync_warnings(company, status=None, from_date=None, to_date=None, warning_type=None)` | list of warnings with invoice/profile/till info; counts per status for a badge |
| `api.pos_sync.get_sync_warning_detail(name)` | one warning with details and, for `held`, the stored sale (items, payments, totals) |
| `api.pos_sync.release_held_sale(name, accept_till_figures=False)` | calls the `pos_outbox` release action; returns the new invoice or the new failure reason |
| `api.pos_sync.post_into_today(name)` | posts a held or late sale into the profile's current open session (original sale time + till receipt no kept) |
| `api.pos_sync.close_without_device(opening_entry, device, note)` | owner's escape hatch when a till went silent with unsynced sales; note required |
| `api.pos_sync.mark_warning_checked(name, note=None)` | status → checked |
| `api.pos_sync.add_warning_note(name, note)` | status → noted (used for `seq_gap`) |
| `api.pos_sync.get_till_sync_status(company)` | per till: last seen, waiting sales (count and amount), oldest waiting age, offline now?, sessions blocked from closing and why |
| existing `refunds.get_pos_invoices_for_refund` | **search also matches `till_receipt_no`** (exact/prefix, guarded with `has_field`), and shows held entries as "received from till — owner must release" |

Also check: the sales summary endpoints (`dashboard_sales_aggregated`, `grouped_sales_summary`,
etc.) count POS Invoices by `posting_date`, so an offline sale synced the next morning lands on
the day it was sold. If they rely on consolidated Sales Invoices, offline sales appear only after
closing — say so in the UI or adjust.

## Asked of the Vue app

- **Warnings view** (new page or a tab near Refunds): open warnings first, filter by type/till/
  date, badge in the navigation with the open count.
- Detail panel with the human message, the sale contents, and the actions allowed for its type:
  - `held` → **Release**, **Release accepting the till's figures** (confirm), or **Post into
    today's session**; failure keeps it held with the new reason
  - `late_sale` → **Post into today's session**
  - `closing_blocked` / `till_silent_with_waiting` → **Close without this till** (note required)
  - `seq_gap` → **Add note** (required text)
  - everything else → **Mark checked** (optional note)
- Show `cashier`, `amount` and `what_to_do` prominently; money-at-risk first, information grouped.
- **Till status** strip: which tills are offline now, how many sales are waiting, and which
  sessions cannot close yet and why (e.g. "Till T2 last seen 18:02 — can close after 22:02").
- Wherever POS invoices are listed (refunds search, sales drill-downs): show the **till receipt
  number** and an **Offline** badge for `offline_sale`.

## Not asked of the dashboard

Sending alert emails (done by `pos_outbox`), device slot management day to day (automatic).

## Permissions

Same roles that can process refunds today, unless the owner decides otherwise. Every action
records who and when.

## Rollout order

1. `pos_outbox` ships the doctypes and actions.
2. `awesome_dashboard` endpoints (soft dependency).
3. Vue view.
Steps 2–3 can be built against fixture data before step 1 lands.

## Not in scope

Refunds of unsynced sales (refunds stay online and need the sale synced first); offline behaviour
of the dashboard itself.
