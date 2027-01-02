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

## With pos_outbox 1b (2026-12-27)

Release 1b acceptance on `posnet.localhost` at `0b4f025` with the bundle built by
`bench build --app pos_outbox`: POS Settings `outbox_mode = Safe + offline selling`,
`invoice_type = POS Invoice`, Stock Settings `allow_negative_stock = 1`, Till 1 POS Profile
`auto_add_item_to_cart = 0`, one offline slot and a short configured offline time limit for the
runtime scenarios.

### Offline acceptance — `offline_acceptance.mjs`

Both browsers passed 12/12 with the seed written to each summary JSON (runs are replayable).
Firefox ran with seed **12345** after `0b4f025`; the final Chrome rerun on `89c7758` used seed
**929014796** (`runs/offline-acceptance-chrome/`). Each scenario launches a fresh browser, drives
the real POS through the fault proxy and reconciles the UI outcome against POS Outbox Entry, POS
Invoice and device session rows in the database.

| Scenario | Chrome | Firefox | Reconciled result (both browsers) |
|---|---|---|---|
| 1 three offline sales incl. New Order | OK | OK | 3 cash sales offline, till receipts `T…-000001`–`T…-000003`, 3 server entries accepted (seq 1–3), exactly 3 POS Invoices, no duplicates; expected `negative_stock` warnings |
| 2a crash after server commit | OK | OK | reload before ack: exactly 1 invoice, no duplicate |
| 2b crash before print | OK | OK | entry survived IndexedDB write, receipt reprinted (`reprint_count` 1), exactly 1 invoice |
| 2c crash after print | OK | OK | strict durability kept the entry; synced once, exactly 1 invoice |
| 3 offline card blocked | OK | OK | exact message `Card and EcoCash need internet — take cash or wait.`, 0 local entries |
| 4 time limit stop | OK | OK | first queued sale synced; selling stopped with `Offline too long — connect the hotspot to continue.`, then drained once |
| 5 sleep does not stretch limit | OK | OK | mid-run `Offline — 30 min left. Keep selling.` with 30 min left after a 1 h wall-clock jump; limit reached |
| 6 clock set back | OK | OK | chip `Till clock was changed — connect the hotspot to continue.`, tamper state persisted, one deduped `clock_tamper` warning, offline sale refused |
| 7 slot gating | OK | OK | A slot 1; B online-only + `device_extra` 1; C takeover 1; A released; D persist denied → slot 0 and persisted 0 |
| 8 till copy stamp | OK | OK | tampered copy discarded, offline selling unavailable, outbox untouched; sale later synced once |
| 9 export/import | OK | OK | 2 exported, server accepted 2, replay accepted 2, fresh browser 2 entries, exactly 2 invoices |
| 11 upgrade with 50 waiting | OK | OK | 50 pending before upgrade/reload → 50 server entries → 50 invoices, exactly once |
| **Tally** | **12/12 OK** | **12/12 OK** | Chrome seed 929014796; Firefox seed 12345 |

Scenario numbering skips 10 because the Firefox lockdown trial is run separately below.

Firefox headless note: `window.print()` blocks a headless Firefox without a print target, so the
harness sets `print.always_print_silent: true` in `pos-netlab/lib.mjs` for Firefox.

### Existing 1a acceptance after 1b

`outbox_acceptance.mjs`:

| Browser | Tally | Note |
|---|---|---|
| Chrome | **13/13 OK** | all scenarios reconciled |
| Firefox | **13/13 OK** | clean rerun |

First Firefox pass was 12/13: `session-expired-with-pending-sale` failed after 65 s because the
harness re-login `POST /api/method/login` returned 500 (server logged `Form Dict {'usr':
'Administrator'}`), so the queued sale stayed pending ("Not confirmed", 0 invoices, 0 entries).
An isolated rerun of that scenario and a full clean Firefox rerun both passed 13/13; this matches
the intermittent Firefox failure seen once in 1a. Run browser suites and
`bench run-tests` one at a time — overlapping them can cause transient DB lock/login errors.

`node scenarios.mjs '^(P|F|R)' 3` (Chrome default): **no `FALSE_SUCCESS`, `DUPLICATE`,
`ORPHAN_DRAFT`, `UNTRACKED_INVOICE` or `WRONG_ITEMS`** in any run.

| Scenario | 3-run tally |
|---|---|
| P0 healthy | OK ×3 |
| P1 strained | OK ×3 |
| P2 patchy | OK ×3 |
| P3 flapping | OK ×2, NO_SALE ×1 |
| F1 submit response lost | OK ×3 |
| F2 submit request lost | OK ×3 |
| F3 submit hangs | OK ×3 |
| F4 checkout save response lost | OK ×3 |
| F5 checkout save hangs | OK ×3 |
| F6 item add request lost | OK ×3 |
| F7 item add hangs | OK ×3 |
| F8 offline at submit then back | OK ×3 |
| F9 offline whole basket | OK ×3 (1b offline selling; 1a was NO_SALE ×3) |
| F10 double-click submit strained | OK ×3 |
| F11 reload while payment | NO_SALE ×3 (stops before submit, as in 1a) |
| R1 fast scanning healthy | OK ×3 |
| R2 fast scanning strained | OK ×3 |
| RT1 socketio down | OK ×3 |
| F12 cold load offline | NO_SALE ×3 (as in 1a) |

`node day.mjs 30 7` was **not** rerun for 1b. The 1a run completed only 2 of 30 baskets (both OK),
so the 30-basket day soak remains **incomplete**.

### Firefox lockdown trial (Firefox 162.0.2, full policy)

Trial copy of Firefox with the full `ops/firefox-lockdown/policies.json` copied to
`<firefox-install-dir>/distribution/policies.json` and a fresh profile. The full-policy trial
script is `pos-netlab/lockdown_full_trial.py`; the temporary same-origin probe page was deleted
after the trial. Evidence: `pos-netlab/runs/lockdown-trial-full.json` and the screenshots
`runs/lockdown-trial-full-{policies,config,private}.png`.

- **Policies applied:** `about:policies` screenshot shows all 10 policies **Active**:
  `DisablePrivateBrowsing`, `DisableDeveloperTools`, `SanitizeOnShutdown` (`Locked: true`; Cache,
  Cookies, Downloads, FormData, History, Sessions, SiteData, OfflineApps all `false`),
  `BlockAboutConfig`, `BlockAboutProfiles`, `BlockAboutAddons`, `DisableProfileRefresh`,
  `DisableForgetButton`, `DisableSafeMode`, `ExtensionSettings` `*`.
- **Blocked pages:** screenshots of `about:config` and `about:privatebrowsing` under the full
  policy both show a tab titled **Blocked Page** (the same pages open normally in unmodified
  Firefox).
- **Automation caveat:** `DisableDeveloperTools: true` also disables Firefox's WebDriver/Marionette
  remote agent, so Puppeteer cannot attach under the full policy. The trial therefore loaded a
  temporary page from the site origin in Firefox headless; it loaded the real POS in a same-origin
  iframe, logged in as Administrator, wrote markers, called `navigator.storage.persist()` and
  sent the results to a local HTTP listener, then Firefox restarted on the same profile.
- **Site data and outbox survive restart:** after restart the `localStorage` marker still had its
  value, the IndexedDB database `pos_outbox` (`cart`, `entries`, `meta`) still existed and the
  `meta` marker read back; the logged-in session survived (`Administrator`). The POS iframe loaded
  in `Safe + offline selling` (`registered: true`, `till_copy_ready: true`). The trial created no
  offline sale, so `entries` count was 0; real pending-entry survival across restart/crash is
  covered by offline acceptance scenarios 2a–2c in Firefox.
- **Persistent storage result:** `navigator.storage.persisted()` was `false` before and after;
  in headless Firefox with a fresh profile `navigator.storage.persist()` did not resolve within
  8 s (recorded as `{pending_prompt: true}` — Firefox waits on its persistent-storage permission
  prompt, which headless has no UI to accept). The POS state was therefore
  `persisted: false`, `offline_slot: false`, i.e. offline selling stayed **off** on that till.
  **Fallback:** on a normal interactive till accept Firefox's persistent-storage prompt (or grant
  it), then re-check `await navigator.storage.persisted()` is `true` before expecting an offline
  slot; never weaken the `persisted = 1` requirement. `navigator.storage.estimate()` reported
  ~825 MB quota / 122 KB usage in the fresh profile.

## With closing gate + offline stock fixes (2027-01-02)

Browser acceptance on `posnet.localhost` on branch `fix/closing-gate-offline-stock` (uncommitted
working tree), bundle built with `bench build --app pos_outbox`. POS Settings
`outbox_mode = Safe + offline selling`, `offline_time_limit_hours = 4.0`, Till 1 POS Profile
`auto_add_item_to_cart = 0`, one offline slot. Site setup for the run: `bench enable-scheduler`,
stock topped up for `Bread Loaf`, `Coke 2L`, `Sugar 2kg` (+500 each, `MAT-STE-2027-00001`) because
earlier runs had left `Bread Loaf` at -57 and the new offline stock guard correctly refused it;
day openings closed and reopened for the new local day (`POS-OPE-2027-00002` … `00004`).

### Fix acceptance — `pos-netlab/fixes_acceptance.mjs` (new harness script)

| Scenario | Chrome | Firefox | Reconciled result |
|---|---|---|---|
| A offline stock guard | OK | OK | `get_stock_availability` returns `[start, true, false]`; after one offline sale of `Premium Muffins 4s` it returns `[start-1, true, false]`; a second cart qty 50 is refused with `Not enough stock offline — Premium Muffins 4s has only {start-1} left.` and adds no outbox entry; the first sale syncs to `accepted` after reconnect |
| B closing ends session | OK | OK | Fresh online till heartbeat on an open session; submitting a POS Closing Entry ends the `POS Device Session` (`end_reason = closed`) and the closing entry submits |

Tally: Chrome **2/2 OK**, Firefox **2/2 OK**.

### Existing 1a suite — `outbox_acceptance.mjs`

| Browser | Tally | Note |
|---|---|---|
| Chrome | **13/13 OK** | first pass 12/13: `session-expired-with-pending-sale` did not show the re-login prompt (known intermittent); isolated rerun passed |
| Firefox | **13/13 OK** | first pass 12/13: `session-expired-with-pending-sale` did not sync after re-login (known intermittent; same as 1b); isolated rerun passed |

`closing-gate-can-close` passed in both full runs.

### Existing 1b suite — `offline_acceptance.mjs`

Chrome ran scenarios 1–9 and 11 (scenario 12 not part of the 1b 12/12 table):

| Result | Scenarios |
|---|---|
| OK | 1, 2a, 2b, 2c, 3, 4, 5, 7, 8, 11 (10/11) |
| FAIL | 6-clock-set-back, 9-export-import |

- `6-clock-set-back` passed at 23:34 (opening dated 2027-01-01) in an earlier run of the same
  code. After local midnight it fails because setting the browser clock back 2 h moves the date
  to the day before the new opening, so `goToPayment` never shows the payment screen. This is a
  run-time-of-day constraint, not a branch regression.
- `9-export-import` fails with `window.__pos_outbox.transferButtons` undefined: version-16 commit
  `c85ebef` (PR #6) removed the export/import toolbar buttons; the harness scenario still calls
  them. Server import is covered by Python tests.
- `12-rapid-succession` (added to the harness 2026-12-31) was not accepted: it fails after an
  offline sale with `selling screen not ready` (item list stays hidden).

Firefox ran the passable subset 1, 2a, 2b, 2c, 3, 4, 5, 7, 8, 11: **10/10 OK**. Scenarios 6, 9 and
12 were not run in Firefox because of the same constraints above.

Site state after the run: fresh opening `POS-OPE-2027-00004` is open; stock entry
`MAT-STE-2027-00001` and closing entries `POS-CLO-2027-00003` and `POS-CLO-2027-00004` remain in
the test site.
