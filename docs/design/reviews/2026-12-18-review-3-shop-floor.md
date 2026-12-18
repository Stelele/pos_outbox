# Adversarial review 3 — shop floor, operations and fraud (2026-12-18)

Reviewer role: retail operations / loss prevention in markets with unreliable power and internet. Target: `../2026-12-18-pos-outbox-design.md` + dashboard handover.
Verdict: "duplicate/false-success engineering is sound, but on the shop floor it will lose real sales on the first load-shedding evening (B1, B2, B4) and lets a dishonest cashier skim undetected (B3 + a closing that never counts cash)."
Coordinator verification: `pos_auto_close/tasks.py:53-55` sets `closing_amount = expected_amount`, `difference = 0` (no drawer count ever); `pos_expenses/api.py:212` reprint filter `docstatus = 1` (unsynced sales not reprintable) — both confirmed.

## BLOCKING
- **B1 "Timed out" closes sessions that still have known unsynced sales.** Router down 16:00, 14 offline sales, power dies 17:30; last heartbeat may have said waiting=3; at 20:00 the gate times out and auto-close closes; next morning all 14 held, Release fails forever. Fix: timed-out device clears only if last heartbeat said waiting=0 *and* it was online then; dashboard **"Force close — I accept late sales may arrive"** (audited; also covers dead/stolen till); late-sale route into the current open session flagged `late_sale` with original time (Release uses it); on boot with an outdated opening: sync then close immediately.
- **B2 Power cut after print loses the sale.** Chrome IndexedDB default relaxed durability; best-effort storage evictable. Fix: `{durability:'strict'}`, print after `oncomplete`; `navigator.storage.persist()` at registration; refuse offline mode if persistence denied or incognito; acceptance test pulls the plug after print.
- **B3 Undetected loss paths.** Incognito/second browser registers as new device, sells offline, window closed → nothing detected; DevTools tail truncation; wipe before sync with a perfect auto-closed balance. Fix: **device approval** (new device sells online only until owner approves remotely; new device in a profile = alert); **Chrome policy on tills** (DevTools off, incognito off, no history deletion, kiosk, non-admin account); quantified exposure in `till_wiped`/`seq_gap`; **blind cash count** entered by cashier at close (stored locally, sent later).
- **B4 The commonest outage kills the page.** Load-shedding reboots the till / cashier presses F5 → phase 1 can't boot offline → paper/memory sales. Fix: `beforeunload` guard + chip "Do NOT refresh or switch off — 12 sales not sent"; rollout: UPS on till + router + printer; numbered manual receipt book as official fallback + "enter manual sales" screen afterwards (`manual_sale`, book-number gaps warned).

## MAJOR
- **M1 Degraded is the worst state.** 15 s timeouts + serialised scans → 30–60 s stalls on a 30-item basket. Fix: item/stock reads 2–3 s timeout then till copy (provisional); don't block the next scan on the server when the item is in the till copy.
- **M2 Printing via server; no offline reprint.** printview 500s under the RCA's connection cap → no receipt → rung again (real double sale). Fix: render every receipt locally (invoice no once acked; printview optional); till "Reprint last receipt" from the outbox, "COPY n" + synced reprint count; pos_expenses reprint prints "REPRINT" and logs.
- **M3 Alert fatigue.** Two tiers: money-at-risk (wiped, gap, held, late, undercharge, clock tamper, unapproved device, time limit approaching) → push (WhatsApp/email) + badge; informational → daily digest grouped, auto-close after N days. Add `cashier` + `amount` to warnings; each warning says what to do; signal "T1 offline while T2 online at same store".
- **M4 Rule C as cover for rate tampering.** Rule C only for offline sales; online disagreement returned to the till; enforce POS Profile `allow_rate_change`/`allow_discount_change`/max discount at ingest; record mismatch direction; manual undercharge = high-severity `rule_violation`.
- **M5 Unfixable holds.** Tolerance for rounding (flagged); "Release accepting till's figures" (confirm + audit).
- **M6 Returns with an unsynced/held receipt.** Refund/reprint search also looks in POS Outbox Entry ("received from till, held"); Past Orders shows unsynced; receipt footer explains returns.
- **M7 Time limit stops mid-queue.** Warnings at 60/30/10 min; push `time_limit_approaching` at 30; grace for the cart in progress; stop message "Connect the phone hotspot to continue".
- **M8 Staff go home at closing.** Message: "Leave this computer ON and connected"; heartbeat carries `waiting_amount`; dashboard "T1 went silent 18:07 with 3 waiting ($45)".
- **M9 Offline non-cash payments unverifiable.** Require reference no. for non-cash offline; flag reused references; dashboard list of offline non-cash by mode to check against EcoCash/bank statements.
- **M10 Cashier wording.** "Slow internet — keep selling"; "No internet — keep selling, receipts print as T1-…"; "Not recorded — give the money back, do not hand over goods"; "30 min left offline — connect hotspot".

## MINOR
- Clock/sleep: monotonic clock pauses in sleep; persist highest-time-seen; backwards clock → `clock_tamper` + stop offline.
- Pesepay: disable only when Offline; warn in Degraded.
- Never reuse device codes.
- Heartbeat load at peak: skip after successful ingest; slow when idle.
- One POS tab per device (Web Locks).
- No money limit → auto-export offline journal every N offline sales.
- Check native Save as Draft/hold doesn't create server drafts.
- Shared logins make attribution meaningless → per-cashier logins or PIN.
