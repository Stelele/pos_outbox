# pos_outbox — design history and sources

Everything we read, measured, decided and rejected on the way to this app. Start with the design; the rest is evidence.

## design/
- `2026-12-18-pos-outbox-design.md` — **the design, rev 2 (approved 2026-12-19).** Decisions, releases, acceptance. Start here.
- `2026-12-22-pos-outbox-visual-guide-design.md` — the short design for the visual guide (screenshots + videos).
- `2026-12-18-pos-outbox-dashboard-handover.md` — what the erpnext-dashboard (awesome_dashboard) must show and call: warnings, owner actions, till status.
- `reviews/2026-12-18-pos-outbox-design-rev1.md` — rev 1 of the design, superseded by rev 2.
- `reviews/2026-12-18-review-1-data-integrity.md` — adversarial review: data loss, duplicates, IndexedDB durability.
- `reviews/2026-12-18-review-2-frappe-internals.md` — adversarial review: what Frappe/ERPNext actually does (owner, closing, pricing).
- `reviews/2026-12-18-review-3-shop-floor.md` — adversarial review: cashiers, owners, closing under real conditions.

## plans/
- `2026-12-19-pos-outbox-release-1a.md` — implementation plan for release 1a (14 tasks), shipped.
- `2026-12-22-pos-outbox-release-1b.md` — implementation plan for release 1b (offline selling, till copy/receipt, time limit, slots, export/import, Firefox lockdown), not executed yet.
- `2026-12-22-pos-outbox-visual-guide.md` — implementation plan for the visual guide, shipped.
- `HANDOVER.md` — where the work stands after release 1a and how to continue it.

## guide/
- `2026-12-22-pos-outbox-visual-guide.md` — setup walkthrough with screenshots, what the cashier sees, and the videos (a sale on a bad link, the owner view). Media lives in `media/` and `screenshots/`.

## background/
- `pos-offline-middleware-research.md` — the original research: why ERPNext dropped offline POS, 22 historical lessons (cited L#).
- `rca-fashions-pos-500s.md` — root-cause analysis of POS 500 errors at a live store.
- `pos-counter-cache-design.md` + `2026-11-21-pos-counter-cache.md` — earlier approved design and plan (never built), superseded; safety rules carried into §10 of the design.

## research/
- `sync-engine-lessons-report.md` — how Linear, CouchDB/Couchbase, Replicache, PowerSync, Firestore, Square/Toast/Stripe and others built sync, papers and failure case studies, mapped to this design (cited S§).
- `notes/` — the researchers' raw notes behind that report.

## ops/
- `ops/firefox-lockdown.md` (`docs/ops/firefox-lockdown.md`) — Firefox lockdown rollout guide (policy install paths, non-admin OS account, optional kiosk launch, verification, `navigator.storage.persist()` check). Policy file: `ops/firefox-lockdown/policies.json`.

## netlab/
- `FINDINGS.md` — measured POS behaviour on simulated bad internet (fault proxy + puppeteer), rounds 1–2, cited F#/P#/R#/RT#. Snapshot; the live copy and the harness are in the bench's `pos-netlab/` folder.
