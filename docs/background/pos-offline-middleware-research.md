# POS Offline Middleware — Research Brief (Nov 2026)

Goal: a middleware app that sits **between the native v16 POS page's server calls and the
server functions themselves**, so neither the POS UI nor the server knows it exists.
This document records (A) the full history of offline POS failures in Frappe/ERPNext that a
fresh start must learn from, (B) what the v16 codebase actually offers, (C) the design
implications, (D) open questions.

Sources: web/community research (GitHub issues, discuss.frappe.io, Frappe blogs, forks) +
codebase survey of this bench (v16). Full URL-backed history in §A; codebase facts in §B
were verified by direct inspection of `apps/frappe` and `apps/erpnext`.

---

## A. Historical failure catalogue (22 lessons)

### A1. Why offline POS died twice at the framework level

| # | What happened | Evidence |
|---|---|---|
| 1 | Old POS (v7–v12) created a full Sales Invoice per receipt → stock + GL entries updated synchronously at the counter; browser froze at high volume. Performance, not offline, was the stated trigger for the v13 redesign. | https://frappe.io/blog/accounting/point-of-sale-erpnext-makeover |
| 2 | Offline was explicitly cut in the v13 redesign: *"Offline POS had to be let go for now since its compatibility with the new design was problematic."* | same |
| 3 | Frappe's chosen replacement was Event Streaming (two full ERPNext sites, producer/consumer) — too heavy (one install per store), fragile with child tables/payments (invoices stuck as Draft downstream), left the framework in v15 and is now archived. | https://discuss.frappe.io/t/event-streaming-syncing-issue/68985, https://github.com/frappe/event_streaming |

### A2. Storage and boot failures (v7–v12 era)

| # | What happened | Evidence |
|---|---|---|
| 4 | "Offline" never booted offline: page, JS, items, customers all loaded from the network; a mid-outage reload killed the till. | https://discuss.frappe.io/t/truly-offline-pos/49380 |
| 5 | 5–10 MB synchronous `localStorage` ceiling shared with everything the browser stores; large catalogs (3000+ SKUs asked as early as 2016) hit the limit. | https://frappe.io/blog/blog/erpnext-features/offline-pos-in-erpnext-7, https://github.com/frappe/erpnext/issues/5123 |
| 6 | Cache-clear = silent total loss of unsynced sales, and a fraud vector (cashier pockets cash, clears cache; nothing reported). Maintainer-adjacent voices proposed SQLite/PouchDB per till instead. | https://discuss.frappe.io/t/what-is-the-best-pos-solution-app-for-erpnext/83921, https://discuss.frappe.io/t/missing-invoices-in-offline-pos/55749 |

### A3. Sync queue failures (the biggest cluster)

| # | What happened | Evidence |
|---|---|---|
| 7 | Duplicate invoices: same offline ticket posted 2–3× under one offline POS name (no idempotency key). | https://discuss.frappe.io/t/pos-duplicated-sales-invoice-under-the-same-offline-pos-name/28956, https://github.com/frappe/erpnext/issues/11000 |
| 8 | One poison invoice (out-of-stock → Draft → duplicate-name error) head-of-line-blocked the entire queue; no self-service skip/delete. | https://github.com/frappe/erpnext/issues/11225, https://github.com/frappe/erpnext/issues/8112 |
| 9 | Silent missing invoices: ~1 in 150 vanished — not synced, not in local cache, no error, no log; discovered via cash over/shorts. | https://discuss.frappe.io/t/missing-invoices-in-offline-pos/55749 |
| 10 | Oversized batch sync (~49 invoices in one API call) suspected of overloading the server and losing data; chunking to 10–20 proposed. | same thread (iRaySpace) |
| 11 | Silent Submitted→Draft downgrade at sync time (stock shortage); cashier believed everything submitted; numbering gaps in GL. | https://discuss.frappe.io/t/v12-offline-pos-only-syncing-not-all-invoices-are-set-to-submitted/54854 |
| 12 | Serial numbers sold twice offline both synced → "Serial No already referenced" sync failure. | https://github.com/frappe/erpnext/issues/12147 |
| 13 | Server-side master validation failed only at sync time (mandatory customer City/State created offline, stale price lists) → queue jam; operators hand-edited localStorage JSON to recover. | https://github.com/frappe/erpnext/issues/11000 |

### A4. Staleness and semantics

| # | What happened | Evidence |
|---|---|---|
| 14 | Offline pricing/offers/stock are always stale; later forks just deferred the problem ("Allow Offline Sale Without Stock Verification… server-side validation still runs when it syncs"). | https://github.com/defendicon/POS-Awesome-V15 |
| 15 | Returns, credit notes, exchanges, and POS Closing offline were second-class; the mean-path sale got the offline attention, reversals didn't (retrofits and fork "special features"). | https://frappe.io/blog/accounting/point-of-sale-erpnext-makeover, https://github.com/defendicon/POS-Awesome-V15 |
| 16 | Even online consolidation silently skips invoices at closing (2024, v15): some POS Invoices get no consolidated Sales Invoice, no errors, stock reports diverge. | https://github.com/frappe/erpnext/issues/41036 |

### A5. The 2025 fork wave (POS Awesome offline) — fresher evidence

| # | What happened | Evidence |
|---|---|---|
| 17 | Original POS Awesome (2020) was online-only; "enqueue after print" ≠ offline durability. As late as 2023: "POS Awesome is online POS. Offline POS was deprecated in V12." | https://discuss.frappe.io/t/how-to-possible-offlie-pos-in-erpnext/101998 |
| 18 | 2025 fork offline branch shipped a double-submit bug (two invoices per click); fix = disable Pay button during async processing. | https://github.com/defendicon/POS-Awesome-V15/issues/48 |
| 19 | Stale-stock guard false-positives blocked legal sales; the profile flag became the workaround. | https://discuss.frappe.io/t/add-offline-mode-progressive-web-app-pwa-support-for-pos-awesome/147391 |
| 20 | Offline customer create/select degraded ("not very responsive… hard to select") — master-data lookup is exactly what degrades offline. | same |
| 21 | What independent implementations converged on: IndexedDB/localForage queue + service-worker PWA shell + stable client IDs (`client_request_id`) + "failed offline submissions saved as Drafts". | https://github.com/defendicon/POS-Awesome-V15 |

### A6. Longevity

| # | What happened | Evidence |
|---|---|---|
| 22 | Version treadmill: POS Awesome had blank-screen waves on every major (v13→v14→v15) from framework JS churn; tills dead after auto-updates. | https://discuss.frappe.io/t/pos-awesome-error-due-to-frappe-updates/80477, https://discuss.frappe.io/t/pos-awesome-blank-screen/106945 |

### Maintainer/community voice (selected)

- *"Offline POS had to be let go for now since its compatibility with the new design was problematic."* — Frappe blog, v13 POS makeover
- *"What we at Frappe are planning is not to make another offline POS but to enable sync between 2 ERPNext instances… not have the headache."* — relayed Frappe-team direction, 2019
- *"1 out of 150 invoices do not sync… and are also not on the local client. They just disappear."* — high-volume retailer, 2019
- *"easily hijacked… any nefarious player could simply delete the browser cache and then pocket any monies."* — fraud analysis, 2022
- *"making frappe framework pages loadable offline is a pain and almost impossible… everything seems hard-coded to basic URLs like /login and /desk."* — custom Vue POS author

---

## B. What v16 actually gives the middleware (verified in this bench)

### B1. No offline remnants

- POS page: `apps/erpnext/erpnext/selling/page/point_of_sale/` (page `point-of-sale`,
  boot in `point_of_sale.js`, controller `pos_controller.js` + 7 component files).
- Zero offline machinery anywhere: no localforage/IndexedDB/serviceWorker in frappe or
  erpnext POS code; **no offline fields in `pos_invoice.json`** (the old
  `offline_pos_name`/offline fields are gone). Naming is plain `naming_series`.
- The v13+ architecture is, however, middleware-friendly: POS Invoice is a **sub-ledger**
  (no stock/GL entries until the POS Closing Entry consolidates) — so deferred sync is
  already decoupled from ledger posting.

### B2. API surface (the middleware must transparently cover all of it)

Reads/writes go through **four transports**, not one:

| Transport | Used for | Interception lever |
|---|---|---|
| `frappe.call` → whitelisted page/doctype methods (~25 methods: `get_items`, `get_pos_profile_data`, `get_stock_availability`, scan, past orders…) | catalog, profile, stock, lists | client-side wrap of `frappe.call`/`frappe.xhr`, or server-side `override_whitelisted_methods` |
| Desk form pipeline: `frm.save()` / `frm.savesubmit()` (pos_controller.js:274,451) | **the only invoice write path** | client-side wrap of Form save on the page, or server-side `override_doctype_class` / doc_events |
| `frappe.db.get_doc` / `frappe.model.*` (POS Profile, POS Settings, invoices) | doc reads | NOT whitelisted methods — needs `extend_bootinfo` pre-seed or client wrap |
| Realtime: `frappe.realtime.on("poe_<opening>")` | session events | optional passthrough |

- Server-side flow of a sale: POS Invoice create → submit (`frm.savesubmit`) → later POS
  Closing Entry `on_submit` consolidates (`pos_closing_entry.py:234-243`) with a `retry`
  whitelisted method; realtime `poe_*` publishes closure to open tabs.

### B3. Interception precedent that already exists in this bench

- **`pos_expenses`** already monkey-patches the POS page via the `page_js` hook
  (`hooks.py:287` → `pos_extension.js` wraps `frappe.pages["point-of-sale"].on_page_load`,
  wraps `frappe.require`, subclasses `erpnext.PointOfSale.Controller`). **Any middleware
  must chain, not replace, this patch.**
- `pos_expenses` also ships `db_gate.py` (MariaDB 1040 gate — from the Nov-2026 RCA) and
  reprint APIs on the same page.
- `awesome_butchery` uses `app_include_js` + `window.cur_pos`; `awesome_restaurant3` has
  doc_events on POS Invoice/POS Closing Entry. Collision map is small but real.
- Route conflict guard (`page.py:62`): a competing `point-of-sale` Page is rejected →
  script-level wrapping is the proven path, not route replacement.

### B4. The real failure shape this site must survive (from `rca-fashions-pos-500s.md`)

The Nov-19 RCA shows the operational failure modes are: (a) DB connection-cap saturation
(1040 → 500s on `get_items`, `get_pos_profile_data`, `printview`…), (b) maintenance-mode
`Session Stopped` during updates, (c) realtime polling per open tab eating connections.
A middleware that caches catalog reads and queues writes directly mitigates (a) and
smooths (b) — this is as much a "server brownout" story as a "no internet" story.

---

## C. Design implications for a transparent middleware

Ranked by how lethal each historical failure would be if repeated:

1. **Idempotency keys are non-negotiable** (#7, #18). Every queued write gets a
   client-generated UUID (`client_request_id`) that survives retries and app reloads; the
   server side dedupes on it. Do NOT touch the POS Invoice naming series — use a
   middleware-side idempotency doctype/table keyed by UUID → created doc name.
2. **Per-invoice queue isolation + dead-letter** (#8, #11, #13). One failing invoice must
   never block others: independent retry state, skip/retry/edit-in-quarantine UI, and the
   divergence (client said submitted, server says Draft) surfaced loudly.
3. **Small chunks, per-invoice acks, resumable** (#9, #10). Sync 1–5 invoices per call
   with a durable cursor; reconcile a monotonic local sequence against server acks and
   alert on gaps. Never one giant batch.
4. **IndexedDB, never localStorage** (#5, #6) — and treat the queue as a cash journal:
   append-only, sequence-numbered, exportable; assume browser data can be wiped.
5. **Cache versioning for reads** (#14, #19, #20): stamp cached price lists/stock/offers
   with fetched-at + source version; stock checks fail *open* with an audit flag rather
   than hard-blocking the till; customer search runs on a local index.
6. **Reads cached aggressively = fewer server hits** (RCA §B4): catalog/price/profile
   reads served from the middleware cache by default, refreshed in the background.
   This alone addresses the site's actual 500-storm failure mode.
7. **Returns/closing as first-class offline intents** (#15, #16): queue linkage between a
   return and its original doc; treat POS Closing Entry sync and its `retry` path as part
   of the same reconciliation, verifying each POS Invoice → exactly one consolidated line.
8. **Seam choice determines upgrade survival** (#22, §B2/B3): wrap at the most stable
   seams — the transport (`frappe.call`/`frm.save`) and the hooks (`page_js`,
   `override_whitelisted_methods`) — not at component internals; chain existing patches
   (pos_expenses) instead of replacing them; pin the covered method list and degrade to
   pure passthrough if a method is unrecognized.
9. **Boot remains the honest gap** (#4): unless a service-worker shell is added, the page
   still needs network to load; the middleware's transparent scope (server-call
   interception) works after boot. Decide explicitly whether offline *boot* is in scope.

### Seam options (ranked by invasiveness, per §B)

| Option | How | Transparency | Risks |
|---|---|---|---|
| **Client transport shim** | `app_include_js`/`page_js` wrapping `frappe.call`/`frappe.xhr`/`frm.save` when `cur_pos` is active | Highest — both sides untouched | Must scope to POS page; must chain pos_expenses patch; `frappe.db.get_doc` reads also need wrapping or bootinfo pre-seed |
| **Server-side `override_whitelisted_methods` + `override_doctype_class`** | redirect POS methods to middleware functions that call originals | Server-aware (breaks "neither side knows" if used alone) | Collides with goal; still useful for idempotency enforcement server-side |
| **`extend_bootinfo` pre-seed** | ship POS Profile/Settings/prices in bootinfo | Transparent, cheap | Boot payload size; freshness policy needed |

---

## D. Open questions

1. Scope of "offline": brownout/degraded-server buffering only, or true dead-internet
   sales (which raises the boot-with-no-network question, #4/#9)?
2. Is the write path the priority (queue invoices for sync) or reads (catalog caching to
   cut the 1040 storms)? The RCA suggests reads pay off immediately.
3. Which store(s)/hardware: shared tablets vs dedicated tills (cache-wipe fraud risk
   differs, #6)?
4. Tolerance for stale stock/pricing offline: fail-open with flags (#14/#19) vs hard block?
5. Must the middleware keep the pos_expenses page patch and restaurant3 doc_events
   working simultaneously (assumed yes)?
