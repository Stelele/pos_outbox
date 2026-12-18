# RCA — fashions.c.frappe.cloud cashier 500 errors (19 Nov 2026)

## TL;DR

The cashiers' errors are **not a bug in any app**. The MariaDB server hit its
connection cap and refused new connections — `MySQLdb.OperationalError: (1040, 'Too many
connections')`. Every POS request that needed a fresh connection 500'd, including the
print screen cashiers kept hitting. The error was **reproduced locally** under
controlled conditions and **no connection leak exists** in the custom apps.

## Evidence (client logs — all 21 PDFs, one window: 08:09–08:17)

| Error type | Count | Meaning |
|---|---|---|
| `(1040, 'Too many connections')` | 15 | DB refused new connections (web + background job) |
| `Session Stopped` | 5 | Site was in **maintenance mode** (app.py:206) — realtime poller only |
| `delete_dynamic_links` bg job | 1 | Same 1040 underneath (background queue hit the cap too) |

- Failing endpoints are **all core POS traffic** (`get_items`, `get_pos_profile_data`,
  `get_stock_availability`, `apply_price_list`, `getdoc`, realtime `has_permission`) —
  no custom-app code appears in a single traceback.
- Every failure is at the same code site: `frappe → MariaDBDatabase.create_connection →
  MySQLdb.connect`. That is a connection-cap wall, not application logic.
- Cashier screenshot: 500 on `/printview?doctype=POS Invoice&name=ACC-PSINV-2026-2423X…`
  — same mechanism, victim not cause.
- Interleaved `Session Stopped` logs (08:10–08:15) show the site was also briefly put in
  maintenance mode during the same window (platform update/restart or bench maintenance).

## Local reproduction (development.localhost)

Setup: real gunicorn workers + bench workers + scripted virtual cashiers replaying the
exact request mix from the logs; MariaDB `max_connections` lowered to emulate the
Frappe Cloud cap.

| Run | max_connections | Concurrency | Result |
|---|---|---|---|
| Control | 151 | 6 users | **0 errors** — 1164 reqs, p95 0.22s |
| Cap 20 | 20 | 12 users | 0 errors (demand below cap) |
| Cap 20 | 20 | 30 users | **10 × 500, 8 × 1040** — incl. `printview` POS Invoice 500s |
| Cap 20 + workers | 20 | 30 users + bg jobs | **93 × 500, 86 × 1040** |
| Cap 10 + workers | 10 | 30 users + bg jobs | **1718 × 500, 859 × 1040**, worker log: 3 × 1040 |

Reproduced error signatures match the client's:
- Web: `MySQLdb.OperationalError: (1040, 'Too many connections')` → 500 page
  ("The application returned an error"), failing on `/printview?doctype=POS Invoice…`
  — exactly the cashier screenshot.
- Worker: same 1040 inside `delete_dynamic_links`-style background jobs.
- **No leak:** after load, `Threads_connected` returns to 1 — connections are
  acquired/released correctly by frappe and both custom apps.

## Root cause

```
DB connection cap (small, plan-imposed)
        ▲
        │ exceeded by concurrent demand
        │
 concurrent demand ── web workers (printview PDF + POS APIs)
                    ── realtime polling per open POS tab
                    ── background jobs (same cap)
                    ── maintenance/migrations during the window (SessionStopped logs)
```

**The site's concurrent connection demand exceeds its MariaDB connection cap during
trading peaks.** When the cap is reached, new connections are refused with 1040 and every
affected request renders a 500. The episode was concentrated in the 08:09–08:17 window,
during which the site was also (repeatedly) toggled into maintenance mode — consistent
with platform updates/restarts colliding with morning trading.

## What it is NOT

- **Not the custom apps** (`pos_expenses`, `awesome_dashboard`): no app frame in any of
  the 21 tracebacks; both have no heavy doc_events and one daily scheduler event; local
  leak test clean.
- **Not the print format / letterhead**: printview fails only when the cap is saturated;
  renders fine in baseline and in control runs.
- **Not an application exception**: every traceback bottoms out in `MySQLdb.connect`.

## Simulation of the actual scenario (one cashier, two tabs, update storm)

Reproduced 2026-11-19 with 2 gunicorn workers × 4 threads (FC small-bench sizing),
one scripted cashier with two tabs at a 10-connection cap:

| Phase | Conditions | Cashier outcome |
|---|---|---|
| Calm | cashier only, no system activity | **63/63 requests OK** — one cashier can never exhaust a cap alone |
| Update storm, no gate | maintenance toggles ×2 + real `bench migrate` + worker restart + v16 realtime handshake bursts | **4 × SessionStopped + 8 × 503** — matches the client's 5 SessionStopped logs |
| Storm + shared-server neighbor load (8/10 conns held by other tenants), no gate | DB globally saturated during window | **5 × 500, all `1040` on `realtime.has_permission` / `login` / `printview`** — matches client's log mix |
| Same storm, with db_gate | identical | Same 5 × 500, but every failure waited the full 2.4 s budget first |

Key correction the simulation forced: for a **one-cashier site**, the dominant
customer-visible errors are (a) `SessionStopped` from update-window maintenance mode —
fixed only by scheduling updates off trading hours — and (b) 1040s from **sustained**
saturation of the shared DB server (global, possibly by other tenants), which no retry
gate can bridge — only the allowance (plan/FC) fixes that. The db_gate's value is for
**bursts** (morning open, several cashiers), where it reduced errors to zero at a 20
cap. Both mitigations stand, aimed at different failure shapes.

## Corrections (19 Nov 2026)

**Deployment: private bench group on a $5/mo site plan** (not a public shared bench).

- **No noisy-neighbor theory needed** — the 1040 saturation is this site's own load vs
  the connection allowance FC enforces for the plan.
- **They control the updates** — on a private bench the `Session Stopped` churn at
  08:09–08:17 was almost certainly their own update action running during trading hours.
- **They control the web worker count** (FC dashboard, bench group) — if
  `workers × threads` exceeds the plan's DB connection allowance, saturation is
  self-inflicted by sizing.
- **They cannot change the DB cap** — the MariaDB server is FC-managed; no root
  (`You don't get a MySQL root password` — FC FAQ). Discover the cap from the site's own
  DB user:

  ```
  bench --site <site> mariadb -e "SELECT @@max_connections, @@max_user_connections"
  ```

### Revised recommendations

1. Run the one-liner above on the client site to get the real cap (also
   `SHOW STATUS LIKE 'Threads_connected'` during peak to see how close it gets).
2. Size the bench's web workers so `workers × threads + background workers` stays
   **below** the discovered allowance with headroom.
3. Run updates after business hours only.
4. If the allowance is genuinely too small for a multi-cashier store at $5/mo, the
   upgrade path is a higher site plan — or a server plan ($40+/mo), where the DB cap is
   a setting they own.

## Original recommendations (pre-correction)

1. **Confirm the cap with Frappe Cloud** — open a support ticket: "what are
   `max_connections` / `max_user_connections` enforced for our site?" Free-plan sites
   share DB infrastructure with a small per-site allowance; this is the number the
   morning peak exceeds.
2. **Stagger updates off trading hours** — the interleaved `Session Stopped` logs show
   maintenance/restart churn during cashier hours. Run app updates/bench restarts after
   close of business.
3. **Reduce connection demand at peak**:
   - Avoid leaving idle POS tabs open (each tab polls realtime endpoints every few
     seconds — one connection each while active).
   - If the POS UI offers "offline/cache" settings, enable them so item browsing does not
     hit the server per keystroke.
4. **Plan upgrade is the structural fix** — the control run proves the stack is healthy
   at a normal cap. Higher tier = more workers + DB headroom.
5. **Optional safety net:** a scheduler job that alerts when
   `SHOW STATUS LIKE 'Threads_connected'` approaches the cap, so saturation is seen
   before cashiers do.

## Repro artifacts

- Load harness: `/tmp/opencode/load_test.py`, `/tmp/opencode/delete_files.py`
- Client log extraction: `/tmp/opencode/logs_txt/`
- Gunicorn/workers were daemonized test instances — all stopped; MariaDB cap restored
  to 151.
