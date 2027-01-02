# POS Outbox — Design, rev 2 (2026-12-19)

A standalone Frappe app (`pos_outbox`, name is a builder-adjustable call) that makes the native
v16 POS page safe on every link from strained to fully off: a cashier can never hand over goods
without a real invoice, and no sale can vanish or be doubled.

Rev 2 supersedes rev 1 (kept at `reviews/2026-12-18-pos-outbox-design-rev1.md`) after three
adversarial reviews and a research round. What changed and why: §12.

Background (read; this design argues from them):
- `../background/pos-offline-middleware-research.md`: 22 historical lessons, cited **L#**.
- `../netlab/FINDINGS.md` (live copy: bench `pos-netlab/FINDINGS.md`): measured failures on this bench, cited **F#/P#/R#/RT#**, "soak".
- `../research/sync-engine-lessons-report.md` (+ `../research/notes/`): how Linear, CouchDB,
  Replicache/Zero, PowerSync, Firestore, Square/Toast/Stripe Terminal etc. built sync, papers
  (Bayou, Helland, Bailis), failure case studies. Cited **S§**.
- Reviews: `reviews/2026-12-18-review-1-data-integrity.md` (**R1-**), `…-review-2-frappe-internals.md`
  (**R2-**), `…-review-3-shop-floor.md` (**R3-**).
- `../background/pos-counter-cache-design.md` (rev 2, approved, never built): **superseded**; safety rules carried over (§10).
- Dashboard handover: `2026-12-18-pos-outbox-dashboard-handover.md`.

---

## 1. Intent and why

The stores run in Zimbabwe on unstable internet. Measured on this bench (ERPNext 16.60.0):

| Failure | Evidence | Money effect |
|---|---|---|
| Submit fails at network level, UI shows "created successfully" + receipt, invoice stays Draft | F2, F8 (3/3), soak #31 organically | goods leave, no sale recorded |
| A retry saves a second copy; orphan drafts | F4, F11, soak #7, P2 | drafts silently excluded from closing ($442.89 in one test day) |
| One lost item-details request → "Missing Fields", checkout blocked | F6, P2 (6/10), soak (53/60 stuck) | lost sale, queue |
| Requests hang forever | F3, F5, F7 | till wedged until reload |
| Items vanish under fast scanning; first scan after New Order lost | R2 (4/10), scan probe | undercharging |
| Reload loses the cart | F11 | lost sale + orphan draft |
| Session closed while websocket down: till never told | RT2 | stuck sale |

Root causes: frappe core treats a status-0 failure as success (`save.js`/`after_save`); the POS
page has no timeouts, retries or serialisation; nothing is idempotent. Offline POS was removed
in v13 (L2) and its history (L1–L22) shows how naive offline queues fail.

## 2. Decided by the owner

2026-12-18:
1. One app incorporating all lessons and findings. Offline **boot** (service worker) is a later
   phase, only after a throwaway trial proves it possible.
2. **Approach A**: keep the native POS page; hook into it.
3. **Option C**: safe delivery by default, plus automatic offline selling, enabled by **one global
   setting on POS Settings**.
4. **No money limit; a time limit only** (global default, optional per-POS-Profile override).
5. **No manager involvement on site**: staff are independent; the system senses and switches itself.
6. Live stores use invoice type **POS Invoice**.
7. **No fiscalisation** yet.
8. Offline receipts printed by the till; **pos_expenses reprint** and **awesome_dashboard refunds**
   searches also find the till receipt number.
9. **Refunds stay online.**
10. **Rule C**: stock and price mismatches accepted as sold and flagged; anything else held.
11. Warnings and offline sales reach **erpnext-dashboard**; owner can **release a held sale, mark
    checked, note a missing receipt number**. Aim: as few events as possible.
12. Per-sale IDs are **UUIDv7 generated in the browser** (npm `uuid` v10+).
13. **No session closes, and no new one opens, while any of its sales are unsynced.**
14. The server senses tills that may still hold sales (heartbeat) and doesn't close their
    session; `pos_auto_close` waits.
15. **Negative stock allowed globally** (Stock Settings), warning per oversold outbox sale.
    (Updated 2027-01-01: the offline till must not knowingly oversell. Offline availability is
    the till-copy snapshot minus local outbox sales not yet in that snapshot, and an offline cart
    that exceeds known stock is refused. Stock the till cannot know about — other tills, a
    delivery — is still accepted and flagged by server ingest with `negative_stock`.)
16. **Pesepay never offline.**
17. `awesome_restaurant3` deprecated: ignored.
18. (my call, accepted) **POS Invoice only** in every mode.

2026-12-19 (after reviews and research):
19. **Phase 1 ships in two releases**: **1a** online safety (outbox, idempotency, transport,
    cart guard, closing gate, warnings, dashboard, search); **1b** offline selling (offline
    responder, till receipts, time limit, device slots).
20. A till that went silent with unsynced sales **keeps the session blocked** until it reports in.
    Escape hatch on the dashboard: **"Close without till T2 — its late sales go into the next
    session"**, recorded with who and why (also covers a dead or stolen laptop).
21. **Held sales do not block closing.** Terminal dashboard action **"Post into today's session"**
    keeps the original sale time and till receipt number on the invoice.
22. **No per-device approval admin.** Offline capability is controlled automatically by
    **device slots** (§5.2) — confirmed by the owner 2026-12-19.
23. **No blind cash count** and no change to `pos_auto_close`'s closing amounts (out of scope).
24. **Offline selling is cash only.** Card (Swipe), EcoCash and Pesepay are unavailable offline.
25. Alerts by **email(s) and the dashboard**: money-at-risk warnings emailed at once,
    informational ones in a daily digest.
26. Tills are **laptops** (own battery; no UPS needed) running **Firefox**, locked down by
    Firefox enterprise policy (§9). Stores already keep a paper receipt book for total outages.

## 3. Goals, non-goals, anti-goals

| | |
|---|---|
| **Goal** | Zero false successes: a sale shows as done only when the server has it, or when it is explicitly an offline sale with a till receipt |
| **Goal** | Zero duplicates and zero silent losses, provable by reconciliation (UUID + gap-free till count) |
| **Goal** | Soft failures retried invisibly; checkout never blocked by a lost read |
| **Goal** (1b) | Server unreachable → till keeps selling cash sales up to the time limit, prints its own receipt, syncs unaided |
| **Goal** | Every anomaly becomes a warning the owner sees and can act on |
| **Goal** | Survives ERPNext upgrades by degrading to passthrough, never by breaking the till (L22) |
| **Non-goal** | Offline boot; offline refunds; offline card/EcoCash/Pesepay; offline loyalty, coupons, serial/batch items, new customers; fiscal receipts; Sales Invoice invoice type; blind cash count; awesome_restaurant3 |
| **Anti-goal** | A cashier believing a sale happened that the server will never have, or the reverse |
| **Anti-goal** | One bad sale blocking the queue or the next day's trading (L8) |
| **Anti-goal** | Browser data loss = silent money loss (L6): it must at least be detected and quantified |
| **Anti-goal** | Retry storms occupying server connections (RCA `rca-fashions-pos-500s.md`; Square 2023, S§) |
| **Anti-goal** | Warning floods the owner stops reading (R3-M3) |

## 4. Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| **A** | Hook the native POS page; browser outbox; idempotent server ingest; offline responder answering the page's server calls | Cashiers keep the screen; other apps keep working. Depends on page internals → self-check + passthrough | **Chosen** |
| B | Separate offline-first POS outside desk | Full control incl. boot; rebuild POS, lose pos_expenses, re-implement pricing, worst upgrade churn | Rejected |
| C | Store-local server (BasaPOS / `frappe-offline`) | Needs two-ERPNext sync = Event Streaming, archived (L3) | Rejected for these stores |
| — | Cache every read (counter-cache rev 1) | Cached price becomes ledger price | Rejected |
| — | CRDTs / a vendor sync engine | Can't keep non-negative stock or gap-free numbering without coordination (Bailis, S§); a sale has one writer; vendor engines get deprecated (Realm 2025, Parse 2017, Amplify DataStore EOL 2027 — S§) | Rejected |

The chosen protocol is the shape the field converged on (S§): client key minted once per mutation,
per-client sequence, idempotent ingest, per-item acks, effects and sequence committed together.

## 5. How it works

```
┌──────────────────────── till (Firefox, laptop) ───────────────┐
│ native POS page (untouched)                                    │
│   │ frappe.call / save_and_checkout / savesubmit / close_pos   │
│   ▼                                                            │
│ pos_outbox shim (prototype-level patches, chained w/ pos_exp.) │
│   ├─ transport: timeouts, safe retries, health sensing         │
│   ├─ offline responder (1b): answers the page's server calls   │
│   ├─ cart guard: serialised ops, scan buffer, cart mirror      │
│   ├─ till copy (1b): items, prices, stock, customers, template │
│   ├─ OUTBOX (IndexedDB, strict durability, append-only)        │
│   ├─ receipts: native print online; till receipt offline/slow  │
│   ├─ leader lock (one active POS tab per device)               │
│   └─ status chip, plain-language messages                      │
└───────────────┬────────────────────────────────────────────────┘
                │ ingest (1–5 entries/call), heartbeat, refresh
                ▼
┌──────────────── server: pos_outbox ───────────────────────────┐
│ ingest: per entry, own transaction, ack after commit           │
│ heartbeat: device state per opening, stop-selling signal       │
│ closing gate (two-phase) on POS Closing Entry                  │
│ POS Sync Warning + owner actions; email alerts + digest        │
└────────────────────────────────────────────────────────────────┘
```

### 5.1 Settings

**POS Settings** (custom fields, own section):
- `outbox_mode`: **Off** / **Safe** / **Safe + offline selling** (the last only from release 1b).
  - Off: passthrough. Pending outbox entries still drain.
  - Safe: all fixes; a sale completes only on server ack.
  - Safe + offline: as Safe, plus local completion while offline (§5.8).
  - Any mode but Off requires `invoice_type = POS Invoice` **and** Stock Settings
    `allow_negative_stock = 1` (validated; R2-M6: pos_expenses' stock guard commits mid-submit otherwise).
- `offline_time_limit_hours` (default 4).
- `alert_emails` (list) for money-at-risk emails and the daily digest.

**POS Profile**: optional `offline_time_limit_hours` override; `offline_device_slots` (default 1, §5.2).

### 5.2 Devices, slots and numbering

- **POS Till Device**: one per browser install. Keyed by a **client-generated device UUID**
  (idempotent registration, R1-N1); human code `T1`, `T2`… per company, **never reused** (R3).
  Holds a server-issued secret, rotated on each heartbeat ack; a clone presenting a stale secret
  raises `device_clone` (R1-M3).
- **Device slots (1b, decision 22)** — offline selling without approval admin:
  - Each POS Profile has `offline_device_slots` offline-capable devices (default 1 = one laptop).
  - A new device takes a free slot automatically.
  - No free slot: it **takes over** the slot of the existing device only if that device's last
    heartbeat was recent and clear (nothing waiting) — the normal "laptop replaced / reset" case,
    no human needed. Otherwise the new device is **online-only** and `device_extra` is emailed.
  - A device without persistent storage granted (§5.6) cannot hold a slot.
  - Private windows are disabled by Firefox policy (§9), so the incognito trick is closed twice.
  - Dashboard may free a slot by hand (optional action, not required day to day).
- **Till receipt number** = `<device code>-<seq, 6 digits>`, e.g. `T1-000123`; `seq` gap-free per
  device, assigned in the same IndexedDB transaction as the outbox entry.
- Server enforces **unique (device, seq)**: same seq with a different UUID → held + `seq_reuse`
  (R1-B4). A drop in a device's reported `highest_seq_created` → warning.
- A wiped/replaced device registers anew; the server records the old device's last accepted
  and last reported seq and raises `till_wiped` **with quantified exposure** ("T1 reported 3
  waiting ($45) at 14:02, then went silent") (R3-B3).

### 5.3 Per-sale IDs (UUIDv7)

- npm `uuid` `v7()` (uses `crypto.getRandomValues`, works on plain http). Bundled via esbuild.
- **One ID per sale, minted when the sale is committed to the outbox, before any send**; reused
  on every retry, reload and resync. Never per HTTP request (F4).
- Server: **POS Outbox Entry**, the client UUID is the primary key (`name`, a regular
  `VARCHAR(140)` set by the doctype controller's `autoname` method). It deliberately does not use
  Frappe's `autoname: "UUID"`: that creates a native MariaDB `uuid` column, which only exists on
  MariaDB 11.4+ and fails installation on older MariaDB (including Frappe Cloud benches). Entries
  are **never deleted by any job** (keys must outlive any offline period; Stripe's 24 h retention
  would be unsafe here, S§).
- Each entry stores a **payload hash**: same UUID with a different payload → held + warning (S§, Stripe 409 pattern).
- UUID timestamp never used for posting date or ordering (RFC 9562: no clock guarantee).
- UUID answers "duplicate?"; till seq answers "missing?" (L9). Bailis' temporary-ID → real-ID
  pattern (S§): till receipt no ↔ invoice name, both searchable.

### 5.4 Transport (fixes F3, F5, F6, F7, P2, P3)

- Wraps `frappe.call` for the POS route only, honouring the jqXHR/Deferred contract;
  retries never fire the caller's `always`/`error`/cleanup more than once; the native per-call
  offline toast is suppressed in favour of the chip (R2-m12).
- Class-based client timeouts. **Item/stock reads: short (2–3 s)**, then (1b) fall back to the
  till copy marked provisional; in 1a, retry with backoff (R3-M1).
- Reads on an explicit allow-list retry with backoff **+ jitter**; unknown methods pass through.
- Writes never retried through `frappe.call`; the invoice write is the outbox ingest.
- Item add: `get_item_details` + stock folded into one server call (counter-cache) while online.
- An incomplete row ("Missing Fields") is re-fetched before checkout, never left to block.
- **Health sensing** from real outcomes + heartbeat: Online → Slow → Offline with hysteresis.
  Only connectivity failures count (timeout, status 0, DNS, 502–504, maintenance page,
  SessionStopped, 1040/500 storms → Slow). **401/403/417 never push toward offline** (re-login
  prompt instead; prevents provoking offline on purpose, S§ Adyen). "Server down while local
  internet works" counts as offline (all three big POS outages were server-side, S§).
- Server may answer **429 + Retry-After**; tills obey (post-outage reconnect wave, S§ Square 2023).

### 5.5 Cart guard (fixes R2, first-scan loss, F9, F11)

- Cart operations serialised (native `on_cart_update` is not; `frappe.dom.freeze` is visual only).
  In 1b, when the item is in the till copy the next scan does not wait for the server (R3-M1).
- Scanner input during New Order / transitions buffered and replayed (native `new_order` clears it).
- Cart mirrored to IndexedDB after every change and restored after reload. **The mirror is cleared
  in the same IndexedDB transaction that writes the outbox entry** (R2-M8), so a reload can't re-sell.
- Form is the truth if panel and form disagree (F9).
- Coexist with awesome_butchery's quick-qty dialog: it sets qty via `frappe.model.set_value`
  (`pos_quick_qty.js:48`) and re-runs `.off("click", ".item-wrapper")` every 500 ms
  (`:135-136, :181`) — the guard observes model changes, never binds there (R2-m5).

### 5.6 The outbox and checkout

- **Hook points** (R2-M2, R2-m3, R2-m4): patch `erpnext.PointOfSale.Controller.prototype`
  (`save_and_checkout`, `close_pos`, submit path) via a defined trap on the class, prototype-level
  so page refresh keeps them; chained with pos_expenses (`pos_extension.js:48-57, 97-112, 117-124`),
  never assuming outermost. `frm.save` is **not** intercepted globally.
- Checkout (`save_and_checkout`) creates **no server draft** for a new sale. Client hooks the
  native path would run (`validate` → `calculate_taxes_and_totals`, `before_submit`,
  `check_mandatory`) run before the snapshot (R2-m6).
- **Existing drafts keep the native path** (Pesepay `pay_now`, coupon code, "Save Changes and
  Load New Invoice", Past Orders → Edit; `!frm.doc.__islocal`): native `savesubmit` with the
  false-success fix (§5.7). Their draft is the only server draft left.
- Complete Order on a new sale writes one outbox entry
  `{uuid7, device, seq, till_receipt_no, user, opening_entry, pos_profile, schema_version,
  payload_hash, doc snapshot, payments, sale time (§5.8), mode online|offline}`.
- **Durability** (R1-B4, R3-B2, S§): the commit transaction uses `{durability: "strict"}`; the
  receipt prints only after `oncomplete`; any IndexedDB error or `QuotaExceededError` **refuses
  the sale loudly** — never a silent in-memory fallback (Firestore #7947, S§).
  `navigator.storage.persist()` requested at registration; its result reported in heartbeats;
  without it the device cannot hold an offline slot. (Firefox behaviour of `durability` and
  `persist()` verified in the release-1b trial; §9.)
- Entries are an append-only cash journal: `pending → sending → accepted (invoice) | rejected
  (interactive, §5.7) | held (warning) | voided`. Never cleared on user switch (R1-B1). Retained
  locally ≥ 30 days; **exportable to a file, and the server can import that file** (export alone
  is an untested recovery path — GitLab 2017, S§).
- **Schema evolution** (S§ Zero lost queued writes on upgrade): the outbox is never keyed by app
  version and never discarded on upgrade; migrations are additive; the server accepts every older
  `schema_version`; a build below the server's minimum blocks new sales but still drains.
- Sending: one leader tab per device (Web Locks); 1–5 entries per call, oldest first, each acked
  individually; held never blocks the next (L8); backoff with jitter; paused while Offline
  except heartbeat. The waiting count is **counted from outbox rows**, not sender memory (S§ Couchbase).

### 5.7 What the cashier sees

Plain language with one instruction each (R3-M10):

| Situation | Behaviour |
|---|---|
| Online, ack ≤ ~5 s | Ingest returns the full submitted doc → `frappe.model.sync`, frm swapped to the real name → native summary + native auto-print, real invoice number (R2-M3) |
| Online, server rejects (validation) | **Interactive rejection** (R2-M1): entry marked `rejected` (no warning), server's reason shown, cart kept; retry is a new sale/UUID |
| Slow ack, Safe mode | "Sending… do not hand over goods yet." After timeout: **"Not confirmed — do not hand over goods."** Choices: wait (same UUID keeps retrying) or **Void** |
| Void | A void entry (next seq, references the UUID). Server: not yet ingested → recorded voided; already ingested → invoice cancelled or `void_after_ingest` warning. Never silent (R1-B5, R2-M7) |
| Safe mode, already Offline | Refused **before** anything is minted: "No internet — sale not recorded. Give the money back, do not hand over goods." |
| Slow or Offline, offline mode (1b), cash payment | Sale completes locally; **till receipt** printed after durable commit; chip "No internet — keep selling. 3 sales waiting." |
| Offline, card/EcoCash/Pesepay selected (1b) | Blocked: "Card and EcoCash need internet — take cash or wait." (decision 24) |
| Time limit approaching (1b) | Chip at 60 / 30 / 10 min; email `time_limit_approaching` at 30 min (R3-M7) |
| Time limit reached | The cart in progress may finish; then "Offline too long — connect the hotspot to continue." |
| Server: closing requested / session closed | "Till closing — finish this sale, then stop." / native "POS Closed" (heartbeat re-checks opening status; fixes RT2) |
| Waiting sales and the till is about to be closed/refreshed | `beforeunload` guard + chip "Do NOT refresh or switch off — 12 sales not sent" (R3-B4) |
| Close action with waiting sales | "3 sales still sending. Leave this laptop ON and connected; they send by themselves." (R3-M8) |

Native print path is suppressed for any sale that is not server-acked: an offline sale gets its own
summary and the till receipt, then `make_new_invoice` (R2-M3). "Reprint last receipt" reads the
outbox and prints "COPY n"; reprint count syncs (R3-M2).

### 5.8 Offline selling (release 1b)

- **Offline responder** (R2-B1): while Offline, the transport answers the page's server calls
  itself, returning the shapes (incl. `docs` payloads synced by `request.js:281-283`) the page expects:
  `set_missing_values` (per-profile template captured online), `process_item_selection`,
  `apply_price_list`, `apply_pricing_rule`, `remove_pricing_rule_for_item` (row built from the till
  copy, then client `calculate_taxes_and_totals`), `get_items`, barcode search, `get_party_details`,
  stock availability. The list is explicit; any other call while Offline fails clearly.
- **Disabled offline**: loyalty redemption, coupon codes, serial/batch items, new customers,
  non-cash payment modes (R2-m7, decision 24).
- **Prices offline** = till copy of the price list; pricing rules not applied. At ingest,
  offline entries without `pricing_rules` are built with `ignore_pricing_rule = 1` so the
  server does not re-price on insert (R2-B3, `accounts_controller.py:1416-1418`); the would-be
  server price is computed separately for `price_mismatch`. Server total ≠ paid within cash
  rounding → accepted and flagged; beyond → held.
- **Stock offline** from the till copy, shown and enforced as the snapshot minus local outbox
  sales still consuming stock: `pending`, `held`, and `accepted` entries resolved after the copy's
  `captured_at` (so a copy captured after acceptance does not double count). Accepted results
  carry a server-issued UTC `resolved_at` (on replay, the entry's server `modified` time), so
  browser clock skew cannot move an accepted sale across `captured_at`. `void`,
  `rejected`, `voided` and `duplicate_payload` entries reserve nothing. A pending or held return
  (negative quantity) adds nothing back to local available stock until it is accepted. The item list and
  `get_stock_availability` subtract these, `get_stock_availability` returns `false` for
  `is_negative_stock_allowed` while offline (known stock is enforced), and an offline submit
  refuses a cart whose stock items need more than the known stock left. Items without stock data
  in the copy are never blocked; server ingest keeps the `negative_stock` warning (decision 15).
  (Updated 2027-01-01 from the earlier "never blocks on stock".)
- **Time limit** counts from the last **heartbeat ack** (the only "contact", same definition on
  both ends; server timestamp in the ack; R1-M1c, R2-B2). Elapsed = max(monotonic elapsed,
  forward wall-clock elapsed) so laptop sleep can't stretch it (R1-M1a); persisted as wall-clock
  deadline + highest time seen; a backwards clock → `clock_tamper` + offline selling stops. The
  server stores the limit last delivered to the device and uses max(delivered, current) (R1-M1d).
- **Session day boundary**: offline selling stops at the end of the session's start day
  (`sales_invoice.py:1441-1449`).
- **Sale time** = server time at last ack + elapsed (not raw till clock; R1-N2), clamped at ingest
  to server now (R1-N3, `pos_closing_entry.py:498-501`); sent with `set_posting_time = 1`.

### 5.9 Server ingest

Per entry, **its own transaction, committed before its ack is built** (R1-M5, R2-M6):

1. Insert POS Outbox Entry (name = uuid) as `processing` and commit; then lock with
   `SELECT … FOR UPDATE NOWAIT`. Concurrent duplicate → "in progress, retry later" at once
   (R1-M9). Existing final entry → return stored outcome (payload hash must match).
2. Check device, POS Profile, opening entry and user belong together; opening must be the
   profile's current open one and the user the opening's user; (device, seq) unique.
3. Build the POS Invoice from the snapshot **with `owner` = the entry's user** (closing collects
   by owner, `pos_closing_entry.py:494`; R1-B1, R2-M4), `pos_outbox_id`, `till_receipt_no`,
   `offline_sale`, sale time.
4. Rule C, **offline sales only** (R3-M4): stock shortfall accepted (`negative_stock` warning);
   price differences kept as charged (`price_mismatch`, with direction). POS Profile limits
   (`allow_rate_change`, `allow_discount_change`, max discount) enforced at ingest; a manual
   undercharge = high-severity `rule_violation`. Online sales: server pricing applies and any
   disagreement is an interactive rejection.
5. Submit; store invoice name and update the device's `highest_seq_accepted` per opening in the
   same transaction; commit; `frappe.clear_messages()`; then ack.

**Error classes** (R1-M6): transient (lock wait, deadlock, `POSSubmitBusyError`, 1040, timeouts)
→ entry stays pending, retried with backoff; permanent validation → interactive rejection
(online) or held (offline-completed); auth (401/403/CSRF) → re-login, entries kept. A transient
error repeating past a cap converts to held + warning. Any DB-level error in a batch → no acks for
unacknowledged entries of that call.

Fields: `pos_outbox_id` and `till_receipt_no` on POS Invoice are **`no_copy`**, cleared when
`amended_from` is set; uniqueness enforced via the outbox entry, not a plain unique index (returns
and amend would fail otherwise; R1-M4).

### 5.10 Warnings, owner actions, alerts

**POS Sync Warning**: type, severity, POS Profile, device, **cashier**, **amount**, till receipt no,
invoice, outbox entry, message + **what to do**, details, status (`open / checked / released /
posted / noted`), resolved by/at, note (R3-M3).

| Severity | Types | Delivery |
|---|---|---|
| **Money at risk** | `seq_gap`, `seq_reuse`, `till_wiped`, `device_clone`, `device_extra`, `held`, `late_sale`, `rule_violation` (undercharge), `void_after_ingest`, `clock_tamper`, `time_limit_approaching`, `closing_blocked`, `till_silent_with_waiting` | email to `alert_emails` at once + dashboard badge |
| Information | `negative_stock`, `price_mismatch` (overcharge/promo), `long_unsynced`, `time_limit_reached` | daily digest email grouped by item/till + dashboard; auto-close after N days |

Cheap fraud signal: "T1 offline while T2 at the same store was online" (R3-M3).

Owner actions (whitelisted, permissioned, audited, row-locked with `SELECT … FOR UPDATE` + state
check, R1-M7):
- **Release** a held sale (same UUID; can't create two invoices). Variant **"Release accepting
  the till's figures"** for unfixable rounding/disabled-item holds (confirm + audit, R3-M5).
- **Post into today's session** (decision 21): new POS Invoice in the profile's current open
  session, posting date today, original sale time + till receipt no kept; `late_sale` flag.
- **Close without till T2** (decision 20): releases the closing gate for that device; its later
  sales arrive as `late_sale` and are posted into the next session.
- **Mark checked**; **Add note** (closes `seq_gap`).
Outcomes for held entries flow back to the till on heartbeat acks, so its local state never
stays "held" forever (R1-M7).

### 5.11 Closing gate (decisions 13, 14, 20)

**Heartbeat** (≈30 s while online; immediately after reconnect; skipped right after a successful
ingest; slower when idle — R3 minor) carries device, opening, waiting count and amount, highest seq
created, oldest waiting, app build, protocol/schema version, `persist()` result, storage estimate.
Server stores per **(device, opening)** (R1-M2): `last_seen`, waiting, amounts, highest created /
accepted. Written cheaply (cache or `db.set_value(update_modified=False)`, R2-m8).

**Two-phase close** (R1-B2):
1. A close request (manual or `pos_auto_close`) marks the opening `closing_requested`. Heartbeat
   and ingest responses tell its tills to stop selling on it after the current cart. Ingest keeps
   accepting entries for it.
2. A device is **clear** only if a heartbeat **after the request** acknowledged the stop with
   waiting = 0 and created = accepted.
3. A device that never acknowledges keeps the session **blocked** (decision 20; the rev-1
   "timed out" shortcut is removed — R1, R3-B1 and the research all showed it loses sales).
   After a threshold (e.g. 2 h past cut-off) `closing_blocked` / `till_silent_with_waiting` is emailed
   with the device's last known waiting count and amount.
4. When all devices are clear (or the owner used "Close without till T2"), close.

**Session ending** (added 2027-01-01): `POS Device Session` has `ended_at` and `end_reason`.
`check_closing` ignores ended sessions. On submit, `end_synced_sessions` ends every session on
that opening whose latest heartbeat is recent (≤ 90 s), whose waiting = 0 and
created = accepted, and that has no `processing`/`pending` `POS Outbox Entry` rows — so a live,
synced till does not block its own closing, and a shared opening ends every synced online device
in one pass. Silent tills and tills still sending sales still block. `close_without_device`
ends that device's session (`end_reason = "closed_without_device"`). If an ended session
heartbeats again with waiting or unaccepted sales, `heartbeat` reopens it so those sales block
closing. `heartbeat` rejects an `opening_entry` whose POS Profile is not the device's profile.
The browser device UUID is stored per POS Profile (`pos_outbox.device_uuid.<profile>`); on first
use, a legacy `pos_outbox.device_uuid` value is moved to the active profile and removed, so an
upgraded till keeps its registered device. `can_close` restores any provisional session ends when
another till still blocks, so a blocked check leaves the opening's sessions unchanged.

**Enforcement**: `validate` on POS Closing Entry runs the gate (passes profiles with no devices,
e.g. awesome_dashboard's own sessions, R2-m11); `pos_auto_close` gets a small edit to request
the close and **skip quietly** while blocked; the till's `close_pos` refuses while its outbox has
waiting sales; cancelling a blocked opening is refused (`before_cancel`, R2-m2). The native
check already refuses a second open session.

**Boot on an outdated opening**: sync first, then request the close immediately, so the morning
shift isn't waiting for the next 5-minute tick (R3-B1).

### 5.12 Search by till receipt number

- `till_receipt_no` on POS Invoice (indexed; exact or prefix match, R2-m9).
- `pos_expenses` `get_pos_invoices_for_reprint` and `awesome_dashboard`
  `get_pos_invoices_for_refund` match it too (guarded with `has_field`); both also show entries
  that reached the server but are **held** ("received from till — owner must release", R3-M6).
- Till Past Orders: `get_past_order_list` (`point_of_sale.py:411`) overridden to match it; its
  default "Draft" filter now mostly empty; unsynced sales listed locally as "Not yet sent —
  returns possible once sent" (R2-m1).
- pos_expenses reprint prints "REPRINT" and logs each one (R3-M2).

### 5.13 Till receipt (1b)

Built into the app; renders from the outbox entry (items, qty, rate, totals, taxes, payment,
change, cashier, till receipt no, sale time, "Offline receipt — invoice number follows"; footer
explains returns need the sale to sync). Company name, address, logo, footer from POS Profile /
company in the till copy. Printed through the browser like today.

### 5.14 Pesepay (decision 16)

Pesepay sales bypass the outbox (native draft → submit; payment linked to the draft name,
`pesepay_pos.js:340-353`, checked in `before_submit`, `pesepay/hooks.py:59-66`). The Pesepay
button is disabled only when **Offline** (Slow: warn). Complete Order offline is blocked when any
Pesepay-gateway mode has an amount (typed amounts are possible, `invoice.py:193-198`). After the
native submit returns, the shim re-reads the invoice and shows success only if `docstatus = 1`.

### 5.15 Safety, upgrades, rollback

- **Self-check at boot**: every wrapped internal must exist with the expected shape; mismatch →
  full passthrough + banner + server log; pending entries still drain (L22).
- Kill switch: `outbox_mode = Off` server-side plus a per-device local switch that works offline.
- Till copy stamped with app version + POS asset hash; mismatch → discarded. **This never applies
  to the outbox** (§5.6).
- Boot marker in console + verifiable flag.
- Coexist with pos_expenses (`Payment.prototype.init_component` guard, temporary `frappe.require`
  wrap, `submit_invoice_once`, removed menu) and awesome_butchery (§5.5).

## 6. Releases

| Release | Contents |
|---|---|
| **1a** | settings (Off/Safe), devices + numbering, UUIDv7 outbox (online use), transport (timeouts, retries, health), cart guard, ingest + error classes + interactive rejection, Void, owner attribution, Pesepay/draft paths + false-success fix, closing gate (two-phase), warnings + email alerts + digest, owner actions, search changes, dashboard handover, docs move (§11) |
| **1b** | offline responder, till copy, offline completion + till receipt, time limit, device slots, cash-only offline, session day boundary, `persist()` gating, export/import |
| later | offline boot (service worker, after a trial); escrowed per-till stock allowances (O'Neil/Indigo, S§) instead of "allow negative and flag"; per-operation risk tiers |

## 7. Research lessons → where handled

| Lesson | Handled by |
|---|---|
| L1–L3 framework / event streaming | Approach A, single server (§4) |
| L4 offline boot | later phase; reload-safe outbox + `beforeunload` guard; laptops have batteries |
| L5 localStorage limits | IndexedDB only |
| L6 cache-clear loss / fraud | strict durability, persist(), slots, quantified `till_wiped`, seq gaps/reuse, Firefox lockdown |
| L7, L18 duplicates | UUIDv7 PK, one ID per sale, payload hash, Void |
| L8 poison invoice | per-entry transactions, error classes, held doesn't block closing |
| L9 silent missing invoices | gap-free seq, unique (device, seq), heartbeat-reported highest created |
| L10 giant batches | 1–5 per call, per-entry acks |
| L11, L13 no recovery UI | dashboard actions incl. post-into-today and close-without-till |
| L14, L19 stale stock | fail open + `negative_stock` |
| L15 returns | online only; held sales visible in refund search |
| L16 consolidation gaps | owner attribution + two-phase closing gate |
| L17 enqueue after print | strict durable commit before print |
| L20 offline customers | local index; new customers disabled offline |
| L21 converged design | adopted; SW shell later |
| L22 upgrade churn | self-check + passthrough; outbox schema versioning |

## 8. Acceptance (re-use `pos-netlab`, extended)

The harness (`pos-netlab/`) becomes the acceptance suite. **Run it in Firefox** (production
browser) as well as Chrome. Make runs **replayable from a seed** with injectable crash points (S§
Dropbox/FoundationDB/TigerBeetle).
- F1–F12, P0–P3, R1–R2, B1–B3, RT1–RT2: zero FALSE_SUCCESS, DUPLICATE, ORPHAN_DRAFT, WRONG_ITEMS; no hangs.
- 60-basket soak (patchy + flapping): every basket completes or is explicitly refused with cart
  intact; each completed basket = exactly one submitted POS Invoice; seq contiguous per device.
- Crash points: after server commit before till marks ack; after IndexedDB write before print;
  power off right after print (strict durability).
- 1b: 3 consecutive offline sales including New Order; 2 h fully off → all sync, none duplicated,
  limit enforced; laptop sleep during offline doesn't stretch the limit; clock set back → stops.
- Upgrade with 50 sales pending → all sync.
- Closing: two-phase gate with a till that goes silent mid-request; "Close without till";
  held sales at closing → "Post into today's session".
- Reload mid-sale and mid-sync; two tabs; wipe IndexedDB with waiting sales → `till_wiped` with exposure.
- Pesepay offline blocked; lost Pesepay submit response never shows success.
Note: `auto_add_item_to_cart` must stay 0 for the click-based harness.

## 9. Till lockdown (Firefox) — rollout requirement

Firefox enterprise policies in `policies.json` (in a `distribution` folder next to the Firefox
binary; on Windows also via Group Policy). The cashier uses a **non-admin OS account** so they
can't edit it. Policies (names from Mozilla's policy reference):
- `DisablePrivateBrowsing: true` (needs a Firefox restart to apply).
- `DisableDeveloperTools: true` (also blocks about:debugging / about:devtools-toolbox).
- `SanitizeOnShutdown` set to keep cookies/site data, with `Locked: true`, so data isn't cleared on exit.
- `BlockAboutConfig`, `BlockAboutProfiles`, `BlockAboutAddons`, `DisableProfileRefresh`,
  `DisableForgetButton`, `DisableSafeMode`; `ExtensionSettings` blocking extension installs.
- Optional: start Firefox with `--kiosk <POS URL>` for a single-purpose till.
Exact JSON and the persistent-storage permission for the POS site are verified in the 1b trial
(Mozilla's docs don't settle how `persist()` is granted under policy).

## 10. Carried over from counter-cache rev 2

Write-feeding reads never served from cache while online; Past Orders live-first, never stale as
proof of absence; jqXHR contract; chaining rule; version stamping; uninstall procedure
(`_page:point-of-sale` localStorage). Its "no custom fields / no doc_events" rule is dropped.

## 11. Repository and documents

When the app is created, **all context documents move into the app's `docs/` folder** so future
maintainers have the full history (owner request, 2026-12-19): this design (+ rev 1 and reviews),
the dashboard handover, `pos-offline-middleware-research.md`, `rca-fashions-pos-500s.md`,
`pos-counter-cache-design.md` (+ its plan), `pos-netlab/FINDINGS.md`, the sync-engine report and
its research notes. Paths inside documents updated accordingly. **Done 2026-12-19** — see `../README.md`.

## 12. Rev 2 change log

Adopted from reviews/research: two-phase closing gate and removal of the "timed out" shortcut;
owner attribution; held sales don't block closing + post-into-today; strict IndexedDB durability,
persist(), unique (device, seq), seq-reuse detection; Void; interactive rejection; offline
responder; ignore_pricing_rule for offline entries; draft paths kept native; summary/print
handling; per-(device, opening) state; Web Locks leader; error classes; per-entry commit;
NOWAIT duplicate handling; schema versioning and never-discard outbox; export + import;
time-limit soundness (sleep, reload, anchor, lowered limit); jitter/429; auth failures not
treated as offline; warning severity tiers with cashier/amount and what-to-do; rule C offline
only and undercharge flag; tolerance + "release accepting till's figures"; device slots;
plain-language messages; Firefox lockdown; release split.
Owner decisions 19–26 recorded in §2.

## 13. Left to the builder

IndexedDB schema and quotas; exact timeouts, hysteresis and heartbeat cadence; read allow-list;
device code scheme; till-copy refresh cadence and size limits; till receipt layout; whether to
cache simple pricing rules; local retention; digest grouping; rounding tolerance; threshold for
`closing_blocked`; jqXHR wrapper implementation; tests (Python `bench run-tests`, JS unit tests,
netlab acceptance in Firefox and Chrome).
