# Handover — pos_outbox after release 1a

Refreshed 2026-12-25, after release 1a was merged. Read this file, then the release 1b plan, then the design. Nothing here overrides the owner: if they say otherwise, they win.

## 1. What this is, in one paragraph

The owner runs ERPNext v16 shops in Zimbabwe on unstable internet. Measured on a test bench, the stock Point of Sale page shows "success" for sales that were never saved, creates duplicate invoices, leaves orphan drafts, hangs, and loses the first scan after New Order. `pos_outbox` fixes this: every sale is written to a durable browser outbox (IndexedDB) with a client-made UUIDv7, sent to an idempotent server ingest that commits one sale at a time, and only shown as done once the server confirms (unless offline selling is explicitly enabled in 1b). A session can't close while a till still holds unsent sales (two-phase closing gate). Anything odd becomes a POS Sync Warning that the owner is emailed about and can act on from their dashboard. Release 1a is **online only** (with protection against flaky links); selling with zero internet is release 1b.

## 2. Where things are

| What | Path |
|---|---|
| Bench root | `/home/gift/Documents/code-projects/frappe/v16` (not a git repo) |
| The app | `apps/pos_outbox` — git, default branch `version-16`; remote `origin = git@github.com:Stelele/pos_outbox.git` |
| **The next plan (release 1b)** | `apps/pos_outbox/docs/plans/2026-12-22-pos-outbox-release-1b.md` (not executed yet) |
| Released 1a plan (history) | `apps/pos_outbox/docs/plans/2026-12-19-pos-outbox-release-1a.md` |
| **The design (the why, cited as §)** | `apps/pos_outbox/docs/design/2026-12-18-pos-outbox-design.md` (rev 2, approved) |
| Dashboard contract | `apps/pos_outbox/docs/design/2026-12-18-pos-outbox-dashboard-handover.md` |
| Index of all history docs | `apps/pos_outbox/docs/README.md` |
| Netlab harness (browser tests on bad internet) | `pos-netlab/` at bench root (not git). Snapshot of findings in `docs/netlab/FINDINGS.md` |
| Conventions board | `~/Documents/code-projects/hivemind` — read `core/INDEX.md` (skill: `hivemind`) |

## 3. Status

- **Release 1a — merged** to `version-16` via PR #1 (`d5a0cd4`): settings (`Off` / `Safe`), devices and numbering, UUIDv7 outbox, transport, cart guard, ingest and error classes, Void, owner attribution, Pesepay/draft paths, closing gate, warnings/alerts/actions, search, docs.
- **Visual guide — merged** via PR #2 (`cc676ef`, plus `7680c00` adding the `frappe` dependency to `pyproject.toml`): full setup walkthrough, screenshots and videos under `docs/guide/`, `docs/screenshots/`, `docs/media/`.
- **Portable UUID primary keys — merged** via PR #3 (`6f6c262`): UUID doctypes use regular `VARCHAR(140)` primary keys instead of MariaDB's native `uuid` type.
- **Branch cleanup — done**: merged local branches (`feat/release-1a`, `docs/visual-guide`, `fix/portable-uuid-pk`) and their remote-tracking refs are deleted. Only `version-16` remains on the remote.
- **Release 1b — planned, not implemented.** The implementation plan is `docs/plans/2026-12-22-pos-outbox-release-1b.md`. Start it on a new branch off `version-16` (for example `feat/release-1b`).

## 4. Environment facts

- **Dev site:** `posnet.localhost`, Frappe 16, ERPNext 16.60.0, Python 3.14, MariaDB 11.8 (TCP at 127.0.0.1). Check the site's POS Settings before browser runs: `invoice_type` must be **POS Invoice**, Stock Settings `allow_negative_stock = 1`, and for 1b `outbox_mode = "Safe + offline selling"`. Never store or print the MariaDB root password, sudo password, or site API token; ask the owner when needed.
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
  - Run with `BROWSER=chrome` and `BROWSER=firefox`; production tills run Firefox. `pos-netlab/firefox/linux-stable_162.0.1` exists.
  - The fault proxy must add an `Origin` header on `/socket.io`, or realtime silently never connects. That fix is already in `fault_proxy.mjs`.
  - Till 1's POS Profile must keep **`auto_add_item_to_cart = 0`**. With 1, the harness double-adds items and produces false "wrong items" results.
  - The API token for scripts is in `pos-netlab/.api_token` (chmod 600). Never print it or commit it.
  - Start the stack if it is not already running: `bench start` (web :8000, socketio :9000, redis :13000/:11000) and the fault proxy from `pos-netlab/` (`node fault_proxy.mjs`, :8100 with control :8101). Check first; earlier agent processes may be gone.
  - From 1a acceptance (`docs/netlab/FINDINGS.md`): `outbox_acceptance.mjs` passed 13/13 in Chrome and 13/13 in Firefox, with one earlier intermittent Firefox failure (`session-expired-with-pending-sale`) that did not reproduce. `day.mjs 30 7` was **not** completed (2 of 30 baskets, both OK). State that plainly if it comes up.
- **Workspace note:** `pos_outbox/public/node_modules` is a kept symlink; `.gitignore` now ignores `node_modules` (without a slash) so it stays untracked.

## 5. Rules from the owner (decided; don't reopen)

- **Git:** feature branches only; commit and push freely on feature branches. Default branches are protected: never push to or delete them, and never merge a PR without an explicit instruction. Open a PR, address every OpenCodeReview (`ocr`) finding (skill `open-code-review`), and wait for the owner before merging.
- **Frappe and ERPNext are not touched.** Changes to the owner's apps (`pos_expenses`, `awesome_dashboard`, `pos_auto_close`) go in their own repos on their own feature branches.
- **Settings:** `outbox_mode` lives on POS Settings: `Off` / `Safe` in 1a; `Safe + offline selling` in 1b. Any non-Off mode requires POS Invoice + `allow_negative_stock`.
- **Offline limits:** time only (`offline_time_limit_hours`, profile override); **no money limit**.
- **No manager in the loop:** the system senses and decides on its own. Owners get emails plus the dashboard; manually freeing a device slot is an optional manager action.
- **Card and EcoCash can't work offline; pesepay can't work offline at all.** Offline sales are cash only.
- **Negative stock is allowed**, with an information warning (`negative_stock`).
- **No blind cash count** and no other "change the core for no good reason".
- **Unsynced sales block closing**; the server detects a silent till by heartbeat.
- **Device slots** (offline seats per POS Profile) are 1b, together with offline responder, till copy, offline completion + till receipt, time limit, session day boundary, `persist()` gating, export/import, and the Firefox lockdown pack.
- **Later phase (not 1b):** offline boot / service worker, escrowed per-till stock allowances, per-operation risk tiers.
- **Firefox lockdown** uses `policies.json`; tills run on a non-admin OS account. Exact policy pack and the persistent-storage permission check are 1b tasks.
- **No fiscalisation yet.**
- **Printing:** thermal printer, auto-print. In 1a a sale prints only after server confirmation; in 1b an offline sale prints its own till receipt only after the strict IndexedDB commit, then returns to New Order.
- **Search:** offline/till receipt numbers (`T1-000123`) must be searchable wherever invoices are searched: POS Past Orders, `pos_expenses` reprint, dashboard refunds.
- **Everything is documented in the app's `docs/`** for future maintainers.

## 6. Things to watch while executing 1b

1. **Rule C is offline-only.** Stock shortfall accepted and flagged; price differences kept as charged and flagged; POS Profile limits still enforced; cash rounding tolerated and written off, beyond tolerance held. Online disagreements stay interactive rejections. Do not weaken the online path to make offline pass.
2. **Time limit is sound.** Counts from the last heartbeat **ack** (server timestamp). Elapsed = max(monotonic elapsed, forward wall clock), so sleep cannot stretch it. Persisted wall-clock deadline + highest time seen catches a backwards clock (`clock_tamper`, offline selling stops until a server ack re-anchors). Server validation uses `max(delivered_limit_hours, current limit)`.
3. **Slot takeover must not steal a live till's slot.** Takeover only from a holder whose last heartbeat is recent (≤ 90 s) and clear (nothing waiting). Otherwise the new device is online-only and `device_extra` is emailed. `persisted = 0` can never hold a slot. A manager can free a slot.
4. **Offline sale is never lost or duplicated.** The till receipt prints only after the strict IndexedDB commit resolves; `commitSale` clears the cart mirror in the same transaction; pending entries sync unaided and replay by UUID; export/import is idempotent.
5. **Till copy staleness never touches the outbox.** Stamp mismatch (app build / POS asset hash / outbox asset hash) discards the till copy and disables offline selling only; unknown calls while offline fail with a clear message. Offline prices come from the till copy, no pricing rules; `ignore_pricing_rule = 1` on ingest.
6. **Day boundary stops offline selling.** Offline selling stops at the end of the opening's start day; an offline sale after midnight would be posted to the wrong day and is held at ingest. A cart in progress may finish only for the time limit, never for day end or clock tamper.
7. **Firefox lockdown keeps site data.** `SanitizeOnShutdown` must be locked to keep cookies/site data while private browsing, devtools, about pages, profile refresh and extension installs are blocked. Verify in the trial that `navigator.storage.persist()` returns true for the POS site under policy, and record the exact result.
8. **Acceptance is the real proof.** Run netlab in Chrome *and* Firefox (one at a time) and report tallies; say plainly if any scenario fails. Never commit `pos-netlab/.api_token` or site credentials.
9. Each task in the plan has an Interfaces block. If an implementer must deviate from a signature, update the plan and tell later tasks; don't let names drift.

## 7. Follow-ups and operations

- **GitHub Project / issue tracking:** `gh project list --owner Stelele` has no `pos_outbox` project; issues/board tracking is not set up for this repo. Decide whether to create a project or rely on PRs and `docs/`.
- **Firefox lockdown rollout:** build `ops/firefox-lockdown/policies.json` and the rollout doc in 1b; install under `distribution/policies.json` next to the Firefox binary (or `/etc/firefox/policies/policies.json`; Windows Group Policy note), use a non-admin OS account, optionally launch with `firefox --kiosk <POS URL>`. Trial must verify policies apply and site data survives restart.
- **Persistent storage under policy:** record whether `navigator.storage.persist()` returns true for the POS site with `policies.json` applied; if the browser prompts or denies, document the fallback and check the slot behaviour (`persisted = 0` → no offline slot).
- **Later-phase scope (keep out of 1b per design §6):** offline boot/service worker, escrowed per-till stock allowances, per-operation risk tiers.
- **1a netlab leftovers:** 30-basket day soak not completed (2/30 OK); one intermittent Firefox `session-expired-with-pending-sale` failure not reproduced. Re-check during 1b acceptance if time allows.
- **Docs refresh after 1b ships:** root `README.md` currently describes 1a and says offline selling is 1b; `docs/plans/2026-12-22-pos-outbox-release-1b.md` Task 11 updates it plus `docs/netlab/FINDINGS.md` and this handover.
