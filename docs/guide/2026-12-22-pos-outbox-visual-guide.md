# pos_outbox visual guide

What the outbox looks like in use, and how to turn it on. The full design (why it works this way,
releases, acceptance) is in [`../design/2026-12-18-pos-outbox-design.md`](../design/2026-12-18-pos-outbox-design.md);
this page is the short version with pictures.

## Setup at a glance

1. **Stock Settings → Allow negative stock** (the POS can sell an item while its stock is still
   being received).

   ![Allow negative stock](../screenshots/s1-stock-settings.png)

2. **POS Settings → Invoice Type Created via POS Screen = POS Invoice.**

   ![Invoice type](../screenshots/s2-invoice-type.png)

3. **POS Settings → Outbox Mode = Safe**, and fill in **Alert Emails** (one per line) if the owner
   should be emailed about money-at-risk warnings. `Offline Time Limit Hours` defaults to 4.

   ![Outbox mode](../screenshots/s3-outbox-mode.png)

4. Optional, per **POS Profile**: override `Offline Time Limit Hours` for one shop and set how many
   devices may sell on it.

   ![POS Profile overrides](../screenshots/s4-pos-profile.png)

Saving `Outbox Mode = Safe` is refused until steps 1 and 2 are already true. `Off` is a passthrough
and needs neither.

## What the cashier sees

A chip in the top-right corner of the POS shows the outbox state.

| Link up | A sale is waiting |
|---|---|
| ![Online](../screenshots/s5-chip-online.png) | ![Pending](../screenshots/s6-chip-pending.png) |

When a sale cannot be confirmed the cashier is told plainly and the sale stays in the outbox:
"Sending… do not hand over goods yet." / "No internet - sale not recorded. Give the money back,
do not hand over goods." The receipt screen only appears once the server has the invoice.

## See it working

### One sale on a bad link

The link drops right at submit. The sale waits in the outbox, the cashier is told to hold the
goods, and the receipt appears only after the server confirms.

[![One sale on a bad link](../media/outbox-sale-bad-link.gif)](../media/outbox-sale-bad-link.mp4)

Full quality: [`outbox-sale-bad-link.mp4`](../media/outbox-sale-bad-link.mp4)

### The owner view

A held sale raises a money-at-risk warning. The owner sees what happened, what to do, and the
stored sale, then posts it into today's session (today from the desk console -
`pos_outbox.api.actions.post_into_today` - until the dashboard UI ships; see the
[dashboard handover](../design/2026-12-18-pos-outbox-dashboard-handover.md)).

[![The owner view](../media/outbox-owner-view.gif)](../media/outbox-owner-view.mp4)

Full quality: [`outbox-owner-view.mp4`](../media/outbox-owner-view.mp4)

## Turning it off

Set **POS Settings → Outbox Mode = Off**. New sales fall back to native POS behaviour; entries
already in the outbox still drain to the server. This is the server-side kill switch and works
even when a till's browser state is suspect.

## More

- Firefox till lockdown: §9 "Till lockdown (Firefox)" in the design.
- Tests and the acceptance harness: [`../../README.md`](../../README.md).
- Warnings, held sales and owner actions on the dashboard: the
  [handover](../design/2026-12-18-pos-outbox-dashboard-handover.md).
