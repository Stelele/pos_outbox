# POS Outbox — Release 1b Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship release 1b of `pos_outbox`: cashiers can keep selling on cash during slow or zero internet, with a till copy, an offline responder, offline completion and a till receipt, from a slot-controlled device that obeys a sound offline time limit and the session's day boundary, and whose outbox can be exported and imported by the server. The Firefox lockdown pack is produced and trialled.

**Architecture:** Extends the shipped 1a app (online outbox + idempotent ingest + closing gate). Server: new slot and time-limit fields on POS Till Device / POS Device Session, till-copy endpoint, Rule C offline ingest checks, export import endpoint, time-limit alerts. Browser: new pure modules for the till copy, offline clock, offline responder and till receipt; `pos_hooks` selects a local completion path in `Safe + offline selling`; `bundle.js` wires heartbeat acks, the clock, the till copy and offline UI. The IndexedDB schema stays version 1: new state lives in the existing `meta` store, so upgrades never discard the outbox.

**Tech Stack:** Frappe v16 / ERPNext 16.60 (POS Invoice), Python 3.14, MariaDB 11.8; browser JS (ES modules bundled by Frappe's esbuild), npm `uuid` v11, IndexedDB, Web Locks; tests: `bench run-tests` (Frappe `IntegrationTestCase`), Vitest + `fake-indexeddb`, `pos-netlab` (puppeteer, Firefox + Chrome) for browser acceptance.

**Spec:** `apps/pos_outbox/docs/design/2026-12-18-pos-outbox-design.md` (rev 2), especially §5.1, §5.2, §5.4, §5.6, §5.7, §5.8, §5.9, §5.13, §5.15, §6, §8, §9. Section numbers (§) below refer to it. Builds on the shipped 1a interfaces listed in `docs/plans/2026-12-19-pos-outbox-release-1a.md`.

## Global Constraints

- Bench: `/home/gift/Documents/code-projects/frappe/v16`. Dev site: `posnet.localhost`. App `pos_outbox`; branch **`feat/release-1b`** off `version-16`. Commit freely on the feature branch; **never merge into `version-16` or push to a default branch without the owner's explicit say-so**.
- Zero edits to `apps/frappe` or `apps/erpnext`. Owner-app changes (`pos_expenses`, `awesome_dashboard`, `pos_auto_close`) go in their own repos on their own feature branches, unmerged.
- `frappe.call` paths include the `.api` module segment: e.g. `pos_outbox.api.device.heartbeat`.
- `outbox_mode` options become `Off`, `Safe`, `Safe + offline selling`. Any mode other than `Off` still requires POS Settings `invoice_type = "POS Invoice"` and Stock Settings `allow_negative_stock = 1` (existing `validate_pos_settings`).
- Offline selling requires **all** of: mode `Safe + offline selling`; device holds a slot (`offline_slot = 1`); `persist()` granted (`persisted = 1`); a valid till copy with matching stamp; a fresh heartbeat anchor; clock not tampered; before the time limit and the session day boundary.
- **Cash only offline.** Non-cash payment modes are blocked offline with: `Card and EcoCash need internet — take cash or wait.` Pesepay cannot work offline.
- Disabled offline: loyalty redemption, coupon codes, serial/batch items, new customers.
- **Offline prices** come from the till copy of the price list; pricing rules are not applied. Offline entries without `pricing_rules` already build with `ignore_pricing_rule = 1`.
- **Rule C (offline only, §5.9):** stock shortfall accepted (`negative_stock`, information); price differences kept as charged (`price_mismatch`, information, with direction); POS Profile limits (`allow_rate_change`, `allow_discount_change`, max discount) still enforced (`rule_violation`, money at risk); paid ≠ server total within cash rounding tolerance accepted and written off, beyond tolerance held. Online sales keep interactive rejection and server pricing.
- **Time limit:** POS Profile `offline_time_limit_hours` override else POS Settings `offline_time_limit_hours` (default 4). Counts from the last heartbeat **ack** (server timestamp). Elapsed = `max(monotonic elapsed, forward wall-clock elapsed)`. Persisted as wall-clock deadline + highest wall time seen. A backwards clock sets `clock_tamper` and stops offline selling. The server stores the limit last delivered and validates with `max(delivered, current)`.
- **Session day boundary:** offline selling stops at the end of the opening entry's start day (midnight after `period_start_date`).
- **Sale time (offline):** server time at last ack + elapsed; clamped at ingest to `[opening.period_start_date, server now]` (existing `clamp_sale_time`).
- **Device slots:** per POS Profile `offline_device_slots` (default 1). A new device takes a free slot automatically. No free slot: it takes over a slot only from an active holder whose last heartbeat was recent (≤ 90 s) and clear (`waiting_count == 0` and `highest_seq_created == highest_seq_accepted` on its latest session). Otherwise the new device is online-only and `device_extra` is emailed. `persisted == 0` can never hold a slot.
- **Durability:** offline completion prints the till receipt only **after** the strict IndexedDB commit resolves. Outbox entries are never discarded by upgrades; till-copy stamp mismatch discards the copy only.
- **Schema:** IndexedDB stays DB version 1, no new object stores; new state lives in the existing `meta` store keyed `"offline_clock"`, `"till_copy"`, `"last_receipt"`. Outbox entry `schema_version` stays 1 with additive optional fields (`reprint_count`, `receipt`); export format stays `{schema_version: 1, exported_at, entries}`. `receipt` is a client-only snapshot used by the till receipt and reprint; it is **not** sent to the server (`wireEntry` omits it), and exporting carries it because export writes whole entries.
- New cashier copy (exact):
  - Offline card/EcoCash block: `Card and EcoCash need internet — take cash or wait.`
  - Offline time limit reached: `Offline too long — connect the hotspot to continue.`
  - Offline day boundary reached: `Shop day ended — connect the hotspot to continue.`
  - Offline clock tampered: `Till clock was changed — connect the hotspot to continue.`
  - Offline chip: `No internet — keep selling. {0} sales waiting.`
  - Offline countdown chip (at ≤ 60 min): `Offline — {0} min left. Keep selling.`
  - New customer offline: `New customers need internet — use an existing customer or wait.`
  - Serial/batch item offline: `Serial and batch items need internet — take another item or wait.`
  - Till receipt banner: `Offline receipt — invoice number follows`
  - Till receipt reprint label: `COPY {0}`
  - Till receipt footer: `Returns need this sale to sync. Keep this receipt.`
- Warning severities (§5.10) are already in `pos_outbox.warnings.SEVERITY`; 1b uses `device_extra`, `clock_tamper`, `time_limit_approaching`, `closing_blocked`, `till_silent_with_waiting` (money at risk) and `negative_stock`, `price_mismatch`, `long_unsynced`, `time_limit_reached` (information).
- Never commit `pos-netlab/.api_token` or site credentials. `auto_add_item_to_cart = 0` on till 1's profile. One netlab runner at a time (`pos-netlab/runs/.lock`).

## Review Focus

1. **Laptop sleep, reload and clock changes vs the time limit:** sleep does not stretch the limit (elapsed uses max of monotonic and forward wall clock); reload restores the persisted deadline; setting the clock back stops offline selling and raises `clock_tamper`; lowering the server limit does not retroactively fail an already-offline sale (`max(delivered, current)`). Tests: Task 3 (clock module + server), Task 5 (ingest window), Task 11 (acceptance).
2. **Slot takeover cannot steal a live till's slot:** full slots + silent holder with waiting sales → new device is online-only + `device_extra`; only a recent (≤ 90 s) and clear holder gives up its slot; `persisted = 0` never holds a slot. Tests: Task 2.
3. **Offline sale never lost or duplicated:** till receipt prints only after the strict IndexedDB commit resolves; offline entries sync unaided and replay by UUID; export/import is idempotent. Tests: Tasks 7, 8, 9, 11.
4. **Rule C stays offline-only:** offline price mismatch is kept and flagged, negative stock accepted and flagged, profile limits enforced, cash rounding tolerated, beyond tolerance held; online sale differences remain interactive rejections. Tests: Task 5.
5. **Till copy staleness never touches the outbox:** stamp mismatch discards the till copy and disables offline selling, never the outbox; unknown calls while offline fail with a clear message. Tests: Tasks 4, 6.
6. **Firefox lockdown keeps the till's data:** `SanitizeOnShutdown` is locked to preserve cookies/site data, private browsing/devtools/about pages/install are blocked, and `persist()` is verified under policy in the trial. Tests: Task 10, trial in Task 11.

---

## File Structure

```
apps/pos_outbox/
  hooks.py                                         + cron time-limit task
  setup/custom_fields.py                           outbox_mode options (+ migration check)
  settings.py                                      mode constants, offline_time_limit_hours(), offline_selling_enabled()
  pos_outbox/doctype/
    pos_till_device/pos_till_device.json           + offline_slot, slot_granted_at
    pos_device_session/pos_device_session.json     + time_limit_anchor, delivered_limit_hours, day_end
    pos_outbox_entry/pos_outbox_entry.json         + reprint_count
  api/
    device.py                                      slots, heartbeat limit/day anchor, client_events
    boot.py                                        config adds limit + till-copy stamp
    actions.py                                     + free_device_slot
    till_copy.py                                   get_till_copy, till_copy_stamp
    import_file.py                                 import_export
    ingest.py                                      unchanged batch shape
  ingest/
    core.py                                        offline window, reprint_count sync, offline warnings
    build.py                                       Rule C: tolerance, price mismatch, negative stock, window, cash-only check
  tasks.py                                         + detect_offline_time_limits
  public/js/
    pos_outbox.bundle.js                           mode, slots, clock, copy, responder, receipt, export UI
    pos_outbox/messages.js                         + 1b strings
    pos_outbox/outbox_store.js                     meta helpers, importAll, reprint count, last receipt
    pos_outbox/offline_clock.js                    NEW (pure): time limit, day boundary, tamper
    pos_outbox/till_copy.js                        NEW (pure): stamp check, capture refresh
    pos_outbox/offline_responder.js                NEW (pure): answers allow-listed calls from copy
    pos_outbox/till_receipt.js                     NEW (pure render + print + reprint button)
    pos_outbox/sender.js                           wireEntry reprint_count
    pos_outbox/transport.js                        offline responder hook + provisional fallback
    pos_outbox/pos_hooks.js                        offline completion, cash-only, offline guards
    pos_outbox/chip.js                             1b labels + countdown
  tests/
    test_settings.py, test_device.py               extended
    test_till_copy.py                              NEW
    test_ingest_offline.py                         NEW (Rule C, window, reprint sync)
    test_import_export.py                          NEW
  tests/js/
    offline_clock.test.js, till_copy.test.js, offline_responder.test.js,
    offline_flow.test.js, till_receipt.test.js, export_import.test.js, firefox_policy.test.js   NEW
    outbox_store.test.js, sender.test.js, transport.test.js, pos_hooks.test.js   extended
  ops/firefox-lockdown/
    policies.json                                  NEW exact Firefox policy JSON
    README.md                                      install + verification steps
  docs/ops/firefox-lockdown.md                     NEW rollout doc
  docs/netlab/FINDINGS.md                          append 1b acceptance tally
  README.md                                        document 1b
```

For browser acceptance: modify `/home/gift/Documents/code-projects/frappe/v16/pos-netlab/` (`lib.mjs`, `fault_proxy.mjs`, `outbox_acceptance.mjs`, new `offline_acceptance.mjs`); that folder is not a git repo — changes are saved and snapshotted into `docs/netlab/FINDINGS.md`.

---

### Task 1: Settings — `Safe + offline selling`

**Files:**
- Modify: `pos_outbox/setup/custom_fields.py`, `pos_outbox/settings.py`, `pos_outbox/tests/test_settings.py`

**Interfaces:**
- `custom_fields.py`: `POS Settings.outbox_mode` `options: "Off\nSafe\nSafe + offline selling"`. `ensure_custom_fields()` continues to call `create_custom_fields(CUSTOM_FIELDS)` (which updates existing Custom Field rows on migrate); existing 1a sites get the new option through the existing `after_migrate` hook.
- `settings.py`: constants `MODE_OFF = "Off"`, `MODE_SAFE = "Safe"`, `MODE_OFFLINE = "Safe + offline selling"`; `offline_selling_enabled() -> bool` (`outbox_mode() == MODE_OFFLINE`); `offline_time_limit_hours(pos_profile: str | None = None) -> float` — POS Profile `offline_time_limit_hours` when set (> 0), else POS Settings `offline_time_limit_hours`, else `4.0`.
- `validate_pos_settings` unchanged: any non-Off mode requires POS Invoice + allow_negative_stock.

- [ ] **Step 1: Write failing tests** in `test_settings.py`:
  - `test_outbox_mode_options_include_offline_selling`: `frappe.get_meta("POS Settings").get_field("outbox_mode").options == "Off\nSafe\nSafe + offline selling"`.
  - `test_existing_custom_field_gains_offline_option`: set the Custom Field `outbox_mode` row's `options` back to `"Off\nSafe"` directly in the DB, call `ensure_custom_fields()`, assert the row now has the three options (migration path).
  - `test_offline_selling_requires_pos_invoice_and_negative_stock`: saving `outbox_mode = "Safe + offline selling"` with `invoice_type = "Sales Invoice"` raises with "POS Invoice"; with `allow_negative_stock = 0` raises with "negative stock"; with both correct it saves.
  - `test_offline_time_limit_hours_precedence`: profile unset → POS Settings value; profile set (`1.5`) → `1.5`; both unset → `4.0`.
- [ ] **Step 2:** `bench --site posnet.localhost run-tests --app pos_outbox --module pos_outbox.tests.test_settings` → FAIL (option/precedence missing).
- [ ] **Step 3:** Implement the option change, constants and helpers; run `bench --site posnet.localhost migrate` so the live dev site's Custom Field row updates.
- [ ] **Step 4:** Re-run the module → PASS (10 tests).
- [ ] **Step 5:** Commit `feat(settings): add Safe + offline selling mode and limit helper`.

---

### Task 2: Device slots

**Files:**
- Modify: `pos_outbox/pos_outbox/doctype/pos_till_device/pos_till_device.json`, `pos_outbox/api/device.py`, `pos_outbox/api/actions.py`, `pos_outbox/tests/test_device.py`, `pos_outbox/tests/test_actions.py`

**Interfaces:**
- POS Till Device adds: `offline_slot` (Check, read only, default 0), `slot_granted_at` (Datetime, read only). Run `bench migrate`.
- `pos_outbox.api.device.register_device(device_uuid: str, pos_profile: str, user_agent: str, persisted: int = 0) -> dict` — existing keys plus `offline_slot: bool`. Calls `_assign_slot(doc, bool(cint(persisted)))` for new and existing devices. A server-side check may lower this (see below).
- `POS Profile.offline_device_slots` (existing custom field, default 1) is the slot count per profile.
- `SLOT_RECENT_SECONDS = 90`.
- `_assign_slot(device_doc, persisted: bool) -> bool`:
  1. `persisted` false → set `offline_slot = 0`, return False (never holds a slot; no warning).
  2. Slots = `cint(POS Profile.offline_device_slots) or 1`; holders = active `POS Till Device` rows with same `pos_profile` and `offline_slot = 1`. Exclude the device itself. If `len(holders) < slots` → grant slot.
  3. Else find a take-over candidate among holders: `device.last_seen` within `SLOT_RECENT_SECONDS` of server now **and** its latest `POS Device Session` (by `last_seen desc`, matching a profile opening) has `waiting_count == 0` and `highest_seq_created == highest_seq_accepted`. Pick the most recently seen candidate; strip its slot (`offline_slot = 0`), grant the new device.
  4. Else no slot: set `offline_slot = 0` and raise `device_extra` warning (money at risk): message names the profile, slot count and current holder codes; `what_to_do` "An owner can free a slot from the dashboard if this till replaces an old one."; `device` = new device, `pos_profile`, `dedupe_key = f"device_extra:{device_doc.name}:{profile}"`.
- `pos_outbox.api.device.heartbeat(...)`: existing signature unchanged; when `persisted` changes, or when `persisted = 1` and the device has no slot, call `_assign_slot` (so a freed or newly available slot is picked up). Return adds `offline_slot: bool` alongside existing keys.
- `pos_outbox.api.actions.free_device_slot(device: str, note: str | None = None) -> dict` — manager roles only (`_require_manager`), sets `offline_slot = 0`, clears `slot_granted_at`, commits, returns `{"device": device, "offline_slot": False}`.
- `offline_slot` is returned by `verify_device` callers through `device.offline_slot`; no separate endpoint.

- [ ] **Step 1: Write failing tests** in `test_device.py` (fixture bed opens a session; add a small helper to heartbeat a device):
  - `test_register_grants_free_slot`: persisted=1, profile slots=1 → `offline_slot == True`.
  - `test_no_slot_without_persistence`: persisted=0 → `offline_slot == False` and no `device_extra` warning.
  - `test_takeover_from_recent_clear_holder`: device A registered + heartbeat clear (`waiting_count=0`, created==accepted, last_seen now); register device B on same profile persisted=1 → B has slot, A `offline_slot == False`.
  - `test_no_takeover_from_silent_or_waiting_holder`: set A `last_seen = now - 10 min` (silent) or latest session `waiting_count = 2` with created > accepted → register B → B has no slot, one `device_extra` warning, deduped on repeat.
  - `test_heartbeat_grants_slot_when_freed`: B online-only; `free_device_slot(A)`; B heartbeat persisted=1 → B `offline_slot == True`.
  - `test_persisted_zero_releases_slot`: A holds slot; heartbeat persisted=0 → `offline_slot == False`, slot count drops.
  - In `test_actions.py`: `test_free_device_slot_requires_manager` (cashier → PermissionError; manager succeeds).
- [ ] **Step 2:** Run `--module pos_outbox.tests.test_device` and `--module pos_outbox.tests.test_actions` → FAIL.
- [ ] **Step 3:** Add doctype fields, implement `_assign_slot`, extend `register_device`/`heartbeat`, add `free_device_slot`; `bench --site posnet.localhost migrate`.
- [ ] **Step 4:** Re-run both modules → PASS.
- [ ] **Step 5:** Commit `feat(device): offline device slots with safe takeover and manager free`.

---

### Task 3: Time limit, day boundary and offline clock

**Files:**
- Modify: `pos_outbox/pos_outbox/doctype/pos_device_session/pos_device_session.json`, `pos_outbox/api/device.py`, `pos_outbox/tasks.py`, `pos_outbox/hooks.py`, `pos_outbox/tests/test_device.py`
- Create: `pos_outbox/public/js/pos_outbox/offline_clock.js`, `tests/js/offline_clock.test.js`
- Modify: `pos_outbox/public/js/pos_outbox/outbox_store.js`, `tests/js/outbox_store.test.js`

**Interfaces:**
- POS Device Session adds: `time_limit_anchor` (Datetime), `delivered_limit_hours` (Float), `day_end` (Datetime). Run `bench migrate`.
- `pos_outbox.settings` adds `day_end_for(opening_entry: str) -> datetime`: next midnight after the opening's `period_start_date` date (in site timezone).
- `heartbeat(...)` additional response keys: `offline_limit_hours: float` (current resolved limit from `settings.offline_time_limit_hours(device.pos_profile)`) and `day_end: str` (ISO datetime of the opening's start day end). The ack anchor is the existing `server_time` key; no extra anchor key. Writes to the POS Device Session on every heartbeat: `time_limit_anchor = server_time`, `delivered_limit_hours = offline_limit_hours`, `day_end = day_end`. (Server validation uses stored `delivered_limit_hours` and `max(delivered, current)`.)
- `heartbeat(...)` new optional parameter `client_events: list | str | None = None`: parse JSON list of `{"type": "clock_tamper", "at": ...}`; for `clock_tamper` raise `clock_tamper` warning (money at risk) with dedupe key `f"clock_tamper:{device}"`, message "Till {code} reported its clock was set back; offline selling stopped."; ignore unknown event types.
- `pos_outbox.tasks.detect_offline_time_limits() -> None`: for each POS Device Session with the profile's opening still `Open` and device `offline_slot = 1`: anchor = `time_limit_anchor`; limit = `delivered_limit_hours`; if `anchor` is more than `limit*3600 - 1800` seconds old and less than `limit*3600` old → raise `time_limit_approaching` (money at risk, amount `waiting_amount`, dedupe `f"time_limit_approaching:{device}:{opening}:{anchor}"`); if at least `limit*3600` old → `time_limit_reached` (information, dedupe `f"time_limit_reached:{device}:{opening}:{anchor}"`). Register it in `hooks.py` `scheduler_events["cron"]["*/10 * * * *"]` alongside the existing tasks.
- `Outbox` (JS) adds `getMeta(key): Promise<any>`, `setMeta(key, value): Promise<void>`, `deleteMeta(key): Promise<void>` using the existing `meta` store (no DB version change).
- `offline_clock.js`:
  - `export const CLOCK_TOLERANCE_MS = 5 * 60 * 1000`
  - `export class OfflineClock { constructor({now = () => Date.now(), monotonic = () => performance.now()} = {}) }`
  - Persisted state shape (`serialize()` / `restore(state)`): `{anchor_server_iso, anchor_wall_ms, anchor_monotonic_ms, highest_seen_wall_ms, limit_hours, day_end_iso, tampered, tamper_reported}`.
  - `applyAck({server_time, limit_hours, day_end, nowMs = this.now(), monotonicMs = this.monotonic()}): void` — authoritative server ack: stores a fresh anchor (`anchor_server_iso = server_time`, `anchor_wall_ms = nowMs`, `anchor_monotonic_ms = monotonicMs`, `highest_seen_wall_ms = nowMs`, `limit_hours`, `day_end_iso = day_end`), and clears `tampered` (a successful heartbeat re-anchors the till to server time and re-enables offline selling; while offline, tamper stays set and blocks sales).
  - `noteClock({nowMs, monotonicMs}) -> boolean`: updates `highest_seen_wall_ms = max(highest_seen_wall_ms, nowMs)`; if `nowMs < highest_seen_wall_ms - CLOCK_TOLERANCE_MS` sets `tampered = true` and returns false; else true.
  - `sample({nowMs, monotonicMs}) -> {state, elapsed_ms, remaining_ms, minutes_left, sale_time}` where `state` ∈ `"no_anchor" | "ok" | "reached" | "day_end" | "tampered"`. `elapsed_ms = max(0, nowMs - anchor_wall_ms, monotonicMs - anchor_monotonic_ms)`; reaches when `elapsed_ms >= limit_hours*3600*1000`; day_end when computed sale time ≥ `day_end_iso`; tampered when `noteClock` was false. `sale_time` = anchor server time + elapsed as ISO string. `minutes_left` = ceil remaining minutes.
  - `saleTime({nowMs, monotonicMs}) -> string` (same value as sample's `sale_time`).
  - `queueTamperEvent()` / `takeTamperEvent()` — boolean flag for the next heartbeat (`client_events: [{type: "clock_tamper"}]`); set when tamper is first detected, cleared only when heartbeat request is built and marked reported on a 200 ack.

- [ ] **Step 1: Write failing tests:**
  - `tests/js/offline_clock.test.js`: `applyAck` then `sample` at +10 min → `ok`, `minutes_left == limit*60 - 10`; monotonic frozen + wall +2h (sleep) → elapsed 2h (sleep does not stretch limit); forward wall clock jump counts; wall clock moved back 10 min → `tampered` and `queueTamperEvent`; tamper survives serialize/restore and clears only on the next `applyAck`; restore from serialized state after reload keeps the same deadline; `day_end` reached before limit → `day_end`; no anchor → `no_anchor`; thresholds 60/30/10 minutes reflected in `minutes_left`; `saleTime` equals anchor server time + elapsed.
  - `tests/js/outbox_store.test.js`: `setMeta`/`getMeta`/`deleteMeta` round-trip without disturbing device or next_seq.
  - Python `test_device.py`: `test_heartbeat_returns_limit_day_end_and_anchor` (profile override 2h → `offline_limit_hours == 2`, `day_end` = midnight after opening start, `time_limit_anchor` set, `delivered_limit_hours` stored); `test_heartbeat_clock_tamper_raises_warning_once`; `test_detect_offline_time_limits_approaching_and_reached` (set anchor old directly; approaching at limit−20 min creates `time_limit_approaching` with waiting amount; at limit creates `time_limit_reached` info; repeat does not duplicate).
- [ ] **Step 2:** Run `npx vitest run tests/js/offline_clock.test.js tests/js/outbox_store.test.js` and `bench --site posnet.localhost run-tests --app pos_outbox --module pos_outbox.tests.test_device` → FAIL.
- [ ] **Step 3:** Implement fields, helpers, heartbeat additions, task, Outbox meta helpers, `offline_clock.js`.
- [ ] **Step 4:** Re-run both → PASS.
- [ ] **Step 5:** Commit `feat(offline): sound offline clock, limit delivery and alerts`.

---

### Task 4: Till copy

**Files:**
- Create: `pos_outbox/api/till_copy.py`, `pos_outbox/tests/test_till_copy.py`, `pos_outbox/public/js/pos_outbox/till_copy.js`, `tests/js/till_copy.test.js`
- Modify: `pos_outbox/api/boot.py`, `pos_outbox/public/js/pos_outbox/outbox_store.js`, `tests/js/outbox_store.test.js`

**Interfaces:**
- `pos_outbox.api.till_copy.till_copy_stamp() -> dict`: `{"app_build": __version__, "pos_asset_hash": <assets.json entry for "point-of-sale.bundle.js" or "">, "outbox_asset_hash": <assets.json entry for "pos_outbox.bundle.js" or "">}` using `frappe.utils.get_assets_json()`.
- `pos_outbox.api.till_copy.get_till_copy(pos_profile: str) -> dict` (whitelisted, logged-in staff with POS Profile access — reuse `erpnext.selling.page.point_of_sale.point_of_sale.check_pos_profile_access` or equivalent permission check):
  ```
  {
    schema: 1,
    captured_at: ISO datetime,
    stamp: {app_build, pos_asset_hash, outbox_asset_hash},
    pos_profile: name,
    profile: {company, currency, selling_price_list, price_list_currency, plc_conversion_rate,
              warehouse, write_off_account, write_off_cost_center, allow_rate_change,
              allow_discount_change, offline_device_slots, offline_time_limit_hours,
              taxes_and_charges, tax_category, apply_discount_on, payment_modes: [{mode_of_payment, type, account}],
              item_groups: [...], default_customer?},
    template: {doc fields POS Invoice needs offline (company, currency, conversion_rate,
               selling_price_list, price_list_currency, plc_conversion_rate, taxes_and_charges,
               taxes: [child rows], apply_discount_on, update_stock, set_warehouse, ...),
               response: {print_format, utm_source, utm_campaign, utm_medium,
                          allow_print_before_pay, set_default_payment}},
    items: [{item_code, item_name, description, item_group, stock_uom, uoms: [...], barcodes: [...],
             is_stock_item, has_batch_no, has_serial_no, item_tax_template, income_account,
             expense_account, cost_center, max_discount, price_list_rate_by_uom: {uom: rate}, currency}],
    taxes: [...],
    customers: [{name, customer_name, customer_group, territory, default_currency,
                 default_price_list, default_warehouse}],
    stock: {warehouse: {item_code: qty}},
    company: {name, company_name, address, phone, email, logo, footer?}
  }
  ```
  Build `template` from an in-memory POS Invoice with `set_missing_values()` (no insert) / POS Profile; fill item fields from Item + Item Price for the profile's price list and uoms/barcodes; customers are existing `Customer` rows (limit 5000, ordered by name); stock from `Bin` for the profile's item codes and default warehouse. `captured_at` server time. Test asserts keys and representative values.
- `pos_outbox.api.boot.get_till_config() -> dict`: existing `{outbox_mode, build, min_build}` plus `till_copy_stamp: till_copy_stamp()` and `offline_time_limit_hours: settings.offline_time_limit_hours()` (POS Settings default; profile override still arrives in heartbeat).
- `Outbox` adds `getTillCopy() / saveTillCopy(copy) / clearTillCopy()` using `meta` key `"till_copy"`.
- `till_copy.js`:
  - `export function copyStampMatches(copy, stamp) -> boolean` — compares `copy?.stamp` to `{app_build, pos_asset_hash, outbox_asset_hash}` from config's `till_copy_stamp`/build.
  - `export async function loadTillCopy({outbox, config}) -> object | null` — loads stored copy; if stamp mismatch, `await outbox.clearTillCopy()` and return null (never touches outbox entries).
  - `export async function refreshTillCopy({outbox, rpc, config, profile, freshMs = 30*60*1000, now = () => Date.now()}) -> object | null` — if no copy, stamp mismatch, or `captured_at` older than `freshMs` → fetch `pos_outbox.api.till_copy.get_till_copy` via `rpc` with `{pos_profile: profile}`, verify returned stamp matches, save and return; on failure return existing valid copy or null (never throws into the sale path).

- [ ] **Step 1: Write failing tests:**
  - Python `test_till_copy.py`: `test_get_till_copy_shape_and_stamp` (items only from profile item groups; item has price_list_rate; profile payment modes, taxes template, company address/logo keys, stock snapshot; stamp has `app_build` and `pos_asset_hash` containing `point-of-sale.bundle`); `test_boot_config_includes_stamp_and_limit`; `test_till_copy_requires_profile_access` (guest/unauthorised user rejected).
  - JS `till_copy.test.js`: `copyStampMatches` true/false on each stamp component; `loadTillCopy` clears copy on stamp mismatch and leaves a fake entries store untouched; `refreshTillCopy` fetches when missing/stale, does not fetch when fresh, keeps old copy if fetch fails.
  - `outbox_store.test.js`: till-copy meta round-trip.
- [ ] **Step 2:** Run `npx vitest run tests/js/till_copy.test.js tests/js/outbox_store.test.js` and `bench --site posnet.localhost run-tests --app pos_outbox --module pos_outbox.tests.test_till_copy` → FAIL.
- [ ] **Step 3:** Implement `till_copy.py`, boot additions, Outbox meta methods, `till_copy.js`.
- [ ] **Step 4:** Re-run → PASS.
- [ ] **Step 5:** Commit `feat(offline): server-built till copy with asset stamp`.

---

### Task 5: Offline responder and transport integration

**Files:**
- Create: `pos_outbox/public/js/pos_outbox/offline_responder.js`, `tests/js/offline_responder.test.js`
- Modify: `pos_outbox/public/js/pos_outbox/transport.js`, `tests/js/transport.test.js`

**Interfaces:**
- `offline_responder.js`: `export function createOfflineResponder({tillCopy, outbox, getProfile}) -> {handles(call), respond(call)}` where `call = {method, docMethod, args, opts}` (normalized by `transport.js`; `opts.doc` is the live document object).
  Explicit allow-list (anything else → `handles` false):
  - `run_doc_method:set_missing_values` — mutates `opts.doc` with the `template` doc fields and taxes rows; resolves with the server-shaped `{docs: [updatedDoc], message: template.response}` object (the `docs` array is what `frappe.model.sync` consumes).
  - `run_doc_method:process_item_selection` — finds the item row in `opts.doc.items` (by `item_idx` / name or last row), fills item detail fields from the till copy (`item_name`, `description`, `stock_uom`, `uom`, `conversion_factor`, `price_list_rate`, `rate`, `warehouse`, `income_account`, `expense_account`, `cost_center`, `item_tax_template`, `item_group`, `stock_qty`, `has_batch_no`, `has_serial_no`), no pricing rules; refuses serial/batch items (`Serial and batch items need internet — take another item or wait.`); resolves with the updated row shape the native caller expects (`{message: ...}`).
  - `erpnext.stock.get_item_details.get_item_details` — same item detail computation from `args` (`item_code`, `uom`, `customer`, `warehouse`, `rate` omitted) returning the get_item_details dict shape.
  - `erpnext.stock.get_item_details.apply_price_list` — computes `price_list_rate` per item/uom from the copy, returns `{parent: {price_list_currency, plc_conversion_rate, ...}, items: [...]}` matching the server shape; no pricing rules.
  - `erpnext.accounts.doctype.pricing_rule.pricing_rule.apply_pricing_rule` — no-op: returns items unchanged with no pricing rules applied.
  - `erpnext.accounts.doctype.pricing_rule.pricing_rule.remove_pricing_rule_for_item` — no-op: returns the item row unchanged.
  - `erpnext.selling.page.point_of_sale.point_of_sale.get_items` — filters copy items by POS Profile item groups and `search_term` (item_code / item_name / barcode substring), applies `start`/`page_length`, returns `{items: [...], price_list}` in the server shape.
  - barcode search (`erpnext.stock.utils.scan_barcode` / `search_by_term` variants used by the POS page) — matches an item by barcode in the copy or returns `{}`.
  - `erpnext.selling.page.point_of_sale.point_of_sale.get_party_details` / `erpnext.accounts.party.get_party_details` (whichever the page calls) — returns details for an existing customer in the copy; unknown customer (new customer) fails clearly with `New customers need internet — use an existing customer or wait.`
  - `erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability` — returns copy stock snapshot minus quantities in `outbox.pending()` entries for that item; never blocks (negative/zero allowed), returns same keys as server (`actual_qty`/`projected_qty` as available).
  - `transport.js` `installTransport({..., offlineResponder = null})`:
  - When `settleSuccess` receives data from the offline responder or provisional fallback (i.e. without a server round trip) and `(data?.docs || data?.docinfo)` and `frappe.model?.sync` exists, call `frappe.model.sync(data)` once before invoking the callback, matching `request.js:281-283`.
  - If `health.state === "offline"` and `offlineResponder` handles the call → answer locally without calling `originalCall`: honour callback/error/always once and the jqXHR facade; do not record a health failure or push health.
  - If `health.state === "offline"` and not handled → fail clearly without retries: settle failure with `{status: 0, exc_type: "OfflineUnsupported", message: "This action needs internet — {method} is not available offline."}` and call error/always once.
  - On a final connectivity failure of an item/stock read in `ITEM_METHODS` (when online/slow) and `offlineResponder` handles it and a till copy exists → respond from the copy with `provisional: true` added to the result (design §5.4 "fall back to the till copy marked provisional"); otherwise existing failure behaviour. No provisional fallback for non-item reads or writes.
- Existing online/slow behaviour is unchanged.

- [ ] **Step 1: Write failing tests** in `offline_responder.test.js` with a small fixture till copy (2 items, one serial item, one customer, warehouse stock 10, one price list):
  - `get_items` paginates/filters by group and search term; returns price list.
  - barcode lookup finds the item; unknown barcode returns empty.
  - `process_item_selection` fills price from the copy and does not apply pricing rules; serial/batch item is refused with the exact message.
  - `set_missing_values` copies template fields/taxes onto the doc and resolves the template response.
  - `apply_price_list` mirrors server shape; `apply_pricing_rule`/`remove_pricing_rule_for_item` are no-ops.
  - `get_party_details` returns an existing customer; an unknown customer is refused with the exact new-customer message.
  - `get_stock_availability` = snapshot minus pending outbox sale qty; with no pending equals snapshot; never rejects negative stock.
  - `handles` is false for unknown methods (e.g. `pos_outbox.api.ingest.ingest`, `frappe.client.insert`).
- [ ] **Step 2:** Extend `transport.test.js`:
  - offline + handled call answers locally, `originalCall` not called, callback once, health unchanged.
  - offline + unknown call fails with `OfflineUnsupported`/clear message, no retries, error and always once.
  - slow + item read final connectivity failure falls back to provisional responder result when copy present; non-item read does not fall back.
  - a responder result containing `docs` triggers `frappe.model.sync(data)` once before callbacks.
- [ ] **Step 3:** Run `npx vitest run tests/js/offline_responder.test.js tests/js/transport.test.js` → FAIL.
- [ ] **Step 4:** Implement `offline_responder.js` and transport changes.
- [ ] **Step 5:** Re-run → PASS.
- [ ] **Step 6:** Commit `feat(offline): offline responder for allow-listed POS calls`.

---

### Task 6: Offline ingest rules (Rule C), time window, reprint sync

**Files:**
- Modify: `pos_outbox/ingest/build.py`, `pos_outbox/ingest/core.py`, `pos_outbox/pos_outbox/doctype/pos_outbox_entry/pos_outbox_entry.json`, `pos_outbox/tests/test_ingest_build.py`, `pos_outbox/tests/test_ingest_core.py`
- Create: `pos_outbox/tests/test_ingest_offline.py`

**Interfaces:**
- POS Outbox Entry adds `reprint_count` (Int, default 0). `_insert_processing` stores it (default 0); `_UPDATEABLE_FIELDS` includes it; `_mark_accepted` sets `reprint_count = max(stored, cint(entry.get("reprint_count")))` (or in ingest_one before commit) so a later reprint count updates the server once. Sender `wireEntry` includes `reprint_count` (Task 8 adds it client-side; server tolerates missing).
- `build.py`:
  - `CASH_ROUNDING_TOLERANCE = 0.05`.
  - `_validate_payments_match_total(doc, tolerance: float = 0.0)`: if abs(server_total − paid_total) > tolerance → `frappe.ValidationError(PAID_MISMATCH)`; else within tolerance non-zero difference is allowed and `build_invoice` applies `_apply_write_off_for_difference(doc, profile)`.
  - `build_invoice`: for `entry["mode"] == "offline"`: validate all payment rows' `mode_of_payment` has `type == "Cash"` in POS Profile payment modes → otherwise raise ValidationError("Card and EcoPay payments cannot be completed offline"); use `_validate_payments_match_total(doc, CASH_ROUNDING_TOLERANCE)` and write off any within-tolerance difference; keep `ignore_pricing_rule = 1` (existing) and `_validate_price_limits` (existing). Online path unchanged (exact payments, server pricing).
  - `validate_offline_window(entry: dict) -> None` (called from `core.ingest_one` for non-void `mode == "offline"` entries before build, using existing `_validate_entry` opening row): parse `sale_time`; day_end = next midnight after opening `period_start_date` date; if sale_time >= day_end → ValidationError("Offline sale is after the session's day boundary"); read POS Device Session for (device, opening_entry) `time_limit_anchor`, `delivered_limit_hours`; effective = `max(delivered_limit_hours, settings.offline_time_limit_hours(profile))`; if no anchor or sale_time > anchor + effective hours + 5 min grace → ValidationError("Offline sale is beyond the offline time limit").
  - `offline_price_mismatches(doc, profile) -> list[dict]`: per item compare charged `rate` with `_price_list_rate(doc, item, profile)`; include `{item_code, charged_rate, list_rate, direction: "overcharge"|"undercharge", amount}` when abs difference > 1e-6.
  - `offline_negative_stock_items(doc) -> list[dict]`: after submit, per item check `Bin.actual_qty < 0` in its warehouse; include `{item_code, warehouse, actual_qty}`.
- `core.ingest_one`: after `invoice.submit()` and `_mark_accepted` for accepted offline entries (before commit or after, same transaction), raise information warnings:
  - `price_mismatch` (if mismatches): message "Offline sale {till_receipt_no} differs from the price list", qty/direction details, amount = total abs difference, `dedupe_key = f"price_mismatch:{uuid}"`, `what_to_do` "Review the price difference; the sale was kept as charged."
  - `negative_stock` (if negative items): message "Offline sale {till_receipt_no} left stock negative", details items, `dedupe_key = f"negative_stock:{uuid}"`, `what_to_do` "Check stock for the items listed; adjust if needed."
  - Offline window failure is permanent → existing `_handle_permanent` holds the entry with a `held` warning (and no `price_mismatch`/`negative_stock` on held entries).
- Existing `PriceChangeNotAllowed` → held + `rule_violation` stays for both modes (offline undercharge keeps `rule_violation`).

- [ ] **Step 1: Write failing tests** in `test_ingest_offline.py` (fixture bed, open session, registered device with slot, heartbeat to set anchor/limit):
  - `test_offline_negative_stock_accepted_and_flagged`: stock 1, offline entry qty 3 → accepted, invoice submitted, one `negative_stock` information warning.
  - `test_offline_price_overcharge_kept_and_flagged`: item list 100, offline entry rate 120 → accepted, invoice item rate 120, one `price_mismatch` info warning with direction `overcharge` and amount 20.
  - `test_offline_undercharge_with_no_rate_change_held`: `allow_rate_change=0`, rate 90 → held + `rule_violation` money-at-risk warning (no invoice).
  - `test_offline_cash_rounding_within_tolerance_accepted`: total 10.00, paid 10.04 → accepted, invoice submitted, write_off_amount 0.04 (with profile write-off account).
  - `test_offline_paid_beyond_tolerance_held`: paid 10.20 → held.
  - `test_offline_non_cash_payment_held`: payment mode type not Cash → held with card/EcoCash message.
  - `test_offline_after_time_limit_held`: set session `time_limit_anchor` 5h ago, delivered limit 4 → held with "time limit"; and `test_offline_uses_max_delivered_limit`: delivered 4h, current POS Settings limit 1h, sale 3h after anchor → accepted.
  - `test_offline_after_day_boundary_held`: sale_time next day after opening start → held with "day boundary".
  - `test_online_entry_rules_unchanged`: online entry with rate above server price and mismatched payment is still interactive-rejected / re-priced as before.
  - `test_offline_ignore_pricing_rule`: with active pricing rule, offline entry without `pricing_rules` keeps charged rate.
  - `test_reprint_count_synced_and_never_decreases`: ingest entry reprint_count 1 → stored 1; replay with reprint_count 0/3 keeps 3.
- [ ] **Step 2:** Run `--module pos_outbox.tests.test_ingest_offline` and existing `test_ingest_core`/`test_ingest_build` → FAIL/new tests fail.
- [ ] **Step 3:** Implement build/core/doctype field changes; `bench --site posnet.localhost migrate`.
- [ ] **Step 4:** Run `--app pos_outbox` → PASS (all server tests).
- [ ] **Step 5:** Commit `feat(ingest): offline Rule C, time window and reprint sync`.

---

### Task 7: Offline completion flow, cash-only, chip and bundle wiring

**Files:**
- Modify: `pos_outbox/public/js/pos_outbox/messages.js`, `pos_outbox/public/js/pos_outbox/pos_hooks.js`, `pos_outbox/public/js/pos_outbox/chip.js`, `pos_outbox/public/js/pos_outbox.bundle.js`, `pos_outbox/public/js/pos_outbox/outbox_store.js`, `tests/js/pos_hooks.test.js`, `tests/js/outbox_store.test.js`
- Create: `tests/js/offline_flow.test.js`

**Interfaces:**
- `messages.js` adds: `OFFLINE_CARD_BLOCK`, `OFFLINE_TOO_LONG`, `OFFLINE_DAY_END`, `OFFLINE_CLOCK_TAMPERED`, `OFFLINE_KEEP_SELLING` ("No internet — keep selling. {0} sales waiting."), `OFFLINE_TIME_LEFT` ("Offline — {0} min left. Keep selling."), `NEW_CUSTOMER_OFFLINE`, `SERIAL_BATCH_OFFLINE`, `TILL_RECEIPT_BANNER` ("Offline receipt — invoice number follows"), `TILL_RECEIPT_COPY` ("COPY {0}"), `TILL_RECEIPT_FOOTER` ("Returns need this sale to sync. Keep this receipt.").
- `pos_hooks.js`: `installPosHooks(proto, deps)` new deps/contract: `deps.isOfflineSale()` (function returning bool), `deps.offlineClock` (object with `sample()` → `{state, sale_time}` and `noteClock()`, `queueTamperEvent()`), `deps.tillCopy` getter, `deps.printTillReceipt(entry, copy)` (optional until Task 8), `deps.onOfflineSaleCommitted(entry)`.
  - In `submitViaOutbox`: if `deps.isOfflineSale?.()` is true → run `submitOfflineViaOutbox(ctrl)`:
    1. same pre-checks as online (`__outboxSubmitting`, accepted pending, stop selling, `validate_form_action`, `validate`, `calculate_taxes_and_totals`, mandatory).
    2. Payments check: every payment row with non-zero amount must have a `mode_of_payment` whose till-copy profile payment mode `type == "Cash"`; otherwise show `MSG.OFFLINE_CARD_BLOCK` and return with cart intact (no commit).
    3. Disabled offline checks: no loyalty redemption (`loyalty_points > 0`, `redeem_loyalty_points`, `loyalty_amount`), no `coupon_code`, no serial/batch rows (`serial_no`, `batch_no`, `use_serial_batch_fields`, `serial_and_batch_bundle`), and `doc.customer` must exist in till copy `customers`; show the exact matching message and return (no commit).
    4. Time/day check: `const clock = deps.offlineClock.sample(); if (clock.state === "tampered") { show MSG.OFFLINE_CLOCK_TAMPERED; return; } if (clock.state === "day_end") { show MSG.OFFLINE_DAY_END; return; } if (clock.state === "reached") { if (!deps.runtime.offlineGraceCart) { show MSG.OFFLINE_TOO_LONG; return; } deps.runtime.offlineGraceCart = false; }`. Day boundary and tamper stop selling immediately (a sale after midnight would be held by the server); only the time limit lets an in-progress cart finish once.
    5. Snapshot + `buildPayload(frm.doc)` and a client receipt snapshot `buildReceipt(frm.doc)` (see Task 8 for the shape). `entry = await outbox.commitSale({payload, receipt, user, opening_entry, pos_profile, mode: "offline", sale_time: clock.sale_time})`. After the promise resolves (strict commit done): call `deps.printTillReceipt?.(entry, deps.tillCopy?.())`; store `last_receipt` meta (`deps.onOfflineSaleCommitted?.(entry)`); show an offline summary alert ("Offline sale recorded — till receipt {0}" with till receipt no, "Give this receipt; it syncs when internet returns."); then call the native new-order path: `ui.hideModal(); ctrl.toggle_components?.(false); ctrl.make_new_invoice?.();` (no server sync, no sender wait, no native print path). Reset `__outboxSubmitting`, chip refresh.
    6. Do not call `commitSale` on any failed guard; do not print before commit resolves (test asserts ordering).
  - Online path: remove the unconditional `REFUSED_OFFLINE` refusal only when `deps.isOfflineSale?.()` is true; when in `Safe` mode keep the existing refusal at both places (before registration and after).
  - `patchPaymentHandler` unchanged for new sales; saved drafts stay native.
- `outbox_store.js`:
  - `commitSale({..., receipt})` — additive optional `receipt` object stored on the entry as `entry.receipt` in the same strict readwrite transaction; absent for online sales.
- `chip.js`: `createChip({..., getOfflineStatus = null, offlineSelling = false})`:
  - when offline and `offlineSelling` true → label `MSG.OFFLINE_KEEP_SELLING` with waiting count, green/orange offline-keep-selling colour; when `getOfflineStatus()` returns `minutes_left <= 60` and state `ok` → show `MSG.OFFLINE_TIME_LEFT` plus waiting suffix (threshold 60/30/10 visible via minutes); when `state === "reached"` → `MSG.OFFLINE_TOO_LONG`, `"day_end"` → `MSG.OFFLINE_DAY_END`, `"tampered"` → `MSG.OFFLINE_CLOCK_TAMPERED`.
  - `beforeunload` guard unchanged.
- `bundle.js` wiring:
  - `config` now carries `outbox_mode` (3 values), `till_copy_stamp`, `offline_time_limit_hours`. `isOfflineMode()` = mode `Safe + offline selling`.
  - `runtime = {stopSelling, stopBlocked, offlineSlot, persisted, tillCopyReady, offlineGraceCart}`.
  - On registration: await `navigator.storage.persist()` with a short bounded timeout (e.g. 3 s; a pending prompt counts as not persisted), set `persisted`, pass `persisted: persisted ? 1 : 0` to `pos_outbox.api.device.register_device`, and store `registration.offline_slot` into `runtime.offlineSlot`; `state` view exposes `offline_slot`, `offline_status`, `mode`. (A heartbeat later may grant the slot once persisted is true.)
  - Install `OfflineClock` restored from `outbox.getMeta("offline_clock")`; persist via `outbox.setMeta("offline_clock", clock.serialize())` on ack and on a 30 s interval while POS active and on local sale commit.
  - `ensureRegistered`/boot: after config loaded and online, call `loadTillCopy` first; then `refreshTillCopy` (on heartbeat or every 30 min while online); set `runtime.tillCopyReady`.
  - Instantiate `createOfflineResponder({tillCopy: () => runtime.tillCopy, outbox, getProfile})` and pass as `offlineResponder` to `installTransport`.
  - Heartbeat: when 200, call `clock.applyAck({server_time: message.server_time, limit_hours: message.offline_limit_hours, day_end: message.day_end, nowMs: Date.now(), monotonicMs: performance.now()})`, persist, update `runtime.offlineSlot = Boolean(message.offline_slot)`, refresh till copy when online & stale; send `client_events: clock.takeTamperEvent() ? [{type: "clock_tamper"}] : []`; on success `clock.markTamperReported()` if sent; when heartbeat fails connectivity, keep clock running from last ack (do not refresh anchor).
  - Heartbeat/watch tick (every 30 s or on health change): sample clock; if `state` just became `"reached"` while current cart has items → set `runtime.offlineGraceCart = true` (never for `day_end`/`tampered`); update chip; when tampered call `clock.queueTamperEvent()` and persist.
  - `health.onChange`: when online, `refreshTillCopy` and `refresh` chip; offline selling available = `isOfflineMode() && runtime.offlineSlot && runtime.persisted && runtime.tillCopyReady && clock has anchor` (panel note when slot missing: chip or alert "This till has no offline slot — offline selling is off."; no surface change in Safe).
  - `deps` passed to `installPosHooks`: `isOfflineSale: () => offlineSellingAvailable() && health.state !== "online"`, `offlineClock: clock`, `tillCopy: () => runtime.tillCopy`, `runtime`, `onOfflineSaleCommitted`, `printTillReceipt` (from Task 8).
  - `fetchTillConfig`/`state`/`window.__pos_outbox` expose `mode`, `offline_status` for netlab assertions.
- Also update root `README.md` state statement only in Task 11.

- [ ] **Step 1: Write failing tests** in `offline_flow.test.js` (mock frappe/frm/ctrl/outbox/sender/health/till copy, same style as `pos_hooks.test.js`):
  - cash offline order (health offline, offline mode eligible) commits exactly one entry with `mode: "offline"`, `sale_time` from clock, `receipt` snapshot, cart snapshot, then calls `printTillReceipt` after commit resolves and calls `make_new_invoice`; no sender flush awaited; ordering assertion (commit promise unresolved → print not called).
  - card/non-cash offline → refusal message exact, no entry committed, cart unchanged.
  - serial/batch row → refusal exact, no commit.
  - new customer not in till copy → refusal exact, no commit.
  - time limit reached with empty/new cart → blocked with `OFFLINE_TOO_LONG`; with cart in progress (`offlineGraceCart`) → allowed once, second blocked.
  - day boundary reached with a cart in progress → blocked immediately with `OFFLINE_DAY_END`, no grace.
  - tampered clock → stopped with `OFFLINE_CLOCK_TAMPERED`, no commit.
  - `Safe` mode + offline → existing `REFUSED_OFFLINE`, no commit.
  - slow (not offline) with offline eligible → local completion path.
  - online (health online) → existing online path (mode `online`, sender flush, accepted summary).
- [ ] **Step 2:** Extend `tests/js/pos_hooks.test.js`/add chip assertions if present: chip offline keep-selling label/waiting count/countdown/stopped.
- [ ] **Step 3:** Run `npx vitest run` → FAIL.
- [ ] **Step 4:** Implement messages, hook flow, chip and bundle wiring.
- [ ] **Step 5:** Run `npx vitest run` → PASS.
- [ ] **Step 6:** Commit `feat(offline): local completion flow for cash sales with all offline guards`.

---

### Task 8: Till receipt and reprint last receipt

**Files:**
- Create: `pos_outbox/public/js/pos_outbox/till_receipt.js`, `tests/js/till_receipt.test.js`
- Modify: `pos_outbox/public/js/pos_outbox/outbox_store.js`, `tests/js/outbox_store.test.js`, `pos_outbox/public/js/pos_outbox/sender.js`, `tests/js/sender.test.js`, `pos_outbox/public/js/pos_outbox.bundle.js`, `pos_outbox/tests/test_ingest_offline.py` (already has reprint test in Task 6; extend if needed)

**Interfaces:**
- `receipt` snapshot built in Task 7 (`buildReceipt(doc)` in `pos_hooks.js`, stored on `entry.receipt` by `commitSale`):
  ```js
  {
    customer, customer_name, cashier, pos_profile,
    items: [{ item_name, qty, uom, rate, amount }],
    taxes: [{ description, tax_amount }],
    total, grand_total, rounded_total, rounding_adjustment,
    payments: [{ mode_of_payment, amount }], paid_total, change,
  }
  ```
  Computed from `frm.doc` before the commit (`doc.taxes`, `doc.total`, `doc.grand_total`, `doc.rounded_total`, `doc.payments`; `change = paid_total - grand_total` clamped at 0). `entry.receipt` is client-only and not in `wireEntry`.
- `till_receipt.js`:
  - `export function renderTillReceipt(entry, copy, {copyNo = 0} = {}) -> string` — pure HTML string (all dynamic text HTML-escaped). Content: company name/address/logo and POS Profile footer (from `copy.company` / `copy.profile`), items (name, qty × rate, line amount) from `entry.receipt.items`, totals from `entry.receipt` (`total`, `grand_total`, `rounded_total`), taxes from `entry.receipt.taxes`, payment lines from `entry.receipt.payments` and change from `entry.receipt.change`, cashier (`entry.receipt.cashier || entry.user`), till receipt no (`entry.till_receipt_no`), sale time (`entry.sale_time` formatted), banner `Offline receipt — invoice number follows`, footer `Returns need this sale to sync. Keep this receipt.`; when `copyNo > 0` include `COPY {copyNo}`. If `entry.receipt` is missing, render from `entry.payload.items` (amount = qty * rate) with zero/no tax lines rather than throwing.
  - `export function printTillReceipt(html) -> void` — prints through a hidden iframe/print window using the browser print dialog (same mechanism as the browser today); no-op safe when `document` absent.
  - `export function installReprintButton({outbox, getCopy, doc = globalThis.document, win = globalThis.window}) -> {element, destroy}` — fixed small button "Reprint last receipt", visible only when `outbox.getMeta("last_receipt")` exists; on click: `const meta = await outbox.getMeta("last_receipt"); const count = await outbox.incrementReprint(uuid); const entry = await outbox.getEntry(uuid); printTillReceipt(renderTillReceipt(entry, getCopy(), {copyNo: count}));`.
- `outbox_store.js`:
  - `incrementReprint(uuid): Promise<number>` — readwrite transaction on `entries`; `entry.reprint_count = (entry.reprint_count || 0) + 1`; put; resolve new count.
  - `setMeta("last_receipt", {uuid, at})` in offline completion (bundle `onOfflineSaleCommitted`).
- `sender.js` `wireEntry` whitelist adds `reprint_count` (`Number(entry.reprint_count) || 0`).
- `bundle.js`: import `printTillReceipt`, `renderTillReceipt`, `installReprintButton`; `deps.printTillReceipt = (entry, copy) => printTillReceipt(renderTillReceipt(entry, copy))`; `onOfflineSaleCommitted(entry)` sets `last_receipt` meta and refreshes reprint button; instantiate reprint button on boot.

- [ ] **Step 1: Write failing tests:**
  - `till_receipt.test.js`: render includes every required field (items/qty/rate, totals, taxes, payment, change, cashier, till receipt no, sale time, offline banner, footer); `COPY 2` only when `copyNo=2`; HTML escaping of item names/customer; `installReprintButton` reads `last_receipt`, increments reprint count, renders with increasing `COPY n`, calls print.
  - `outbox_store.test.js`: `incrementReprint` increments and persists, survives reload.
  - `sender.test.js`: `wireEntry` sends `reprint_count` (and existing whitelist keys unchanged).
  - `offline_flow.test.js`: offline completion stores `receipt` and `last_receipt` after commit (with Task 8 wiring).
- [ ] **Step 2:** Run `npx vitest run` → FAIL.
- [ ] **Step 3:** Implement receipt module, store method, sender whitelist, bundle wiring.
- [ ] **Step 4:** Run `npx vitest run` and `bench --site posnet.localhost run-tests --app pos_outbox --module pos_outbox.tests.test_ingest_offline` → PASS.
- [ ] **Step 5:** Commit `feat(offline): till receipt printed after durable commit and reprint with synced count`.

---

### Task 9: Export and import

**Files:**
- Create: `pos_outbox/api/import_file.py`, `pos_outbox/tests/test_import_export.py`, `tests/js/export_import.test.js`
- Modify: `pos_outbox/public/js/pos_outbox/outbox_store.js`, `tests/js/outbox_store.test.js`, `pos_outbox/public/js/pos_outbox.bundle.js`

**Interfaces:**
- Client `Outbox.exportAll()` unchanged: Blob JSON `{schema_version: 1, exported_at, entries}` sorted by seq.
- Client `Outbox.importAll(input: Blob | string | object): Promise<{added: number, skipped: number, conflicts: string[]}>`:
  - parse input (Blob via `text()`, string via `JSON.parse`, object as-is); validate `schema_version === 1` and `Array.isArray(entries)` (else throw `Error("invalid_export_file")`).
  - one readwrite transaction over `meta` + `entries` (`durability: "strict"`): for each entry require `uuid`, `payload_hash`, `kind`/`payload`; if `uuid` exists: same `payload_hash` → skip; different hash → conflict (record uuid, do not overwrite); if new → put entry and advance `next_seq = max(next_seq, max imported seq + 1)`. Resolves with counts; never deletes existing entries; never touches device identity.
- Server `pos_outbox.api.import_file.import_export(export_json: str | list | dict) -> dict` (whitelisted POST, manager roles `_require_manager` like actions): parse exported document (`schema_version == 1`, entries list; allow raw list of entries); for each entry: look up `POS Till Device` by `entry["device"]` (missing → record skipped/error "Unknown device {device}"), normalise entry dict (`uuid`, `device`, `seq`, `till_receipt_no`, `user`, `opening_entry`, `pos_profile`, `schema_version`, `payload_hash`, `payload`, `mode`, `sale_time`, `kind` default `sale`), call `ingest_one(entry, device, interactive=False)`; count results by status (`accepted`, `held`, `rejected`, `voided`, `duplicate_payload`, other); commit per ingest (ingest_one does); return `{"results": [...], "accepted": n, "held": n, "skipped": n}`; idempotent on replay (same UUID returns stored outcome / duplicate_payload for changed payload). No secret needed; permission is manager role.
- Bundle: add an `installTransferButtons({outbox, doc, win})` (small module or inside `till_receipt.js`? create in `bundle.js` helper) with fixed small buttons "Export outbox" (downloads `exportAll()` blob via `<a download="pos-outbox-<code>-<timestamp>.json">`) and "Import outbox file" (hidden `<input type="file">`; calls `outbox.importAll(file)`, alerts added/skipped/conflicts count). Exposed on `window.__pos_outbox` too.

- [ ] **Step 1: Write failing tests:**
  - `outbox_store.test.js`/`export_import.test.js`: export→import round-trip into an empty DB restores entries and `next_seq`; importing an existing uuid with same hash skips (idempotent); same uuid with different hash records conflict and leaves stored entry untouched; malformed file rejects `invalid_export_file`; entries already in the outbox are never deleted.
  - Python `test_import_export.py`: create entries on a device/opening; export JSON object; import via `import_export` → accepted once, invoice created; replay import → no duplicate invoice; changed payload same UUID → stored outcome / held per ingest semantics (no overwrite); entry whose opening is closed → `held`; unknown device → skipped/error recorded; non-manager raises PermissionError; malformed input raises ValidationError.
- [ ] **Step 2:** Run `npx vitest run` and `bench --site posnet.localhost run-tests --app pos_outbox --module pos_outbox.tests.test_import_export` → FAIL.
- [ ] **Step 3:** Implement `importAll`, `import_file.py`, transfer buttons in bundle.
- [ ] **Step 4:** Run both → PASS.
- [ ] **Step 5:** Commit `feat(export): outbox export/import with idempotent server recovery`.

---

### Task 10: Firefox lockdown pack (§9)

**Files:**
- Create: `ops/firefox-lockdown/policies.json`, `ops/firefox-lockdown/README.md`, `docs/ops/firefox-lockdown.md`, `tests/js/firefox_policy.test.js`
- Modify: `README.md` (pointer), `docs/README.md` (ops doc pointer)

**Interfaces:**
- `policies.json` exact policy keys:
  - `DisablePrivateBrowsing: true`
  - `DisableDeveloperTools: true`
  - `SanitizeOnShutdown`: keep cookies/site data, `Locked: true` (all clear-on-shutdown categories false: `Cache`, `Cookies`, `Downloads`, `FormData`, `History`, `Sessions`, `SiteData`, `OfflineApps`)
  - `BlockAboutConfig: true`, `BlockAboutProfiles: true`, `BlockAboutAddons: true`
  - `DisableProfileRefresh: true`, `DisableForgetButton: true`, `DisableSafeMode: true`
  - `ExtensionSettings: {"*": {"installation_mode": "blocked"}}`
- `README.md` / `docs/ops/firefox-lockdown.md`: where `policies.json` goes (`distribution/policies.json` next to the Firefox binary or `/etc/firefox/policies/policies.json`; Windows Group Policy note), non-admin OS account requirement so the cashier cannot edit it, optional launch `firefox --kiosk <POS URL>`, how to verify (`about:policies`, `about:privatebrowsing` blocked, `about:config` blocked, site data survives restart), the persistent-storage permission check for the POS site under policy (`navigator.storage.persist()` result must be true; repeat 1b trial), and that `policies.json` never touches the outbox.
- `tests/js/firefox_policy.test.js`: parse `ops/firefox-lockdown/policies.json`, assert JSON parses and the exact policy values above (including `SanitizeOnShutdown.Locked === true` and Cookies/SiteData/OfflineApps not true); assert `docs/ops/firefox-lockdown.md` and `ops/firefox-lockdown/README.md` mention `policies.json`, `--kiosk`, and `persist()`.

- [ ] **Step 1:** Write the failing JSON/doc test first.
- [ ] **Step 2:** Run `npx vitest run tests/js/firefox_policy.test.js` → FAIL (files missing).
- [ ] **Step 3:** Write `policies.json`, both README/doc files, README pointers.
- [ ] **Step 4:** Run the test → PASS; validate JSON with `python3 -m json.tool ops/firefox-lockdown/policies.json`.
- [ ] **Step 5:** Commit `ops: Firefox lockdown policy pack and rollout guide`.

---

### Task 11: Browser acceptance, docs and release wrap-up

**Files:**
- Modify: `/home/gift/Documents/code-projects/frappe/v16/pos-netlab/lib.mjs`, `fault_proxy.mjs`, `outbox_acceptance.mjs` (read-only compat)
- Create: `/home/gift/Documents/code-projects/frappe/v16/pos-netlab/offline_acceptance.mjs`
- Modify docs in app: `docs/netlab/FINDINGS.md`, `README.md`, `docs/README.md`, `docs/plans/HANDOVER.md`

**Steps:**
- [ ] **Step 1: Build and prepare:** `bench build --app pos_outbox`; ensure `posnet.localhost` has `invoice_type = "POS Invoice"`, `allow_negative_stock = 1`, `outbox_mode = "Safe + offline selling"`, a profile with `offline_device_slots = 1`, `offline_time_limit_hours` short for runtime tests, `auto_add_item_to_cart = 0`. Never print `.api_token`.
- [ ] **Step 2: Extend `pos-netlab`:**
  - `fault_proxy.mjs`: add a hard-offline mode (e.g. `"down"`/`"blackhole"`) returning connection errors for all routes while the harness can still reach control/DB; keep existing modes.
  - `lib.mjs`: seed handling (accept `OFFLINE_SEED`/log the chosen seed so a failing run is replayable), helpers for simulated sleep/wall-clock forward jump and clock set-back via page `evaluateOnNewDocument`/`Date.now`/`performance.now` overrides, injectable crash points (after server commit before ack; after IndexedDB write before print; right after print), toggling persisted/storage slots, and reading outbox state (`indexedDB` count).
  - `offline_acceptance.mjs`: scenarios, each reconciled against the DB:
    1. **3 consecutive offline sales including New Order:** go offline (hard offline), add items, complete cash sale → till receipt shows for each, outbox row `mode=offline`, one local receipt each; third sale after New Order; reconnect → all 3 accepted, exactly 3 POS Invoices, seq contiguous, none duplicated, no `price_mismatch` unless expected.
    2. **Crash points:** reload after server commit before till marks ack → no duplicate invoice; reload/close after IndexedDB write before print → entry survives, receipt can be reprinted, exactly one sale; power off right after print → strict durability preserves the entry and it syncs once.
    3. **Offline card blocked:** offline, select card/EcoCash → blocked with exact `Card and EcoCash need internet — take cash or wait.`, no outbox entry.
    4. **2 h fully off → sync, no duplicates, limit enforced:** with a short configured limit (or simulated clock), ensure offline selling stops at the limit (`Offline too long — connect the hotspot to continue.`); reconnect drains all queued sales once.
    5. **Sleep does not stretch limit:** simulate 1h+ wall-clock advance with monotonic paused → offline remaining decreases accordingly / limit reached.
    6. **Clock set back stops offline selling:** jump `Date.now` backwards → chip/stop state, next heartbeat raises one `clock_tamper` warning, offline sale refused.
    7. **Slot gating:** second browser profile/device with slots full and holder silent/waiting → online-only + `device_extra`; holder recent and clear → takeover; `persist` denied (stub `navigator.storage.persist` false) → no slot.
    8. **Till copy stamp:** change/tamper stored copy stamp → copy discarded, offline selling unavailable, outbox entries untouched.
    9. **Export/import:** export outbox with pending entries, import into a fresh browser state/server endpoint → entries sync idempotently, no duplicates.
    10. **Firefox lockdown trial:** launch Firefox binary with a `distribution/policies.json` copied next to it under a profile dir; verify policies applied (`about:privatebrowsing` blocked, `about:config` blocked), site data and outbox survive a restart, and `navigator.storage.persist()` returns true for the POS site (record exact result and fallback if the browser requires a user prompt — document clearly).
    11. **Upgrade with waiting sales:** seed/import 50 pending sales (or 50 generated offline) into the outbox, reload/upgrade the bundle → all sync exactly once.
    12. Existing `outbox_acceptance.mjs` and `scenarios.mjs '^(P|F|R)' 3` stay clean; run `day.mjs 30 7` if time allows and report honestly if incomplete (1a only ran 2/30).
  - Run **one browser at a time**: `cd pos-netlab && BROWSER=chrome node offline_acceptance.mjs` then `BROWSER=firefox node offline_acceptance.mjs`; same for existing acceptance. Record the seed, tallies and any failing scenario verbatim.
- [ ] **Step 3: Docs:** update `README.md` (1b features, settings `Safe + offline selling`, slots/time limit, cash-only offline, till receipt, export/import, Firefox lockdown pointer, how to run all tests); `docs/README.md` (ops doc pointer if not already); `docs/netlab/FINDINGS.md` append 1b results table and lock/persist findings; update `docs/plans/HANDOVER.md` status.
- [ ] **Step 4: Full verification:** `npx vitest run`; `bench --site posnet.localhost run-tests --app pos_outbox`; browser acceptance chrome + firefox with tallies pasted into FINDINGS.
- [ ] **Step 5:** Review gate (OpenCodeReview/`ocr`) on the branch; address every finding or explain why not. Commit `docs: release 1b docs, acceptance results and handover`. Do not merge or push to `version-16` without the owner's explicit instruction.
