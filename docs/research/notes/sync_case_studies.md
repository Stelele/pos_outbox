# Sync case studies: failures and successes outside commercial POS

Scope: specific incidents and success stories in data sync, storage durability and recovery, mapped onto our design. The design is an ERPNext v16 browser POS. Each sale goes into an IndexedDB outbox with a UUIDv7 idempotency key and a gap-free per-till sequence. Sales are sent in small batches to an authoritative server that ingests them idempotently. A heartbeat tells the server what the client still holds. The app hooks into a Frappe page we do not own.

Research date: 2026-12-18. This pass was capped at about 15 tool calls, so some cases on the brief could not be sourced. They are listed under Gaps rather than written from memory.

## Failures: what went wrong, root cause, lesson

### Takeaway
The serious losses did not come from exotic distributed-systems bugs. They came from ordinary things: an API that trusted its input, backups nobody had ever restored, sync that applied changes one record at a time with no rollback, browser storage that was only "best effort", and a sync layer developers could not see into. Each one maps onto a specific guard in our outbox design.

### Cited Findings

**Atlassian outage, 5–18 April 2022 (official post-incident review; documented)**
- On 5 April 2022 from 07:38 to 08:01 UTC, a maintenance script deleted 883 sites, cutting off 775 customers. Some customers were down for up to 14 days; the first sites came back on 8 April and the last on 18 April. — [Atlassian PIR](https://www.atlassian.com/engineering/post-incident-review-april-2022-outage)
- Root cause: a script meant to remove a legacy app ("Insight") was given cloud *site* IDs instead of *app* IDs. Per the PIR, "The API used to perform the deletion accepted both site and app identifiers and assumed the input was correct." Staging did not have production IDs, so the mistake could not show up there. — [Atlassian PIR](https://www.atlassian.com/engineering/post-incident-review-april-2022-outage)
- The script also deleted customer identifiers (URLs, admin contacts), which broke the support channels customers would have used to report the outage. — [Atlassian PIR](https://www.atlassian.com/engineering/post-incident-review-april-2022-outage)
- Recovery was slow for several reasons. DR had been designed for single-site failures. Data sat in multi-tenant stores, so each customer had to be pulled out by hand. Restore approach 1 took about 70 steps and about 48 hours per batch; approach 2 took about 12 hours per site. Running both approaches at once added overhead. — [Atlassian PIR](https://www.atlassian.com/engineering/post-incident-review-april-2022-outage)
- They met their RPO (no customer lost more than 5 minutes of data) but missed their RTO. 57 customers had Confluence/Insight data restored from inconsistent snapshots more than 5 minutes old. — [Atlassian PIR](https://www.atlassian.com/engineering/post-incident-review-april-2022-outage)
- Remediations: soft deletes with a retention period everywhere, "Deletion of an entire site should be prohibited", bulk site deletes blocked immediately, and regular multi-site restore drills. — [Atlassian PIR](https://www.atlassian.com/engineering/post-incident-review-april-2022-outage)

**GitLab.com database incident, 31 Jan 2017 (official postmortem, 10 Feb 2017; documented)**
- An engineer ran a data-directory wipe on the primary database when it was meant for the secondary. About 300 GB was deleted before the command was stopped. — [GitLab postmortem](https://about.gitlab.com/blog/2017/02/10/postmortem-of-database-outage-of-january-31/)
- About 18 hours of downtime. At least 5,000 projects, 5,000 comments and about 700 user accounts were lost. Git repositories and wikis were not affected. — [GitLab postmortem](https://about.gitlab.com/blog/2017/02/10/postmortem-of-database-outage-of-january-31/)
- Every backup layer failed silently:
  - pg_dump 9.2 against PostgreSQL 9.6 failed every run, so the S3 bucket was empty.
  - The failure alert emails were rejected because of DMARC.
  - Azure disk snapshots were not turned on for the DB servers.
  - WAL archiving was not in use.
  - Recovery came from an LVM snapshot about 6 hours old that had been taken for staging.
  — [GitLab postmortem](https://about.gitlab.com/blog/2017/02/10/postmortem-of-database-outage-of-january-31/)
- Lesson in their words: "Because there was no ownership, as a result nobody was responsible for testing this procedure." They also wrote: "An ideal environment is one in which you can make mistakes but easily and quickly recover from them." — [GitLab postmortem](https://about.gitlab.com/blog/2017/02/10/postmortem-of-database-outage-of-january-31/)

**Apple iCloud Core Data sync, 2012–2016 (press coverage of developer reports; failure modes only partly documented here)**
- In March 2013 developers abandoned iCloud Core Data sync in public. NetNewsWire and Instacast dropped it, and one developer called Core Data + iCloud sync "still a joke". The Verge (Ellis Hamburger, 26 Mar 2013) wrote that many veteran developers had "given up on iCloud's Core Data syncing entirely". — [9to5Mac, 27 Mar 2013](https://9to5mac.com/2013/03/27/icloud-fails-to-just-work-for-third-party-apps-complain-developers/); [The Next Web on NetNewsWire, 20 Mar 2013](https://thenextweb.com/news/netnewswire-ditches-icloud-data-sync-because-its-crap); [Michael Tsai roundup, 30 Mar 2013](https://mjtsai.com/blog/2013/03/30/icloud-and-core-data/)
- The complaints were about Core Data (database-style) sync. Document-style iCloud sync was described as working "fine". — [TidBITS, 27 Mar 2013](https://tidbits.com/2013/03/27/the-reality-of-icloud-core-data-syncing/)
- Apple deprecated iCloud Core Data sync in 2016. — [Michael Tsai, 17 Jun 2016](https://mjtsai.com/blog/2016/06/17/the-deprecation-of-icloud-core-data/)
- Note: I could not fetch The Verge article itself. The detailed failure modes usually attributed to it (opaque errors, corrupted baselines, no way to reset, behaviour on account switch) are **not verified here**.

**Firefox bookmark sync corruption, before 2018 (Mozilla engineering blog; documented)**
- Old engine: incoming records were written straight into Places one at a time, usually with no transaction. In Mozilla's words: "Sync can't undo the changes it made, because it already applied all the records it saw directly to Places." Also: "Corruption happens when these changes are lost, not made in lockstep, or applied out of order." — [Mozilla Nightly blog, 14 May 2018](https://blog.nightly.mozilla.org/2018/05/14/deep-dive-new-bookmark-sync-in-nightly/)
- A child record could arrive before its parent folder. Conflicts were resolved per record using timestamps, which are not reliable across devices. — [Mozilla Nightly blog](https://blog.nightly.mozilla.org/2018/05/14/deep-dive-new-bookmark-sync-in-nightly/)
- In 2020 Mozilla moved Sync storage to a Rust "durable" backend. An earlier version of that effort recorded many lost-data cases, for example users who reinstalled Firefox and found Sync had none of their data. — [Mozilla Services blog, 15 Sep 2020](https://blog.mozilla.org/services/2020/09/15/the-future-of-sync/) (via search summary; not fully read)

**Google Drive for desktop missing files, Nov–Dec 2023 (press coverage; root cause not established here)**
- Drive for desktop versions 84.0.0.0–84.0.4.0 made users' files disappear. The first user report was around 22 Nov 2023. On 5 Dec Google shipped 85.0.13.0 with a recovery tool that restores from local backups into a "Google Drive Recovery" folder. Recovery was not guaranteed. Users who had signed out or changed the app data folder might not get files back. — [9to5Google, 6 Dec 2023](https://9to5google.com/2023/12/06/google-drive-missing-files-desktop-bug-recovery/); [Engadget](https://www.engadget.com/updated-google-drive-for-desktop-offers-a-recovery-tool-for-missing-files-042758933.html); [Android Authority](https://www.androidauthority.com/how-to-recover-google-drive-missing-files-3392218/)
- Sources disagree on when the bug started. I did not establish the technical root cause because The Register's article redirected to a paywall-style host.

**Jepsen: MongoDB 4.2.6, 15 May 2020 (independent test; documented)**
- During network partitions, acknowledged transactional writes were later lost. Jepsen also saw read skew and cyclic information flow (G1c), and the G1c cases happened even at the strongest settings. — [Jepsen MongoDB 4.2.6](https://jepsen.io/analyses/mongodb-4.2.6)
- Defaults were the trap: "By default, client-level write concern is w: 1", which can lose committed writes. Read concern defaulted to `local`, and transactions ignore collection/database-level concerns. — [Jepsen MongoDB 4.2.6](https://jepsen.io/analyses/mongodb-4.2.6)
- MongoDB's marketing ("among the strongest data consistency ... guarantees") did not match the defaults. On 26 May 2020 MongoDB attributed some anomalies to a transaction-retry bug (SERVER-48307), with a fix planned for 4.2.8. — [Jepsen MongoDB 4.2.6](https://jepsen.io/analyses/mongodb-4.2.6)

**Browser storage eviction (official browser docs; documented)**
- Safari 13.1 / iOS 13.4 (24 Mar 2020) delete "all of a website's script-writable storage" after "seven days of Safari use without user interaction on the site". This covers IndexedDB, LocalStorage, SessionStorage, and service worker registrations and cache. Home-screen web apps have their own counter that tracks actual use: "We do not expect the first-party in such a web application to have its website data deleted." — [WebKit blog, John Wilander, 24 Mar 2020](https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/)
- Chromium and Firefox treat site data as "best effort" by default. When the disk fills up, they evict whole origins, least recently used first. Chrome allows one origin up to 60% of disk, but only about 300 MB if "clear on exit" is on. Most browsers fail writes with QuotaExceededError rather than prompting. Persistent storage is exempt from automatic eviction. — [web.dev Storage for the web](https://web.dev/articles/storage-for-the-web)

**Service workers that bricked sites (developer reports + Chrome guidance; anecdotal)**
- A stale service worker kept serving an old build through refreshes. The update check returned 404, which left the old worker alive. The fix was to deploy a no-op `skipWaiting()` worker at the same URL. — [DEV Community, T. VanAntwerp](https://dev.to/tvanantwerp/i-broke-the-refresh-button-dealing-with-a-rogue-service-worker-m2m)
- Chrome's official advice is to deploy a no-op service worker, with `Clear-Site-Data: "storage"` as a supplement. Support for that header is not universal. — [Chrome for Developers: Removing buggy service workers](https://developer.chrome.com/docs/workbox/remove-buggy-service-workers?hl=en)
- In one PWA case, users stayed stuck even after a kill-switch was deployed, because intermediary caches kept serving the old worker. — [Stack Overflow mirror](https://kaweah.freedombox.rocks/kiwix/stackoverflow.com_en_all_2023-11/questions/62280071/zombie-pwa-still-getting-traffic-weeks-after-dns-change)
- Firefox changed its update checks after a bad service worker blocked updates on a production site. — [Mozilla Bugzilla 1267733](https://bugzilla.mozilla.org/show_bug.cgi?id=1267733)

### Inferences
- **Atlassian → server ingest must validate identity and type, never assume them.** The ingest endpoint should check that the batch's till/POS Profile/session match the authenticated device, and should reject rather than "assume the input was correct". Dashboard actions that discard or void offline sales should be soft (a status change plus an audit trail), never hard deletes. Staging tests need production-shaped IDs.
- **GitLab → a recovery path nobody has exercised is not a recovery path.** The outbox is our backup for unsynced sales. Its recovery paths need scheduled tests: export the outbox to a file, re-import it, and replay it after a browser profile wipe. Alerting about stuck queues must not depend on a channel that can fail silently (GitLab's DMARC-rejected email). Show it on the dashboard and on the till.
- **Firefox → never apply partially.** Server ingest of one sale (invoice plus payments plus stock effects) must be one transaction. The client should mark an outbox row "acked" only after a durable server commit. This is the "submit-as-success" bug pattern already noted in our netlab memory. Mozilla's mirror-then-merge-then-validate-then-apply-once is the model to follow.
- **iCloud → opacity kills trust.** Developers gave up largely because they could not see or reset sync state. Our heartbeat and the dashboard's view of each till's outbox (count, oldest age, last seq, errors) answer this directly. So does a supported per-till "export outbox" escape hatch.
- **Jepsen MongoDB → defaults and documentation lie.** Do not assume Frappe/MariaDB commits or `frappe.db.commit()` behave the way we expect under concurrent ingest. Test retries and duplicate submissions under fault injection, for example with the netlab proxy.
- **Safari ITP / eviction → IndexedDB is not durable by default.** Call `navigator.storage.persist()`. Prefer an installed PWA, which is exempt from Safari's 7-day cap. Check `estimate()` and handle QuotaExceededError on every outbox write. Have the server alert when a till that the heartbeat said holds N unsynced sales stops reporting them without having synced them. That is the only way to *detect* eviction after the fact.
- **Service worker bricking → we hook into a page we don't own.** If we add a service worker, it needs a kill switch: a no-op worker at the same URL, plus a server-controlled "disable offline mode" flag the client checks. The outbox must be readable and drainable even if the SW is removed.
- **Google Drive 2023 → client upgrades can destroy local unsynced data.** Releases must never delete or migrate outbox data destructively. Keep a backup copy before any schema migration of the IndexedDB store.

### Gaps
- The Verge's 2013 article (failure-mode details) could not be fetched. Ars Technica's original is not located.
- Google Drive 2023 root cause not established.
- Not researched in this pass: Evernote, Dropbox, or OneDrive data-loss incidents; Microsoft Sync Framework; Basecamp/Things/Todoist sync incidents; Signal/WhatsApp duplication or loss; Jepsen on Redis or others; Chrome eviction incident reports.

## Successes: what made them robust

### Takeaway
The robust systems share a few properties: designs that make invalid states impossible to represent, client-assigned IDs for end-to-end idempotency, staging before applying, tracking *why* data is held locally, and, above all, deterministic, reproducible randomized testing of the sync logic.

### Cited Findings

**Dropbox Nucleus sync engine rewrite, testing write-up 20 Apr 2020 (documented)**
- Dropbox replaced "Sync Engine Classic" on hundreds of millions of machines. The legacy engine's loose states and thread-based concurrency made tests flaky. — [Dropbox tech blog, Isaac Goldberg](https://dropbox.tech/infrastructure/-testing-our-new-sync-engine)
- Design choices:
  - The protocol rejects invalid states, such as a file before its parent ("Design away invalid system states").
  - Three trees (Remote, Local, Synced). Synced acts as the merge base.
  - Unique node IDs, so a move is atomic.
  - One control thread.
  — [Dropbox tech blog](https://dropbox.tech/infrastructure/-testing-our-new-sync-engine)
- Their rule: "All randomized testing frameworks must be fully deterministic and easily reproducible." Every run is seeded and prints the seed on failure. Tens of millions of runs happen nightly, and every failing seed is filed with its commit hash. — [Dropbox tech blog](https://dropbox.tech/infrastructure/-testing-our-new-sync-engine)
- CanopyCheck (planner tests) shrinks failing inputs and found a directory-cycle bug. Trinity mocks the filesystem, network and timers, injects errors, reorders responses and simulates crashes. Heirloom runs against a real server at about 100x slower to catch drift between mocks and reality. — [Dropbox tech blog](https://dropbox.tech/infrastructure/-testing-our-new-sync-engine)
- Caveats they noted: Trinity cannot reboot machines, so it cannot verify fsync durability. Invariants must be strong, because "trees converge" would pass even if all three trees were empty. — [Dropbox tech blog](https://dropbox.tech/infrastructure/-testing-our-new-sync-engine)

**Notion offline mode, launched Aug 2025, design post 11 Dec 2025 (documented)**
- They turned a "best-effort" SQLite cache, one that "didn't have guarantees about which records would be available or for how long", into a persistent store. — [Notion blog, Raymond Xu](https://www.notion.com/blog/how-we-made-notion-available-offline)
- An `offline_action` table records one row per *reason* a page is offline. "We should only remove a page from the offline set when the **last** reason disappears." — [Notion blog](https://www.notion.com/blog/how-we-made-notion-available-offline)
- Offline pages move to a CRDT model. A page is shown only when all of its data is present, never partially. Push on per-page channels plus `lastDownloadedTimestamp` catch-up replaced polling, which would not scale. — [Notion blog](https://www.notion.com/blog/how-we-made-notion-available-offline)

**Firefox bookmark sync redesign, 2018 (documented)**
- Incoming records are staged in a separate SQLite "mirror", which tolerates any arrival order. The tree is merged and validated, then applied to Places in one step: if the result is bad, "we'll abort the sync". Release builds send error telemetry, and an add-on exports anonymized validation data. — [Mozilla Nightly blog](https://blog.nightly.mozilla.org/2018/05/14/deep-dive-new-bookmark-sync-in-nightly/)
- Lesson: most of the effort went into deciding conflict semantics, not into code. Also: "generic sync" that works for append-only records does not carry over to hierarchical data. — [Mozilla Nightly blog](https://blog.nightly.mozilla.org/2018/05/14/deep-dive-new-bookmark-sync-in-nightly/)

**Actual Budget, local-first open-source budgeting (official docs; partial)**
- All data is stored on the local device, and the app works offline. The server is a backup/relay, and with E2E encryption it cannot read the data. — [Actual docs: Sync](https://actualbudget.org/docs/getting-started/sync/)
- Escape hatches:
  - "Reset sync" makes one device authoritative, and "all un-synced changes from other devices will be reverted".
  - Devices carry a sync ID that must match.
  - An "Update Required" message appears when the client is too old to apply incoming data.
  - "Your Data is Out of Sync" is documented as signalling a bug.
  — [Actual docs: Sync](https://actualbudget.org/docs/getting-started/sync/)
- The docs page does not describe the CRDT/HLC/Merkle internals; see Gaps.

**Stripe-style idempotency keys (Brandur Leach, ex-Stripe, 27 Oct 2017; documented)**
- The server stores the key, a recovery point (`started` → ... → `finished`) and the final response, and replays the stored response to retries. Reusing a key with *different parameters* is a client bug and gets 409 Conflict. A `locked_at` lock is taken in a SERIALIZABLE transaction so concurrent duplicates can't both proceed. A reaper deletes keys after about 72 hours. The goal is "passive safety". — [brandur.org](https://brandur.org/idempotency-keys)

**FoundationDB deterministic simulation (official docs; documented)**
- The whole cluster runs single-threaded and deterministically in simulation, with simulated time and network. It injects disk-full conditions, reboots, machines that return after apparent death, and "swizzle-clogging" of connections. Tens of thousands of simulations run nightly. The team doubts FoundationDB could have been built without simulation. — [FoundationDB testing docs](https://apple.github.io/foundationdb/testing.html)

**TigerBeetle (official docs; documented)**
- The VOPR simulator runs the real code under network, storage and process faults at 1000x speed, 24/7 on 1024 cores. Every transfer carries a client-generated u128 ID, so retries process it at most once ("end-to-end idempotency principle"). The storage design assumes disks "will fail": checksummed, hash-chained immutable data. — [TigerBeetle safety docs](https://docs.tigerbeetle.com/concepts/safety/)

### Inferences
- **Our design matches the TigerBeetle/Stripe pattern.** The UUIDv7 key is the end-to-end idempotency ID. Borrow from Brandur: store the server's result per key and return it on retry. Treat the same key with a different payload hash as a 409-class *anomaly* raised on the dashboard, not a silent dedupe. Lock per key. Unlike Stripe, **do not reap keys after 72 hours.** A till can be offline far longer, so the key must be permanent (a unique column on the invoice).
- **Dropbox → make invalid states impossible to represent.** Examples: payment rows without an invoice, or a seq gap that is accepted silently. Put the outbox planner/ingest logic behind a seeded, deterministic test harness (a fake clock, a fake network that drops/duplicates/reorders, crash points between "server committed" and "client marked acked"). Print the seed on failure. Use strong invariants: every sale created on a till appears exactly once on the server *or* is still in the outbox, and seqs are contiguous per till. "Both empty" must not pass.
- **Notion → track why data is held locally.** Notion's "reasons" table is analogous to keeping outbox rows until the server has *acked and the heartbeat has confirmed*. Prune only when the last reason (unsynced, unprinted, needed for reprint/returns) is gone. Notion's "never show partial" maps to never ingesting a partial sale.
- **Actual Budget → document escape hatches before you need them.** "Reset sync" with explicit loss semantics, a version gate ("Update Required"), and a named out-of-sync state are what our dashboard actions should look like. Our server should refuse batches from a client build that is too old and tell the till to update. It should also never refuse to *preserve* those batches (quarantine them instead).
- **FoundationDB/TigerBeetle → we don't need their scale, but we should copy the method.** The netlab fault proxy is our crude "swizzle-clog". Make its scenarios repeatable from a seed.

### Gaps
- Not researched this pass: Things Cloud, Bear, Apple Notes, Excalidraw, 1Password and Obsidian Sync internals. Linear is likely covered by a sibling researcher.
- Actual Budget's CRDT/HLC/Merkle internals: I believe they are described in James Long's "CRDTs for mortals" talk (2019) and the actual repo, but not verified here.
- Antithesis was not researched.

## Cross-cutting lessons for testing, observability, poison messages, migrations and old clients

### Takeaway
Across the sources, four things recur: (1) test sync deterministically with fault injection and strong invariants; (2) make every queue and backup observable, with alerts on channels that cannot fail silently; (3) gate on client version, never mutate unsynced data destructively during upgrades, and always keep a kill switch and a manual export path; (4) for poison messages, quarantine them and keep them, never drop them.

### Cited Findings
- Deterministic, seeded, reproducible randomized testing, with seeds and commit hashes recorded. — [Dropbox](https://dropbox.tech/infrastructure/-testing-our-new-sync-engine); [FoundationDB](https://apple.github.io/foundationdb/testing.html); [TigerBeetle](https://docs.tigerbeetle.com/concepts/safety/)
- Independent adversarial testing finds lost acknowledged writes that vendors' own claims missed. — [Jepsen MongoDB 4.2.6](https://jepsen.io/analyses/mongodb-4.2.6)
- Untested backups and alerts lost in silence (GitLab). DR designed only for small-scale failure (Atlassian). — [GitLab](https://about.gitlab.com/blog/2017/02/10/postmortem-of-database-outage-of-january-31/); [Atlassian](https://www.atlassian.com/engineering/post-incident-review-april-2022-outage)
- Validate a whole change set before applying it, and abort instead of applying part of it. — [Mozilla](https://blog.nightly.mozilla.org/2018/05/14/deep-dive-new-bookmark-sync-in-nightly/)
- Old clients: Actual surfaces "Update Required" when the client cannot apply incoming data. — [Actual docs](https://actualbudget.org/docs/getting-started/sync/)
- Client update gone wrong: the Drive 84.x desktop releases lost local files, and recovery depended on local backups the client had kept. — [9to5Google](https://9to5google.com/2023/12/06/google-drive-missing-files-desktop-bug-recovery/)
- Stuck client code: buggy service workers need a no-op replacement at the same URL, and intermediary caches can prolong the problem. — [Chrome for Developers](https://developer.chrome.com/docs/workbox/remove-buggy-service-workers?hl=en)
- Same idempotency key with a different payload → 409, treated as a bug. — [brandur.org](https://brandur.org/idempotency-keys)

### Inferences (design checklist derived from the above)
1. **Poison messages.** If one sale fails validation (deleted item, closed period, permission), the server should quarantine it in a durable "Offline Sale Exception" record. That record is the dashboard warning, so the rest of the batch and later seqs are not blocked forever. The client marks the row "server-held (exception)", not deleted. A seq gap on the server is always explained by either a stored sale or a stored exception. The Firefox and Atlassian cases say: never drop, never partially apply.
2. **Observability of client queues.** The heartbeat should report count, oldest-unsynced age, highest seq created, highest seq acked, storage persisted (true/false), quota estimate and client build. The server alerts on: stalled oldest age; held seqs that disappear without being acked (eviction or profile wipe); a build older than the minimum. This answers the iCloud "can't see anything" failure and GitLab's silent-failure lesson.
3. **Schema migrations with pending data.** Version every outbox record's payload schema. The server accepts all payload versions still possibly held by a client and transforms old ones on ingest. Client-side IndexedDB upgrades are additive only and copy before transforming (the Drive 2023 lesson).
4. **Old clients and the page we don't own.** Keep a server-side minimum-build gate that blocks new sales on an old build but still *drains* its outbox. Add a server flag that disables offline capture. If a SW is used, keep a no-op SW kill switch. After each ERPNext/Frappe upgrade, run a smoke test (the hook point still exists) and fail closed to online-only mode if it doesn't.
5. **Testing.** Use the netlab proxy plus a seeded simulation of the outbox and ingest. Cover duplicate delivery, reordering, ack loss after commit, a crash between the IndexedDB write and print, a tab killed mid-batch, and storage eviction. Invariants: exactly-once per key; contiguous seqs per till, each covered by a sale or an exception; totals reconcile with the POS closing.
6. **Destructive admin actions.** Dashboard "discard/void" on offline exceptions should be a soft, audited status change with a typed confirmation. The Atlassian lesson: the API must not "assume the input was correct".

### Gaps
- No primary source found in this pass on dead-letter-queue practice specifically (e.g. AWS SQS DLQ docs, Kafka). The poison-message recommendation above is inferred from the Firefox, Atlassian and Stripe patterns.
- No incident write-up found on schema migrations stranding pending client data. The recommendation is an inference.
