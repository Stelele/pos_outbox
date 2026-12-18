# Adversarial review 2 — Frappe/ERPNext internals (2026-12-18)

Reviewer role: Frappe v16 / ERPNext internals, checked against code. Target: `../2026-12-18-pos-outbox-design.md`.
Verdict: "online-safety half (outbox, UUID idempotency, transport timeouts) is sound; offline half not buildable as written until B1–B3 and the M-items on drafts, summary/print, owner and held-after-closing are designed."
Coordinator verification: B1 (`pos_invoice.js:115-139` `frm.call("set_missing_values")`; `transaction.js:775-792` `process_item_selection` server call) and B3 (`accounts_controller.py:1416-1418` `apply_pricing_rule_on_items` during validate) confirmed.

## BLOCKING
- **B1 The native page needs the server for every step of a sale.** New Order → `set_missing_values` server call (`pos_invoice.js:115-139`); on failure `run_serially` (`pos_controller.js:565-572`) never unfreezes. Item add → `run_doc_method process_item_selection` (`transaction.js:775-792`; default reactivity `selling_settings.json:311-314`), server runs `calculate_taxes_and_totals` (`transaction_base.py:376-412`). Qty change → `apply_price_list`/`apply_pricing_rule` (`transaction.js:1828-1837, 2262-2272`). Customer → `get_party_details` (`pos_invoice.js:141-160`). Fix: explicit **offline responder** in the transport answering a listed set (`set_missing_values` from a per-profile template captured online; `process_item_selection`, `apply_price_list`, `apply_pricing_rule`, `remove_pricing_rule_for_item` from the till copy + client `calculate_taxes_and_totals`; `get_items`, barcode, `get_party_details`), each reply carrying the `docs` payload `request.js:281-283` syncs. Acceptance: 3 consecutive offline sales including New Order.
- **B2 Gate "clear" has no freshness.** Clear requires `last_seen` within ~2 heartbeat intervals, else `last_seen + limit`. Contact = heartbeat ack only on both ends, using server timestamp; store limit held at that contact.
- **B3 Server re-applies pricing rules on insert.** `set_missing_values(for_validate=True)` (`accounts_controller.py:315`) → `apply_pricing_rule_on_items` overwrites rate/discount or adds free items (`:1336, 1418-1470`); `taxes_and_totals.py:219-238`; `item_tax_rate` always overwritten (`:1365`). Total up → `validate_full_payment` "Partial Payment" (`sales_invoice.py:1402-1416`) → held; down → larger change (`pos_invoice.py:578-592`). Fix: offline entries without `pricing_rules` → `ignore_pricing_rule=1`; compute would-be server price separately for `price_mismatch`; define server total ≠ paid (write-off vs hold); don't strip rules from online sales.

## MAJOR
- **M1 Online validation errors would become held sales.** `interactive` flag on first online attempt: permanent error → terminal `rejected`, no warning, returned to till, cart kept, next try new UUID. Only offline-completed (receipt printed) sales can be held.
- **M2 Drafts still exist.** Pesepay `pay_now` → `frm.save()` (`pesepay_pos.js:339-353`); coupon → `frm.save()` (`pos_payment.js:329`); New Invoice "Save Changes…" (`pos_controller.js:274, 282`); Past Orders Edit Order (`:499-508`). Fix: intercept `Controller.save_and_checkout`, not `frm.save`; `savesubmit` of a saved draft (`!__islocal`) → native path + false-success fix (or ingest with `existing_draft`); block offline Complete Order when a Pesepay mode has an amount (typed amounts possible, `invoice.py:193-198`).
- **M3 Summary/print after intercept.** `pos_controller.js:450-458` and pos_expenses `submit_invoice_once` (`pos_extension.js:97-112`) expect `savesubmit` → `frm` with submitted doc; summary reads `frm.doc` (`:556-559`); auto-print by name (`pos_past_order_summary.js:255-264, 409-411`). Online ack must return full doc → `frappe.model.sync` → swap frm. Offline: native summary would print `/printview?name=new-pos-invoice-…`, call `get_returned_qty`/Customer `get_value` (`:103, :128, :415`), and `new_invoice_event` may `frm.save()` it (`pos_controller.js:269-283`). Fix: dedicated offline summary, suppress native print, reset with `make_new_invoice`.
- **M4 Owner decides closing inclusion** (`pos_closing_entry.py:494, 126-128`). Ingest sets `owner` = entry's user / opening user.
- **M5 Held vs closing undefined; both choices break** (`sales_invoice.py:1418-1459`; `check_open_pos_exists` `pos_opening_entry.py:40, 83`). Held does not block closing; post-closing release path (Sales Invoice `is_pos`+`update_stock`, or into current session with note).
- **M6 Savepoint ingest unsafe.** Callbacks survive savepoint rollback (`database.py:1251-1253`); `message_log` leaks; pos_expenses `stock_guard.py:188` commits inside `before_submit` when negative stock is off (skipped at `:447`). Fix: one entry per transaction, `frappe.clear_messages()`, refuse non-Off mode unless `allow_negative_stock`, classify busy/lock-wait/deadlock/1040 as transient.
- **M7 Safe-mode "NOT recorded" can be false.** Void tombstone with same UUID; message "unknown — do not hand over goods".
- **M8 Cart mirror cleared in the same IndexedDB transaction as the outbox write**, else reload re-sells a committed sale.

## MINOR
1. Past Orders `till_receipt_no` search needs `override_whitelisted_methods` for `get_past_order_list` (`point_of_sale.py:411`); default "Draft" filter (`pos_past_order_list.js:80`) now empty; waiting sales need a local list + till reprint.
2. Opening validate hook redundant (native refuses); hook `before_cancel` on the blocked opening instead.
3. pos_expenses removes the menu (`pos_extension.js:132`); patch `Controller.prototype.close_pos`.
4. Hook point: define one (e.g. `defineProperty` trap on `erpnext.PointOfSale.Controller`); patches prototype-level (page refresh rebuilds components).
5. awesome_butchery sets qty via `frappe.model.set_value` (`pos_quick_qty.js:48`) and re-runs `.off("click", ".item-wrapper")` every 500 ms (`:135-136, :181`).
6. Run skipped client hooks (`validate`, `before_submit`, `check_mandatory`) before snapshot.
7. Disable offline: loyalty, coupons, serial/batch items, new customers.
8. Heartbeat cost negligible; write `last_seen` to cache or `db.set_value(update_modified=False)`; 500/1040/SessionStopped → Degraded.
9. Search edits: guard with `has_field`; exact/prefix match, not `%term%`.
10. Clamp posting time to server now (`pos_closing_entry.py:499-500`).
11. awesome_dashboard's own sessions (`api/refunds.py:174-260`) hit the closing hook: pass profiles with no devices.
12. `frappe.call` wrapper: retries must not double-fire `always`/`error`/cleanup; offline toast on every call (`request.js:32-41`).

## Confirmed as designed
UUID autoname/native uuid column; backdated sales inside an open session accepted (`sales_invoice.py:1441-1452`); `allow_negative_stock` skips client and pos_expenses stock guards; pos_auto_close logs errors every 5 min; Pesepay links payment to draft name.
