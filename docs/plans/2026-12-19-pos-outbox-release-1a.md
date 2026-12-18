# POS Outbox — Release 1a Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship release 1a of `pos_outbox`: every POS sale goes through an idempotent browser outbox and server ingest, so false successes, duplicates, orphan drafts and hangs are gone; sessions can't close while sales are unsynced; anomalies become warnings the owner is emailed about and can act on.

**Architecture:** A new Frappe app. Server: four doctypes (POS Till Device, POS Device Session, POS Outbox Entry, POS Sync Warning), an ingest API that commits one entry per transaction, a heartbeat, a two-phase closing gate hooked on POS Closing Entry, owner actions and email alerts. Browser: an esbuild bundle loaded via `app_include_js` that installs a trap on `erpnext.PointOfSale.Controller`, wraps `frappe.call` on the POS route, and routes Complete Order through an IndexedDB outbox with a sender loop. Online-only in 1a: offline selling (offline responder, till receipt, time limit, slots) is release 1b.

**Tech Stack:** Frappe v16 / ERPNext 16.60 (POS Invoice), Python 3.14, MariaDB 11.8; browser JS (ES modules bundled by Frappe's esbuild), npm `uuid` ≥10, IndexedDB, Web Locks; tests: `bench run-tests` (Frappe `IntegrationTestCase`), Vitest + `fake-indexeddb` for pure JS modules, `pos-netlab` (puppeteer, Chrome + Firefox) for browser acceptance.

**Spec:** `apps/pos_outbox/docs/design/2026-12-18-pos-outbox-design.md` (rev 2) and `apps/pos_outbox/docs/design/2026-12-18-pos-outbox-dashboard-handover.md`. Executors read the spec; section numbers (§) below refer to it.

## Global Constraints

- Bench: `/home/gift/Documents/code-projects/frappe/v16`. Dev site: `posnet.localhost` (frappe + erpnext; the netlab harness and fault proxy run against it, see `pos-netlab/` and memory note "POS netlab harness").
- App name `pos_outbox`, module "POS Outbox", folder `apps/pos_outbox`. Default branch `version-16` (matches pos_expenses); all work on branch `feat/release-1a`. Commit freely on the feature branch; **never merge into `version-16` or push to a default branch without the owner's say-so** (hivemind ADR 0049/0052). No remote is created unless the owner asks.
- Zero edits to `apps/frappe` or `apps/erpnext`. Edits to the owner's apps (`pos_auto_close`, `pos_expenses`, `awesome_dashboard`) happen in their own repos on a feature branch each, one PR each, unmerged.
- `frappe.call` paths include the `.api` module segment (hivemind architecture rule): e.g. `pos_outbox.api.ingest.ingest`.
- Any `outbox_mode` other than `Off` requires POS Settings `invoice_type = "POS Invoice"` and Stock Settings `allow_negative_stock = 1` (§5.1).
- `outbox_mode` options in 1a: `Off`, `Safe`. (`Safe + offline selling` arrives in 1b; do not add it now.)
- UUIDs: client-generated `uuid` v7 (npm `uuid` ≥ 10, `import { v7 } from "uuid"`). POS Outbox Entry `autoname: "UUID"`. Entries are never deleted by any job.
- Till receipt number format `<device code>-<seq padded to 6>`, e.g. `T1-000123`. Device codes `T1, T2, …` per company, never reused.
- Batches: 1–5 entries per ingest call. Heartbeat every 30 s while online.
- IndexedDB commits for sales use `{ durability: "strict" }`; a failed or quota-exceeded write refuses the sale.
- POS Invoice custom fields `pos_outbox_id`, `till_receipt_no` are `no_copy = 1`; `till_receipt_no` indexed.
- Cashier copy (exact strings, §5.7):
  - `SENDING`: "Sending… do not hand over goods yet."
  - `NOT_CONFIRMED`: "Not confirmed — do not hand over goods."
  - `REFUSED_OFFLINE`: "No internet — sale not recorded. Give the money back, do not hand over goods."
  - `DO_NOT_REFRESH`: "Do NOT refresh or switch off — {0} sales not sent"
  - `CLOSE_WAITING`: "{0} sales still sending. Leave this laptop ON and connected; they send by themselves."
  - `CLOSING_REQUESTED`: "Till closing — finish this sale, then stop."
- Warning severities (§5.10) — money at risk: `seq_gap, seq_reuse, till_wiped, device_clone, device_extra, held, late_sale, rule_violation, void_after_ingest, clock_tamper, time_limit_approaching, closing_blocked, till_silent_with_waiting`; information: `negative_stock, price_mismatch, long_unsynced, time_limit_reached`.
- Context documents move into `apps/pos_outbox/docs/` (§11).

## Review Focus

1. **Cashier presses Complete Order twice / Enter twice on a slow link** → exactly one outbox entry and one invoice. Test added to Task 10 (`commitSale` re-entrancy) and Task 12 (netlab F10 in acceptance).
2. **Session expired while sales are waiting (401/403, CSRF 417)** → entries kept pending, till shows a re-login prompt, health is *not* pushed to offline, nothing marked rejected. Tests in Task 9 (`classifyFailure`) and Task 10 (sender keeps entries on auth).
3. **Online sale whose price/stock changed on the server between cart and submit** → interactive rejection with the server's message, cart kept, no POS Sync Warning. Test in Task 4.
4. **Till clock wrong by hours on an online sale** → posting time clamped to server now; invoice still lands in the open session. Test in Task 4.
5. **Same sale replayed with keys in a different order (e.g. re-serialised after reload)** → payload hash identical (canonical JSON), treated as the same sale, not `duplicate_payload`. Test in Task 3 and Task 10 (JS and Python hash agree).

---

## File Structure

```
apps/pos_outbox/
  pyproject.toml, README.md, license.txt, package.json, vitest.config.mjs, AGENTS.md
  .github/workflows/ci.yml                         (copied from pos_expenses, app name changed)
  docs/                                            (Task 1: all context documents)
  pos_outbox/
    hooks.py
    setup/custom_fields.py                         custom fields + install/migrate hook
    settings.py                                    POS Settings validation
    pos_outbox/doctype/
      pos_till_device/                             one per browser install
      pos_device_session/                          state per (device, opening)
      pos_outbox_entry/                            autoname UUID, the server journal
      pos_sync_warning/                            warnings + statuses
    ingest/
      canonical.py                                 canonical JSON + payload hash
      errors.py                                    error classification
      core.py                                      ingest_one(): idempotency + state machine
      build.py                                     snapshot → POS Invoice
    api/
      device.py                                    register_device, heartbeat
      ingest.py                                    ingest (batch endpoint)
      gate.py                                      can_close, request_close
      actions.py                                   owner actions
      warnings.py                                  list/detail for the dashboard
    gate.py                                        closing gate logic + doc hooks
    warnings.py                                    raise_warning, SEVERITY, emails
    tasks.py                                       seq gaps, digest, blocked-closing alerts
    overrides/past_orders.py                       get_past_order_list override
    public/js/
      pos_outbox.bundle.js                         entry: gates on route, wires modules
      pos_outbox/uuid.js, canonical.js, classify.js, health.js, outbox_store.js,
                 sender.js, transport.js, cart_guard.js, pos_hooks.js, chip.js, messages.js
    tests/
      fixtures.py                                  POS session fixture bed
      test_settings.py, test_device.py, test_ingest_core.py, test_ingest_build.py,
      test_void.py, test_gate.py, test_warnings.py, test_actions.py, test_past_orders.py
  tests/js/
      canonical.test.js, classify.test.js, health.test.js, outbox_store.test.js,
      sender.test.js, transport.test.js
```

---

### Task 1: Create the app and move the context documents — DONE 2026-12-19 (source paths below are where the files used to be)

**Files:**
- Create: `apps/pos_outbox/**` via `bench new-app`; `apps/pos_outbox/docs/README.md` (index of documents)
- Move into `apps/pos_outbox/docs/`: `docs/superpowers/specs/2026-12-18-pos-outbox-design.md`, `…-dashboard-handover.md`, `docs/superpowers/specs/reviews/*`, `docs/superpowers/plans/2026-12-19-pos-outbox-release-1a.md` (this plan), `pos-offline-middleware-research.md`, `rca-fashions-pos-500s.md`, `pos-counter-cache-design.md`, `docs/superpowers/plans/2026-11-21-pos-counter-cache.md`, `reports/Sync engine lessons for POS outbox.md`, `research_notes/Sync engine lessons for POS outbox/`
- Copy (not move — the harness keeps working from its folder): `pos-netlab/FINDINGS.md` → `docs/netlab/FINDINGS.md`
- Create: `.github/workflows/ci.yml` (from `apps/pos_expenses/.github/workflows/ci.yml`, `pos_expenses` → `pos_outbox`)

Layout inside `docs/`: `design/` (spec, handover, reviews/), `plans/`, `background/` (research brief, RCA, counter-cache design + plan), `research/` (report + notes/), `netlab/`.

- [x] **Step 1:** `cd /home/gift/Documents/code-projects/frappe/v16 && bench new-app pos_outbox` (title "POS Outbox", description "Idempotent outbox and closing gate for the ERPNext POS on unstable internet", publisher as in pos_expenses' pyproject, licence MIT, no CI prompt). Then `cd apps/pos_outbox && git branch -m version-16 && git switch -c feat/release-1a`.
- [x] **Step 2:** Move/copy the documents listed above with `git mv`-free plain `mv` (sources are not in git) into the layout; write `docs/README.md`: one line per document, what it is and its date.
- [x] **Step 3:** Update internal paths inside the moved documents (spec "Background" list, handover's spec path, plan's Spec line) to the new relative paths. Verify: `grep -rn "docs/superpowers\|pos-offline-middleware-research.md\|reports/Sync" docs/ | grep -v "^docs/README"` returns only lines you intentionally kept as history.
- [x] **Step 4:** `bench --site posnet.localhost install-app pos_outbox` → Expected: "Installing pos_outbox…" and no error; `bench --site posnet.localhost list-apps` includes `pos_outbox`.
- [x] **Step 5:** Commit: `git add -A && git commit -m "chore: scaffold pos_outbox and bring in its design history"`.

---

### Task 2: Settings and custom fields

**Files:**
- Create: `pos_outbox/setup/custom_fields.py`, `pos_outbox/settings.py`, `pos_outbox/tests/fixtures.py`, `pos_outbox/tests/test_settings.py`
- Modify: `pos_outbox/hooks.py` (`after_install`, `after_migrate`, `doc_events["POS Settings"]["validate"]`, `doc_events["POS Invoice"]["before_insert"]`)

**Interfaces:**
- Produces: `pos_outbox.setup.custom_fields.ensure_custom_fields() -> None` (idempotent, uses `frappe.custom.doctype.custom_field.custom_field.create_custom_fields`).
  - POS Settings (section "POS Outbox"): `outbox_mode` Select `Off\nSafe` default `Off`; `offline_time_limit_hours` Float default 4; `alert_emails` Small Text (one address per line).
  - POS Profile: `offline_time_limit_hours` Float; `offline_device_slots` Int default 1.
  - POS Invoice: `pos_outbox_id` Data (read only, no_copy); `till_receipt_no` Data (read only, no_copy, `search_index = 1`, `in_standard_filter = 1`); `offline_sale` Check (read only, no_copy); `till_sale_time` Datetime (read only, no_copy); `late_sale` Check (read only, no_copy).
- Produces: `pos_outbox.settings.validate_pos_settings(doc, method=None) -> None`; `pos_outbox.settings.outbox_mode() -> str`; `pos_outbox.settings.clear_outbox_fields_on_amend(doc, method=None) -> None`.
- Produces: `pos_outbox.tests.fixtures.OutboxFixtureBed(IntegrationTestCase)` — adapted from `apps/pos_expenses/pos_expenses/tests/pos_session_fixtures.py` (`POSSessionFixtureBed`): company/warehouse from erpnext `_Test` fixtures, `create_profile()`, `open_pos(user=None) -> str` (opening entry name), `stock_in(item, qty)`, `snapshot(items=[(code, qty)], payments=[("Cash", amount)]) -> dict` (a client-shaped POS Invoice dict as the till would send it), and sets POS Settings `invoice_type = "POS Invoice"`, `outbox_mode = "Safe"`, Stock Settings `allow_negative_stock = 1` in `setUpClass`.

- [ ] **Step 1: Write failing tests** in `test_settings.py`:
  - `test_custom_fields_exist`: after `ensure_custom_fields()`, `frappe.get_meta("POS Invoice").get_field("till_receipt_no").no_copy == 1` and `.search_index == 1`; same `no_copy` for `pos_outbox_id`; `frappe.get_meta("POS Settings").get_field("outbox_mode").options == "Off\nSafe"`.
  - `test_ensure_is_idempotent`: calling `ensure_custom_fields()` twice leaves one Custom Field per fieldname.
  - `test_safe_requires_pos_invoice`: with `invoice_type = "Sales Invoice"`, saving POS Settings with `outbox_mode = "Safe"` raises `frappe.ValidationError` whose message contains "POS Invoice".
  - `test_safe_requires_negative_stock`: with `allow_negative_stock = 0`, same save raises with message containing "negative stock".
  - `test_off_never_blocked`: `outbox_mode = "Off"` saves under any invoice_type / stock setting.
  - `test_amend_clears_outbox_fields`: a POS Invoice dict with `amended_from` set and `pos_outbox_id = "x"`, `till_receipt_no = "T1-000001"` → after `clear_outbox_fields_on_amend`, both are empty.
- [ ] **Step 2:** Run `bench --site posnet.localhost set-config allow_tests true && bench --site posnet.localhost run-tests --app pos_outbox --module pos_outbox.tests.test_settings` → Expected: FAIL (module/function missing).
- [ ] **Step 3:** Implement `ensure_custom_fields`, `validate_pos_settings`, `outbox_mode`, `clear_outbox_fields_on_amend`, the fixture bed, and wire hooks (`after_install = after_migrate = "pos_outbox.setup.custom_fields.ensure_custom_fields"`).
- [ ] **Step 4:** Re-run the module → Expected: PASS (6 tests).
- [ ] **Step 5:** Commit `feat(settings): outbox mode, custom fields and their guards`.

---

### Task 3: Devices, device sessions and registration

**Files:**
- Create: doctypes `pos_till_device`, `pos_device_session` (JSON + .py controllers) under `pos_outbox/pos_outbox/doctype/`; `pos_outbox/api/device.py`; `pos_outbox/ingest/canonical.py`; `pos_outbox/tests/test_device.py`

**Interfaces:**
- POS Till Device: `autoname: "UUID"`, name = the client-generated device UUID; fields `code` (Data, unique), `company`, `pos_profile`, `registered_by`, `user_agent`, `secret_hash` (Password-like Data, hidden), `previous_secret_hash`, `highest_seq_created` (Int), `highest_seq_accepted` (Int), `last_seen` (Datetime), `persisted` (Check), `build` (Data), `status` (`Active`/`Retired`).
- POS Device Session: name autoincrement; fields `device` (Link), `opening_entry` (Link POS Opening Entry), `last_seen`, `waiting_count` (Int), `waiting_amount` (Currency), `highest_seq_created`, `highest_seq_accepted`, `oldest_waiting` (Datetime), `acked_stop_at` (Datetime); unique (device, opening_entry) enforced in `validate`.
- Produces `pos_outbox.api.device.register_device(device_uuid: str, pos_profile: str, user_agent: str) -> dict` returning `{"device": str, "code": "T<n>", "secret": str, "highest_seq_accepted": int}`. Idempotent: a second call with the same `device_uuid` returns the same `code` and a new secret. Codes allocated per company as max existing number + 1 (retired codes count, never reused).
- Produces `pos_outbox.api.device.verify_device(device: str, secret: str) -> Document` — accepts current or previous secret; a secret matching neither raises `frappe.AuthenticationError` and raises `device_clone` warning (Task 6 provides `raise_warning`; until then a no-op stub `pos_outbox.warnings.raise_warning` that returns `None` is created here and replaced in Task 6).
- Produces `pos_outbox.api.device.heartbeat(device: str, secret: str, opening_entry: str, waiting_count: int, waiting_amount: float, highest_seq_created: int, oldest_waiting: str | None, build: str, schema_version: int, persisted: int, storage_estimate: dict | None = None) -> dict` returning `{"server_time": str, "secret": str, "stop_selling": bool, "opening_status": str, "held_outcomes": list[dict]}`. Writes POS Device Session with `frappe.db.set_value(..., update_modified=False)` / insert; rotates secret (old → previous). `stop_selling` and `acked_stop_at` are filled in by Task 7.
- Produces `pos_outbox.ingest.canonical.payload_hash(payload: dict) -> str`: first replace every number (int or float, not bool) with the string `format(round(x, 9), ".9f").rstrip("0").rstrip(".")` (so `1.50` and `1.5` → `"1.5"`, `1` → `"1"`), then SHA-256 hex of `json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)` encoded UTF-8. The JS twin in Task 9 applies the identical rule and must produce the same hex.

- [ ] **Step 1: Write failing tests** in `test_device.py`:
  - `test_register_assigns_sequential_codes`: two new device UUIDs on the fixture company → codes `T1`, `T2` (or the next numbers after existing).
  - `test_register_is_idempotent`: same UUID twice → same `code`, different `secret`.
  - `test_codes_never_reused`: retire `T2`, register a new device → `T3`.
  - `test_verify_accepts_current_and_previous_secret`: after one heartbeat rotation, both old and new secret verify; a third secret after another rotation rejects the oldest.
  - `test_verify_rejects_stale_secret`: random secret → `frappe.AuthenticationError`.
  - `test_heartbeat_upserts_device_session`: two heartbeats for (device, opening) → one POS Device Session with the latest `waiting_count`; `last_seen` set; device `highest_seq_created` updated; a lower `highest_seq_created` than stored is recorded and (after Task 6) raises a warning — assert here only that the stored value does not decrease.
  - `test_payload_hash_is_key_order_independent`: `payload_hash({"a":1,"b":[{"x":1.5,"y":"z"}]}) == payload_hash({"b":[{"y":"z","x":1.50}],"a":1})` and equals the literal hex recorded in `tests/js/canonical.test.js` (Task 9) — write both with the same fixture object `{"a":1,"b":[{"x":1.5,"y":"z"}]}` and hard-code the hex once computed.
- [ ] **Step 2:** Run `bench --site posnet.localhost run-tests --app pos_outbox --module pos_outbox.tests.test_device` → FAIL.
- [ ] **Step 3:** Implement doctypes (`bench --site posnet.localhost new-doctype` is not a bench verb — create JSON + controller files by hand, then `bench --site posnet.localhost migrate`), `register_device`, `verify_device`, `heartbeat`, `payload_hash`. Secrets: `secrets.token_urlsafe(32)`, stored as SHA-256 hashes.
- [ ] **Step 4:** Re-run → PASS (7 tests). (`held_outcomes` is always `[]` until Task 8.)
- [ ] **Step 5:** Commit `feat(device): till devices, sessions, registration and heartbeat`.

---

### Task 4: Outbox entries and ingest

**Files:**
- Create: doctype `pos_outbox_entry`; `pos_outbox/ingest/errors.py`, `core.py`, `build.py`; `pos_outbox/api/ingest.py`; tests `test_ingest_core.py`, `test_ingest_build.py`

**Interfaces:**
- POS Outbox Entry: `autoname: "UUID"` (name = client uuid); fields `device` (Link), `seq` (Int), `till_receipt_no`, `user` (Link User), `opening_entry` (Link), `pos_profile` (Link), `schema_version` (Int), `payload_hash` (Data), `payload` (JSON), `mode` (`online`/`offline`), `sale_time` (Datetime), `status` (`processing`/`accepted`/`rejected`/`held`/`voided`), `pos_invoice` (Link), `message` (Text), `attempts` (Int), `warning` (Link POS Sync Warning), `voids` (Link POS Outbox Entry), `outcome_delivered` (Check, default 1; set 0 when an owner action changes a held entry's outcome). DB unique index on (`device`, `seq`) added in the controller's `on_doctype_update` with `frappe.db.add_unique`.
- Entry dict sent by the till: `{uuid, device, seq, till_receipt_no, user, opening_entry, pos_profile, schema_version, payload_hash, payload, mode, sale_time, kind}` where `kind` ∈ `sale`/`void` and `payload` is the POS Invoice snapshot (`doctype`, `customer`, `items[]` with `item_code, qty, rate, uom, conversion_factor, warehouse, pricing_rules`, `payments[]` with `mode_of_payment, amount`, `taxes_and_charges`, `additional_discount_percentage`, `discount_amount`, `loyalty_*` absent in 1a).
- Produces `pos_outbox.ingest.errors.classify(exc: BaseException) -> Literal["transient", "permanent", "auth"]`: transient = `frappe.QueryDeadlockError`, `frappe.QueryTimeoutError`, lock-wait (`pymysql` errno 1205), 1040 too-many-connections, any class named `POSSubmitBusyError`; auth = `frappe.AuthenticationError`, `frappe.PermissionError`, `frappe.CSRFTokenError`; everything else permanent.
- Produces `pos_outbox.ingest.core.ingest_one(entry: dict, device: Document, interactive: bool) -> dict` returning `{"uuid", "status": "accepted"|"rejected"|"held"|"voided"|"in_progress"|"retry"|"duplicate_payload", "invoice": str|None, "doc": dict|None, "message": str|None}`. Algorithm (§5.9, not determined by the signature):
  1. `frappe.db.sql("insert ignore …")` the entry as `processing`; `frappe.db.commit()`.
  2. `select … for update nowait`; on lock error return `in_progress`.
  3. If status final: compare `payload_hash`; mismatch → `duplicate_payload` (+ `held` warning on first detection); match → return stored outcome (incl. `doc` for accepted).
  4. Check: `user` = opening's `user`; opening is the profile's current `Open` entry; device's company = profile's company; (device, seq) unique; else permanent.
  5. `build.build_invoice(entry) -> Document`, insert + submit; set entry `accepted`, `pos_invoice`; update POS Till Device `highest_seq_accepted = max(…)` and the POS Device Session row — same transaction; `frappe.db.commit()`; `frappe.clear_messages()`.
  6. On exception: rollback; `classify(exc)`: transient → increment `attempts`, commit, return `retry` (after 10 attempts convert to held); auth → re-raise; permanent → `interactive` ? `rejected` (+ message, no warning) : `held` (+ `held` warning via Task 6 stub).
- Produces `pos_outbox.ingest.build.build_invoice(entry: dict) -> Document`: `frappe.get_doc(payload)` with `owner = entry["user"]` (set before insert; also `flags.ignore_permissions = True`), `pos_profile`, `is_pos = 1`, `set_posting_time = 1`, `posting_date/posting_time` from `clamp_sale_time(entry["sale_time"])`, `pos_outbox_id = uuid`, `till_receipt_no`, `offline_sale = (mode == "offline")`, `till_sale_time = sale_time`. Online entries keep server pricing (no `ignore_pricing_rule`). Server total ≠ sum of payments → permanent ("Paid amount does not match the server total"). POS Profile limits enforced: an item `rate` below the price-list rate when `allow_rate_change = 0`, or a discount when `allow_discount_change = 0`, or above `max_discount` → permanent ("Price change not allowed on this till"); when not interactive also raise `rule_violation` (amount = undercharge).
- Produces `pos_outbox.ingest.build.clamp_sale_time(sale_time: str) -> datetime`: returns `min(sale_time, now_datetime())`, and not before the opening entry's `period_start_date` (then the opening start is used).
- Produces `pos_outbox.api.ingest.ingest(device: str, secret: str, entries: list | str, interactive: int = 0) -> dict` `{"results": [...]}`: `verify_device`; `len(entries) <= 5` else `frappe.ValidationError`; calls `ingest_one` per entry in order (each commits itself); stops at the first transient DB-level error and returns results only for entries processed so far. Rate limit: if more than 20 ingest calls are running (count via `frappe.cache` counter), respond HTTP 429 with `Retry-After: 5`.

- [ ] **Step 1: Write failing tests** in `test_ingest_core.py` (fixture bed, one opened session, a registered device):
  - `test_accepts_sale_and_submits_invoice`: one entry → `status == "accepted"`, POS Invoice `docstatus == 1`, `pos_outbox_id == uuid`, `till_receipt_no == "T1-000001"`, result `doc["name"] == invoice`.
  - `test_replay_returns_same_invoice`: ingest same entry twice → same `invoice`, `frappe.db.count("POS Invoice", {"pos_outbox_id": uuid}) == 1`.
  - `test_same_uuid_different_payload`: second call with a changed qty → `duplicate_payload`, still one invoice.
  - `test_seq_reuse_is_held`: different uuid, same (device, seq) → `held`.
  - `test_owner_is_entry_user`: ingest while `frappe.session.user = "Administrator"` and entry `user` = fixture cashier → `invoice.owner == cashier`; and a POS Closing Entry made from the opening includes the invoice (`make_closing_entry_from_opening`).
  - `test_wrong_user_for_opening_rejected`: entry `user` ≠ opening user → `rejected` when interactive, `held` when not.
  - `test_interactive_validation_rejects_without_warning` (Review Focus 3): payment total ≠ server total, `interactive=1` → `rejected`, message contains "does not match", `frappe.db.count("POS Sync Warning") == 0`.
  - `test_non_interactive_validation_holds`: same with `interactive=0` → `held`.
  - `test_transient_error_returns_retry`: monkeypatch `build_invoice` to raise `frappe.QueryDeadlockError` → `retry`, entry `attempts == 1`, no invoice; after 10 such calls → `held`.
  - `test_concurrent_duplicate_in_progress`: hold a `select … for update` on the entry row in a second connection (`frappe.db` new connection via `frappe.connect` in a thread) → ingest returns `in_progress` within 2 s.
  - `test_batch_limit`: 6 entries → `frappe.ValidationError`.
- [ ] **Step 2:** `test_ingest_build.py`:
  - `test_future_sale_time_clamped` (Review Focus 4): `sale_time = now + 3h` → invoice `posting_date/posting_time` ≤ server now and invoice in the opening's closing.
  - `test_sale_time_before_opening_clamped_to_opening`.
  - `test_online_entry_keeps_server_pricing`: with the fixture pricing rule active, an online entry sent at list rate gets the rule applied by the server and, if payments don't cover it, is `rejected` (interactive).
  - `test_rate_change_not_allowed_rejected`: profile `allow_rate_change = 0`, entry rate below list → `rejected` (interactive); non-interactive → `held` + `rule_violation` warning (after Task 6).
  - `test_fields_no_copy_on_return`: `make_sales_return(invoice)` → return doc has empty `pos_outbox_id` and `till_receipt_no` and submits.
- [ ] **Step 3:** Run both modules → FAIL.
- [ ] **Step 4:** Implement doctype, `classify`, `ingest_one`, `build_invoice`, `clamp_sale_time`, `ingest` endpoint.
- [ ] **Step 5:** Run both modules → PASS (16 tests).
- [ ] **Step 6:** Commit `feat(ingest): idempotent per-entry ingest into POS Invoice`.

---

### Task 5: Void

**Files:** Modify `pos_outbox/ingest/core.py`; Create `pos_outbox/tests/test_void.py`

**Interfaces:**
- Consumes: `ingest_one` (Task 4).
- Produces: `kind == "void"` handling inside `ingest_one`: payload `{"voids": <uuid>}`; the void entry itself gets the next seq.
  - Target not yet on the server → create the target entry row with status `voided` (so a late arrival of the original returns `voided`, never creates an invoice); void entry `accepted`.
  - Target accepted with a submitted invoice → cancel the invoice (`doc.cancel()`) if its session is still open; else keep it and raise `void_after_ingest`. Void entry `accepted`.

- [ ] **Step 1: Write failing tests:** `test_void_before_ingest_blocks_original` (void first, then original → original returns `voided`, zero invoices); `test_void_after_ingest_cancels_invoice` (invoice `docstatus == 2`); `test_void_after_closing_raises_warning` (close the session first → invoice stays submitted, one `void_after_ingest` warning — asserts after Task 6; until then assert the stub was called via `unittest.mock.patch`).
- [ ] **Step 2:** Run `--module pos_outbox.tests.test_void` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(ingest): void entries for sales the cashier abandoned`.

---

### Task 6: Warnings and email alerts

**Files:**
- Create: doctype `pos_sync_warning`; replace stub `pos_outbox/warnings.py`; `pos_outbox/tasks.py`; `pos_outbox/tests/test_warnings.py`
- Modify: `hooks.py` (`scheduler_events`: `"cron": {"*/10 * * * *": ["pos_outbox.tasks.detect_seq_gaps", "pos_outbox.tasks.detect_long_unsynced", "pos_outbox.tasks.alert_blocked_closings"]}`, `"daily": ["pos_outbox.tasks.send_digest"]`)

**Interfaces:**
- POS Sync Warning fields (handover): `warning_type`, `severity` (`money_at_risk`/`information`), `pos_profile`, `device`, `cashier`, `amount`, `till_receipt_no`, `pos_invoice`, `outbox_entry`, `message`, `what_to_do`, `details` (JSON), `status` (`open`/`checked`/`released`/`posted`/`noted`), `resolved_by`, `resolved_at`, `note`, `emailed` (Check), `dedupe_key` (Data, indexed).
- Produces `pos_outbox.warnings.SEVERITY: dict[str, str]` — exactly the Global Constraints lists.
- Produces `pos_outbox.warnings.raise_warning(warning_type: str, *, message: str, what_to_do: str, pos_profile: str | None = None, device: str | None = None, cashier: str | None = None, amount: float | None = None, till_receipt_no: str | None = None, pos_invoice: str | None = None, outbox_entry: str | None = None, details: dict | None = None, dedupe_key: str | None = None) -> str | None`. Unknown type → `ValueError`. Same `dedupe_key` with an open warning → returns the existing name, no new row. Money-at-risk → `frappe.sendmail(recipients=alert_emails, subject=f"[POS] {message}", message=…, now=False)` after commit (`frappe.db.after_commit.add`), sets `emailed = 1`. No recipients configured → no email, no error.
- Produces `pos_outbox.tasks.detect_seq_gaps() -> None`: per device, accepted seqs (`kind` any) missing below `highest_seq_accepted` for longer than 30 minutes → one `seq_gap` per gap range (`dedupe_key = f"gap:{device}:{start}-{end}"`). A device whose reported `highest_seq_created` dropped → `seq_reuse`-class warning `till_wiped` with exposure from its last POS Device Session (`waiting_count`, `waiting_amount`, `last_seen`).
- Produces `pos_outbox.tasks.detect_long_unsynced() -> None` (add to the 10-minute cron): POS Device Session rows with `oldest_waiting` older than 2 h → `long_unsynced` (`dedupe_key = f"unsynced:{device}:{opening}"`, amount = `waiting_amount`).
- Produces `pos_outbox.tasks.send_digest() -> None`: one email per day to `alert_emails` listing open information-severity warnings grouped by `warning_type` then `pos_profile`; closes information warnings older than 14 days (`status = "checked"`, `note = "auto-closed after 14 days"`).
- Produces `pos_outbox.tasks.alert_blocked_closings() -> None` (body completed in Task 7).

- [ ] **Step 1: Write failing tests** in `test_warnings.py`: `test_severity_table_matches_spec` (sets equal the Global Constraints lists); `test_unknown_type_raises`; `test_dedupe_returns_existing`; `test_money_at_risk_emails_once` (patch `frappe.sendmail`, set `alert_emails = "a@x.test\nb@x.test"`, assert one call with both recipients after `frappe.db.commit()`); `test_information_not_emailed`; `test_no_recipients_no_error`; `test_detect_seq_gaps` (accepted seqs 1,2,5 older than 30 min → one warning with `details["missing"] == [3, 4]`); `test_detect_long_unsynced`; `test_digest_groups_and_autocloses`.
- [ ] **Step 2:** Run `--module pos_outbox.tests.test_warnings` → FAIL.
- [ ] **Step 3:** Implement doctype, `warnings.py`, `tasks.py`; replace Task 3/4/5 stubs (their tests that patched the stub now assert real rows: update `test_void_after_closing_raises_warning` and `test_seq_reuse_is_held` to assert a POS Sync Warning exists).
- [ ] **Step 4:** Run `--app pos_outbox` (all modules so far) → PASS.
- [ ] **Step 5:** Commit `feat(warnings): sync warnings, severity tiers, email alerts and digest`.

---

### Task 7: Two-phase closing gate

**Files:**
- Create: `pos_outbox/gate.py`, `pos_outbox/api/gate.py`, `pos_outbox/tests/test_gate.py`
- Modify: `hooks.py` (`doc_events["POS Closing Entry"]["validate"] = "pos_outbox.gate.validate_closing"`, `doc_events["POS Opening Entry"]["before_cancel"] = "pos_outbox.gate.prevent_cancel_while_blocked"`), `api/device.py` (`heartbeat` fills `stop_selling`, records `acked_stop_at`), `tasks.py` (`alert_blocked_closings`)
- Separate repo: `apps/pos_auto_close` — branch `feat/outbox-gate`

**Interfaces:**
- POS Opening Entry gets custom fields (add to `ensure_custom_fields`): `outbox_closing_requested_at` (Datetime, read only), `outbox_closed_without` (Small Text JSON list of `{device, user, note, at}`).
- Produces `pos_outbox.gate.request_close(opening_entry: str) -> None` — sets `outbox_closing_requested_at = now` if empty.
- Produces `pos_outbox.gate.check_closing(opening_entry: str) -> dict` `{"clear": bool, "blocking": [{"device", "code", "reason"}]}`. Device clear iff its POS Device Session for this opening has `acked_stop_at >= outbox_closing_requested_at` and `waiting_count == 0` and `highest_seq_created == highest_seq_accepted`, or the device is listed in `outbox_closed_without`. Profiles with no POS Device Session rows → clear. Reasons (human): `"Till {code} has {n} sales waiting to sync"`, `"Till {code} last seen {time} — has not confirmed it stopped selling"`.
- Heartbeat: if the opening has `outbox_closing_requested_at`, response `stop_selling = True`; a heartbeat with `waiting_count == 0` received after the request sets `acked_stop_at = now`.
- Produces `pos_outbox.gate.validate_closing(doc, method=None)`: if `outbox_mode() == "Off"` → return. Calls `request_close(doc.pos_opening_entry)`; if not clear → `frappe.throw` listing reasons (title "Tills still sending sales").
- Produces `pos_outbox.gate.prevent_cancel_while_blocked(doc, method=None)`: throws if requested and not clear.
- Produces `pos_outbox.api.gate.can_close(opening_entry: str) -> bool` — requests the close and returns `check_closing(...)["clear"]`; used by pos_auto_close.
- Produces `pos_outbox.gate.close_without_device(opening_entry: str, device: str, note: str) -> None` (exposed via Task 8 actions): appends to `outbox_closed_without`; later entries for that opening from that device are posted as late sales (Task 8).
- `alert_blocked_closings()`: openings requested more than 2 h ago and not clear → `closing_blocked` (and `till_silent_with_waiting` per device whose last session row had `waiting_count > 0`), `dedupe_key = f"blocked:{opening}:{device}"`, amount = `waiting_amount`.
- pos_auto_close change (`pos_auto_close/tasks.py` `close_due_sessions`): before `close_session(name)`, if `"pos_outbox" in frappe.get_installed_apps()` and not `frappe.get_attr("pos_outbox.api.gate.can_close")(name)` → `continue` (no Error Log).

- [ ] **Step 1: Write failing tests** in `test_gate.py`: `test_no_devices_is_clear`; `test_waiting_blocks_close` (device session waiting 2 → `validate_closing` raises, message contains "2 sales waiting"); `test_stale_clear_does_not_count` (heartbeat waiting 0 **before** the request → still blocked); `test_ack_after_request_clears`; `test_heartbeat_returns_stop_selling_after_request`; `test_close_without_device_unblocks`; `test_cancel_refused_while_blocked`; `test_off_mode_skips_gate`; `test_alert_blocked_closings_after_two_hours` (freeze time with `frappe.tests.utils.change_settings`/`freezegun`-free: set `outbox_closing_requested_at = now - 3h` directly).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; extend heartbeat.
- [ ] **Step 4:** Run `--app pos_outbox` → PASS.
- [ ] **Step 5:** In `apps/pos_auto_close`: `git switch -c feat/outbox-gate`, make the change, add test `test_skips_session_blocked_by_outbox` (patch `can_close` → False, assert no POS Closing Entry and no Error Log), run `bench --site posnet.localhost run-tests --app pos_auto_close` → PASS. Commit there `feat: wait for pos_outbox's closing gate`.
- [ ] **Step 6:** Commit in pos_outbox `feat(gate): two-phase closing gate`.

---

### Task 8: Owner actions and the dashboard-facing API

**Files:** Create `pos_outbox/api/actions.py`, `pos_outbox/api/warnings.py`, `pos_outbox/tests/test_actions.py`

**Interfaces:**
- All actions: whitelisted, require role "Accounts Manager" or "System Manager" (`frappe.only_for`), lock the warning row (`select … for update`), check its status, write `resolved_by/resolved_at`, commit.
- `release_held(warning: str, accept_till_figures: int = 0) -> dict` → re-runs `ingest_one(entry, device, interactive=False)` for the warning's outbox entry (same uuid); with `accept_till_figures`, the build skips the payment-total check and sets `write_off_amount` for the difference within the POS Profile write-off account; success → warning `released`; failure → stays `open`, `message` updated.
- `post_into_today(warning: str) -> dict` → builds the invoice into the profile's **current open** opening (owner = that opening's user), posting date/time now, `till_sale_time` = original, `late_sale = 1`, `till_receipt_no` kept; entry `accepted`; warning `posted`. No open session → `frappe.throw("No open session for {profile}")`.
- `close_without_device(opening_entry: str, device: str, note: str) -> None` → `gate.close_without_device`; empty note → error.
- `mark_checked(warning: str, note: str | None = None)`, `add_note(warning: str, note: str)` (closes `seq_gap` with status `noted`).
- Every action that changes a held entry sets `outcome_delivered = 0`; `heartbeat` (Task 3) now returns `held_outcomes = [{uuid, status, invoice}]` for that device's entries with `outcome_delivered = 0` and sets them to 1.
- Dashboard reads (`api/warnings.py`): `get_sync_warnings(company, status=None, from_date=None, to_date=None, warning_type=None) -> {"warnings": list, "counts": dict}`, `get_sync_warning_detail(name) -> dict` (incl. held entry payload summarised: items, payments, totals), `get_till_sync_status(company) -> list` (per device: code, profile, last_seen, waiting_count, waiting_amount, oldest_waiting, blocked openings + reasons).

- [ ] **Step 1: Write failing tests:** `test_release_after_fix_creates_one_invoice` (held because item disabled → enable item → release → one invoice, warning `released`; release again → error "already released"); `test_release_accepting_till_figures`; `test_post_into_today_after_session_closed` (close session, post → invoice in the new opening, `late_sale == 1`, `till_receipt_no` kept, owner = new opening's user); `test_post_without_open_session_errors`; `test_close_without_device_requires_note`; `test_actions_require_manager_role` (as cashier → `frappe.PermissionError`); `test_till_sync_status_shape`; `test_heartbeat_delivers_held_outcome_once` (release → next heartbeat lists the uuid, the one after does not).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `--app pos_outbox` → PASS.
- [ ] **Step 5:** Commit `feat(actions): owner actions and dashboard reads`.

---

### Task 9: Browser foundations (pure modules)

**Files:**
- Create: `package.json` (deps `uuid@^11`; devDeps `vitest`, `fake-indexeddb`), `vitest.config.mjs`, `pos_outbox/public/js/pos_outbox/{uuid.js, canonical.js, classify.js, health.js, messages.js}`, `tests/js/{canonical,classify,health}.test.js`

**Interfaces:**
- `uuid.js`: `export function newId(): string` (wraps `v7()`).
- `canonical.js`: `export async function payloadHash(obj): Promise<string>` — same canonicalisation as Python `payload_hash` (sorted keys, no spaces, numbers formatted to ≤9 decimals with trailing zeros stripped), SHA-256 via `crypto.subtle`.
- `classify.js`: `export function classifyFailure(x: {status?: number, responseText?: string, timedOut?: boolean, exc_type?: string}): "connectivity"|"auth"|"server_busy"|"validation"|"other"`. connectivity: `timedOut`, status 0, 502, 503, 504, maintenance page text (`"is currently being updated"` / `SessionStopped`); server_busy: 500 with `"Too many connections"`/1040, 429; auth: 401, 403, 417; validation: 417 is CSRF → auth, so validation = 4xx/200 with `exc_type` ∈ `ValidationError` family; else other.
- `health.js`: `export class Health { constructor({now = () => Date.now()}); record(kind: "success"|"connectivity"|"server_busy"|"auth"|"heartbeat_ok"); get state(): "online"|"slow"|"offline"; onChange(cb) }`. Rules: 3 consecutive `connectivity` failures, or 20 000 ms since the last success with at least one failure → `offline`; `server_busy` → `slow`; back to `online` only after 2 consecutive `heartbeat_ok`; `auth` never changes state.
- `messages.js`: `export const MSG = { SENDING, NOT_CONFIRMED, REFUSED_OFFLINE, DO_NOT_REFRESH, CLOSE_WAITING, CLOSING_REQUESTED }` with the exact Global Constraints strings, wrapped in `__()` at use sites.

- [ ] **Step 1: Write failing tests:** canonical — `payloadHash({a:1,b:[{x:1.5,y:"z"}]}) === payloadHash({b:[{y:"z",x:1.50}],a:1})` and `=== "<hex from Task 3 test>"` (Review Focus 5); classify — table test over `{status:0}`, `{timedOut:true}`, 502/503/504, maintenance body, 401/403/417 (→ auth, Review Focus 2), 500+"Too many connections", 429, `exc_type:"ValidationError"`; health — two connectivity failures stay `online`, third → `offline`; one success then 21 s with a failure → `offline`; `auth` × 10 stays `online`; offline + one `heartbeat_ok` stays offline, second → online; `server_busy` → `slow`.
- [ ] **Step 2:** `cd apps/pos_outbox && npm install && npx vitest run` → FAIL.
- [ ] **Step 3:** Implement the modules.
- [ ] **Step 4:** `npx vitest run` → PASS.
- [ ] **Step 5:** Commit `feat(js): ids, canonical hash, failure classes and health sensing`.

---

### Task 10: Outbox store and sender

**Files:** Create `pos_outbox/public/js/pos_outbox/{outbox_store.js, sender.js}`, `tests/js/{outbox_store,sender}.test.js`

**Interfaces:**
- Consumes: `newId`, `payloadHash`, `classifyFailure`, `Health` (Task 9).
- `outbox_store.js`: `export async function openOutbox(name = "pos_outbox"): Promise<Outbox>` — object stores `meta` (device uuid, code, secret, `next_seq`), `entries` (keyPath `uuid`, indexes `status`, `seq`), `cart` (single key `current`). DB version 1; future migrations additive only.
  - `Outbox.commitSale({payload, user, opening_entry, pos_profile, mode = "online", sale_time}): Promise<Entry>` — one `readwrite` transaction over `meta`, `entries`, `cart` with `{durability: "strict"}`: allocate `seq = next_seq++`, `uuid = newId()`, `till_receipt_no`, `payload_hash`, status `pending`, `schema_version: 1`, `kind: "sale"`, and delete `cart.current`. Resolves only on `oncomplete`; rejects on error/abort/`QuotaExceededError`. A second `commitSale` while one is in flight for the same cart → rejects with `Error("commit_in_progress")` (Review Focus 1).
  - `Outbox.commitVoid(uuid): Promise<Entry>` — next seq, `kind: "void"`, `payload: {voids: uuid}`.
  - `pending(limit = 5): Promise<Entry[]>` (status `pending`, ordered by seq); `markResult(uuid, result): Promise<void>` maps server statuses: `accepted|rejected|held|voided|duplicate_payload` final, `retry|in_progress` stay `pending`; `waiting(): Promise<{count, amount, oldest, highest_seq_created}>` counted from rows; `saveCart(doc)`, `loadCart()`; `exportAll(): Promise<Blob>` (JSON of all entries — import is 1b).
- `sender.js`: `export class Sender { constructor({outbox, post, health, lock = navigator.locks, now, sleep}); start(); flushNow(): Promise<void>; onResult(cb) }`. `post(method, args)` returns a Promise of `{status, body, retryAfter}`. Only the holder of Web Lock `"pos_outbox_sender"` sends. Loop: while `health.state !== "offline"` and pending exist → send ≤5 to `pos_outbox.api.ingest.ingest`; on HTTP 429 sleep `retryAfter` s; on connectivity/server_busy back off `min(60 000, 1000·2^n)` ms with full jitter; on auth stop and emit `auth_required` (entries untouched).

- [ ] **Step 1: Write failing tests** (`fake-indexeddb/auto`): `commitSale assigns contiguous seq and receipt numbers` (`T1-000001`, `T1-000002`); `commitSale clears the cart in the same transaction` (abort the transaction via a thrown hook → cart still present, no entry); `commitSale rejects a concurrent second commit` (Review Focus 1); `commitSale rejects on QuotaExceededError` (stub `IDBObjectStore.prototype.put` to throw `DOMException("", "QuotaExceededError")`); `waiting counts rows not memory`; `markResult keeps retry pending`; sender — `sends at most 5 per call`, `stops and keeps entries on 401` (Review Focus 2), `honours Retry-After on 429`, `backs off with jitter on status 0` (deterministic `Math.random` stub), `only the lock holder sends` (two Senders, fake locks).
- [ ] **Step 2:** `npx vitest run` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx vitest run` → PASS.
- [ ] **Step 5:** Commit `feat(js): durable outbox store and sender loop`.

---

### Task 11: Transport wrapper

**Files:** Create `pos_outbox/public/js/pos_outbox/transport.js`, `tests/js/transport.test.js`

**Interfaces:**
- Consumes: `classifyFailure`, `Health`.
- `export function installTransport({frappe, health, isActive, readAllowList, timeouts = {item: 3000, read: 15000, default: 30000}}): () => void` (returns uninstall). Wraps `frappe.call` only while `isActive()` (route `point-of-sale` and lifecycle flag). Adds a client timeout per class (abort the jqXHR, report `timedOut`). Methods in `readAllowList` retry up to 3 times with backoff + jitter on connectivity; others are never retried. The wrapper returns an object honouring the jqXHR contract (`then`, `done`, `fail`, `always`, `abort`) and invokes the caller's `callback`/`error`/`always` **exactly once**. Every outcome is reported to `health`. The native "offline" toast is suppressed while active.
- Read allow-list for 1a: `erpnext.selling.page.point_of_sale.point_of_sale.get_items`, `…get_past_order_list`, `erpnext.stock.get_item_details.get_item_details`, `erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability`, `frappe.client.get`, `frappe.client.get_value`, `frappe.client.get_list`, `run_doc_method` with method `process_item_selection` (doc methods that only compute).

- [ ] **Step 1: Write failing tests** with a fake `frappe.call` built on jQuery Deferred (`jquery` devDependency): `timeout aborts and reports connectivity`; `allow-listed read retries then succeeds, callback fired once`; `non-allow-listed call is not retried`; `error callback fired once after final failure`; `inactive route passes through untouched` (same object returned as the original); `uninstall restores the original`.
- [ ] **Step 2:** `npx vitest run` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx vitest run` → PASS.
- [ ] **Step 5:** Commit `feat(js): POS-scoped frappe.call wrapper with timeouts and safe retries`.

---

### Task 12: POS page integration, cart guard, status chip — and browser acceptance

**Files:**
- Create: `pos_outbox/public/js/pos_outbox.bundle.js`, `pos_outbox/public/js/pos_outbox/{pos_hooks.js, cart_guard.js, chip.js}`, `pos_outbox/api/boot.py` (`get_till_config() -> {"outbox_mode", "build", "min_build"}`)
- Modify: `hooks.py` (`app_include_js = "pos_outbox.bundle.js"`); `pos-netlab/lib.mjs` (Firefox launch), `pos-netlab/scenarios.mjs` (classify reads `pos_outbox_id`), new `pos-netlab/outbox_acceptance.mjs`

**Interfaces:**
- Consumes: everything from Tasks 3–11 (`register_device`, `heartbeat`, `ingest`, `Outbox`, `Sender`, `installTransport`, `Health`, `MSG`).
- `pos_outbox.bundle.js`: on desk boot, define a setter trap on `erpnext.PointOfSale` for `Controller` (`Object.defineProperty`) so that when ERPNext (or pos_expenses' subclass) assigns the class, `installPosHooks(Class.prototype, deps)` runs once on the base prototype; also run immediately if `Controller` already exists. Logs `console.info("[pos_outbox] hooks installed", build)` and sets `window.__pos_outbox = {build, state}`.
- `pos_hooks.js`: `export function installPosHooks(proto, deps): void` — prototype-level wraps, each calling the previously installed function (chaining):
  - `init_payments`: after the original, replace `this.payment.events.submit_invoice` with `submitViaOutbox` for new sales (`frm.doc.__islocal`); for saved drafts call the original then **verify** (`frappe.db.get_value(doctype, name, "docstatus")` must be 1 before the summary shows; otherwise show `MSG.NOT_CONFIRMED` and re-check every 5 s).
  - `submitViaOutbox`: run `frm.script_manager.trigger("validate")`, `frm.cscript.calculate_taxes_and_totals()`, `frappe.ui.form.check_mandatory`-equivalent (`frm.validate_form_action`/missing reqd check) → if `health.state === "offline"` show `MSG.REFUSED_OFFLINE` and stop **before** `commitSale`; else `commitSale` → `sender.flushNow()` with `interactive: 1` for this entry → on `accepted`: `frappe.model.sync(result.doc)`, re-point `this.frm` to the real doc, then the native summary path (`toggle_components(false)`, `toggle_submitted_invoice_summary(true)`, success alert with the real name); on `rejected`: show the server message, keep the cart (restore from the snapshot); no answer within 5 s: show `MSG.SENDING`, after 30 s `MSG.NOT_CONFIRMED` with buttons **Wait** and **Void** (`commitVoid`).
  - `save_and_checkout`: for `__islocal` docs skip `frm.save`; run `validate` + `calculate_taxes_and_totals` and call `this.payment.checkout()`.
  - `close_pos`: if `outbox.waiting().count > 0` → dialog with `MSG.CLOSE_WAITING` and do not route.
  - `make_new_invoice` / `new_order`: hand pending scanner input to `cart_guard`.
  - `on_cart_update`: serialised through `cart_guard.enqueue`.
- `cart_guard.js`: `export function createCartGuard({outbox}): {enqueue(fn): Promise, bufferScan(code), replayScans(selector), mirror(doc)}` — serial promise queue; scans typed into `.search-field input` while the selector is resetting are buffered and replayed once `item_selector` is ready; `mirror(doc)` saves the cart after every change; on boot `loadCart()` restores a non-empty cart into a new local doc.
- `chip.js`: fixed chip in the POS header: state (`Online`/`Slow internet — keep selling`/`No internet`), waiting count; `beforeunload` handler returns `MSG.DO_NOT_REFRESH` when `waiting().count > 0`.
- Heartbeat loop (in bundle): every 30 s via `heartbeat(...)`; `stop_selling` → show `MSG.CLOSING_REQUESTED`, block the next Complete Order after the current cart; `held_outcomes` → `markResult`.
- Self-check: before installing, assert `typeof proto.init_payments === "function"` and the same for `save_and_checkout`, `close_pos`, `make_new_invoice`, `on_cart_update`; any missing → no hooks, banner "POS Outbox disabled: this ERPNext version is not supported", `frappe.call("pos_outbox.api.boot.report_self_check_failure", {missing})` (add that endpoint: logs an Error Log).

- [ ] **Step 1: Write the acceptance script first** `pos-netlab/outbox_acceptance.mjs` (uses `lib.mjs`; `BROWSER=firefox|chrome` env selects `puppeteer.launch({browser: "firefox"})` or Chrome; install pos_expenses on posnet.localhost first so chaining is exercised: `bench --site posnet.localhost install-app pos_expenses`). Assertions per scenario, each reconciled against the DB:
  - F2/F8 (submit response dropped / offline at submit): no summary shown until an invoice with `pos_outbox_id` exists; exactly one submitted invoice.
  - F4/F11 (checkout save lost / reload at payment): zero POS Invoices with `docstatus = 0` created by the till.
  - F10 double-click Complete Order: exactly one invoice (Review Focus 1).
  - F3/F5/F7 hangs: chip leaves "Online" within 20 s; no request outstanding longer than its timeout.
  - R2 fast scanning strained: invoice items equal the basket.
  - First scan 300 ms after New Order: item present.
  - Reload mid-cart: cart restored.
  - Closing: request close via `pos_outbox.api.gate.can_close` while the proxy drops `/api/method/pos_outbox.api.ingest.ingest` → `False`; after clearing the drop and one heartbeat → `True`.
  - Session expired: delete the browser `sid` cookie with 1 sale pending → re-login prompt, chip not "No internet", entry still pending; after login it syncs (Review Focus 2).
- [ ] **Step 2:** Run `cd pos-netlab && BROWSER=chrome node outbox_acceptance.mjs` → FAIL (no hooks yet).
- [ ] **Step 3:** Implement bundle, `pos_hooks.js`, `cart_guard.js`, `chip.js`, `api/boot.py`; `bench build --app pos_outbox`.
- [ ] **Step 4:** Run acceptance in both browsers: `BROWSER=chrome node outbox_acceptance.mjs` and `BROWSER=firefox node outbox_acceptance.mjs` → Expected: all scenarios `OK`. Then the existing suite with the app on: `node scenarios.mjs '^(P|F|R)' 3` → no FALSE_SUCCESS, DUPLICATE, ORPHAN_DRAFT, WRONG_ITEMS; and `node day.mjs 30 7` → reconciliation outcomes only `OK` or explicit refusals (`NO_SALE` with cart intact).
- [ ] **Step 5:** `npx vitest run && bench --site posnet.localhost run-tests --app pos_outbox` → PASS.
- [ ] **Step 6:** Commit `feat(pos): route Complete Order through the outbox; cart guard; status chip` (pos_outbox) and `test: outbox acceptance in Chrome and Firefox` (pos-netlab is not a git repo — just save).

---

### Task 13: Search by till receipt number

**Files:**
- Create: `pos_outbox/overrides/past_orders.py`, `pos_outbox/tests/test_past_orders.py`
- Modify: `hooks.py` (`override_whitelisted_methods = {"erpnext.selling.page.point_of_sale.point_of_sale.get_past_order_list": "pos_outbox.overrides.past_orders.get_past_order_list"}`)
- Separate repos (branch `feat/till-receipt-search` each): `apps/pos_expenses/pos_expenses/api.py` (`get_pos_invoices_for_reprint`; reprint prints "REPRINT" and logs), `apps/awesome_dashboard/awesome_dashboard/api/refunds.py` (`get_pos_invoices_for_refund`)

**Interfaces:**
- `get_past_order_list(search_term: str, status: str, limit: int = 20) -> list` — calls the original, then if `search_term` matches `^T\d+-\d+$` (case-insensitive) or a prefix of one, adds invoices whose `till_receipt_no` equals / starts with it (deduped by name, same fields as the original).
- pos_expenses / awesome_dashboard: when `frappe.get_meta("POS Invoice").has_field("till_receipt_no")`, add `till_receipt_no` to the `or_filters` with `["like", f"{search_term}%"]` (prefix, not `%term%`); return `till_receipt_no` in fields; also return held POS Outbox Entries matching the till receipt number as rows with `status = "Held (owner must release)"` when `pos_outbox` is installed. pos_expenses reprint: print format gets a "REPRINT" banner (pass `reprint=1` into the print context) and each reprint inserts a `Comment` on the invoice ("Reprinted by {user}").

- [ ] **Step 1: Write failing tests:** `test_past_orders_finds_till_receipt_no` (exact and prefix `T1-0000`); `test_past_orders_plain_search_unchanged`; in pos_expenses `test_reprint_search_matches_till_receipt_no` and `test_reprint_logs_comment`; in awesome_dashboard `test_refund_search_matches_till_receipt_no` and `test_refund_search_shows_held_entry`. Each owner-app test self-skips when `pos_outbox` isn't installed.
- [ ] **Step 2:** Run each app's tests → FAIL.
- [ ] **Step 3:** Implement in all three repos.
- [ ] **Step 4:** Run: `bench --site posnet.localhost run-tests --app pos_outbox --module pos_outbox.tests.test_past_orders`, `--app pos_expenses`, `--app awesome_dashboard` → PASS.
- [ ] **Step 5:** Commit in each repo (`feat: find invoices by till receipt number`).

---

### Task 14: Release wrap-up

**Files:** Modify `apps/pos_outbox/README.md`, `apps/pos_outbox/AGENTS.md` (pointer to hivemind + docs/ index), `docs/design/2026-12-18-pos-outbox-dashboard-handover.md` (mark which endpoints are live), `docs/netlab/FINDINGS.md` (append "With pos_outbox 1a" results table from Task 12 Step 4)

- [ ] **Step 1:** README: what the app does, settings, how to turn it on (`outbox_mode = Safe` after `allow_negative_stock`), kill switch, Firefox lockdown pointer (spec §9), how to run tests (`npx vitest run`, `bench run-tests --app pos_outbox`, netlab acceptance).
- [ ] **Step 2:** Full verification: `npx vitest run`; `bench --site posnet.localhost run-tests --app pos_outbox`; netlab acceptance in Chrome and Firefox → all PASS; paste the tally into `docs/netlab/FINDINGS.md`.
- [ ] **Step 3:** Review gate (hivemind ADR 0054): run OpenCodeReview on the branch (`/ocr-review` skill) and adjudicate every finding; record outcomes in the PR description.
- [ ] **Step 4:** Commit `docs: release 1a readme, handover status and acceptance results`. Report to the owner with the branch names in all four repos; merging waits for the owner.
