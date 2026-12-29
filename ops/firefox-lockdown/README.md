# Firefox lockdown pack

This folder holds the enterprise policy file for production POS laptops:
`ops/firefox-lockdown/policies.json`.

## Deploy

Copy `policies.json` to one of these locations on each till:

- `<firefox-install-dir>/distribution/policies.json` (next to the Firefox binary), or
- `/etc/firefox/policies/policies.json` on Linux.

On Windows, apply the same policies by Group Policy (or copy the file into the Firefox
`distribution/` folder as a local policy). Keep the file owned by an administrator or root.

## Requirements

- Run the POS in a **non-admin OS account**. The cashier must not be able to edit `policies.json`
  or the Firefox installation folder.
- Optional kiosk launch: `firefox --kiosk http://posnet.localhost/app/point-of-sale`.
- The policy does **not** touch the POS outbox (IndexedDB); it only locks down the browser.

## Verify

1. Open `about:policies` and confirm every policy is active.
2. Confirm `about:privatebrowsing` and `about:config` are blocked.
3. Restart Firefox and confirm site data and the POS outbox survive.
4. In the POS page console or a test script on the POS origin, check
   `await navigator.storage.persist()` returns `true`. If the browser shows a permission prompt
   instead, accept it and record the result; see `docs/ops/firefox-lockdown.md` for details.

Full rollout and verification guide: `docs/ops/firefox-lockdown.md`.
