# pos_outbox Visual Guide Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a visual onboarding set for pos_outbox - setup screenshots, a bad-link sale video and an owner-view video - linked from the README and docs index.

**Architecture:** A capture script in the bench's `pos-netlab/` harness drives the real POS through the fault proxy with puppeteer-core, taking PNG screenshots and CDP screencast frames; ffmpeg assembles the frames into captioned mp4 clips plus GIF previews. Docs and media are committed to `apps/pos_outbox` on a `docs/visual-guide` branch.

**Tech Stack:** puppeteer-core (Chrome), CDP `Page.startScreencast`, ffmpeg 8 (h264, palettegen GIF), Frappe bench (`posnet.localhost`), Markdown.

**Spec:** `apps/pos_outbox/docs/design/2026-12-22-pos-outbox-visual-guide-design.md`

## Global Constraints

- No app code changes: this PR touches docs, media and the bench harness only.
- Media sizes: each GIF preview under ~10 MB, each mp4 under ~5 MB.
- Captures come from the Netlab till through the fault proxy; no live-shop footage.
- The till lock (`pos-netlab/runs/.lock`) allows one runner at a time: capture tasks run sequentially.
- `posnet.localhost` must stay reachable via `bench serve` (:8000), socketio (:9000) and the fault proxy (:8100/:8101).
- Never commit `pos-netlab/.api_token` or site credentials.

## Review Focus

- A dropped ingest request must never show a receipt before the invoice exists (the whole point of Video A).
- The pending/unlinked state must be visible (chip text) for the viewer, or the video shows nothing.
- Captions must stay truthful: no claim the demo does not show.
- GIF previews must stay readable (text legible at 960 px) and small enough for GitHub inline rendering.
- Docs links must resolve from both `README.md` and `docs/guide/`: relative paths are the most common break.

---

### Task 1: Install the owner dashboard and seed the owner-view state

**Files:**
- Modify: `sites/posnet.localhost` (install `awesome_dashboard`)
- Create: `pos-netlab/seed_owner_view.py`

**Interfaces:**
- Produces: a held POS Outbox Entry + one open POS Sync Warning on `posnet.localhost`, which Task 5 films and releases.

- [ ] **Step 1:** `bench --site posnet.localhost install-app awesome_dashboard`, then confirm `frappe.get_installed_apps()` contains `awesome_dashboard` and the dashboard route `/app/awesome-dashboard` (or the app's own page route) loads.
- [ ] **Step 2:** Write `pos-netlab/seed_owner_view.py`: create a POS Sync Warning via `pos_outbox.api.warnings.raise_warning(...)` and a held entry (insert a POS Outbox Entry with `status="held"`, a plausible payload and the current opening entry), commit, print the names.
- [ ] **Step 3:** Run it, then verify `POS Sync Warning` is open and the entry is `held`; the owner dashboard lists both.

### Task 2: Capture script skeleton

**Files:**
- Create: `pos-netlab/capture_media.mjs` (bench harness, not a git repo)
- Create: `pos-netlab/media/` (output root, gitignored by the harness)

**Interfaces:**
- Produces: `shot(page, name, clip?)` -> PNG; `record(page, name, fn)` -> `{ frames, meta }`; `assemble(name, captions)` -> mp4 + gif in `pos-netlab/media/`.

- [ ] **Step 1:** Reuse `lib.mjs` for launch/login/proxy/POS helpers; add the CDP screencast recorder: `Page.startScreencast` (jpeg, quality 80, 1440x900), collect `{ t, data }`, ack each frame, stop on demand.
- [ ] **Step 2:** Add the ffmpeg assembler: write numbered jpgs + an `ffconcat` file with per-frame durations (clamped 0.05-2 s), encode `-c:v libx264 -pix_fmt yuv420p -movflags +faststart`, add captions with chained `drawtext` (`enable='between(t,a,b)'`, DejaVu Sans).
- [ ] **Step 3:** Add the GIF step: `fps=10, scale=960:-1, palettegen/paletteuse`.
- [ ] **Step 4:** Smoke test: record 5 s of the POS page, assemble, and confirm with `ffprobe` that both files have a video stream and non-zero duration.

### Task 3: Setup screenshots (S1-S6)

**Files:**
- Create: `pos_outbox/docs/screenshots/s1-stock-settings.png` ... `s6-till-chip.png`

- [ ] **Step 1:** With a logged-in desk session, capture each shot at 1440x900 (clip to the relevant field group):
  - S1 Stock Settings: Allow Negative Stock
  - S2 POS Settings: Invoice Type = POS Invoice
  - S3 POS Settings: Outbox Mode = Safe + Alert Emails
  - S4 POS Profile: offline time limit override
  - S5 POS: the outbox chip (online state)
  - S6 POS: chip while a sale is pending (arm a dropped ingest, submit, shoot, restore, clean up the pending entry)
- [ ] **Step 2:** Verify each PNG is 1440x900-ish, non-blank (`ffprobe`/`identify` size check) and shows the intended field (eyeball each one).

### Task 4: Video A - one sale on a bad link

**Files:**
- Create: `pos_outbox/docs/media/outbox-sale-bad-link.mp4`, `outbox-sale-bad-link.gif`

- [ ] **Step 1:** Script the flow: open till, ring 3 items slowly, checkout, arm `{ match: "pos_outbox.api.ingest", action: "drop_request", count: 1 }`, press Complete Order, hold ~8 s on the pending state, clear arms, wait for the receipt.
- [ ] **Step 2:** Record it; verify from the result that the receipt did not appear before the invoice existed (query the DB while recording, like `outbox_acceptance.mjs`).
- [ ] **Step 3:** Assemble with captions: "Cashier rings the sale", "Link drops at submit", "The sale waits in the outbox - nothing is lost", "Link returns: it syncs", "Receipt only after the server confirms".
- [ ] **Step 4:** `ffprobe` both outputs; check sizes (mp4 < 5 MB, gif < 10 MB); play-check the GIF by extracting 3 frames and viewing them.

### Task 5: Video B - owner view

**Files:**
- Create: `pos_outbox/docs/media/outbox-owner-view.mp4`, `outbox-owner-view.gif`

- [ ] **Step 1:** Open the owner dashboard with the Task 1 seed visible (warning + held entry), hold, click release, show the entry accepted / warning resolved and `can_close` turning true.
- [ ] **Step 2:** Record, assemble with captions ("Owner sees the warning", "Held sale, waiting for release", "Owner releases it", "The session can close"), `ffprobe`, size check.
- [ ] **Step 3:** Clean the seeded rows after capture.

### Task 6: The guide and README

**Files:**
- Create: `pos_outbox/docs/guide/2026-12-22-pos-outbox-visual-guide.md`
- Modify: `pos_outbox/README.md`, `pos_outbox/docs/README.md`

- [ ] **Step 1:** Write the guide: one-paragraph intro, "Setup at a glance" (S1-S4 with the exact field values), "What the cashier sees" (S5-S6), "See it working" (both videos: GIF inline, mp4 link), "Troubleshooting pointers" (kill switch, Firefox lockdown, tests).
- [ ] **Step 2:** README: add a "See it in action" section (one GIF + links to both mp4s) and a "Setup at a glance" line pointing at the guide.
- [ ] **Step 3:** docs/README.md: add the guide to the index.
- [ ] **Step 4:** Verify every relative link resolves (`grep -o '](\([^)]*\))'` + `test -f`) from the file that contains it.

### Task 7: Branch, lint, commit, PR

- [ ] **Step 1:** `git fetch origin && git checkout -b docs/visual-guide origin/version-16` in `apps/pos_outbox`.
- [ ] **Step 2:** `pre-commit run --all-files` (markdown/media tasks included); fix anything it flags.
- [ ] **Step 3:** Commit the design, plan, guide, screenshots and media; push the branch.
- [ ] **Step 4:** Open a PR to `version-16` with a summary and the media sizes; do not merge without instruction.
