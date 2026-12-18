# POS Outbox — Design, phase 1 (2026-12-18)

A standalone Frappe app (`pos_outbox`, name is a builder-adjustable call) that makes the native
v16 POS page safe on every link from strained to fully off: a cashier can never hand over goods
without a real invoice, and no sale can vanish or be doubled.

Background documents (read them; this design argues from them):
- `pos-offline-middleware-research.md` (bench root): 22 historical lessons, cited here as **L#**.
- `pos-netlab/FINDINGS.md`: measured failures on this bench, cited as **F#/P#/R#/RT#** and "soak".
- `pos-counter-cache-design.md` (rev 2, approved, never built): **superseded** by this design.
  Its safety rules are carried over (§Carried over).
- Dashboard handover: `docs/superpowers/specs/2026-12-18-pos-outbox-dashboard-handover.md`.

---

## 1. Intent and why

The stores run in Zimbabwe on unstable internet. Measured on this bench (ERPNext 16.60.0):

| Failure | Evidence | Money effect |
|---|---|---|
| Submit fails at network level, UI shows "created successfully" + receipt, invoice stays Draft | F2, F8 (3/3 each), soak #31 organically | goods leave, no sale recorded |
| A retry saves a second copy; orphan drafts | F4, F11, soak #7, P2 (2/10) | drafts silently excluded from closing ($442.89 in one test day) |
| One lost item-details request → "Missing Fields", checkout blocked | F6, P2 (6/10), soak (53/60 stuck) | lost sale, angry queue |
| Requests hang forever, no timeout | F3, F5, F7 | till wedged until reload |
| Items vanish from the cart under fast scanning / first scan after New Order lost | R2 (4/10 wrong), scan probe | undercharging |
| Reload loses the cart | F11 | lost sale + orphan draft |
| Session closed while websocket down: till never told, missed event never re-sent | RT2 | stuck sale at checkout |

Root causes are in frappe core (status-0 treated as success in `save.js`/`after_save`), in
ERPNext's POS page (no timeouts, no retries, unserialised `on_cart_update`), and in the absence of
any idempotency. Offline POS was removed from ERPNext in v13 (L2) and its history (L1–L22) shows
exactly how naive offline queues fail. This app takes both into account.

## 2. Decided by the owner (in conversation, 2026-12-18)

1. One app, incorporating all research lessons and all netlab findings. Phase 1 now; phase 2
   (offline boot) later and only after a throwaway trial proves it possible.
2. **Approach A**: the native POS page stays; the app hooks into it (§4).
3. **Option C**: safe delivery for soft failures by default, plus an automatic offline selling
   mode — enabled by one **global setting on the POS Settings page**.
4. **No money limit. A time limit only.** Global default in POS Settings, optional per-POS-Profile override.
5. **No manager involvement.** Staff are independent; the system senses connectivity and switches on its own.
6. Invoice type in the live stores is **POS Invoice** (the sub-ledger, consolidated at closing).
7. **No fiscalisation** to consider yet.
8. Offline receipts are printed by the till; searches in **pos_expenses reprint** and
   **awesome_dashboard refunds** must also find invoices by the till receipt number.
9. **Refunds stay online** (dashboard, server-side) — a sale is refundable only once synced.
10. Sync conflicts follow **rule C**: stock and price mismatches are accepted as sold and flagged;
    anything else is held for review.
11. Warnings and offline sales must reach the owner's **erpnext-dashboard** (via a handover
    document), where the owner can act: **release a held sale, mark a warning checked, note what
    happened with a missing receipt number**. The aim is still as few events as possible.
12. Per-sale IDs are **UUIDv7**, generated **in the browser** with the npm `uuid` package (v10+).
13. **A session cannot be closed, and a new one cannot be opened, while any of its sales are not
    yet synced** (applies to manual closing and to `pos_auto_close`).
14. The server senses whether a till may still hold unsynced sales (heartbeat), and **does not close
    the session of a till that may be offline with sales**; `pos_auto_close` waits.
15. **Negative stock is allowed globally** (Stock Settings), with a warning for every offline sale
    that oversold.
16. **Pesepay never works offline**; Pesepay sales stay on the normal online flow.
17. `awesome_restaurant3` is deprecated and unused: ignored.
18. (Builder-check outcome, my call) The app supports **POS Invoice only**, in every mode.

## 3. Goals, non-goals, anti-goals

| | |
|---|---|
| **Goal** | Zero false successes: the till shows a completed sale only when the server has it, or when it is explicitly an offline sale with a till receipt |
| **Goal** | Zero duplicates and zero silent losses, provable by reconciliation (UUID + gap-free till count) |
| **Goal** | Soft failures (lost/slow/hanging requests) are retried invisibly; checkout is never blocked by a lost read |
| **Goal** | When the server is unreachable, the till keeps selling (offline mode) up to the time limit, prints its own receipt, and syncs without help |
| **Goal** | Every anomaly becomes a warning the owner sees and can act on from the dashboard |
| **Goal** | Survives ERPNext upgrades by degrading to plain passthrough, never by breaking the till (L22) |
| **Non-goal** | Loading the POS page with no network (phase 2) |
| **Non-goal** | Offline refunds/returns, offline customer creation beyond what the native page queues, offline closing |
| **Non-goal** | Fiscal receipts |
| **Non-goal** | Sales Invoice invoice type (the app requires POS Invoice in every mode; `outbox_mode` cannot be set otherwise) |
| **Non-goal** | `awesome_restaurant3` compatibility (deprecated, unused) |
| **Anti-goal** | A cashier believing a sale happened that the server will never have, or the reverse |
| **Anti-goal** | One bad sale blocking the queue (L8) |
| **Anti-goal** | Browser data loss = silent money loss (L6): it must at least be detected and reported |
| **Anti-goal** | Retry storms that occupy server connections at the worst moment (RCA in `rca-fashions-pos-500s.md`) |

## 4. Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| **A** | Hook the native POS page (like `pos_expenses` does): wrap its server calls and save/submit, browser outbox, idempotent server ingest | Cashiers keep the screen; other apps' patches keep working. Depends on POS page internals → needs self-check + passthrough fallback | **Chosen** |
| B | Separate offline-first POS app outside desk (POS Awesome style) | Full control incl. offline boot; rebuild entire POS, lose `pos_expenses` buttons, re-implement pricing rules, worst upgrade churn | Rejected |
| C | Store-local server (BasaPOS / `frappe-offline` appliance) | Counter immune to internet; but central server + dashboard require two-ERPNext sync = Event Streaming, archived (L3) | Rejected for these stores |
| — | Cache every read (counter-cache rev 1) | Cached price becomes ledger price | Rejected (already, by counter-cache rev 2) |

## 5. How it works (phase 1)

```
┌──────────────────────── till browser ─────────────────────────┐
│ native POS page (untouched)                                    │
│   │ frappe.call / frm.save / frm.savesubmit                    │
│   ▼                                                            │
│ pos_outbox shim (page_js, chained after pos_expenses)          │
│   ├─ transport: timeouts, safe retries, health sensing         │
│   ├─ cart guard: serialised cart ops, scan buffer, cart saved  │
│   ├─ till copy: items, prices, stock, customers, profile       │
│   │   (refreshed online; used ONLY while offline)              │
│   ├─ OUTBOX (IndexedDB, append-only journal)                   │
│   │   one entry per sale: uuid7 + till seq + doc snapshot      │
│   ├─ till receipt printer (offline / slow ack)                 │
│   └─ status chip                                               │
└───────────────┬────────────────────────────────────────────────┘
                │ ingest (1–5 entries/call), heartbeat, refresh
                ▼
┌──────────────── server: pos_outbox app ───────────────────────┐
│ ingest: per entry, one transaction:                            │
│   insert POS Outbox Entry (name = uuid7, PK) ── duplicate? ──► │
│   return stored result                                         │
│   create + submit POS Invoice (rule C) ─ or ─ hold + warning   │
│ heartbeat: server time, opening status, highest seq accepted   │
│ POS Sync Warning list + actions (release / checked / note)     │
└────────────────────────────────────────────────────────────────┘
```

### 5.1 Settings

**POS Settings** (custom fields added by the app, in their own section):
- `outbox_mode`: **Off** / **Safe** / **Safe + offline selling**.
  - *Off*: app is passthrough (native behaviour).
  - *Safe*: all fixes, outbox delivery and idempotency. A sale completes only on server ack; with
    the server unreachable the till says plainly "Not connected — this sale is NOT recorded,
    nothing charged", keeps the cart, and resumes on reconnect.
  - *Safe + offline selling*: as Safe, plus the till completes sales locally while offline (§5.7).
  - Any mode other than Off requires `invoice_type` = POS Invoice (validated server-side).
- `offline_time_limit_hours` (default 4).

**POS Profile**: optional `offline_time_limit_hours` override (blank = global).

Both are read at boot and on every heartbeat; the till keeps the last values it received.

### 5.2 Till identity and numbering

- **POS Till Device** doctype: one record per browser install, registered on first online boot
  (code `T1`, `T2`… per company; builder may choose the scheme). The device id lives in
  IndexedDB.
- **Till receipt number** = `<device code>-<seq, 6 digits>`, e.g. `T1-000123`. `seq` is a gap-free
  counter per device, incremented in the same IndexedDB transaction that writes the outbox entry.
- If IndexedDB is wiped, the browser registers as a **new device**. The server records that the
  old device's last accepted seq was N and raises a **"till data wiped"** warning naming the POS
  Profile and user (L6: detection, not prevention). Heuristic for "same till" (profile + user +
  user agent) is the builder's call.

### 5.3 Per-sale IDs (UUIDv7)

- Generated in the browser with npm `uuid` `v7()` (monotonic within the ms; uses
  `crypto.getRandomValues`, so it works on plain-http LAN tills where `crypto.randomUUID` does not).
  Added to the app's `package.json`, imported in an esbuild bundle.
- **One ID per sale, minted when the sale is committed to the outbox, before any network send**, and
  reused on every retry, reload and resync. Never one per HTTP request (F4 shows why).
- Server: **POS Outbox Entry** doctype with `autoname: "UUID"` — the client UUID becomes the
  primary key (frappe validates it, MariaDB stores it in a native `uuid` column). A replay hits the
  PK and returns the stored result. Also stored on the POS Invoice (`pos_outbox_id`, unique).
- The UUID's timestamp is **never** used for posting date or ordering (till clocks are untrusted).
- UUID answers "duplicate?"; the till seq answers "anything missing?" (L9). Both are required.

### 5.4 Transport layer (fixes F3, F5, F6, F7, P2, P3, F12-adjacent)

- Wraps `frappe.call` for the POS route only, honouring the jqXHR/Deferred contract
  (`.then/.fail/callback/error/always/freeze/abort`) — counter-cache finding: a bare Promise breaks
  `frappe.db.get_doc`.
- Every call gets a client timeout (class-based; e.g. 15 s reads). No more infinite hangs.
- **Reads** (explicit allow-list) are retried with backoff on transport failure (status 0 /
  timeout / 502–504 / maintenance page). Unknown methods: passthrough, never retried.
- **Writes are never sent through `frappe.call` retries.** The only invoice write is the outbox ingest.
- Item add: the `get_item_details` + stock pair folded into one server call (counter-cache design),
  live while online.
- If an item row ends up incomplete anyway (the "Missing Fields" state), the shim re-fetches its
  details before checkout instead of letting validation block the sale.
- **Health sensing** (no human): Online → Degraded → Offline with hysteresis, from real request
  outcomes plus a cheap heartbeat. Suggested: Offline after ~3 consecutive transport failures or
  ~20 s with no successful response; back to Online after 2 consecutive heartbeat successes.
  Patchy links (≈1 in 12 requests lost) must not flip the till into offline. Exact thresholds: builder.

### 5.5 Cart guard (fixes R2, first-scan loss, F9, F11)

- Cart operations are **serialised**: each add/change waits for the previous one's server round
  trip (the native `on_cart_update` is not, and `frappe.dom.freeze` is visual only).
- Scanner input arriving during New Order / page transitions is **buffered** and replayed once the
  item selector is ready (native `new_order` clears the search field and drops the scan).
- The in-progress cart is mirrored to IndexedDB after every change and **restored after a reload**.
- If the cart panel and the form disagree (F9), the form is the truth and the panel is re-rendered.

### 5.6 The outbox and checkout

- Checkout **does not save a server draft** (native `frm.save` at checkout is intercepted). Totals
  and taxes are computed client-side by the existing ERPNext JS. This removes orphan drafts (F4,
  F11, closing finding).
- Complete Order (native `frm.savesubmit`) is intercepted: the sale is written to the outbox as one
  entry `{uuid7, device, seq, till_receipt_no, doc snapshot, payments, till time, server-time
  offset, mode online|offline}`, then sent.
- Outbox entries are an **append-only cash journal**: states `pending → sending → accepted
  (invoice name) | held (warning id)`; transient failure returns to `pending`. Accepted entries are
  kept (builder: retention ≥ 30 days or until closing confirms them) and exportable to a file (L6).
- Sending: 1–5 entries per call, oldest first, each acknowledged individually; a held entry never
  blocks the next (L8, L10). Backoff on failure, capped, and paused entirely while Offline except
  for the heartbeat (RCA: no retry storms).

### 5.7 What the cashier sees

| Situation | Behaviour |
|---|---|
| Online, ack ≤ ~5 s | Native summary + native auto-print (`print_receipt_on_order_complete` → printview), real invoice number |
| Online but ack slow (> ~5 s), Safe mode | "Still sending…" — cart locked, sale NOT shown as done until ack; after the request timeout: "Not confirmed — checking" and the outbox keeps retrying with the same UUID. Never a second copy |
| Online but ack slow, offline mode on | Sale completes locally: till receipt printed (`T1-000123`), entry syncs in background |
| Offline, Safe mode | "Not connected — this sale is NOT recorded, nothing charged." Cart kept |
| Offline, offline mode on | Sale completes locally, till receipt printed, chip shows "N sales waiting · offline 1h40 of 4h" |
| Time limit passed | Selling stops: "Offline too long — reconnect to continue." Waiting sales stay safe in the outbox |
| Server says session closed (heartbeat or ingest) | Till blocks new sales with the native "POS Closed, refresh" message. Fixes RT2's missed event: the heartbeat re-checks opening status, so a lost websocket message no longer matters |

Status chip always visible: Online / Degraded / Offline, waiting count, age of the till copy,
time-limit countdown when offline.

### 5.8 Offline selling details

- **Time limit** counts from the till's **last successful contact with the server** (not from the
  first offline sale), measured with the browser's monotonic clock anchored to server time at that
  contact; persisted so a reload does not reset it; changing the system clock does not extend it.
  This gives the server a guarantee: a till last seen at T has made no sale after T + limit
  (§5.11 relies on it).
- **Session day boundary**: offline selling also stops at the end of the session's start day
  (ERPNext only accepts a POS Invoice dated on its opening entry's start day,
  `sales_invoice.py:1441-1449`, and the native page refuses an outdated opening). Crossing midnight
  needs a sync, a close and a new opening.
- **Prices offline** come from the till copy of the price list. ERPNext pricing rules are
  evaluated server-side and are **not** applied offline in phase 1 → the server computes the
  difference at sync and raises a price warning (rule C keeps what the customer paid). Builder may
  cache simple pricing rules if cheap; not required.
- **Stock offline**: from the till copy; the till does not block a sale for stock (fail open, L14, L19).
- **Customers offline**: local search over the till copy; new customers not supported offline in phase 1
  (default walk-in customer).
- **Sale time** = till time corrected by the last measured server offset; sent as
  `posting_date`/`posting_time` with `set_posting_time = 1`, so date filters in reprint/dashboard
  place the sale correctly.

### 5.9 Server ingest and rule C

Per entry, in its own transaction (savepoint per entry inside a batch call):

1. Insert POS Outbox Entry with name = uuid. Duplicate → return stored outcome.
2. Validate structure (an open opening entry for the POS Profile — ERPNext checks per profile,
   not per user, `sales_invoice.py:1420-1425`; customer exists; items exist; payments sum). Failure → entry **Held**, **POS Sync Warning** (type `held`), no invoice.
3. Build the POS Invoice from the snapshot with the till's rates (POS Invoice keeps client-sent
   rates — counter-cache builder-check finding), `pos_outbox_id`, `till_receipt_no`, `offline_sale`.
4. Stock shortfall → the sale is accepted (Stock Settings `allow_negative_stock` is on, decision 15;
   the app checks it at boot and shows an admin warning if it is off) and a `negative_stock`
   warning is raised for every outbox sale that took stock below zero. Note: the global setting
   also lets online sales and other stock transactions go negative; that is accepted.
   Price differs from what the server would compute now → keep the till's price, raise
   `price_mismatch`.
5. Submit. Store invoice name on the entry. Commit.

Because of §5.11, a sale reaches the server while its own session is still open, so ERPNext's
opening/date validation passes unchanged (backdated sales within the open session are accepted,
`sales_invoice.py:1450-1451`). If validation still fails (e.g. a session cancelled by hand), the
entry is held — never overridden.

### 5.10 Warnings and owner actions

**POS Sync Warning** doctype: type, POS Profile, device, till receipt no, invoice (if any), outbox
entry, details (JSON + human text), created, status (`open / checked / released / noted`),
resolved by/at, note.

Types: `negative_stock`, `price_mismatch`, `held`, `closing_blocked`, `seq_gap` (server got 41 then 44 — raised once a
gap persists past a grace period), `till_wiped`, `time_limit_reached`, `long_unsynced` (heartbeat
reports waiting sales older than a threshold), `closing_with_waiting` (§5.11).

Actions (whitelisted, permissioned, audited):
- **Release** a held sale: re-runs ingest for the stored snapshot after the owner fixed the cause;
  same UUID, so it can never create two invoices.
- **Mark checked** (stock/price/other informational warnings).
- **Add note** (e.g. what happened with a missing receipt number), closes a `seq_gap`.

Exposed to the dashboard through `awesome_dashboard` endpoints — see the handover document.

### 5.11 Closing gate (decisions 13, 14)

**What the server knows.** Every till sends a heartbeat (≈30 s while online; immediately after
reconnect) with: device, POS Profile, opening entry, waiting count, highest seq created, oldest
waiting sale. The server stores per device: `last_seen`, `waiting`, `highest_seq_created`,
`highest_seq_accepted`, `opening_entry`.

**When a session may close.** For an opening entry, every device that worked in it must be either:
- *clear*: last heartbeat reported waiting = 0 and highest created = highest accepted; or
- *timed out*: `last_seen + offline time limit` has passed (the till cannot have sold since, §5.8).
  A till switched off for the night therefore delays closing by at most the time limit.
  If such a till later reconnects with sales after all (should be impossible), they are held with a
  `closing_with_waiting` warning, never forced in.

**Where it is enforced.**
- Server: a `validate` hook on **POS Closing Entry** refuses closing while any device is neither
  clear nor timed out, with a human reason ("Till T1 has 3 sales waiting to sync" /
  "Till T2 last seen 18:02 — can close after 22:02"). This covers manual closing and any automation.
- `pos_auto_close` (owner's app, every 5 min after cut-off): small edit to **skip quietly** a session
  the gate would refuse (call a `pos_outbox` check, soft dependency), instead of logging an error
  every 5 minutes; it closes on a later tick once clear. If a session stays blocked past a threshold
  (e.g. 2 h after cut-off), raise `closing_blocked` for the dashboard.
- Till: the POS menu's close action and the opening dialog refuse while the local outbox has
  waiting sales ("3 sales still syncing — closing will be possible once they are sent").
- New opening: a `validate` hook on **POS Opening Entry** refuses opening a new session for a
  profile while an older session for it is still blocked by the gate.

Drafts: with no server drafts at checkout, the "drafts excluded from closing" finding disappears
for POS-page sales (Pesepay drafts excepted, §5.14).

### 5.12 Search by till receipt number

- Custom field `till_receipt_no` on POS Invoice (indexed, in search fields).
- `pos_expenses` `get_pos_invoices_for_reprint` and `awesome_dashboard`
  `get_pos_invoices_for_refund` add `till_receipt_no like %term%` to their search. Small edits to
  those two apps (owner's own apps). The till's Past Orders searches it too.
- Reprints of a synced offline sale use the normal print format and show both numbers.

### 5.13 Till receipt

- Built into the app; renders from the outbox entry (items, qty, rate, totals, taxes, payments,
  change, customer, till receipt no, sale time, "Offline receipt — invoice number follows").
- Company name, address, logo and footer from the POS Profile / company, cached in the till copy.
- Printed through the browser like today (the stores auto-print to thermal printers; kiosk printing
  config is unchanged).

### 5.14 Pesepay (decision 16)

Pesepay links the gateway payment to the draft invoice name (`pesepay_pos.js:340-353`) and re-checks
it in `before_submit` (`pesepay/hooks.py:59-66`). So:
- A sale paid with Pesepay **bypasses the outbox** and uses the native draft → submit flow.
- The Pesepay button is disabled while the till is Offline or Degraded ("Pesepay needs internet").
- The shim still applies the false-success fix to that path: after the native submit returns, it
  re-reads the invoice and shows the summary only if `docstatus = 1`; otherwise "Not confirmed —
  checking" and re-checks, never a silent success. Its draft is the one remaining server draft.

### 5.15 Safety, upgrades, rollback (from counter-cache rev 2)

- **Self-check at boot**: verifies every POS internal it wraps still exists with the expected
  shape; any mismatch → full passthrough + visible banner + server log. Never a broken till (L22).
- **Chaining**: install after `pos_expenses`' patch; chain only the handler captured; never wrap
  `frappe.require`; re-install after a later patcher returns.
- **Kill switch**: `outbox_mode = Off` server-side; plus a per-device local switch that works offline.
  Turning the app off never discards outbox entries: pending entries keep syncing in passthrough mode.
- Till copy entries stamped with app version + POS asset hash; mismatch → discarded.
- Boot marker in console + a verifiable flag so a silently-not-loaded shim is detectable.
- Other patches on this POS page to coexist with: `pos_expenses` (guards
  `Payment.prototype.init_component`, wraps `frappe.require`, `pos_extension.js:48-57, 117-121` —
  install after both), `awesome_butchery` quick-quantity dialog (`pos_quick_qty.js`, edits
  `cur_pos.frm.doc.items` directly — the cart guard must observe, not assume it owns every change).

## 6. Carried over from counter-cache rev 2

Write-feeding reads are never served from cache **while online**; Past Orders is live-first and
never shows a stale list as proof that a sale is absent; identity-scoped caches cleared on user
switch; jqXHR contract; chaining rule; version stamping; uninstall procedure (`_page:point-of-sale`
localStorage). Its "no custom fields / no doc_events" rule is **dropped** — settings and search
need custom fields.

## 7. Research lessons → where handled

| Lesson | Handled by |
|---|---|
| L1–L3 framework/event streaming | Approach A, single server (§4) |
| L4 offline boot | Phase 2; phase 1 keeps sales safe across reloads (§5.5, §5.6) |
| L5 localStorage limits | IndexedDB only |
| L6 cache-clear loss/fraud | journal + export, `till_wiped` warning, seq gaps (§5.2, §5.6) |
| L7, L18 duplicates | UUIDv7 PK idempotency, one ID per sale (§5.3) |
| L8 poison invoice blocks queue | per-entry transactions + held state (§5.6, §5.9) |
| L9 silent missing invoices | gap-free seq + `seq_gap` warning |
| L10 giant batches | 1–5 per call, per-entry acks |
| L11, L13 (no recovery UI) | dashboard actions (§5.10) |
| L14, L19 stale stock blocks sales | fail open + `negative_stock` warning |
| L15 returns | online only (decided) |
| L16 consolidation gaps | closing gate: no session closes while a till may hold unsynced sales (§5.11) |
| L17 "enqueue after print" ≠ durable | sale committed to IndexedDB before print |
| L20 offline customer search | local index |
| L21 converged design | IndexedDB + stable client IDs (adopted); SW shell is phase 2 |
| L22 upgrade churn | self-check + passthrough (§5.15) |

## 8. Acceptance (re-use `pos-netlab`)

The harness (`pos-netlab/`, see its memory note) is the acceptance suite, re-run with the app on:
- F1–F12, P0–P3, R1–R2, B1–B3, RT1–RT2: **zero** FALSE_SUCCESS, DUPLICATE, ORPHAN_DRAFT,
  WRONG_ITEMS; no hangs.
- 60-basket soak, patchy + flapping: every basket either completes (online or offline) or is
  explicitly refused with the cart intact; reconciliation: every completed basket = exactly one
  submitted POS Invoice with matching items and payments; till seq contiguous.
- Offline: 2 h fully off with offline mode on → all sales sync after reconnect, none duplicated,
  time limit enforced.
- Reload mid-sale and mid-sync: nothing lost or duplicated.
- Wipe IndexedDB with waiting sales → `till_wiped` warning raised.
- Closing gate: closing (manual and `pos_auto_close`) refused while a till has waiting sales or is
  offline within its time limit; allowed once clear or timed out; a new opening refused meanwhile.
- Pesepay button disabled when offline; a Pesepay submit whose response is lost never shows success.
Note: `auto_add_item_to_cart` must stay 0 for the click-based harness (see FINDINGS caveats).

## 9. Open questions

None. Resolved 2026-12-18: negative stock (decision 15), late syncs prevented by the closing gate
(decisions 13–14, §5.11), Pesepay (16), restaurant app (17), invoice type (18).

## 10. Left to the builder

IndexedDB schema and quotas; exact timeouts and health thresholds; read allow-list; device code
scheme and "same till" heuristic; till-copy refresh cadence and size limits for weak devices; till
receipt layout; whether to cache simple pricing rules; retention period; how post-closing syncs
heartbeat interval; `closing_blocked` threshold; jqXHR wrapper implementation; tests (Python
`bench run-tests`, JS unit tests, netlab acceptance).
