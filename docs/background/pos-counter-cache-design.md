# POS Counter Cache — Design, rev 2 (2026-11-21)

Rev 2 supersedes rev 1 after three adversarial review rounds. Every blocking finding was
adopted; the central caching rule changed. Review transcripts are summarized in the
"Adversarial review record" section at the end.

## Intent (restated honestly)

```
   the real incident (RCA 19 Nov 2026): DB connection cap + maintenance churn
   ┌────────┐  every read = a DB connection at peak      ┌─────────────┐
   │ cashier│ ──▶ 1040 saturation → 500s, dead receipt   │   server    │
   │  till  │ ◀── printview 500, SessionStopped boot ──── │  (Frappe)   │
   └────────┘                                             └─────────────┘

   with the middleware
   ┌────────┐  display reads: instant, from cache        ┌─────────────┐
   │ cashier│ ──▶ [ shim ] ┄┄ background refresh ┄┄┄┄┄▶  │   server    │
   │  till  │  write-feeding reads: LIVE (1 RTT, folded) │ (source of  │
   └────────┘  writes: LIVE, unchanged                 └─────────────┘
```

**What this is:** a browser-only middleware that removes *read* round trips and read
connection demand from the POS page on slow/flaky links. Its measurable contribution to
the RCA incident is **connection-demand reduction** (fewer reads at peak), and it makes
the counter *feel* instant for browsing, carting and scanning.

**What this is NOT (stated so nobody relies on it):**
- It does **not** make confirm survive a saturated DB — confirm stays a live call.
- It does **not** fix receipt printing — `printview` is a server-rendered page outside
  the `frappe.call` surface and remains a live-network failure point.
- It does **not** fix boot death during maintenance mode — no service worker in scope.
- It does **not** replace the RCA's structural fixes (worker sizing under the discovered
  `max_user_connections`, off-hours updates, cap alerting) — it reduces demand in
  parallel with them.

## Goals / non-goals / anti-goals

| | Statement |
|---|---|
| **Goal** | Browsing/scanning/past-order display feel instant on slow links (cache) |
| **Goal** | Add-to-cart feels fast without lying: write-feeding reads stay live but are folded to 1 round trip |
| **Goal** | Measurable reduction in peak read connection demand (budget stated in connections, not worker-%) |
| **Goal** | Zero changes to POS UI code and erpnext/frappe core; portable standalone app |
| **Goal** | The cache can never cause a wrong charge, a duplicate sale, or a sale the server did not accept |
| **Non-goal** | Offline sales, write queuing, offline boot, receipt rendering (see open question), confirm/print resilience |
| **Anti-goal** | Silent divergence in either direction: cashier must never believe a sale happened that didn't, or vice versa |
| **Anti-goal** | Standing server load growth; refresher retries that compete with confirms at the worst moment |

## The caching rule (rev 2 — replaces "cache ALL reads")

Every call the POS page makes falls into exactly one of three classes. Classification is
by an **explicit allow-list**, never by inference:

```
CLASS A  display reads      → cached + background refresh (10 s class) or
                              (catalog pages) paged cache
CLASS B  write-feeders and  → ALWAYS LIVE (never cached):
         proof-of-writes       · get_item_details / item price / selling_price_list
                                  (cached price IS the ledger price — the server
                                   never re-derives rates at submit)
                               · get_stock_availability when carted
                               · get_pos_profile_data + profile/settings reads
                               · check_opening_entry (gates the opening-entry
                                  dialog — a cached "no session" invites a
                                  duplicate-opening write)
                               · get_past_order_list / past-order get_doc
                                  (proof-of-presence surface; the ONLY
                                   ambiguity-recovery path)
                               · return-target get_doc (force live before a return)
CLASS C  writes             → ALWAYS LIVE, never retried by the shim:
                               create/submit, create_opening_voucher,
                               set_customer_info, make_sales_return, make_merge_log,
                               update_payments, create_payment_request, email,
                               delete_doc, and the whole frappe.client.* mutation
                               family (set_value/insert/save/submit) + run_doc_method

UNKNOWN METHOD              → passthrough (fail-safe: never guessed as cacheable)
```

Why B exists (review evidence): the cart's `rate` comes from `get_item_details`
(`pos_controller.js:652→:688`, pricing rules applied server-side inside that call at
`get_item_details.py:209`) and the server writes the client-sent rate verbatim — so a
cached price is the ledger price, not a display. Cash is collected **before** submit
(`pos_payment.js:268-291` → `frm.savesubmit`), so a stale stock read that gets rejected
at `validate_stock_availablility` (`pos_invoice.py:413`) leaves the customer paid with no
invoice. And cache-first Past Orders turns an ambiguous submit (request committed,
response lost) into a duplicate sale — the cashier checks, the stale list doesn't show
the invoice, they ring it again.

**The tap-lag fix without lying:** add-to-cart currently costs 2 serial RTT
(`get_item_details` + `get_stock_availability`, 39 ms server). The shim rewrites that
pair to **one call to a middleware-owned whitelisted endpoint** that executes both
originals server-side and returns one combined payload. Live server truth, 1 RTT:
~640 ms → ~340 ms at 300 ms RTT. Same pattern available for the confirm pair if it ever
bothers anyone (user accepted confirm latency as-is).

**Identity-scoped cache keys:** every key includes session user + role-relevant context,
cleared on logout — shared tills must not inherit cashier A's cached session state
(`check_opening_entry` is per-user; a shared "open session" cache would steer cashier B
into sales with no opening entry of their own, unconsolidable at closing).

## Architecture

```
┌─────────────────────────── browser (per till) ───────────────────────────┐
│  native POS page (untouched)                                             │
│      │ frappe.call / frm.call / frappe.db.* (all reach frappe.call)      │
│      ▼                                                                   │
│  ┌─ middleware shim ────────────────────────────────────────────────┐    │
│  │ installed at app_include_js time (before any on_page_load)       │    │
│  │ gate: route === "point-of-sale" AND lifecycle flag               │    │
│  │       (NOT window.cur_pos — it is set after the first boot read  │    │
│  │        and never cleared; off POS route the shim fully unwraps)  │    │
│  │ transport wrap: Deferred-compatible (jqXHR contract: .then/.fail/│    │
│  │   callback/error/always/freeze honoured; a bare Promise breaks   │    │
│  │   frappe.db.get_doc's .fail and hangs silently)                  │    │
│  │ ┌────────────────┐ A-class hit → instant (+ async revalidate)    │    │
│  │ │ IndexedDB cache│ B/C-class → live passthrough (folded if paired)│    │
│  │ └────────────────┘ every entry: fetched_at + app-version +       │    │
│  │                    asset-hash stamp; shape-validated before serve│    │
│  │ health chip: last good read/write, cache age per class,          │    │
│  │   degraded state at class max-age (stock 60 s → visible warning) │    │
│  │ kill switch: per-device, works offline, survives reload          │    │
│  │   (localStorage/URL flag — never a server toggle)                │    │
│  │ self-disable: N consecutive refresh failures or any payload-shape│    │
│  │   validation error → full passthrough + visible banner           │    │
│  └──────────────────────────────────────────────────────────────────┘    │
└──────────────────────────────────────────────────────────────────────────┘
                     │ A-hits stay local · B/C + misses → server (unchanged)
                     ▼
              server API (untouched)  +  middleware-owned folded endpoints
```

## Cached surface (rev 2)

| POS action | Class | Served from | Freshness policy |
|---|---|---|---|
| Boot (page, meta, settings reads) | A/B split | A from cache; B-class settings/profile reads live via shim (NOT bootinfo — `frappe.db.*` never consults boot, so a pre-seed hook is a no-op and a server cost) | boot revalidated on load |
| Browse / scroll catalog | A | paged cache | 10 s background, active page ±1 |
| Scan | A | cache index | on-demand, passthrough on miss |
| Add to cart | **B** | **live, folded** (middleware endpoint, 1 RTT) | every tap — server truth |
| Stock display in cart | B display / A history | cart items re-fetched live with the fold; row shows coarse state + age | coarse wording ("in stock" / "1 left"), never a precise count presented as authoritative; cart-level "prices updated HH:MM" |
| Past orders | **B** | **live on open**; stale only when stamped "as of" and never as proof-of-absence; after any ambiguous submit outcome: network-only until revalidated | live-first |
| Return target doc | **B** | forced live re-fetch on return click | — |
| Profile / settings | **B** | live (16 ms server; cost is 1 RTT) | every fetch |
| Confirm / any write | **C** | live, unchanged | — |

Multi-till coherence policy: different tills may disagree for ≤10 s (staggered refresh)
on class-A data only. Class-B data is per-tap live, so prices and cart stock are
server-fresh at the moment that matters (the write). Coarse stock wording avoids the
"both tills showed 3, both sold 2" argument turning into an oversell.

## Refresh policy (budget stated in connections, per the RCA's real mechanism)

```
steady state, 8 tills: catalog page ±1 every 10 s, staggered ±2 s, jittered
  server time ≈ 306 ms/call → ≈ 0.25 concurrent connections per till
  ≈ 2 concurrent connections fleet-wide — trivial against any cap
  profile/settings are NOT in the refresh cycle (B-class, live per use)
  cart stock is batched into ONE call (never per-item)
pauses: document.hidden · no customer activity N min · any write in flight
backoff: exponential on 5xx/1040; after 3 consecutive failures the refresher
  STOPS retrying (frees connections for confirms) and the health chip shows
  degraded — silent-retry-forever is forbidden (a 1040 refresher occupies
  the very connections a confirm needs at the worst moment)
```

## Failure behaviour (rev 2 — three distinct outcomes)

| Outcome | Detection | Cashier message | Next action |
|---|---|---|---|
| Transport failure (timeout/5xx/1040/maintenance page) | no 2xx with expected shape | "No connection — the sale did NOT go through. Nothing was charged." | retry button; manager fallback: manual bill, owner notified |
| Server rejection (validation) | 2xx-shaped error (exc JSON) | the server's reason, in human words (e.g. "out of stock at the moment of sale") | edit cart; **cash already taken is the cashier's to handle — refund/exchange path is documented store procedure, not cache machinery** |
| Ambiguous (request sent, response lost) | timeout after send | "The sale MAY have gone through. Check Past Orders — it will re-check with the server." | Past Orders opens **network-only**; until revalidated it shows "cannot verify" — never a stale list |

A failed confirm blocks the cart until resolved (one cart per page — native behaviour);
the store procedure for that queue-of-customers moment is a documentation deliverable,
not code. **The cache never backfills from a non-2xx or wrong-shaped response.**

## Observability, safety, rollback

| Mechanism | Detail |
|---|---|
| Health chip (always visible) | last good read / write times, cache age per class, degraded banner |
| Per-device kill switch | offline-capable, survives reload (localStorage/URL flag); disables wrap + refresher instantly |
| Self-disable | N consecutive refresh failures OR any payload-shape validation error → passthrough + banner |
| Version stamping | every cache entry carries app version + POS asset hash; mismatch → invalidate + shape-validate before serving (defends the post-update old-frontend/new-frontend payload trap, research #22) |
| Boot marker | `console.info` + verifiable flag so a wrongly-pathed (silently-not-loaded) shim is detectable in the field |
| Owner-facing daily line | per-till log of refresh success, cache age, submit latency, 5xx counts |
| Root-cause pairing | explicit note in the app's docs: this middleware reduces demand; it does not replace worker-sizing/off-hours-updates/cap-alerting (RCA recommendations) |

## Packaging — standalone portable app

- Own Frappe app; `bench get-app` onto any bench running native v16+ POS.
- Hooks: `app_include_js` (transport shim install) + `page_js` (POS wiring). **No
  `extend_bootinfo`** (mechanically a no-op for POS reads and a permanent server cost
  across all users/pages).
- No custom fields on erpnext doctypes, no doc_events, no server scheduler, no fixtures.
- All tunables (refresh interval, max-ages, class lists) in one settings DocType the app
  owns.
- **Uninstall is NOT zero-residue** (framework fact: the Page doc is cached in browser
  localStorage under `_page:point-of-sale` in production, and page_js edits don't bump
  `Page.modified`): the shipped procedure is (1) the shim self-checks its version against
  a cheap endpoint and clears `_page:point-of-sale` + hard-reloads on mismatch, (2) if
  the app is removed, the shim detects its backend 404ing at boot and self-disables, (3)
  documented manual step: clear browser data on tills. "Zero residue" is therefore a
  *procedure*, not a property.
- Silent-load hazards documented: wrong path = silently skipped (`page.py:303-307`),
  `render_include` interprets Jinja-looking sequences in the shim, shim runs via
  `new Function` (no ESM; CSP `unsafe-eval` tightening risk noted).

## Compatibility (this bench)

| Existing surface | Interaction | Handling |
|---|---|---|
| `pos_expenses` page patch (wraps `on_page_load`/`require`, subclasses Controller) | same seam | **chaining rule:** chain only the handler you captured; install transport wrappers after calling the captured handler and re-install after it returns; **never wrap `frappe.require`** (unnecessary — `frappe.call` is a plain global; `pos_expenses` unconditionally restores it, so an inner wrapper would be silently discarded). Never assume outermost — install order decides, and a later patcher captures yours. |
| `pos_expenses` `db_gate.py`, reprint APIs | unrelated layers | no conflict |
| `awesome_butchery` `app_include_js` | load order | verify sequence |
| `awesome_restaurant3` doc_events | server-side | unaffected |
| ERPNext upgrades | seams: `app_include_js`, `page_js`, `frappe.call` | island-page detector: if the POS page stops loading the bundle (`load_assets` early-returns), the shim **uninstalls its wrappers** — an idle wrapper on a renamed page becomes an active cache on unrelated desk pages |

## Explicitly decided (by the user)

1–6. As rev 1 (browser-only · 10 s background refresh, server source of truth · live
writes, no queue · confirm latency acceptable · ALL reads cached · diverse weak/strong
devices).
7. Own standalone app, portable, never interferes.

**Rev 2 amendments (review-driven, user to confirm):**
8. "Cache ALL reads" is amended to the three-class rule: reads that *feed a write* or
   *prove a write happened* are always live. These were the only reads the tap lag
   meaningfully depended on caching anyway (their hit rate was ~0 by keying), and the
   folded-endpoint keeps their speed without the lies.
9. Past Orders is live-first and is the designated ambiguity-recovery surface; it never
   stale-serves as proof-of-absence.
10. The design claims only connection-demand reduction; confirm/print/maintenance
    resilience remain open (print rendering is an explicit open question, below).

## Builder-check resolutions (corrected citations)

| # | Question | Resolution |
|---|---|---|
| 1 | Does submit trust the client on rate/tax/stock? | **Taxes/totals and stock: re-validated server-side** (`validate_stock_availablility` `pos_invoice.py:413`; opening entry `sales_invoice.py:1418` via `pos_invoice.py:217`). **Rates: NOT re-derived** — the client-sent rate from `get_item_details` is what the ledger records. Hence class B. |
| 2 | Ambiguous-timeout recovery | Native Past Orders is the recovery surface — therefore Past Orders must be live-first (finding adopted from all three rounds). |
| 5 | Unsafe-stale reads | The class-B list above, replacing rev 1's profile-only split. |

## Left to the builder

- IndexedDB schema, eviction/quota, memory bounds (weak devices: async-first, fetch on
  demand, bounded RAM).
- The exact class A/B/C method list from the recon's API table, plus the folded-endpoint
  payload contracts.
- Deferred-compatible wrapper contract implementation (`.then/.fail/callback/error/
  always/freeze/abort`).
- Chaining implementation per the stated rule (capture → call → install → re-install).
- Health chip, kill switch, self-disable thresholds, version/asset-hash stamping.
- Store procedure document for failed-confirm and refund moments.
- Human-word mapping for server rejection messages.

## Adversarial review record (summary)

| Round | Focus | Verdict | Adopted |
|---|---|---|---|
| 1 — consistency | cached price = ledger price; paid-then-rejected cash hole; cache-first past orders → duplicates; deny-list escapes (`create_opening_voucher`, `run_doc_method` dual class, POST-only verbs); identity-less keys | FAIL | classes B/C; folded endpoint; allow-list; identity-scoped keys; return-target live re-fetch |
| 2 — Frappe internals | `cur_pos` gate blind to first boot read + never cleared; `extend_bootinfo` no-op + server cost; localStorage page cache defeats hotfix/uninstall; chaining clobbered by `pos_expenses` restore; `frappe.call` jqXHR contract; silent-load hazards | FAIL | route+flag gate with unwrap; bootinfo dropped; self-version check + uninstall procedure; chaining rule restated; wrapper contract pinned |
| 3 — operations | incident pain is writes/print/boot, not reads; connection budget vs worker-%; retry-at-worst-moment; no health/rollback; stale price → ledger; multi-till arguments; version-stamp trap | FAIL | intent restated; connection budget; backoff+suspend; observability + kill switch; coarse stock policy; version stamping |

## Open questions — resolved (2026-11-21)

1. **Receipt printing**: kept as a live `printview` call — accepted failure point;
   locally-rendered receipts are not in scope (noted as possible future work).
2. **Amendments 8–10**: accepted by the user — design approved for planning.
