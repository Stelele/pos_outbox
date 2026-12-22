# pos_outbox visual guide - design (screenshots + videos)

**Intent.** Let a new owner or developer set up and understand `pos_outbox` without reading the
full design doc: real captures of the running product, linked from the README and the docs index.

**What gets made**

| Asset | Shows | Source |
|---|---|---|
| Video A `outbox-sale-bad-link.mp4` (+ GIF preview) | One live sale on a bad link: cashier rings, the ingest request is dropped, the chip shows the sale pending, the receipt appears only once the server confirms, and the closing gate holds while the sale is unsent | Netlab till through the fault proxy |
| Video B `outbox-owner-view.mp4` (+ GIF preview) | Owner view: a warning is raised, a held entry appears, the owner releases it, and the session can close | awesome_dashboard on the same till |
| Screenshots S1-S6 | Setup walkthrough: `allow_negative_stock`, `invoice_type = POS Invoice`, `outbox_mode = Safe`, alert emails, per-profile offline limit, and the till chip | Netlab POS + desk |

**Capture pipeline** (bench `pos-netlab/`, not a git repo)

- `capture_media.mjs`: puppeteer-core Chrome through the fault proxy, viewport 1440x900, each shot
  scripted deterministically (same steps as `outbox_acceptance.mjs`).
- Video: CDP `Page.startScreencast` frames + timestamps, assembled with ffmpeg (concat with per-frame
  durations) to h264 mp4 (`yuv420p`, faststart), 12-15 fps, with short caption overlays at key moments.
- GIF previews: 960 px wide, 10 fps, palette-optimised, trimmed to the highlight of each clip.
- Screenshots: PNG at 1440x900, cropped where the desk page is mostly empty.

**Where things live**

```
docs/
  guide/2026-12-22-pos-outbox-visual-guide.md   setup walkthrough + "see it working"
  media/outbox-sale-bad-link.mp4 / .gif
  media/outbox-owner-view.mp4 / .gif
  screenshots/s1-stock-settings.png ... s6-chip.png
README.md        new "See it in action" (GIF + link) and "Setup at a glance" (link to the guide)
docs/README.md   guide added to the index
```

**Non-goals.** No app code changes. No live-shop footage (Netlab simulation only, the shop is not
reachable from here). No voice-over or subtitles; captions only.

**Constraints.** Media stays small (GIF previews under ~10 MB each, mp4 under ~5 MB); every shot
is reproducible from `capture_media.mjs`.

**Environment note.** `awesome_dashboard` is not installed on `posnet.localhost` yet; Video B
requires installing it on the dev site first.
