# Adversarial review 1 — data integrity (2026-12-18)

Reviewer role: distributed systems / offline sync / financial integrity. Target: `../2026-12-18-pos-outbox-design.md`.
Verdict: "cannot ship as written; B1–B5 each can still lose or invent a sale; all fixable without changing the approach."
Coordinator verification: B1 (`pos_closing_entry.py:494` filters `owner == user`) and M4 (`frappe/model/mapper.py:190-203` copies non-`no_copy` fields) confirmed in code.

## BLOCKING
- **B1 Invoice owner.** Closing collects only `owner == closing.user` (`pos_closing_entry.py:494`; `validate_session_invoices_are_included` :212-219 uses the same query). Ingest under the dashboard owner's session (Release) or after a cashier switch on the browser creates invoices owned by the wrong user → never consolidated, no warning. Fix: entries carry `user` + `opening_entry`; ingest verifies user = opening's user (else hold) and creates as that user; outbox never cleared on user switch.
- **B2 Stale "clear" in the closing gate.** Heartbeat clear at 18:00:00, link drops 18:00:05, till sells, closing at 18:00:10 sees "clear". Normal at every cut-off. Fix: two-phase close — `closing_requested` on the opening; tills told to stop selling on it via heartbeat/ingest responses; device clear only if a heartbeat *after* the request acknowledged the stop with waiting=0, else wait `last_seen + limit`; ingest keeps accepting for it until closed.
- **B3 Held sales have no terminal state.** If held doesn't block closing, Release after close always fails (`sales_invoice.py:1418-1451`); if it blocks, one bad sale stops tomorrow's opening (L8 at session level). Fix: held does not block closing; terminal owner action "post into current session" (today's date, original time + till receipt no in fields), and a no-open-session path.
- **B4 Power loss + seq reuse.** IndexedDB default durability may report complete before fsync; load-shedding rolls back the entry and counter; next sale reuses `T1-000123` with a new UUID; no gap visible. Fix: `{durability: 'strict'}` and print only after `oncomplete`; server unique `(device, seq)` — same seq, different UUID → held + `seq_reuse`; drop in `highest_seq_created` across heartbeats → warning.
- **B5 Safe mode contradiction.** Entry minted before send, yet cashier told "NOT recorded". Kept → phantom sale later; discarded → false `seq_gap`, or server already ingested it. Fix: in Safe mode refuse before minting when known Offline; uncertain in-flight sale can only be exited by an explicit **Void** entry (next seq, references UUID): server cancels or records never-ingested + warning.

## MAJOR
- **M1 Time-limit guarantee unsound.** (a) `performance.now()` doesn't advance during suspend → use max(monotonic, forward wall-clock) elapsed; server flags till times after `last_seen + limit`. (b) monotonic anchor meaningless after reload → persist wall-clock rule, "never extend". (c) client/server anchor mismatch → client anchors at request *send* on exactly the calls that update `last_seen`; server adds margin. (d) limit lowered while offline → server uses max(limit delivered to device, current).
- **M2 One opening per device.** Track waiting/created/accepted per (device, opening); entries carry `opening_entry`; ingest holds an entry whose opening isn't the profile's current Open one.
- **M3 Two tabs / cloned profile.** Web Locks leader (one sender, one heartbeat, one selling tab); cloned device → unique `(device, seq)` + `device_clone` warning; device secret rotated by server.
- **M4 Unique `pos_outbox_id` vs returns/amend.** Mapper copies non-no_copy fields; amend copies even no_copy (`create_new.js:291`). Fix: `no_copy` on both fields, clear on `amended_from`, uniqueness via the outbox entry / docstatus<2 check, not a plain unique index.
- **M5 Savepoints ≠ own transactions.** `after_commit` callbacks survive savepoint rollback (`frappe/database/database.py:1249-1256`); deadlock rolls back whole InnoDB transaction. Fix: commit per entry; ack only after commit; DB-level error → no acks for that call.
- **M6 Error classes.** Explicit table: transient (lock wait, deadlock, timeout) vs permanent (validation) vs auth (401/403/CSRF → re-login, keep entries); retry cap converts to held + warning.
- **M7 Release races / stale till state.** `SELECT … FOR UPDATE` + state check; heartbeat responses push held-entry outcomes to the till; define whether held counts as waiting on the till.
- **M8 Storage eviction.** Require `navigator.storage.persist()` and quota check at boot, else disable offline selling + admin warning; detect ephemeral/incognito profiles; quota error on commit = hard fail before print.
- **M9 Concurrent duplicate UUID.** Second insert blocks on uncommitted PK up to `innodb_lock_wait_timeout` → worker pile-up (RCA). Fix: insert+commit as `processing` first, then `SELECT … FOR UPDATE NOWAIT`; concurrent duplicate gets "in progress" immediately.

## MINOR
- N1 device registration idempotent via client-generated device UUID.
- N2 sale time = anchor server time + monotonic elapsed (with M1a fallback), not till clock + offset.
- N3 posting time later than closing's now falls outside `get_session_invoices` (`pos_closing_entry.py:498-501`) → clamp to server now.
- N4 tail loss (sales after last heartbeat, then wipe) undetectable → state it; shorter heartbeat while offline sales pending.
- N5 §10 broken sentence; post-closing syncs need definition (see B2/B3).
