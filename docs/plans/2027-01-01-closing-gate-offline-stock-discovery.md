# Closing gate + offline stock bugs — discovery log and working design

**Status:** implemented 2027-01-01; Python gate/device/action tests, JS tests and the new browser acceptance pass. Existing browser suites pass except scenarios constrained by local midnight, the removed export/import toolbar buttons, and an unaccepted new rapid-succession scenario (see §9).
**Branch:** `fix/closing-gate-offline-stock` (off `version-16` at `1e7bc3b`).
**Base commit:** `1e7bc3b fix(pos): treat held, voided and duplicate results as recorded (#23)`.
**Working tree at start:** clean.

> Working handover written 2027-01-01. The implementation is in the "Implemented" section at
> the end; the investigation below is kept as the record of why.

---

## 1. The two reported bugs

| # | Report | Required outcome |
|---|---|---|
| 1 | POS Closing Entry is blocked by stale/offline device sessions, including shared openings / other POS profiles, with no clean way to end a session. | When online and submitting a POS Closing Entry with no unsynced sales, clear/end the device session(s) because all invoices for that POS profile are known synced. Include a shared opening across devices when all are online. Manager should have a clean session-ending path; stale sessions must not block forever. User's proposal: a `before_submit` hook that sends a heartbeat and verifies everything synced, continuing only then. |
| 2 | Offline stock is not decremented for offline sales already made (pending or recorded offline), so the till allows overselling. | Offline availability must be snapshot minus offline sales that are pending/recorded. The till must not knowingly oversell items already sold. Stock additions unknowable offline are acceptable. Fix related variants consistently. |

Scope note from the user: “these two bugs are expressed in other failure modes also” — look for
related variants in the same mechanisms, not just the one UI path.

---

## 2. Repo/environment facts

- App: `/home/gift/Documents/code-projects/frappe/v16/apps/pos_outbox`.
- Bench root: `/home/gift/Documents/code-projects/frappe/v16`.
- Site: `posnet.localhost`.
- Sibling to inspect: `../erpnext` (ERPNext sits at `/home/gift/Documents/code-projects/frappe/v16/apps/erpnext`).
- Python tests: `bench --site posnet.localhost run-tests --app pos_outbox` (from bench root or use
  the bench binary; verify exact invocation in README).
- JS tests: `npx vitest run`.
- Rebuild JS assets after changing `public/js/**`: `bench build --app pos_outbox`.
- Test/dev settings observed: `outbox_mode = "Safe + offline selling"`, `invoice_type = "POS Invoice"`,
  `allow_negative_stock = 1`.
- **Never commit** `pos-netlab/.api_token` or site credentials.
- Global git policy: commit/push freely to feature branches; default branch is protected; merging
  a PR needs explicit user instruction. Address every OCR review comment before claiming done.
- Specs/design docs use visual-first format (diagrams/tables); implementation plans stay normal
  step/file/snippet form. This document is a working investigation log.
- Prior unrelated work: branch `fix/offline-new-sale-selling-screen` at `54a0ed1` — leave untouched.
- No open GitHub issues at investigation time (`gh issue list --repo Stelele/pos_outbox --state open`
  returned none).
- No files changed before this document was written.

### Relevant commits / invariants already implemented

- `402241b` (or `14fcd44`): `fix(gate): keep draft closing saves side-effect free`.
- `1e7bc3b`: `fix(pos): treat held, voided and duplicate results as recorded`.
- Existing design: `docs/design/2026-12-18-pos-outbox-design.md` §5.4–5.12, decisions 13–26.
- Netlab evidence: `docs/netlab/FINDINGS.md`; repo docs index: `docs/README.md`; handover:
  `docs/plans/HANDOVER.md`.
- Hivemind board read (`~/Documents/code-projects/hivemind/core/INDEX.md`); skills loaded during
  investigation: `hivemind`, `systematic-debugging`, `test-driven-development`.

---

## 3. Bug 1 — closing gate and device-session findings

### 3.1 Current data model

`pos_outbox/pos_outbox/doctype/pos_device_session/pos_device_session.json` fields:

- `device` (Link POS Till Device)
- `opening_entry` (Link POS Opening Entry)
- `last_seen`
- `waiting_count`, `waiting_amount`
- `highest_seq_created`, `highest_seq_accepted`
- `oldest_waiting`
- `acked_stop_at`
- `time_limit_anchor`, `delivered_limit_hours`, `day_end`

There is **no ended/closed marker on POS Device Session**.

`pos_outbox/pos_outbox/doctype/pos_till_device/pos_till_device.json`:

- `name` is the client device UUID (`autoname` portable varchar, not native UUID — test
  `test_uuid_doctypes_use_portable_varchar_primary_keys`).
- `code`, `pos_profile`, `company`, `status` (`Active` / `Retired`), `secret_hash`,
  `previous_secret_hash`, `user_agent`, `registered_by`, `last_seen`, `build`, `persisted`,
  `offline_slot`, `slot_granted_at`, `highest_seq_created`, `highest_seq_accepted`.

`POS Opening Entry` custom fields (`pos_outbox/setup/custom_fields.py` lines ~102–116):

- `outbox_closing_requested_at` — Datetime, read-only.
- `outbox_closed_without` — Small Text JSON list of `{device, user, note, at}`.

### 3.2 Gate implementation (`pos_outbox/gate.py`)

Line map:

- `request_close` (line 25): sets `outbox_closing_requested_at` if absent and **calls
  `frappe.db.commit()` immediately** so the request survives a rolled-back failed submit.
- `check_closing` (line 43): read-only; returns `{"clear": bool, "blocking": [...]}`.
  - Without `outbox_closing_requested_at` it always returns clear (line 55) — this invariant must
    stay (`test_check_closing_without_request_is_read_only`).
  - Loads all `POS Device Session` rows for the opening, orders by `last_seen desc, name desc`, and
    keeps only the **latest session per device**.
  - Filters devices listed in `outbox_closed_without`.
  - A device is clear only if:
    `waiting_count == 0` **and** `highest_seq_created == highest_seq_accepted` **and**
    `acked_stop_at >= outbox_closing_requested_at`.
  - A device with a stale/absent ack is blocking with reason
    `Till {code} last seen {last_seen} — has not confirmed it stopped selling`.
  - A device with `waiting_count > 0` is blocking with
    `Till {code} has {n} sales waiting to sync`.
- `validate_closing` (line 118): only `POS Closing Entry.validate`.
  - Returns immediately when `outbox_mode() == "Off"`.
  - Returns for `docstatus != 1` so **draft saves stay side-effect free**
    (`test_draft_save_does_not_request_close_or_block`).
  - On submit (`docstatus == 1`): `request_close(opening_entry)` then `check_closing`; throws with
    joined reasons if blocked.
- `prevent_cancel_while_blocked` (line 139): `POS Opening Entry.before_cancel`; refuses cancelling a
  blocked closing.
- `close_without_device` (line 157): manager escape hatch. Requires a non-empty note; appends
  `{device, user, note, at}` to `outbox_closed_without`; idempotent per device (keeps first note).
  This is currently the **only** way past a stale/offline device.

`pos_outbox/hooks.py` `doc_events` (line 165):

```python
"POS Closing Entry": { "validate": "pos_outbox.gate.validate_closing" },
"POS Opening Entry": { "before_cancel": "pos_outbox.gate.prevent_cancel_while_blocked" },
```

There is **no `before_submit` hook** wired currently.

### 3.3 Behaviour that causes Bug 1

1. **Sessions never end.** After a normal closing the session rows remain with their old
   `waiting_count`/ack state. A later re-open/re-use or stale session from a dead/closed device can
   block the next closing forever.
2. **First submit always fails for a live till.** `validate_closing` calls `request_close`, which
   commits immediately and starts the gate; the live till only learns `stop_selling=true` on its
   next heartbeat (up to ~30 s later). The submit attempt that requested the close is therefore
   blocked by its own still-unacked session and only succeeds on a later submit after the till
   heartbeats. The user wants an online submit with zero unsynced sales to clear/end the session
   instead.
3. **Shared opening / multiple devices.** `check_closing` evaluates each device session separately.
   If all devices are online and have no unsynced sales, closing should end all their sessions;
   one still-sending device must still block.
4. **Draft/Off invariants** to preserve:
   - `test_draft_save_does_not_request_close_or_block`
   - `test_check_closing_without_request_is_read_only`
   - `test_ack_after_request_clears`
   - `test_stale_clear_does_not_count`
   - `test_close_without_device_is_idempotent`
   - `test_request_close_survives_rollback`
   - `test_cancel_refused_while_blocked`
   - `test_off_mode_skips_gate`
   - `test_alert_blocked_closings_after_two_hours`

### 3.4 Heartbeat / device-identity root causes (`pos_outbox/api/device.py`)

Line map:

- `_lock_profile` line ~38 (locks POS Profile row `FOR UPDATE`).
- `_lock_device_row` line 54 (locks POS Till Device row).
- `_latest_profile_session(device, pos_profile)` line 65 (joins session→opening, filters
  `o.pos_profile`, latest `for update`).
- `_assign_slot` line 96: locks profile→device; if device row already has a `pos_profile`
  different from requested, switches to device's existing profile. Uses `_latest_profile_session`
  to decide whether a recent active holder is clear enough to take over its slot.
- `register_device` line 182:
  - Locks `existing_profile or pos_profile`.
  - If device row already exists, rotates secret, updates `user_agent` / `registered_by`, but
    **never updates `pos_profile` or `company`**.
  - New device gets `code = _next_code(company)`, `company`, `pos_profile`.
  - Response: `{device, code, secret, highest_seq_accepted, offline_slot}`.
- `verify_device` line 240: accepts current or previous secret; timing-safe compare; raises
  `device_clone` warning on invalid secret.
- `heartbeat` line 277:
  - Signature: `device, secret, opening_entry, waiting_count, waiting_amount,
    highest_seq_created, oldest_waiting, build, schema_version, persisted,
    storage_estimate=None, client_events=None`.
  - Verifies device secret, locks profile then device.
  - **Does not validate that `opening_entry` belongs to `device.pos_profile`**, is open/current,
    or that this device owns/can touch that session. It simply upserts
    `POS Device Session(device, opening_entry)`.
  - Computes `stop_selling` from `outbox_closing_requested_at` on the supplied opening.
  - Sets `acked_stop_at = server_time` if `stop_selling and waiting_count == 0 and
    server_time >= closing_requested_at`.
  - Rotation: generates new secret, stores hash and previous hash.
  - Returns `{server_time, secret, stop_selling, opening_status, held_outcomes, offline_slot,
    offline_limit_hours, day_end}`.
  - Also updates `POS Till Device.highest_seq_created`, `last_seen`, `persisted`, `build`;
    `till_wiped` warning if reported seq drops below stored max.
  - `_pending_held_outcomes` / `_mark_held_outcomes_delivered` deliver held outcomes once.

Frontend identity root cause (`pos_outbox/public/js/pos_outbox.bundle.js`):

- `DEVICE_STORAGE_KEY = "pos_outbox.device_uuid"` (line 31).
- `getDeviceUuid()` (line 200) stores one UUID in origin-wide `localStorage`, not per POS profile.
- `ensureRegistered(controller)` (line 887) keys its in-memory skip on
  `registeredKey = "${profile}|${opening}"`, but sends the same origin UUID to `register_device`
  for every profile.
- `recoverDeviceCredentials()` (line 604) does the same.
- `heartbeatTick()` (line 741) sends device, secret, opening, waiting totals, seq, persisted,
  clock tamper events.

Consequences:

- A browser used with multiple POS profiles keeps one `POS Till Device` tied to its first
  profile. Registering under another profile silently leaves `pos_profile`/`company` unchanged.
- Heartbeats for another profile's opening are accepted and create sessions linked to the wrong
  profile, so `check_closing` for that opening sees a device tied elsewhere; slot and session
  queries (`_latest_profile_session`) also use the wrong profile.
- Because device creation is idempotent by UUID and existing tests require secret rotation on
  re-register (`test_reregister_existing_device_rotates_secret_without_warning`,
  `test_register_is_idempotent`), changing the scheme must preserve those tests.

### 3.5 Proposed Bug 1 implementation direction (not finalized)

1. **Session ending/cleanup mechanism**
   - Add an `ended_at` (and optionally `end_reason` / `ended_by`) field to `POS Device Session`
     (or reuse an existing marker if chosen after re-checking).
   - `check_closing` must ignore ended sessions, and/or end sessions as part of closing.
   - Provide a server helper to end sessions for an opening/device after verifying no unsynced
     sales.
2. **Online `before_submit` flow**
   - Wire `POS Closing Entry.before_submit` in `hooks.py`.
   - User proposal: on submit online, send/require a fresh heartbeat from the till closing, verify
     everything is synced (waiting = 0, created = accepted, no pending/held money-at-risk entries),
     end session(s) for that opening/profile, then allow submit.
   - For a shared opening across multiple devices, end all sessions only if all are synced/online;
     otherwise block with the existing clear reasons. A device that is truly offline and
     cannot be verified should still need the manager path (or explicit stale-session end action).
   - Keep draft saves side-effect free; keep `check_closing` read-only when no request exists.
   - Reconcile with `request_close` auto-commit and `pos_auto_close` calling
     `pos_outbox.api.gate.can_close` (it calls `request_close` then `check_closing`).
3. **Heartbeat validation**
   - Validate `opening_entry` exists, belongs to `device.pos_profile`, and is the expected open
     opening (or at minimum do not create/update sessions for another profile/opening).
   - Decide whether heartbeat should reject mismatch (likely `ValidationError`) while keeping
     clock/secret rotation behavior; check existing heartbeat tests that may send arbitrary
     openings (e.g. `test_heartbeat_tolerates_opening_without_start_date`,
     `test_heartbeat_upserts_device_session`).
4. **Device identity across profiles**
   - Scope the browser UUID by POS profile (e.g. `pos_outbox.device_uuid.<profile>` or a profile
     map) OR update existing `POS Till Device.pos_profile`/`company` on re-register when the
     browser presents another profile.
   - Decide carefully because `_offline_slot` / `_latest_profile_session` / `_assign_slot` and
     existing tests (`test_register_is_idempotent`, `test_reregister_existing_device_rotates_secret_without_warning`,
     `test_register_grants_free_slot`, `test_two_companies_both_get_t1`, slot takeover/silent/
     waiting tests) constrain this.
   - A per-profile UUID likely avoids mutating a device that holds another profile's slot; check
     offline slot semantics.
5. **Manager session-ending path**
   - Add a clean manager action to end a stale session (separate from "close without till" note),
     or let `close_without_device` also end the session; expose in `closing_escape.js` UI and
     `api/actions.py` (manager roles, commit audit trail). Existing UI test
     `tests/js/closing_escape.test.js` covers the current "Close without till" contract.
6. **Gap: outbox entries vs session counters**
   - Session fields are only what the last heartbeat reported. Server-side truth for “no unsynced
     sales” should also consider `POS Outbox Entry` rows for the opening/device/profile
     (statuses: pending, processing, held, rejected, voided, accepted, duplicate_payload). Held
     sales may be allowed at closing per design decision 21, but pending/processing/unaccepted
     sales are money at risk.

---

## 4. Bug 2 — offline stock findings

### 4.1 Current offline stock flow

`pos_outbox/public/js/pos_outbox/offline_responder.js`:

- Allow-list includes `erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability`
  and `erpnext.selling.page.point_of_sale.point_of_sale.get_items`.
- `itemListRow(copy, item)` (line 177):
  - Reads `copy.stock?.[warehouse]?.[item.item_code]` raw, returns `actual_qty: stock ?? 0`.
  - **Never subtracts pending/offline sales.**
- `pendingStockQty(entries, itemCode, warehouse)` (line 217):
  - Sums `payload.items` rows matching `item_code`.
  - Skips row only when **both** `row.warehouse` and `warehouse` are present and differ.
  - Uses `row.stock_qty` if non-empty, else `qty * (conversion_factor || 1)`.
- `getItems(call)` (line 280):
  - Currently **synchronous**, filters/search/paginates then maps `itemListRow`.
  - Called from `respond` as `return getItems(call)`.
- `getStockAvailability(call)` (line ~? around 620):
  - Async; reads copy, `warehouse = args.warehouse || copy.profile?.warehouse`.
  - Calls `outbox.pending(Number.MAX_SAFE_INTEGER)` (only status `pending`).
  - `available = snapshot - pendingStockQty(entries, itemCode, warehouse)`.
  - Returns `[available, isStockItem, true]`.
  - Comment: “Offline never blocks on stock: negative quantities are allowed.”
- `respond(call)` is **async** and can await async helpers.
- `itemListRow` also used by `get_items` (POS item selector). `processItemSelection` and
  `getItemDetailsCall` build line detail but do not check stock availability.

`pos_outbox/public/js/pos_outbox/outbox_store.js`:

- `FINAL_STATUSES = accepted | rejected | held | voided | duplicate_payload` (line ~25).
- `pending(limit)` reads only entries with `status === "pending"`, sorted by seq, sliced by limit.
- `waiting()` counts only `pending`; reports `{count, amount, oldest, highest_seq_created}`.
- `markResult` only moves to final statuses; sender finalizes before emitting.
- Void entries are `kind: "void"` with payload `{voids: uuid, seq}`; `commitVoid(entryUuid)`.
- Entries in status `processing`? Verify when reading store; `FINAL_STATUSES` has no processing.
  The client store likely never uses `processing` (server outbox uses it); confirm in store code
  before implementing reservation logic.

`pos_outbox/public/js/pos_outbox/pos_hooks.js`:

- `offlineDisabledReason(doc, copy)` (line 660): checks loyalty, coupon, serial/batch and known
  customer only. **No stock guard.**
- `submitOfflineViaOutbox(ctrl)` (line 688):
  - Sequence: `offlineTillCopy` required → cash-only check → `offlineDisabledReason` → offline
    clock checks (`no_anchor`, `tampered`, `day_end`, `reached`) → `outbox.commitSale`.
  - **No stock availability check before commit**, so an offline sale can oversell even if the
    item list displayed reduced stock.
- `submitViaOutbox(ctrl)` (line 811): online sale path via outbox; `commitSale` at line 908.
- `close_pos` wrapper (line 1162): refuses while `outbox.waiting().count > 0`.

`pos_outbox/public/js/pos_outbox/messages.js`: central user-facing strings; add new stock message
there if needed.

### 4.2 ERPNext native stock behavior (sibling app)

`../erpnext/erpnext/accounts/doctype/pos_invoice/pos_invoice.py`:

- `get_stock_availability(item_code, warehouse)` line 965 returns:
  - stock item: `(bin_qty - pos_sales_qty, True, is_negative_stock_allowed_in_pos(...))`
  - non-stock: `(0, False, False)` (or bundle availability).
- `is_negative_stock_allowed_in_pos` line 1034: returns `True` immediately if
  `Stock Settings.allow_negative_stock` is set; else `reserved_stock <= 0 and
  is_negative_stock_allowed(item_code=...)`.
- Dev/test site has `allow_negative_stock = 1`, so server returns third element `True` and the
  native guard is disabled.

`../erpnext/erpnext/selling/page/point_of_sale/pos_controller.js`:

- Loads `allow_negative_stock` at init (line 129).
- On cart qty/conversion_factor change and qty>0 with `!this.allow_negative_stock`, calls
  `check_stock_availability` (lines 712–716, 758–760).
- `check_stock_availability` (line 851): destructures `resp = [available_qty, is_stock_item,
  is_negative_stock_allowed]`; `if (is_negative_stock_allowed) return;` then throws if
  `available_qty <= 0` (stock item) or `available_qty < qty_needed`.
- `get_available_stock` (line 909) calls server `get_stock_availability` and caches in
  `item_stock_map`.
- `pos_item_selector.js` line ~154 uses `item.is_stock_item`; `itemListRow` fields feed the item
  list display.
- `pos_item_details.js` ~line 299 checks available qty display.

Server offline ingest `pos_outbox/ingest/build.py` / `ingest/core.py`:

- `offline_negative_stock_items(doc)` (build.py ~line 244) projects Bin actual_qty minus
  unconsolidated submitted POS Invoice items, then flags items whose projected stock is negative.
- Offline ingest raises a `negative_stock` warning (information severity / digest) but accepts the
  sale — `test_offline_negative_stock_accepted_and_flagged` in `tests/test_ingest_offline.py`.
- Preserve this server-side warning behavior; Bug 2 is about the **till not knowingly selling
  what it already knows is gone**, while allowing genuinely unknown stock changes offline.

### 4.3 Existing JS tests that encode current Bug 2 behavior

`tests/js/offline_responder.test.js` `describe("get_stock_availability")` (line 615):

- `equals the snapshot when there are no pending sales`: `await responder.respond(call("ITEM-1"))`
  expects `[10, true, true]`.
- `subtracts pending outbox sale quantities and asks for all pending entries`: expects
  `ITEM-1 → [7, true, true]`, `ITEM-2 → [0, true, true]`, and
  `outbox.pending` called with `Number.MAX_SAFE_INTEGER`.
- `never rejects negative stock`: pending 25 against snapshot 10 expects `[-15, true, true]`.

These will need updating if the third tuple element or the reservation/guard semantics change.
Also `get_items` tests may need to await changed async behavior (respond already async).
Other JS test suites to check for impacts: `tests/js/offline_flow.test.js`,
`tests/js/pos_hooks.test.js`, `tests/js/closing_escape.test.js`, `tests/js/export_import.test.js`,
`tests/js/sender.test.js`, `tests/js/outbox_store.test.js`.

### 4.4 Conflict with design decision 15

Design §2 decision 15 / §5.8 says (per checkpoint): globally set `allow_negative_stock=1` and
warn; offline never blocks on stock. Bug 2's requirement contradicts “offline never blocks on
stock” for **known** local sales. Reconcile code, docs (design §5.8/decision 15 and any plan),
and tests explicitly: e.g. offline availability subtracts locally reserved sales and the till
refuses quantities exceeding known availability (while admitting genuinely unknown stock
deliveries/other tills remain possible, and server ingest keeps the `negative_stock` warning).

### 4.5 Proposed Bug 2 implementation direction (not finalized)

1. **Shared reservation helper** for both `getStockAvailability` and `getItems/itemListRow`:
   - Collect relevant local outbox entries AND/OR expose a store method (e.g.
     `reservedStock` / `allEntries`) that includes statuses still consuming local stock.
   - Decide statuses: include `pending`; consider `held` (recorded but not yet invoice, possibly
     controllable via manager), `rejected`? (`rejected` means server didn't record it, maybe local
     stock should release), `accepted` (server stock will reflect after copy refresh; until copy
     refreshes, subtracting accepted could double-count? Need careful design), `voided`
     (should release; void entry payload has `voids` uuid), `duplicate_payload` (not a new sale).
   - **Void handling:** a void entry should cancel the reserved quantity of the original sale
     (and itself has no items). Original sale status becomes `voided` on server result; locally
     `commitVoid` may change status / create void entry. Verify `outbox_store.js` exact behavior
     before deciding.
   - Status/reservation matrix should be written explicitly in code/tests.
2. **`getItems` becomes async** (it already returns through async `respond`). Await local
   reservations and subtract per-item stock in `itemListRow`.
3. **`getStockAvailability` result**
   - Subtract reserved local quantities.
   - Decide `is_negative_stock_allowed` (third tuple element) so the native POS controller enforces
     known-stock guard offline even when server `allow_negative_stock=1`. Possibly return `False`
     when the till copy is in use/offline, or implement a custom `check_stock_availability` wrapper
     in `pos_hooks.js` because native controller returns early when `allow_negative_stock` is true
     (the global setting makes `this.allow_negative_stock` true and skips the check call entirely;
     also server returns third element true). Need to cover both places: item list display and
     cart qty changes.
4. **Pre-submit offline stock guard** in `offlineDisabledReason` / `submitOfflineViaOutbox`:
   - Before `outbox.commitSale`, compute each cart item's stock requirement (stock_uom:
     `stock_qty` or `qty * conversion_factor`), compare to `snapshot - reserved` (including
     multiple rows of same item in cart), and refuse the sale with a clear message if insufficient.
   - Only enforce for stock items and when the copy has stock data; non-stock items skip.
   - Must handle conversion factors/UoM and multiple warehouses if rows carry warehouse.
   - Preserve server offline ingest behavior and `negative_stock` warning tests.
5. **Related variants to check**:
   - `process_item_selection` / `getItemDetailsCall` might need available stock hints? At least
     don't show wrong stock.
   - Return/refund offline is online-only (design) — check but likely not applicable.
   - Other tills' sales cannot be known offline; acceptable per user.
   - When a pending sale becomes `accepted`, till copy refresh timing vs reservation release: avoid
     double subtraction after copy refresh updates snapshot. Need define source-of-truth:
     snapshot captured at copy refresh time; server-side accepted sales may already be in snapshot
     if copy refreshed after sync. Use accepted entries only while `copy.captured_at` predates
     acceptance? The till copy likely doesn't include accepted outbox entries; check
     `api/till_copy.py` and `till_copy.js` to see snapshot generation timestamp/behavior.
   - Server-side `allow_negative_stock=1` means server accept still allows negatives; keep
     warning.

---

## 5. Key files map

| Area | Files |
|---|---|
| Closing gate | `pos_outbox/gate.py`, `pos_outbox/api/gate.py`, `pos_outbox/hooks.py`, `pos_outbox/api/actions.py`, `pos_outbox/tasks.py`, `pos_outbox/public/js/pos_outbox/closing_escape.js` |
| Device/session | `pos_outbox/api/device.py`, `pos_outbox/pos_outbox/doctype/pos_till_device/pos_till_device.json`, `pos_outbox/pos_outbox/doctype/pos_device_session/pos_device_session.json`, `pos_outbox/public/js/pos_outbox.bundle.js` |
| Offline stock | `pos_outbox/public/js/pos_outbox/offline_responder.js`, `pos_outbox/public/js/pos_outbox/outbox_store.js`, `pos_outbox/public/js/pos_outbox/pos_hooks.js`, `pos_outbox/public/js/pos_outbox/messages.js`, `pos_outbox/public/js/pos_outbox/till_copy.js`, `pos_outbox/api/till_copy.py` |
| Ingest/warnings | `pos_outbox/ingest/build.py`, `pos_outbox/ingest/core.py`, `pos_outbox/api/warnings.py`, `pos_outbox/tests/test_ingest_offline.py` |
| Tests | `pos_outbox/tests/test_gate.py`, `test_device.py`, `test_actions.py`, `test_settings.py`, `test_till_copy.py`, `tests/js/offline_responder.test.js`, `pos_hooks.test.js`, `closing_escape.test.js`, `offline_flow.test.js`, `export_import.test.js`, `sender.test.js`, `outbox_store.test.js` |
| Docs/design | `docs/design/2026-12-18-pos-outbox-design.md` (§5.8, §5.11, decisions 13–26), `docs/README.md`, `docs/plans/HANDOVER.md`, `docs/netlab/FINDINGS.md` |
| ERPNext reference | `../erpnext/erpnext/accounts/doctype/pos_invoice/pos_invoice.py`, `../erpnext/erpnext/selling/page/point_of_sale/pos_controller.js`, `pos_item_selector.js`, `pos_item_details.js`, `point_of_sale.py`, `pos_closing_entry.py`, `pos_opening_entry.py` |

---

## 6. Test invariants and expectations to preserve

Python gate/device/action invariants from context:

- `test_draft_save_does_not_request_close_or_block`
- `test_check_closing_without_request_is_read_only`
- `test_ack_after_request_clears`
- `test_stale_clear_does_not_count`
- `test_close_without_device_is_idempotent`
- `test_request_close_survives_rollback`
- `test_register_is_idempotent`
- `test_reregister_existing_device_rotates_secret_without_warning`
- `test_register_grants_free_slot`
- `test_two_companies_both_get_t1`
- slot takeover / silent / waiting tests (`test_takeover_from_recent_clear_holder`,
  `test_no_takeover_from_silent_or_waiting_holder`, `test_heartbeat_grants_slot_when_freed`,
  `test_persisted_zero_releases_slot`)
- `test_offline_negative_stock_accepted_and_flagged` (server ingest must keep warning and accept)
- closing-escape UI tests in `tests/js/closing_escape.test.js`.

JS stock expectations currently encoding old behavior to reconcile in
`tests/js/offline_responder.test.js`: `[10, true, true]`, `[7, true, true]`, `[0, true, true]`,
`[-15, true, true]`.

---

## 7. Verification workflow

1. Write failing Python tests first and run targeted tests via bench.
2. Write failing JS vitest tests first (`npx vitest run tests/js/...`).
3. Implement server + JS fixes; update conflicting tests/docs (design decision 15) with rationale.
4. Rebuild assets: `bench build --app pos_outbox`.
5. Run full Python test suite and full vitest suite.
6. Run app lint/format if configured (check `pyproject.toml`, ruff, pre-commit).
7. Commit/push feature branch freely; open PR; read OCR review comments and address every one
   before reporting done.

---

## 8. Open questions / decisions still to finalize before coding

- Exact session-end marker/field name and whether ended sessions are kept for audit.
- Exact meaning of “no unsynced sales” in `before_submit`: session counters only vs. outbox rows
  (pending/processing/held/etc.) vs. both; how shared opening/multiple devices are handled.
- Whether `register_device` should update `pos_profile`/`company` for a reused UUID or browser
  should mint a per-profile device UUID; impact on offline slots/idempotency tests.
- Whether heartbeat should hard-reject opening/profile mismatch, and how to handle existing
  tests that call heartbeat with an opening of the same profile only.
- Whether manager session-ending is a new whitelisted action or extends `close_without_device`;
  UI exposure in `closing_escape.js`.
- Reservation status matrix in the client (pending/held/sending/accepted/voided/rejected/
  duplicate_payload), void cancellation, and how accepted sales interact with till-copy snapshot
  freshness.
- Whether to return `is_negative_stock_allowed=false` from offline responder and/or wrap
  `check_stock_availability` in `pos_hooks.js` given ERPNext skips checks when
  `allow_negative_stock=1`.
- Exact user-facing stock refusal message (add to `messages.js`).

---

## 9. Implemented (2027-01-01)

Decisions taken for the open questions in §8:

- **Session end marker:** `POS Device Session` gains `ended_at` (Datetime) and `end_reason`
  (Data). Ended sessions are kept for audit and skipped by `check_closing`.
- **What "no unsynced sales" means:** session counters `waiting_count == 0`,
  `highest_seq_created == highest_seq_accepted`, **and** no `POS Outbox Entry` for that
  device/opening in `processing` or `pending`. A session is also ended on submit only when
  its latest `last_seen` is within 90 s (online). `held` sales are still allowed at closing
  (design decision 21).
- **Submit flow:** the existing `POS Closing Entry.validate` hook (runs on submit, never on
  drafts) calls `request_close`, then `end_synced_sessions` (ends every online, synced session
  on the opening — shared openings end all synced online devices in one pass), then
  `check_closing`. No separate `before_submit` hook was added: the server cannot send a
  heartbeat to the till, so it uses the latest heartbeat and the outbox rows. `api.gate.can_close`
  does the same for `pos_auto_close`; if another till still blocks, `can_close` restores the
  provisional session ends so the opening's sessions stay unchanged while blocked.
- **Silent/dead tills:** still block. Manager `close_without_device` now also ends that device's
  session (`end_reason = "closed_without_device"`), so the existing UI path is the clean
  session-ending path. If an ended session heartbeats again with waiting or unaccepted sales,
  `heartbeat` reopens it (`ended_at = null`) so the gate protects those sales.
- **Heartbeat validation:** rejects an `opening_entry` whose POS Profile differs from the
  device's profile (missing opening still tolerated).
- **Device identity:** the browser UUID is stored per profile
  (`pos_outbox.device_uuid.<profile>`); a legacy `pos_outbox.device_uuid` value is migrated to
  the active profile on first lookup and removed, so upgraded tills keep their registered
  device. `register_device` is unchanged.
- **Offline reservation statuses:** `pending`, `held`, and `accepted` entries whose
  `resolved_at` is after the till copy's `captured_at` reserve stock. `void`, `rejected`,
  `voided`, `duplicate_payload` and pre-snapshot `accepted` entries reserve nothing. A pending
  or held return (negative quantity) adds nothing back to available stock. Accepted results
  from ingest and heartbeat carry a server-issued UTC `resolved_at` (replays use the entry's
  server `modified` time), so browser clock skew cannot affect the comparison. `markResult`
  records `resolved_at`; `Outbox.allEntries()` reads all entries (offline responder and submit
  guard fall back to `pending(MAX)` when only `pending` exists).
- **Stock enforcement:** `get_items` and `get_stock_availability` subtract reservations;
  `get_stock_availability` returns `false` for `is_negative_stock_allowed` while offline;
  `submitOfflineViaOutbox` refuses a cart whose stock items exceed known stock left, using
  `MSG.STOCK_OFFLINE` ("Not enough stock offline — {0} has only {1} left."). Items without
  stock data in the copy are never blocked; server ingest keeps `negative_stock` warnings.
- **Design decision 15** is annotated in the design doc: server accepts negative stock and
  warns; the offline till refuses only known local oversell.

**Files changed:** `pos_outbox/gate.py`, `pos_outbox/api/device.py`, `pos_outbox/api/gate.py`,
`pos_outbox/pos_outbox/doctype/pos_device_session/pos_device_session.json`,
`pos_outbox/public/js/pos_outbox/offline_responder.js`, `outbox_store.js`,
`pos_outbox/public/js/pos_outbox/pos_hooks.js`, `pos_outbox/public/js/pos_outbox/messages.js`,
`pos_outbox/public/js/pos_outbox.bundle.js`, tests in `pos_outbox/tests/test_gate.py`,
`test_device.py`, `tests/js/offline_responder.test.js`, `tests/js/offline_flow.test.js`, and
the design doc.

**Verification:** `bench --site posnet.localhost migrate` (new session fields),
`run-tests --module test_gate` (20 OK), `test_device` (26 OK), `test_actions` (18 OK),
`npx vitest run` (210 OK), `bench build --app pos_outbox`. Browser acceptance on
`posnet.localhost` in Chrome and Firefox: new `pos-netlab/fixes_acceptance.mjs` 2/2 OK in each
browser (offline stock guard + closing ends session); `outbox_acceptance.mjs` 13/13 OK in each
browser after an isolated rerun of the known intermittent session-expiry scenario;
`offline_acceptance.mjs` scenarios 1–5, 7, 8, 11 OK in both browsers, with scenario 6 constrained
by local midnight, scenario 9 blocked by the removed export/import toolbar buttons, and scenario
12 not accepted; details in `docs/netlab/FINDINGS.md`.

**PR #25 review fixes (2027-01-02):** legacy `pos_outbox.device_uuid` key migrated to the
per-profile key; accepted stock reservations use server-issued UTC timestamps from ingest and
heartbeat results (replays use the stored server `modified` time); `api.gate.can_close`
restores provisional session ends when another till still blocks; pending/held return rows
(negative quantity) no longer add local available stock. Added tests in `test_gate`,
`test_ingest_core`, `test_actions`, `offline_responder.test.js` and `outbox_store.test.js`.

**Remaining / follow-up:** PR #25 to `version-16`.
