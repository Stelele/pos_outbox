# POS under bad internet — findings (2026-12-18)

Site `posnet.localhost` (ERPNext 16.60.0, POS creates **Sales Invoices**), Till 1, 3-item basket
(Coke 2L, Bread Loaf, Sugar 2kg = $21.86). Each scenario drives headless Chrome through
`fault_proxy.mjs` and acts like a cashier: waits for the screen to settle, retries checkout or
Complete Order once, then the database is checked directly. Evidence is in `runs/<scenario>/`
(screenshots, `result.json` with timeline, console and proxy log).

## Results

| Scenario | What happened | DB |
|---|---|---|
| P0 healthy | OK | 1 submitted |
| P1 strained (400ms±300 + 3G throughput) | OK, slow; JS TypeErrors in console | 1 submitted |
| P2 patchy (8% loss, jitter) | Completed, browser errors | 1 submitted |
| P3 flapping | Item 3 never added; checkout never opened | nothing saved |
| **F2 submit request lost** | **"POS invoice … created successfully" + order summary shown** | **Draft only** |
| **F8 offline at submit, back 15s later** | **Same: success toast + summary** | **Draft only** |
| F1 submit response lost (server committed) | Recovers, shows summary | 1 submitted (correct, by luck) |
| F3 submit hangs | No feedback, request never times out | Draft only |
| F4 checkout save response lost | Retry saves a second copy | 1 submitted + 1 orphan draft |
| F5 checkout save hangs | Payment screen never opens, no timeout | nothing |
| F6 item details request lost | Nameless cart rows with prices; checkout blocked by "Missing Fields: Item Name, UOM Conversion Factor, Income Account" | nothing |
| F7 item details request hangs | Request never times out, checkout never opens | nothing |
| F9 offline for whole basket | Cart panel says "No items in cart" while the form holds 2 items; search silently shows the whole catalogue | nothing |
| F10 double-click submit (slow link) | Only one submit; JS TypeErrors | 1 submitted |
| F11 reload on payment screen | Cart gone after reload | 1 orphan draft |
| R1 fast scanning, healthy link | Intermittent: in 1 of 2 runs (ACC-SINV-2026-00009) **2 of 3 items silently dropped and the invoice was submitted for $0.71 instead of $21.86**; the other run was correct | 1 submitted, sometimes wrong total |
| R2 fast scanning, strained link | 3rd item dropped, checkout blocked by Missing Fields | nothing |
| F12 cold load while offline | Browser error page, no offline shell | — |

## The three that cost money

### 1. A failed submit is reported as success (F2, F8). Root cause is in frappe core
- `frappe/public/js/frappe/request.js` `.fail()`: status 0 (connection dropped or reset, or offline)
  has no handler, so it calls `opts.error_callback(xhr)` with the raw jqXHR.
- `frappe/public/js/frappe/form/save.js` passes that straight to `callback(r)`.
- `form.js` `validate_and_save` → `after_save(r)` only checks `r.exc`. A jqXHR has no `exc`, so it
  is taken as a success. `savesubmit`'s callback then resolves, and
  `pos_controller.js:450 submit_invoice` shows the summary and "created successfully".
- Effect: the customer pays and leaves, the receipt can be printed, the invoice stays Draft, there is
  no stock movement, and the till doesn't balance at closing. Plausibly the intermittent issue you've been seeing.

### 2. Items vanish when scanned quickly (R1, R2, P3)
- `pos_controller.js:695 on_cart_update` is not serialized. `frappe.dom.freeze()` is only a visual
  overlay, and barcode input (`onScan`) and keyboard events still get through it.
- Each item add sends the whole doc to `run_doc_method` (`reset_item_details`), and the reply
  replaces `frm.doc`. A reply that left the browser before the next item was added drops that row.
  A slower link widens the window.
- Effect: undercharging, with an invoice that looks normal.

### 3. Requests can hang with no way to recover (F3, F5, F7)
- frappe.call has no timeout. A request whose response never arrives keeps `ajax_count`
  above 0 forever. The cashier gets no error and no retry, and the only way out is a reload,
  which loses the cart (F11) and leaves orphan drafts (F4, F11).

## Caveats
- One run per scenario. P1/P2/P3 involve randomness and need repeats.
- The harness's "no summary after submit" note fires early on slow links (P1, P2), so check the
  DB column, not the error count.
- The "Confirm" title reported in `open_modals` is a leftover hidden dialog node in most runs, not
  a visible prompt. In F2 it *is* visible over the success summary (see screenshot).

## Round 2: repeats, soak, batch/serial, realtime, closing (2026-12-18)

### Repeat rates (clean runs, one runner at a time)
| Scenario | Runs | Outcome |
|---|---|---|
| P1 strained | 10 | 10 OK |
| P2 patchy (8% loss) | 10 | 1 OK, 6 no sale (Missing Fields after one lost item-details request), 2 orphan draft, 1 wrong total (search request lost, so Sugar never appeared and the basket went through without it) |
| P3 flapping | 4 (stopped early, ~8 min a run) | 4 no sale |
| R1 fast scanning, healthy | 10 | 10 OK (the round-1 $0.71 invoice did not reproduce) |
| R2 fast scanning, strained | 10 | 6 no sale, 4 wrong total/items. In #0 and #2 the timeline shows items present in the form and then gone (#2: 3 items at checkout, 2 at payment, submitted $21.15) |
| B1 batch + serial items, healthy | 3 | 3 OK |
| B2 batch + serial, patchy | 3 | 1 OK, 2 no sale |
| B3 batch + serial, item request lost | 3 | 1 OK, 2 no sale |
| RT1 websocket down, HTTP up | 3 | 3 OK: selling does not depend on the websocket |

### Soak: 60 baskets, 1-15 lines, cash/EcoCash/split, 5 hours
Baskets 0-29 on patchy, 30-59 on flapping (up 8-30s, down 2-15s). Each basket is checked against the DB.
- **7 of 60 reached the receipt screen.** 53 got stuck before payment: a lost item-details request
  (Missing Fields) or a lost search request. Nothing re-sends either one, so with about 1 request in 12
  lost, a basket of more than one or two lines almost never gets through.
  The flapping link did no better than patchy (3 of 30).
- **#31 (flapping): false success, nothing in the DB.** The receipt screen was shown for $9.75; the invoice
  was never saved (`new-sales-invoice-…`, docstatus 0, dirty). Same mechanism as F2/F8, now in an organic run.
- **#7 (patchy): receipt shown, then a submitted invoice plus an orphan draft** (ACC-SINV-2026-00102
  submitted, 00101 left in Draft).
- #4/#7: the doubled lines were a harness artifact. `auto_add_item_to_cart` was on for the barcode
  probe, and the harness clicked a single search result that had already been auto-added. Now set back to 0.
  The POS does still keep two separate rows when the same item is added while the first row's
  details are still loading.

### First scan after "New Order" is lost (healthy link)
Real keyboard-wedge scanning with auto-add on. Shows how many scans were kept, at each delay after pressing New Order:

| | 300ms | 800ms | 1.5s | 3s |
|---|---|---|---|---|
| healthy | 0/3 | 0/3 | 2/3 | 3/3 |
| strained | 0/3 | 2/3 | 3/3 | 3/3 |

Likely cause: `new_order` → `toggle_components(true)` → `item_selector.set_search_value("")` clears the
scan that was just typed. The cart simply lacks the item, which is easy to miss at a busy till.

### Closing the session
- **Drafts are silently left out of the closing.** Preview after a day of tests: 83 submitted invoices
  ($1,812.70) included, and 23 drafts ($442.89) ignored. `build_invoice_query` takes docstatus 1 only, and the
  closing submits with no warning. Money taken through a false success (F2/F8, soak #31) therefore never
  shows in the closing: the drawer is over by that amount, with no record of why.
- **Session closed while the till's websocket is down (RT2):** the till gets no "POS Closed" notice. The
  cashier rings up items, and checkout is refused by the server with "POS Opening Entry Missing" (safe:
  nothing gets saved). When the socket comes back the missed notice is **not** re-delivered.
- Control (socket up): the "POS Closed, please refresh" dialog appears within seconds.

### Harness caveats
- Until the Origin fix, the browser's websocket never connected through the proxy. Same-origin polling sends
  no `Origin` header, and frappe's socket auth rejects it; production nginx adds one. Round 1, the repeats and
  the soak therefore ran with no websocket. RT1 shows selling doesn't need it, so those results stand,
  but RT1/RT2 and the closing control were re-run after the fix.
- For about 45 minutes two runners overlapped and polluted the first R1/R2/B results; those were thrown away and
  re-run. There is now a lock file (`runs/.lock`).
- The soak was cut from 200 to 60 baskets: stuck baskets wait for timeouts, so 60 took 5 hours.
- On patchy and flapping links the harness does not re-type a search whose request was lost; a real
  cashier would, so the "stuck" rate is a worst case for that step.

## Fix candidates
1. Treat status 0 as a failure: in frappe `save.js`/`after_save`, or have the POS check the returned
   doc's `docstatus` before showing the summary. This removes the false successes (F2, F8, soak #31).
2. Retry or re-fetch failed item-details / pricing requests, and fill in missing row fields
   before checkout instead of blocking with Missing Fields (P2, P3, soak).
3. Serialise `on_cart_update` and buffer scanner input during New Order (R2, first-scan loss).
4. Client timeout plus an "offline, retrying" banner (F3, F5, F7).
5. Show drafts in the POS closing (or block closing while session drafts exist); re-check opening
   status when the socket reconnects (RT2).

## With pos_outbox 1a (2026-12-19)

Release 1a acceptance on `posnet.localhost` with POS Settings `outbox_mode = Safe`,
`invoice_type = POS Invoice`, Stock Settings `allow_negative_stock = 1`, and `pos_expenses` +
`pos_auto_close` installed. The final bundle was built with `bench build --app pos_outbox` before
these runs.

### Browser acceptance — `outbox_acceptance.mjs`

Each scenario launches a fresh browser through the fault proxy and reconciles the UI outcome
against the POS Invoice, POS Outbox Entry and device session rows.

| Scenario | Chrome | Firefox |
|---|---|---|
| F2 submit response lost | OK | OK |
| F8 offline at submit then back | OK | OK |
| F4 checkout save response lost | OK | OK |
| F11 reload on payment | OK | OK |
| F10 double-click Complete Order | OK | OK |
| F3 submit hangs | OK | OK |
| F5 checkout save hangs | OK | OK |
| F7 item add hangs | OK | OK |
| R2 fast scanning strained | OK | OK |
| first scan 300 ms after New Order | OK | OK |
| reload mid-cart | OK | OK |
| session expired with 1 pending sale | OK | OK |
| closing gate via `can_close` | OK | OK |
| **Tally** | **13/13 OK** | **13/13 OK** |

Firefox note: the first Firefox run on 2026-12-19 ended 12/13 — `session-expired-with-pending-sale`
failed after 20 s with the "Sending" modal still showing and no "Session Expired" prompt nor any
invoice created. An immediate rerun passed 13/13; the failure was not reproduced. Treat that
scenario as having shown one intermittent failure.

### Existing netlab suite — `scenarios.mjs` and `day.mjs`

`node scenarios.mjs '^(P|F|R)' 3` completed with **no `FALSE_SUCCESS`, `DUPLICATE`,
`ORPHAN_DRAFT`, `UNTRACKED_INVOICE` or `WRONG_ITEMS`** in any run:

| Scenario | 3-run tally |
|---|---|
| P0 healthy | OK ×3 |
| P1 strained | OK ×3 |
| P2 patchy | OK ×1, NO_SALE ×2 |
| P3 flapping | OK ×1, NO_SALE ×2 |
| F1 submit response lost | OK ×3 |
| F2 submit request lost | OK ×3 |
| F3 submit hangs | OK ×3 |
| F4 checkout save response lost | OK ×3 |
| F5 checkout save hangs | OK ×3 |
| F6 item add request lost | OK ×3 |
| F7 item add hangs | OK ×3 |
| F8 offline at submit then back | OK ×3 |
| F9 offline whole basket | NO_SALE ×3 |
| F10 double-click submit strained | NO_SALE ×3 |
| F11 reload while payment | NO_SALE ×3 (stops before submit) |
| R1 fast scanning healthy | OK ×3 |
| R2 fast scanning strained | OK ×3 |
| RT1 socketio down (regex extra) | OK ×3 |
| F12 cold load offline | NO_SALE ×3 |

**Caveat:** this `scenarios.mjs` run predates the final two bundle-only tweaks (heartbeat
device-auth recovery and the 5 s item timeout). The `outbox_acceptance.mjs` table above is on the
final bundle.

`node day.mjs 30 7` — **NOT completed.** The run was stopped after 2 of 30 baskets because each
bad-link basket takes minutes. The two completed baskets (#0 and #1) both reconciled **OK**
(`ACC-PSINV-2026-00196` and `ACC-PSINV-2026-00197`: exact items, quantities and totals). The
remaining 28 baskets were not run, so the 30-basket day soak is not a passed result.
