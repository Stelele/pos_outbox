# pos_outbox

Idempotent outbox, safe transport and closing gate for the ERPNext POS on unstable internet.

Release 1a works **online only** (with protection against flaky links): every sale is written to a
durable IndexedDB outbox on the till with a client-generated UUIDv7, sent to an idempotent server
ingest that commits one sale per transaction, and only shown as complete once the server confirms.
A session cannot close while a till still holds unsent sales (two-phase closing gate). Unusual sync
events become a **POS Sync Warning** that the owner is emailed about and can act on from the
dashboard. Selling with no internet at all is release 1b (planned in
[`docs/plans/2026-12-22-pos-outbox-release-1b.md`](docs/plans/2026-12-22-pos-outbox-release-1b.md)).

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
| `outbox_mode` | `Off` / `Safe` | Default `Off`. `Safe` turns the outbox on. `Safe + offline selling` is release 1b only. |
| `offline_time_limit_hours` | hours (default 4) | How long an unsynced sale may wait before a warning. Also overrideable per **POS Profile**. |
| `alert_emails` | list of emails | Recipients for money-at-risk alerts (sent immediately) and the daily digest. |

## Turning it on

1. In **Stock Settings**, set **Allow Negative Stock** (`allow_negative_stock = 1`).
2. In **POS Settings**, set **Invoice Type** (`invoice_type`) to **POS Invoice**.
3. In **POS Settings**, set **Outbox Mode** (`outbox_mode`) to **Safe** and fill in
   `alert_emails` if alerts are wanted.

Saving `outbox_mode = Safe` is refused unless steps 1 and 2 are already true. `Off` is a
passthrough and needs neither.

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
```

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
