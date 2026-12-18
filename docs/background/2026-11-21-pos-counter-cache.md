# POS Counter Cache Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A standalone Frappe app (`pos_counter_cache`) that makes the native v16 POS page's reads instant from a browser cache with ~10s background refresh, keeps write-feeding reads and all writes live, and reduces peak read connection demand — transparent to both the POS UI and the server.

**Architecture:** Browser-only shim installed at `app_include_js` time, gated on the `point-of-sale` route with an explicit lifecycle flag (never `window.cur_pos`). A three-class allow-list (A: display reads → IndexedDB cache; B: write-feeders/proof-of-writes → always live, with a folded single-RTT endpoint for the add-to-cart pair; C: writes → always live, never retried). Refresher with connection-aware backoff. Health chip, per-device kill switch, self-disable, version stamping. Chained onto whatever already patched the POS page (here: `pos_expenses`).

**Tech Stack:** Frappe app (hooks `app_include_js` + `page_js`), plain-script browser JS (no ESM — runs via `new Function`), IndexedDB, one whitelisted Python API module, one settings DocType. Python tests via `bench run-tests`; JS logic via node unit tests; integration via Chrome DevTools MCP against `development.localhost`.

**Spec:** `/home/gift/Documents/code-projects/frappe/v16/pos-counter-cache-design.md` (rev 2 — the plan argues from it; executors read both). Background: `pos-offline-middleware-research.md`; measurements: `/tmp/opencode/pos_latency_report.md`.

## Global Constraints

- Zero modifications to `frappe`, `erpnext`, or any other app's files. The app's hooks are its only server footprint: `app_include_js`, `page_js`, and one whitelisted API module. No `doc_events`, no custom fields on erpnext doctypes, no scheduler, no `extend_bootinfo`, no fixtures.
- Classification is by explicit allow-list data only; unknown method ⇒ passthrough, never guessed cacheable. Deny never-cache names: `create_opening_voucher`, `frappe.client.set_value|insert|save|submit`, `frappe.model.delete_doc`, `run_doc_method`, and the write list in the spec.
- Cache hits must reproduce the full jqXHR/Deferred contract: `.then`, `.fail`, legacy positional `callback`, `error`, `always`, `freeze`, `abort`. A bare `Promise.resolve()` is forbidden (breaks `frappe.db.get_doc`'s `.fail`).
- Every cache entry stores: value, `fetched_at`, app version, POS asset hash, request fingerprint. Non-2xx or wrong-shaped responses are never cached. Version/asset-hash mismatch ⇒ invalidate, never serve.
- Cache keys include `frappe.session.user`; user-switch/logout clears the cache. The gate is `frappe.get_route_str() === "point-of-sale"` AND a lifecycle flag; off-route the shim fully unwraps.
- The shim never retries a write and never auto-retries a refresh more than the backoff cap (3 consecutive failures ⇒ refresher stopped + degraded banner).
- All code is plain script (no ESM `import`); avoid `{%` sequences (Jinja `render_include` hazard); include a boot `console.info` marker.
- Commit on feature branch `feature/counter-cache` (default branch is protected). Conventional prefixes, one logical change per commit.

## Review Focus

1. **Off-route leakage** — a user opening a Sales Invoice from the desk after leaving POS must never hit the cache. *Pinned by Task 4 verification (unwrap check) and Task 10 (idle-wrapper detector).*
2. **Write disguised as read** — any `frappe.client.*` mutation or `run_doc_method` reaching the cache must be impossible. *Pinned by Task 2 unit tests (classification) and Task 7 verification (submit flow).*
3. **Poisoned cache** — an HTML error page or 5xx body backfilling the cache. *Pinned by Task 5 verification (bad-shape response rejected).*
4. **Shared-till identity bleed** — cashier B served cashier A's session state. *Pinned by Task 3 unit tests (key identity) and Task 7 verification (logout/user-switch clears).*
5. **Post-update stale payload** — old-frontend cache served to a new frontend after a bench update. *Pinned by Task 10 (version/asset-hash mismatch invalidation).*

---

### Task 1: Scaffold the app, hooks, and settings

**Files:**
- Create: `apps/pos_counter_cache/` via `bench new-app` (app_name `pos_counter_cache`, title `POS Counter Cache`)
- Create: `apps/pos_counter_cache/pos_counter_cache/hooks.py` (replace boilerplate)
- Create: `apps/pos_counter_cache/pos_counter_cache/pos_counter_cache/doctype/pos_cache_settings/` (Single DocType)
- Test: `apps/pos_counter_cache/pos_counter_cache/tests/test_settings.py`

**Interfaces:**
- Produces: app installed on `development.localhost`; `POS Cache Settings` (Single) with fields `enable_cache` (Check, default 1), `refresh_interval_seconds` (Int, default 10), `max_staleness_stock_seconds` (Int, default 60), `self_disable_failures` (Int, default 3); hooks contain `app_include_js = "public/js/pc_shim_install.js"` and `page_js = {"point-of-sale": "public/js/pc_pos_wire.js"}` (files may be empty placeholders until later tasks).

- [ ] **Step 1: Scaffold** `bench new-app pos_counter_cache` (no frappe-ui), install: `bench --site development.localhost install-app pos_counter_cache`
- [ ] **Step 2: Write the failing test** — assert the Single exists and defaults match the spec values above (`frappe.get_doc("POS Cache Settings").refresh_interval_seconds == 10`, etc.)
- [ ] **Step 3: Run** `bench --site development.localhost run-tests --app pos_counter_cache` — Expected: FAIL (doctype missing)
- [ ] **Step 4: Create the DocType + hooks; `bench --site development.localhost migrate`**
- [ ] **Step 5: Run tests — Expected: PASS. Commit** `feat: scaffold pos_counter_cache app with settings and hooks`

### Task 2: Classification module (pure JS, node-tested)

**Files:**
- Create: `apps/pos_counter_cache/pos_counter_cache/public/js/pc_classes.js`
- Test: `apps/pos_counter_cache/tests/js/run_tests.mjs` (tiny node runner: reads the file, wraps in a function with injected globals, asserts)

**Interfaces:**
- Produces: `window.PCClasses = { classify(method) -> "A"|"B"|"C"|"unknown" }` and the exported data `CLASS_A_METHODS`, `CLASS_B_METHODS`, `CLASS_C_METHODS` — seeded from the recon table in the research doc (`pos-offline-middleware-research.md` §2 table). A contains: `get_items`, `search_for_serial_or_batch_or_barcode_number`, `item_group_query`, `get_parent_item_group`, `get_past_order_list`* (see note), `get_customer_recent_transactions`, `scan_barcode`. B contains: `get_item_details`, `get_stock_availability`, `get_pos_profile_data`, `check_opening_entry`, `getdoc`/`frappe.client.get` for POS Invoice + past-order docs, `make_sales_return` target fetch path, `set_missing_values`, `reset_mode_of_payments`. C contains: `create_opening_voucher`, `create`/`submit` (POS Invoice saves), `set_customer_info`, `make_sales_return`, `make_merge_log`, `update_payments`, `create_payment_request`, `frappe.client.set_value|insert|save|submit`, `frappe.model.delete_doc`, `frappe.core.doctype.communication.email.make`, `run_doc_method`.
  *`get_past_order_list` is classified A only when not opened from an ambiguous-submit context; the context override lives in Task 7's call-site rule, not in the class data.
- Consumes: nothing (pure data + function).

- [ ] **Step 1: Write node tests**: classify every method from the recon table; `unknown` for invented names; every C-list write (including `create_opening_voucher`, `frappe.client.set_value`) is never A or B; `run_doc_method` → C
- [ ] **Step 2: Run `node tests/js/run_tests.mjs` — Expected: FAIL**
- [ ] **Step 3: Implement the data + `classify()` (exact-match on dotted path; prefix rule ONLY for the `frappe.client.` mutation family)**
- [ ] **Step 4: Run tests — PASS. Commit** `feat: three-class method classification`

### Task 3: Cache store and identity-scoped keys

**Files:**
- Create: `apps/pos_counter_cache/pos_counter_cache/public/js/pc_store.js`
- Test: `apps/pos_counter_cache/tests/js/run_tests.mjs` (extend) + browser verification in Task 5

**Interfaces:**
- Consumes: `PCClasses`.
- Produces: `window.PCStore = { get(key), put(key, value, {ttlClass}), invalidate(key), clearForUser(user), age(key) -> seconds|null, all(metaFilter) }`. Key format: `<user>|<class>|<method>|<argsHash>`. Entry: `{value, fetched_at, app_version, asset_hash, fingerprint}`. RAM bounded: in-memory map only for keys touched this session; reads/writes hit IndexedDB (`pos_counter_cache` db, stores `entries`, `meta`); never hold the catalog in memory.

- [ ] **Step 1: Write node tests** for key composition (user in key, argsHash stable across key order), `age()` math, `clearForUser` removing only that user's keys, staleness threshold comparison (`ttlClass` → seconds from `POS Cache Settings` values: stock 60 s, catalog `refresh_interval_seconds × 6`, profile n/a since B)
- [ ] **Step 2: Run node tests — FAIL**
- [ ] **Step 3: Implement `pc_store.js`** (plain script; IndexedDB promisified)
- [ ] **Step 4: Run node tests — PASS. Commit** `feat: identity-scoped IndexedDB cache store`

### Task 4: Transport gate and Deferred-compatible wrapper

**Files:**
- Create: `apps/pos_counter_cache/pos_counter_cache/public/js/pc_shim_install.js` (app_include_js)
- Create: `apps/pos_counter_cache/pos_counter_cache/public/js/pc_gate.js`
- Test: `apps/pos_counter_cache/tests/js/run_tests.mjs` (gate logic) + Chrome verification below

**Interfaces:**
- Consumes: `PCClasses`, `PCStore`.
- Produces: `window.PCGate = { active(), arm(), disarm() }` — active iff `frappe.get_route_str() === "point-of-sale"` AND armed; `arm/disarm` wrap/unwrap `frappe.request.call` (the single funnel behind `frappe.call`) preserving the original reference; unwrap must leave zero trace. Wrapper: `PCShim.intercept(opts) -> jqXHR-compatible object`; the interceptor itself delegates to Task 5/7 handlers (stubbed passthrough here).
- Chrome verification contract (also the acceptance test for this task): with the shim installed, `frappe.db.get_doc("POS Settings")` on the POS page resolves via `.then`; a simulated rejection reaches `.fail`; off the POS route, `frappe.call` is the untouched original (compare `frappe.call === origRef`).

- [ ] **Step 1: Write node tests for gate logic** (route match + flag; off-route ⇒ inactive; arm/disarm idempotent)
- [ ] **Step 2: Run — FAIL. Step 3: Implement `pc_gate.js` + `pc_shim_install.js`** (install = defer until `frappe.boot` present, then arm on route, disarm on route change; `console.info("[pos_counter_cache] armed")` boot marker)
- [ ] **Step 4: Run node tests — PASS**
- [ ] **Step 5: Chrome MCP verification**: load `/app/point-of-sale` on `development.localhost`, confirm marker in console, confirm `.then/.fail` paths on the POS page, navigate to another desk page and confirm `frappe.call` unwrapped. Commit `feat: route-gated transport wrap with deferred contract`

### Task 5: A-class serve/backfill with stamping and shape validation

**Files:**
- Create: `apps/pos_counter_cache/pos_counter_cache/public/js/pc_a_cache.js`
- Test: `apps/pos_counter_cache/tests/js/run_tests.mjs` (staleness + shape rules) + Chrome verification

**Interfaces:**
- Consumes: `PCGate`, `PCStore`, `PCClasses`.
- Produces: `window.PCACache = { serve(opts) -> {hit: bool, jqxhr} , backfill(opts, response) }`. Rules: serve only entries whose version+asset-hash match current (`frappe.boot.assets_jsony`/`window._version_number`-derived hash — decide at implementation, record the choice in a comment); validate response shape against a per-method minimal schema (e.g. `get_items` ⇒ `{message: {items: [...], ...}}` non-empty array field) before serving OR caching; non-2xx/wrong shape ⇒ passthrough, never cached; hit ⇒ serve instantly + fire async revalidate (stale-while-revalidate); miss ⇒ passthrough + backfill on success.

- [ ] **Step 1: Write node tests**: shape validation accepts/rejects; version-mismatch invalidates; age-stale entry serves + revalidates; non-2xx never cached
- [ ] **Step 2: Run — FAIL. Step 3: Implement. Step 4: Run — PASS**
- [ ] **Step 5: Chrome verification**: open POS, browse two catalog pages, throttle to 300 ms RTT (CDP `Network.emulateNetworkConditions`), reload, confirm taps served from cache (network tab shows no `get_items` on tap) and revalidates in background. Commit `feat: a-class stale-while-revalidate cache`

### Task 6: Folded endpoint (Python)

**Files:**
- Create: `apps/pos_counter_cache/pos_counter_cache/api.py`
- Test: `apps/pos_counter_cache/pos_counter_cache/tests/test_folded_item_read.py`

**Interfaces:**
- Consumes: originals — `erpnext.stock.get_item_details.get_item_details(args)` and `erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability(item_code, warehouse)`.
- Produces: `@frappe.whitelist() def folded_item_read(args: dict, item_code: str, warehouse: str) -> dict` returning `{"item_details": <original get_item_details message>, "stock_availability": [qty, is_stock_item, negative_allowed]}`. Implement by calling the two original functions in-process (import, not HTTP). Both calls run inside the request's own user/permission context — no permission bypass.

- [ ] **Step 1: Write the failing test**: endpoint result's `item_details.price_list_rate` equals a direct `get_item_details` call, and `stock_availability[0]` equals a direct `get_stock_availability` call, for a known item on `development.localhost`
- [ ] **Step 2: Run `bench --site development.localhost run-tests --app pos_counter_cache` — FAIL**
- [ ] **Step 3: Implement `folded_item_read`. Step 4: Run — PASS. Commit** `feat: folded item read endpoint`

### Task 7: B-class enforcement and the fold rewrite

**Files:**
- Create: `apps/pos_counter_cache/pos_counter_cache/public/js/pc_b_live.js`
- Test: Chrome verification (this is integration-heavy; the node-testable parts are the pending-map logic)

**Interfaces:**
- Consumes: `PCGate`, `PCClasses`, `PCACache`, endpoint `folded_item_read`.
- Produces: `window.PCLive = { intercept(opts) }` — B/C always pass through live; C additionally records nothing (no retries, no mutation); the fold: when `get_item_details` arrives, rewrite to `pos_counter_cache.api.folded_item_read` with `warehouse` from the session's last profile payload; a concurrent/nearby `get_stock_availability` for the same item is satisfied from the folded response (pending-map keyed by `item_code`); unmatched stock calls pass through live. `get_past_order_list`: after any submit outcome that is success-or-ambiguous, force network-only until a successful revalidation (module-level flag).
- Verification contract: at 300 ms RTT an add-to-cart shows exactly 1 network request (`folded_item_read`); tapping Complete fires the original create→submit untouched; a cached `get_past_order_list` is never served after an ambiguous submit.

- [ ] **Step 1: Write node tests for the pending-map** (same item folds; different item doesn't; unmatched stock passthrough)
- [ ] **Step 2: Run — FAIL. Step 3: Implement. Step 4: Run — PASS**
- [ ] **Step 5: Chrome verification** per the contract above (network tab + console). Commit `feat: b-class live enforcement with folded item read`

### Task 8: Refresher with connection-aware backoff

**Files:**
- Create: `apps/pos_counter_cache/pos_counter_cache/public/js/pc_refresher.js`
- Test: `apps/pos_counter_cache/tests/js/run_tests.mjs` (scheduling math) + Chrome verification

**Interfaces:**
- Consumes: `PCStore`, `PCACache`, settings values bootstrapped from `POS Cache Settings` (read once via a live call at arm time, kept in `window.PCSettings`).
- Produces: `window.PCRefresher = { start(), stop(), state() }`. Cycle: catalog active page ±1 (re-derive page from the UI's last `get_items` request), interval from settings, stagger jitter ±2 s, one batched cart-stock request (single call — if the stock of carted items needs refresh, use one `get_stock_availability`-per-item loop *collapsed into one folded batch call only if Task 6's endpoint is extended; otherwise per-item calls are forbidden — refresh cart stock only via `get_items`' own stock payload for the active page). Pause on `document.hidden`, on no user input for 5 min, and while a C-class call is in flight. Backoff: on 5xx/1040-shaped failure double the interval; after `self_disable_failures` consecutive failures stop entirely, notify health module.
- Budget assertion (verified in Task 11): steady-state ≤ 0.3 concurrent connections per till.

- [ ] **Step 1: Write node tests**: backoff doubling; stop-after-N; pause conditions (hidden/idle/write-in-flight)
- [ ] **Step 2: Run — FAIL. Step 3: Implement. Step 4: Run — PASS**
- [ ] **Step 5: Chrome verification**: page open 60 s ⇒ refreshes every ~10 s; simulate 5xx (CDP request interception) ⇒ backoff then stop + banner. Commit `feat: connection-aware background refresher`

### Task 9: Health chip, kill switch, self-disable

**Files:**
- Create: `apps/pos_counter_cache/pos_counter_cache/public/js/pc_health.js`
- Test: `apps/pos_counter_cache/tests/js/run_tests.mjs` + Chrome verification

**Interfaces:**
- Consumes: `PCGate` (kill switch ⇒ disarm + unwrap), `PCRefresher.state()`, `PCStore.age()`.
- Produces: `window.PCHealth = { tick(), onRefresherStopped(), isKilled() }` — DOM chip appended to the POS wrapper: `last good read/write`, per-class cache age; degraded banner when any A-class entry exceeds its max-age or refresher stopped; **coherence overlay per spec rev 2**: cart-level "prices updated HH:MM" line and coarse stock wording ("in stock" / "1 left") with age stamp in place of any precise authoritative last-unit count; kill switch: `localStorage["pc_kill"]=1` or URL `?pc_kill=1` ⇒ disarm at install time, survives reload, offline-capable; self-disable (from Task 8 stop OR any payload-shape validation failure during serve) ⇒ full passthrough + visible banner, tunables from `POS Cache Settings`.

- [ ] **Step 1: node tests** for kill-switch precedence and degraded thresholds
- [ ] **Step 2: Run — FAIL. Step 3: Implement. Step 4: Run — PASS**
- [ ] **Step 5: Chrome verification**: set `pc_kill` ⇒ reload ⇒ zero wrapping (network tab shows raw calls); force shape failure ⇒ banner + passthrough. Commit `feat: health chip, offline kill switch, self-disable`

### Task 10: Chaining, island-page detector, version self-check

**Files:**
- Modify: `pc_shim_install.js`, create `apps/pos_counter_cache/pos_counter_cache/public/js/pc_chain.js`
- Test: Chrome verification against the real `pos_expenses` patch on this bench

**Interfaces:**
- Consumes: existing `frappe.pages["point-of-sale"].on_page_load` (whatever it currently is).
- Produces: `window.PCChain = { wrap(onPageLoad) }` implementing the spec rule: capture current handler → install → **call captured handler first** → install transport wrappers after it returns → re-install them after any outer restore; never touch `frappe.require`. Island-page detector: after `on_page_load`, if the POS bundle did not instantiate (`window.cur_pos` absent after 3 s), unwrap everything and log. Version self-check: shim constant `PC_VERSION` vs a version exposed by the app's boot marker; on mismatch `delete localStorage["_page:point-of-sale"]` + single hard reload (guard flag so it happens once).

- [ ] **Step 1: Chrome verification**: with `pos_expenses` enabled, both patches coexist — expenses dialog still opens, shim armed; with `pos_expenses` removed from the site (temporarily, restore after), shim chains nothing and arms directly.
- [ ] **Step 2: Implement chain + detectors. Step 3: Verify both configurations + mismatch-reload behavior (bump `PC_VERSION` constant ⇒ localStorage page cache cleared, one reload). Commit** `feat: generic chaining, island detector, version self-check`

### Task 11: End-to-end latency and load verification

**Files:**
- Create: `/tmp/opencode/pc_verify.py` (extends the existing RCA harness `/tmp/opencode/pos_latency_measure.py` patterns; NOT part of the app)
- Test: measurements only

**Interfaces:**
- Consumes: harness auth approach + request mix from `/tmp/opencode/pos_latency_measure.py`.

- [ ] **Step 1: Baseline (shim killed via `pc_kill`)** at simulated RTT 300 ms: boot, tap, scan, browse page, past-orders — same table as `/tmp/opencode/pos_latency_report.md`
- [ ] **Step 2: Enabled**: same actions at 300 ms. Expected: browse/tap-from-cached-page ≈ <50 ms perceived; add-to-cart (folded, live) ≈ 1 RTT ≈ ~340 ms; confirm unchanged (~1.1 s); past-orders live ≈ unchanged
- [ ] **Step 3: Load**: 3 concurrent tills replaying realistic mixes with cache on — assert zero errors and refresher budget ≤ 0.3 concurrent connections per till (compute from request log)
- [ ] **Step 4: Clean up any created docs (delete-files pattern), record the before/after table into the app's README. Commit** `docs: verification results`

### Task 12: Operational documentation

**Files:**
- Create: `apps/pos_counter_cache/README.md` (sections: what it does NOT do — spec's honest-intent list; store procedure for failed confirm/ambiguous timeout; refund/exchange note; uninstall procedure incl. `_page:point-of-sale` localStorage clear; per-till kill switch; pairing note with RCA structural fixes; tunables reference)

- [ ] **Step 1: Write README from the spec verbatim-policy sections. Step 2: Verify every documented procedure was actually exercised in Tasks 9–11 (link to the verification). Commit** `docs: operational procedures`
