# Handover — pos_outbox after release 1b

Refreshed 2026-12-27, with release 1b complete on `feat/release-1b` (Tasks 1–11; accepted; not
merged). Read this file, then the release 1b plan, then the design. Nothing here overrides the
owner: if they say otherwise, they win.

## 1. What this is, in one paragraph

The owner runs ERPNext v16 shops in Zimbabwe on unstable internet. Measured on a test bench, the
stock Point of Sale page shows "success" for sales that were never saved, creates duplicate
invoices, leaves orphan drafts, hangs, and loses the first scan after New Order. `pos_outbox`
fixes this: every sale is written to a durable browser outbox (IndexedDB) with a client-made
UUIDv7, sent to an idempotent server ingest that commits one sale at a time, and only shown as done
once the server confirms. Release 1b adds **offline selling** for cash sales on tills that hold an
offline slot: a server-built till copy answers POS reads while offline, the sale commits locally,
prints a till receipt, and syncs once the link returns. Time limits, the session day boundary,
clock-tamper detection and device slots keep offline selling bounded. A session can't close while a
till still holds unsent sales (two-phase closing gate). Anything odd becomes a POS Sync Warning
that the owner is emailed about and can act on from their dashboard.

## 2. Where things are

| What | Path |
|---|---|
| Bench root | `/home/gift/Documents/code-projects/frappe/v16` (not a git repo) |
| The app | `apps/pos_outbox` — git, default branch `version-16`; remote `origin = git@github.com:Stelele/pos_outbox.git` |
| **Release 1b branch** | `feat/release-1b` (implementation + acceptance complete; open for owner review, not merged) |
| Release 1b plan | `apps/pos_outbox/docs/plans/2026-12-22-pos-outbox-release-1b.md` |
| Released 1a plan (history) | `apps/pos_outbox/docs/plans/2026-12-19-pos-outbox-release-1a.md` |
| **The design (the why, cited as §)** | `apps/pos_outbox/docs/design/2026-12-18-pos-outbox-design.md` (rev 2, approved) |
| Dashboard contract | `apps/pos_outbox/docs/design/2026-12-18-pos-outbox-dashboard-handover.md` |
| Firefox lockdown pack + guide | `apps/pos_outbox/ops/firefox-lockdown/policies.json`, `apps/pos_outbox/docs/ops/firefox-lockdown.md` |
| Index of all history docs | `apps/pos_outbox/docs/README.md` |
| Netlab harness (browser tests on bad internet) | `pos-netlab/` at bench root (not git). Snapshot of findings in `docs/netlab/FINDINGS.md` |
| Conventions board | `~/Documents/code-projects/hivemind` — read `core/INDEX.md` (skill: `hivemind`) |

## 3. Status

- **Release 1a — merged** to `version-16` via PR #1 (`d5a0cd4`): settings (`Off` / `Safe`),
  devices and numbering, UUIDv7 outbox, transport, cart guard, ingest and error classes, Void,
  owner attribution, Pesepay/draft paths, closing gate, warnings/alerts/actions, search, docs.
- **Visual guide — merged** via PR #2 (`cc676ef`, plus `7680c00` adding the `frappe` dependency to
  `pyproject.toml`): full setup walkthrough, screenshots and videos under `docs/guide/`,
  `docs/screenshots/`, `docs/media/`.
- **Portable UUID primary keys — merged** via PR #3 (`6f6c262`): UUID doctypes use regular
  `VARCHAR(140)` primary keys instead of MariaDB's native `uuid` type.
- **Release 1b plan — merged** to `version-16` as PR #4 (`707593b`).
- **Release 1b — complete on `feat/release-1b`** (Tasks 1–11; acceptance fixes in `0b4f025`,
  docs in the Task 11 docs commit). Includes settings option `Safe + offline selling`, device
  slots, offline clock and time limit/session day boundary, server-built till copy with asset
  stamp, offline responder, Rule C offline ingest + reprint sync, offline completion flow + till
  receipt/reprint, export/import, Firefox lockdown pack. **Acceptance:** offline acceptance
  12/12 OK in Chrome and 12/12 OK in Firefox (seed 12345); 1a `outbox_acceptance.mjs` 13/13 OK in
  Chrome, and 13/13 OK in Firefox on the clean rerun (first Firefox pass hit the known intermittent
  `session-expired-with-pending-sale` failure; isolated and full reruns passed); `scenarios.mjs
  '^(P|F|R)' 3` had only OK / NO_SALE outcomes (no false success, duplicate, orphan draft,
  untracked invoice or wrong items), and the full Firefox lockdown trial is recorded in
  `docs/netlab/FINDINGS.md`. Not merged to `version-16`; owner reviews and merges the PR.

## 4. Environment facts

- **Dev site:** `posnet.localhost`, Frappe 16, ERPNext 16.60.0, Python 3.14, MariaDB 11.8 (TCP at
  127.0.0.1). Check the site's POS Settings before browser runs: `invoice_type` must be **POS
  Invoice**, Stock Settings `allow_negative_stock = 1`, and for 1b `outbox_mode = "Safe + offline
  selling"`. Never store or print the MariaDB root password, sudo password, or site API token; ask
  the owner when needed.
- **Tests:** run `bench --site posnet.localhost set-config allow_tests true` once, then:
  ```bash
  bench --site posnet.localhost run-tests --app pos_outbox
  ```
  JavaScript unit tests from `apps/pos_outbox`:
  ```bash
  npx vitest run
  ```
  Rebuild the browser bundle after JS changes: `bench build --app pos_outbox`.
- **Netlab rules** (hard-won):
  - Only one browser runner at a time; `pos-netlab/runs/.lock` enforces this.
  - Run with `BROWSER=chrome` and `BROWSER=firefox`; production tills run Firefox.
    `pos-netlab/firefox/linux-stable_162.0.1` exists.
  - Offline acceptance needs an **open POS Opening Entry whose start day is today**; an opening
    left open across midnight means the session day boundary has passed and offline selling is
    correctly refused (`Shop day ended — connect the hotspot to continue.`). Refresh/close the
    opening before a new day's run.
  - The fault proxy must add an `Origin` header on `/socket.io`, or realtime silently never
    connects. That fix is already in `fault_proxy.mjs`.
  - Till 1's POS Profile must keep **`auto_add_item_to_cart = 0`**. With 1, the harness
    double-adds items and produces false "wrong items" results.
  - The API token for scripts is in `pos-netlab/.api_token` (chmod 600). Never print it or commit
    it.
  - Start the stack if it is not already running: `bench start` (web :8000, socketio :9000, redis
    :13000/:11000) and the fault proxy from `pos-netlab/` (`node fault_proxy.mjs`, :8100 with
    control :8101). Check first; earlier agent processes may be gone.
  - 1a acceptance (`docs/netlab/FINDINGS.md`): `outbox_acceptance.mjs` passed 13/13 in Chrome
    and 13/13 in Firefox, with one earlier intermittent Firefox failure
    (`session-expired-with-pending-sale`) that did not reproduce. `day.mjs 30 7` was **not**
    completed (2 of 30 baskets, both OK) and was not rerun for 1b; state that plainly.
  - 1b acceptance (`docs/netlab/FINDINGS.md`): offline acceptance 12/12 OK in Chrome and
    Firefox (seed 12345). Firefox headless needs `print.always_print_silent: true` in
    `pos-netlab/lib.mjs` or `window.print()` blocks forever. Run browser suites and
    `bench run-tests` **one at a time** (they share the site database; overlapping them can
    produce transient lock/login errors). The full Firefox lockdown trial (`DisableDeveloperTools`
    also disables Marionette) uses a temporary same-origin page + local beacon and recorded
    `navigator.storage.persist()` pending the permission prompt in headless fresh profile
    (`persisted=false` → `offline_slot=0`); see FINDINGS.
- **Workspace note:** `pos_outbox/public/node_modules` is a kept symlink; `.gitignore` now ignores
  `node_modules` (without a slash) so it stays untracked.

## 5. Rules from the owner (decided; don't reopen)

- **Git:** feature branches only; commit and push freely on feature branches. Default branches are
  protected: never push to or delete them, and never merge a PR without an explicit instruction.
  Open a PR, address every OpenCodeReview (`ocr`) finding (skill `open-code-review`), and wait for
  the owner before merging.
- **Frappe and ERPNext are not touched.** Changes to the owner's apps (`pos_expenses`,
  `awesome_dashboard`, `pos_auto_close`) go in their own repos on their own feature branches.
- **Settings:** `outbox_mode` lives on POS Settings: `Off` / `Safe` / `Safe + offline selling`.
  Any non-Off mode requires POS Invoice + `allow_negative_stock`.
- **Offline limits:** time only (`offline_time_limit_hours`, profile override); **no money limit**.
- **No manager in the loop:** the system senses and decides on its own. Owners get emails plus the
  dashboard; manually freeing a device slot is an optional manager action.
- **Card and EcoCash can't work offline; pesepay can't work offline at all.** Offline sales are
  cash only.
- **Negative stock is allowed**, with an information warning (`negative_stock`).
- **No blind cash count** and no other "change the core for no good reason".
- **Unsynced sales block closing**; the server detects a silent till by heartbeat.
- **Device slots** (offline seats per POS Profile, default 1), present in 1b.
- **Later phase (not 1b):** offline boot / service worker, escrowed per-till stock allowances,
  per-operation risk tiers.
- **Firefox lockdown** uses `policies.json`; tills run on a non-admin OS account. The policy pack
  and the persistent-storage permission check are in 1b.
- **No fiscalisation yet.**
- **Printing:** thermal printer, auto-print. Online sales print after server confirmation; offline
  sales print a till receipt only after the strict IndexedDB commit, then return to New Order.
- **Search:** offline/till receipt numbers (`T1-000123`) are searchable wherever invoices are
  searched: POS Past Orders, `pos_expenses` reprint, dashboard refunds.
- **Everything is documented in the app's `docs/`** for future maintainers.

## 6. Things to watch in 1b (implemented behaviour)

1. **Rule C is offline-only.** Stock shortfall accepted and flagged; price differences kept as
   charged and flagged; POS Profile limits still enforced; cash rounding tolerated and written off,
   beyond tolerance held. Online disagreements stay interactive rejections.
2. **Time limit is sound.** Counts from the last heartbeat **ack** (server timestamp). Elapsed =
   max(monotonic elapsed, forward wall clock), so sleep cannot stretch it. Persisted wall-clock
   deadline + highest time seen catches a backwards clock (`clock_tamper`, offline selling stops
   until a server ack re-anchors). Server validation uses `max(delivered_limit_hours, current
   limit)`.
3. **Slot takeover must not steal a live till's slot.** Takeover only from a holder whose last
   heartbeat is recent (≤ 90 s) and clear (nothing waiting). Otherwise the new device is online-only
   and `device_extra` is emailed. `persisted = 0` can never hold a slot. A manager can free a slot.
4. **Offline sale is never lost or duplicated.** The till receipt prints only after the strict
   IndexedDB commit resolves; `commitSale` clears the cart mirror in the same transaction; pending
   entries sync unaided and replay by UUID; export/import is idempotent.
5. **Till copy staleness never touches the outbox.** Stamp mismatch (app build / POS asset hash /
   outbox asset hash) discards the till copy and disables offline selling only; unknown calls while
   offline fail with a clear message. Offline prices come from the till copy, no pricing rules;
   `ignore_pricing_rule = 1` on ingest.
6. **Day boundary stops offline selling.** Offline selling stops at the end of the opening's start
   day; an offline sale after midnight would be posted to the wrong day and is held at ingest. A
   cart in progress may finish only for the time limit, never for day end or clock tamper.
7. **Firefox lockdown keeps site data.** `SanitizeOnShutdown` must be locked to keep cookies/site
   data while private browsing, devtools, about pages, profile refresh and extension installs are
   blocked. The trial checks site data survives restart and records the exact
   `navigator.storage.persist()` result.
8. **Acceptance is the real proof.** Run netlab in Chrome *and* Firefox (one at a time) and report
   tallies; say plainly if any scenario fails. Never commit `pos-netlab/.api_token` or site
   credentials.
9. Each task in the plan has an Interfaces block. If an implementer must deviate from a signature,
   update the plan and tell later tasks; don't let names drift.

## 7. Follow-ups and operations

- **GitHub Project / issue tracking:** `gh project list --owner Stelele` has no `pos_outbox`
  project; issues/board tracking is not set up for this repo. Decide whether to create a project or
  rely on PRs and `docs/`.
- **Firefox lockdown rollout:** use `ops/firefox-lockdown/policies.json` and
  `docs/ops/firefox-lockdown.md`; copy the policy next to the Firefox binary
  (`distribution/policies.json`), use a non-admin OS account, optionally launch with
  `firefox --kiosk <POS URL>`. The full-policy 1b trial verified all 10 policies active,
  `about:privatebrowsing` and `about:config` blocked, and site data/outbox metadata surviving
  restart.
- **Persistent storage under policy:** in the headless fresh-profile 1b trial
  `navigator.storage.persist()` waited on the permission prompt (did not resolve in 8 s),
  `navigator.storage.persisted()` stayed `false` and `offline_slot` stayed 0. On a normal
  interactive till accept the persistent-storage prompt (or grant it) and re-check
  `await navigator.storage.persisted()` is `true`; do not weaken the `persisted = 1` requirement.
  Record the exact result and fallback in `docs/netlab/FINDINGS.md` and `docs/ops/firefox-lockdown.md`.
- **Later-phase scope (keep out of 1b per design §6):** offline boot/service worker, escrowed
  per-till stock allowances, per-operation risk tiers.
- **1a netlab leftovers:** 30-basket day soak (`day.mjs 30 7`) not completed (2/30 OK in 1a) and
  not rerun for 1b; report it as incomplete. One intermittent Firefox
  `session-expired-with-pending-sale` failure occurred again on the first 1b Firefox pass
  (re-login POST returned 500; no invoice/entry lost); isolated and clean full reruns passed.
- **Docs refreshed for 1b:** root `README.md`, `docs/README.md`, `docs/netlab/FINDINGS.md` and this
  handover describe release 1b.
