# pos_outbox

Idempotent outbox, safe transport and closing gate for the ERPNext POS on unstable internet.

Every sale is written to a durable IndexedDB outbox on the till with a client-generated UUIDv7,
sent to an idempotent server ingest that commits one sale per transaction, and only shown as
complete once the server confirms. A session cannot close while a till still holds unsent sales
(two-phase closing gate). Unusual sync events become a **POS Sync Warning** that the owner is
emailed about and can act on from the dashboard.

Release 1b adds **offline selling** for cash sales on tills with a granted offline slot: the till
answers POS reads from a server-built till copy, completes cash sales locally, prints a till
receipt after the durable IndexedDB commit, and syncs the queued sales once the link returns.
Time limits, the session day boundary, clock-tamper detection and device slots keep offline
selling bounded. Export/import moves pending sales between browsers, and the Firefox lockdown
policy pack keeps site data on production tills. Plan:
[`docs/plans/2026-12-22-pos-outbox-release-1b.md`](docs/plans/2026-12-22-pos-outbox-release-1b.md).

Full design, reviews and research are in [`docs/`](docs/README.md); start with
[`docs/design/2026-12-18-pos-outbox-design.md`](docs/design/2026-12-18-pos-outbox-design.md).

## See it in action

![A sale on a bad link](docs/media/outbox-sale-bad-link.gif)

The [visual guide](docs/guide/2026-12-22-pos-outbox-visual-guide.md) has both videos (a sale on a
bad link and the owner view), the setup walkthrough with screenshots, and what the cashier sees.

## Settings

All live on **POS Settings** (custom fields added by this app):

| Setting | Values | Notes |
|---|---|---|
| `outbox_mode` | `Off` / `Safe` / `Safe + offline selling` | Default `Off`. `Safe` turns the outbox on (online only). `Safe + offline selling` adds cash-only offline sales. |
| `offline_time_limit_hours` | hours (default 4) | How long offline selling is allowed and how long an unsynced sale may wait before a warning. Also overrideable per **POS Profile**. |
| `alert_emails` | list of emails | Recipients for money-at-risk alerts (sent immediately) and the daily digest. |

On **POS Profile**:

| Setting | Values | Notes |
|---|---|---|
| `offline_time_limit_hours` | hours (optional) | Overrides the POS Settings limit for this profile. |
| `offline_device_slots` | integer (default 1) | Number of tills that may sell offline at once for this profile. A device needs persistent storage (`navigator.storage.persist()` granted) to hold a slot. |

## Turning it on

1. In **Stock Settings**, set **Allow Negative Stock** (`allow_negative_stock = 1`).
2. In **POS Settings**, set **Invoice Type** (`invoice_type`) to **POS Invoice**.
3. In **POS Settings**, set **Outbox Mode** (`outbox_mode`) to **Safe** or
   **Safe + offline selling**, and fill in `alert_emails` if alerts are wanted.
4. For offline selling, review **POS Profile** `offline_device_slots` (default 1) and the
   optional `offline_time_limit_hours`, and make sure production tills grant persistent storage
   and use the Firefox lockdown policy pack.

Saving any non-`Off` mode is refused unless steps 1 and 2 are already true. `Off` is a
passthrough and needs neither.

## Offline selling (Safe + offline selling)

- **Till copy**: while online, the till caches a server-built copy of the profile (items, prices,
  stock snapshot, customers, template defaults, company details) in IndexedDB. It is stamped with
  the app build and POS asset hashes; a stamp mismatch discards the copy and disables offline
  selling only — never outbox entries.
- **Offline responder**: while offline, allow-listed POS calls (items, barcode, prices, party
  details, stock availability, `set_missing_values`, `process_item_selection`) are answered from
  the till copy. Any other call fails with a clear message. Serial/batch items, new customers,
  loyalty, coupons and non-cash payments are refused offline.
- **Local completion**: cash sales commit to the outbox, get a till receipt number
  (`<device code>-<seq>`, e.g. `T1-000123`) and print a till receipt only after the strict
  IndexedDB commit. Queued sales sync on reconnect and replay idempotently by UUID; server-side
  Rule C flags price differences and stock shortfall for offline sales.
- **Time limit and day boundary**: offline selling counts from the last heartbeat ack using
  `max(monotonic elapsed, forward wall-clock elapsed)` so sleep cannot stretch it. It stops at
  the configured limit and at the end of the session's start day. A backwards clock raises a
  `clock_tamper` warning and stops offline selling until the server re-anchors the clock.
- **Device slots**: new devices take a free slot, or take over the slot of a device whose last
  heartbeat is recent (≤ 90 s) and clear (nothing waiting). Otherwise the device is online-only
  and `device_extra` is emailed. A device without persistent storage cannot hold a slot.
- **Till receipt**: renders from the outbox entry and till copy; "Reprint last receipt" prints
  `COPY n` and syncs the reprint count to the server.
- **Export/import**: a manager can export pending outbox entries and import them into another
  browser or via the server endpoint; replay is idempotent.
- **Firefox lockdown**: production tills run Firefox with `policies.json` (see below).

The same steps with screenshots are in the
[visual guide](docs/guide/2026-12-22-pos-outbox-visual-guide.md#setup-at-a-glance).

## Kill switch

Set **POS Settings** `outbox_mode` to **Off**. New sales stop using the outbox and fall back to
native POS behaviour; pending outbox entries still drain to the server. This is the server-side
switch and works even when a till's local browser state is suspect.

## Firefox lockdown

The shops run the POS in Firefox on laptops. Production tills are locked down with enterprise
policies in `policies.json` (private browsing and developer tools disabled, site data not cleared
on shutdown, extension installs blocked, optional kiosk mode). See **§9 "Till lockdown
(Firefox)"** in the design: `docs/design/2026-12-18-pos-outbox-design.md`, and the rollout guide
[`docs/ops/firefox-lockdown.md`](docs/ops/firefox-lockdown.md) with the policy pack in
`ops/firefox-lockdown/`.

## Running the tests

From `apps/pos_outbox` (JavaScript unit tests, Vitest):

```bash
npx vitest run
```

From the bench root (server tests on the site):

```bash
bench --site posnet.localhost run-tests --app pos_outbox
```

Build the browser bundle after changing files under `pos_outbox/public/`:

```bash
bench build --app pos_outbox
```

Browser acceptance in the bench's `pos-netlab/` harness (fault proxy required; one runner at a
time; build first):

```bash
cd pos-netlab
BROWSER=chrome node outbox_acceptance.mjs
BROWSER=firefox node outbox_acceptance.mjs
BROWSER=chrome node offline_acceptance.mjs
BROWSER=firefox node offline_acceptance.mjs
```

Results and environment notes are recorded in
[`docs/netlab/FINDINGS.md`](docs/netlab/FINDINGS.md).

## Installation

Requires Frappe/ERPNext 16 (Python 3.14). Works on any MariaDB version Frappe v16 supports:
UUID keys are stored in regular `VARCHAR` primary keys, not MariaDB 11.4+'s native `uuid` type.

```bash
cd $PATH_TO_YOUR_BENCH
bench get-app $URL_OF_THIS_REPO --branch version-16
bench install-app pos_outbox
```

## Contributing

This app uses `pre-commit` for code formatting and linting. Install it and enable it in this
repository:

```bash
cd apps/pos_outbox
pre-commit install
```

Pre-commit is configured to use `ruff`, `eslint`, `prettier` and `pyupgrade`.

## License

MIT
