# Handover — pos_outbox release 1a

Written 2026-12-19 by the agent that designed the app and wrote the plan; the owner's weekly usage was running out. You are picking up **execution of the release 1a plan, subagent-driven**. Read this file, then the plan, then the design. Nothing here overrides the owner: if they say otherwise, they win.

## 1. What this is, in one paragraph

The owner runs ERPNext v16 shops in Zimbabwe on unstable internet. Measured on a test bench, the stock Point of Sale page shows "success" for sales that were never saved, creates duplicate invoices, leaves orphan drafts, hangs, and loses the first scan after New Order. `pos_outbox` fixes this: every sale is written to a durable browser outbox (IndexedDB) with a client-made UUIDv7, sent to an idempotent server ingest that commits one sale at a time, and only shown as done once the server confirms. A session can't close while a till still holds unsent sales (two-phase closing gate). Anything odd becomes a POS Sync Warning that the owner is emailed about and can act on from their dashboard. Release 1a is **online only** (with protection against flaky links); selling with zero internet is release 1b.

## 2. Where things are

| What | Path |
|---|---|
| Bench root | `/home/gift/Documents/code-projects/frappe/v16` (not a git repo) |
| The app | `apps/pos_outbox` — git, branch **`feat/release-1a`** (default branch `version-16`, one commit "feat: Initialize App"; no remote yet) |
| **The plan (do this)** | `apps/pos_outbox/docs/plans/2026-12-19-pos-outbox-release-1a.md` |
| **The design (the why, cited as §)** | `apps/pos_outbox/docs/design/2026-12-18-pos-outbox-design.md` (rev 2, approved) |
| Dashboard contract | `apps/pos_outbox/docs/design/2026-12-18-pos-outbox-dashboard-handover.md` |
| Index of all history docs | `apps/pos_outbox/docs/README.md` |
| Netlab harness (browser tests on bad internet) | `pos-netlab/` at bench root (not git). Snapshot of findings in `docs/netlab/FINDINGS.md` |
| Owner's other apps you will touch | `apps/pos_auto_close` (Task 7), `apps/pos_expenses` and `apps/awesome_dashboard` (Task 13) — each its own git repo; feature branch each |
| Conventions board | `~/Documents/code-projects/hivemind` — read `core/INDEX.md` (skill: `hivemind`) |

## 3. Status

- **Task 1 — DONE and committed (2026-12-19).** Done so far:
  - `bench new-app pos_outbox` (MIT, publisher as in pos_expenses), on branch `feat/release-1a`
  - `required_apps = ["erpnext"]` in `hooks.py`
  - `.github/workflows/ci.yml`, copied from pos_expenses with the app name changed
  - all 18 context documents moved into `docs/` (design/, plans/, background/, research/, netlab/), with their internal paths updated
  - `docs/README.md` index written
  - installed on `posnet.localhost`; `list-apps` shows it

  Your first step is Task 2.
- **Tasks 2–14 — not started.** The owner chose **subagent-driven** execution: use the `superpowers:subagent-driven-development` skill. Give each implementer one task plus the plan's header (Global Constraints and Review Focus). Have a fresh reviewer check each task before the next starts, then review the whole branch at the end.

## 4. Environment facts the plan doesn't spell out

- **Dev site:** `posnet.localhost`, with frappe 16 and erpnext 16.60.0, plus pos_outbox now. Its POS Settings `invoice_type` is **Sales Invoice**. The live stores use **POS Invoice**, and the outbox needs POS Invoice (plan, Global Constraints). Switch the site to POS Invoice and set `allow_negative_stock = 1` before Task 12's browser tests. The unit tests set these themselves in the fixture bed.
- **Tests:** run `bench --site posnet.localhost set-config allow_tests true` once. Then run `bench --site posnet.localhost run-tests --app pos_outbox [--module …]`. The fixture bed to copy from is `apps/pos_expenses/pos_expenses/tests/pos_session_fixtures.py` (`POSSessionFixtureBed`).
- **Processes I left running** (started by me, still up): redis on :13000 and :11000, `bench serve` on :8000, socketio on :9000, and the fault proxy (`node pos-netlab/fault_proxy.mjs`, pid 2067227, :8100 with control on :8101). If they are gone, start the first three with `bench start`. Start the proxy from `pos-netlab/` with `node fault_proxy.mjs &`.
- **Netlab rules** (hard-won):
  - Only one runner at a time; `pos-netlab/runs/.lock` enforces this.
  - The proxy must add an `Origin` header on `/socket.io`, or realtime silently never connects. That fix is already in `fault_proxy.mjs`.
  - Till 1's POS Profile must keep **`auto_add_item_to_cart = 0`**. With 1, the harness double-adds items and you get false "wrong items" results.
  - The API token for scripts is in `pos-netlab/.api_token` (chmod 600). Never print it or commit it.
  - `lib.mjs` currently drives Chrome only. Task 12 adds Firefox (puppeteer `browser: "firefox"`), because the shops run Firefox.
- **MariaDB:** 11.8, TCP at 127.0.0.1. The owner has the root password; ask them, and don't store it. The same goes for sudo: ask, never store.
- **Python 3.14** (stdlib has `uuid.uuid7`). The browser uses npm `uuid` v11 (`v7`).

## 5. Rules from the owner (decided; don't reopen)

- **Git:** feature branches only; commit freely on them. **Never merge into `version-16` (or any default branch) and never create a remote or push, unless the owner asks.** Their workflow when they do ask: push, open a PR, address the OpenCodeReview (`ocr`) findings (skill `open-code-review`), and merge only when told.
- **Frappe and ERPNext are not touched.** Changes to the owner's apps go on their own branch in each app's own repo.
- **Settings:** `outbox_mode` lives on POS Settings (global): `Off` / `Safe` in 1a.
- **Offline limits:** time only (offline time limit hours); **no money limit**.
- **No manager in the loop:** the system senses and decides on its own. Owners get **emails plus the dashboard**.
- **Card and EcoCash can't work offline, and pesepay can't work offline at all.** Card and EcoCash are irrelevant in 1a; pesepay draft paths must not show false success.
- **Negative stock is allowed**, with a warning (`negative_stock`, information severity).
- **No blind cash count** and no other "change the core for no good reason".
- **Unsynced sales block closing**; the server detects a silent till by heartbeat.
- **Device slots** (offline seats per POS Profile) are approved but belong to **1b**. Don't build them now.
- The tills are **laptops running Firefox** (a UPS is irrelevant). Firefox lockdown via `policies.json` is in design §9, for 1b/ops.
- **No fiscalisation yet.**
- **Printing:** thermal printer, auto-print on success. The receipt prints only after the server confirms (1a).
- **Search:** offline/till receipt numbers (`T1-000123`) must be searchable wherever invoices are searched: POS Past Orders, pos_expenses reprint, dashboard refunds.
- **Everything is documented in the app's `docs/`** for future maintainers.

## 6. Things I'd watch while executing

1. **Task 4 owner attribution is the crux.** ERPNext's closing collects invoices by `owner == opening user` (`erpnext/accounts/doctype/pos_closing_entry/pos_closing_entry.py` ~line 494). If ingest leaves `owner` as Administrator or the API user, sales silently vanish from closings. The test `test_owner_is_entry_user` proves it; don't weaken it.
2. **Task 3/9: the payload hash must be byte-identical in Python and JS.** Compute the hex once in Python, then hard-code that same literal in both test files.
3. **Task 12 hooks:** pos_expenses subclasses/extends the POS controller (`page_js` in `apps/pos_expenses/pos_expenses/hooks.py` ~line 279). The prototype trap must chain, not replace. Run acceptance with pos_expenses installed on the site.
4. **Task 12 acceptance is the real proof.** Unit tests passing is not done. Report the netlab tallies in Chrome *and* Firefox, and say plainly if any scenario fails.
5. **Plan tasks that cross other repos (7, 13):** run that app's own tests too.
6. Each task in the plan has an Interfaces block. If an implementer must deviate from a signature, update the plan and tell later tasks; don't let names drift.

## 7. When release 1a is done

Follow Task 14:
- README, handover endpoint status, and the FINDINGS update
- the OpenCodeReview gate

Then report to the owner. Include the branch names in all four repos, the test and netlab results, and anything skipped or failing, stated plainly. Wait for their word before any push or merge. Release 1b (offline selling, till receipt printing offline, time limit, device slots, the Firefox lockdown pack) needs its own plan, written from design §6.
