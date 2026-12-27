# Firefox lockdown rollout guide (POS tills)

Production tills run the POS in Firefox. This pack locks the browser down so a cashier cannot
open private windows, developer tools or change browser settings, and so site data (the POS
outbox) is kept on disk.

The policy file is `ops/firefox-lockdown/policies.json` (the same file is documented in
`ops/firefox-lockdown/README.md`).

## What the policy does

- Disables private browsing (`DisablePrivateBrowsing`).
- Disables developer tools (`DisableDeveloperTools`).
- Blocks `about:config`, `about:profiles` and `about:addons` (`BlockAboutConfig`,
  `BlockAboutProfiles`, `BlockAboutAddons`).
- Disables profile refresh, the Forget button and safe mode (`DisableProfileRefresh`,
  `DisableForgetButton`, `DisableSafeMode`).
- Blocks all extension installs (`ExtensionSettings` with `"*"` blocked).
- Keeps cookies, site data and offline app data on shutdown: `SanitizeOnShutdown` has
  `Locked: true` and every clear-on-shutdown category (`Cache`, `Cookies`, `Downloads`,
  `FormData`, `History`, `Sessions`, `SiteData`, `OfflineApps`) set to `false`.

## Where to put `policies.json`

Install the file for the Firefox binary on each laptop:

- Linux: `/etc/firefox/policies/policies.json`, or
  `<firefox-install-dir>/distribution/policies.json` next to the Firefox binary.
- Windows: copy `policies.json` into the Firefox `distribution/` folder next to
  `firefox.exe`, or apply the same settings through Windows Group Policy.

The file and the Firefox folder must be owned by an administrator/root. Run the POS in a
**non-admin OS account** so the cashier cannot edit `policies.json` or replace the browser.
Administrators deploy and update the policy file; cashiers never need admin rights.

## Optional kiosk launch

Start Firefox in kiosk mode on the POS URL:

```bash
firefox --kiosk http://posnet.localhost/app/point-of-sale
```

Kiosk mode is optional; the policy alone locks down the browser.

## Verify on the till

1. Open `about:policies` and confirm every policy is active (including locked sanitize settings).
2. Confirm `about:privatebrowsing` is blocked.
3. Confirm `about:config` is blocked.
4. Sign in to the POS, make a small test sale, restart Firefox and open the POS again. Confirm
   site data and the outbox still exist (no lost entries).
5. Check persistent storage for the POS origin: run `await navigator.storage.persist()` in the
   POS page or a page on the same origin. The result **must be `true`** for offline selling
   (`persisted = 1` is required to hold an offline slot). Repeat this check during the 1b
   browser trial and record the exact result in `docs/netlab/FINDINGS.md`.

If `navigator.storage.persist()` returns `false` or Firefox shows a permission prompt, accept
the prompt (grant persistent storage) and check again. If the browser still refuses, record the
fallback: offline selling stays off on that till until persistent storage is granted; do not
weaken the `persisted = 1` requirement. The 1b trial result (headless fresh profile: prompt
pending, `persisted()` false → `offline_slot` 0) is recorded in
`docs/netlab/FINDINGS.md`.

## Outbox safety

`policies.json` never touches the POS outbox. It does not clear IndexedDB, cookies or site data,
and it does not change app data. The outbox survives browser restarts and policy updates.
