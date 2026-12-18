# Product sync engines (Linear, Figma, Replicache/Zero, ElectricSQL, PowerSync): architecture and lessons for a POS outbox

Research date: 2026-12-18. Scope: primary sources where possible. Our design for comparison: an IndexedDB outbox of sales, each with a UUIDv7 idempotency key and a gap-free per-till sequence number, pushed in batches of 1-5 to an authoritative ERPNext server that may accept, accept with a warning, or hold for human review; a heartbeat reports what the client still holds; reference data is read from a local copy.

Source-quality note: Linear's internals come mostly from a third-party reverse-engineering study (wzhudev, examples dated up to Jan 2025, not affiliated with Linear) plus Linear's own blog. Several Zero details come from Rocicorp's public bug tracker, which is primary (maintainer-authored) but not formal documentation. Some fetched pages (Linear, PowerSync) contained text aimed at AI agents; it was ignored.

## 1. How each engine models client mutations and guarantees exactly-once application

### Takeaway
Every engine that accepts offline writes uses a **durable, ordered queue of named operations (not state diffs)**, identified by **(client identity, per-client monotonically increasing integer)**. The server keeps a **per-client high-water mark** and commits it **in the same transaction** as the mutation's effects. That makes delivery at-least-once and application exactly-once. Replicache's `lastMutationID` protocol is the clearest specification of this. It is almost exactly our "gap-free per-till sequence + idempotency key", with one important difference: Replicache *refuses to apply out-of-order mutations* instead of tolerating gaps.

### Cited Findings
**Replicache (Rocicorp; in maintenance mode, open-sourced; core protocol carried into Zero)**
- Identity: a client is "identified by a unique, randomly generated `clientID`", typically one per tab. Clients with the same `name` in one browser profile form a *client group* (`clientGroupID`) that shares one on-disk cache. — [How Replicache Works](https://doc.replicache.dev/concepts/how-it-works)
- Each mutation gets "a sequential integer uniquely identifying the mutation in this client". The order is causal and "respected by the server". — [How Replicache Works](https://doc.replicache.dev/concepts/how-it-works)
- The server stores `lastMutationID` per client. The push endpoint updates it, and on pull the client drops pending mutations with "id ≤ lastMutationID". — [How Replicache Works](https://doc.replicache.dev/concepts/how-it-works)
- Server rules: "All mutations with `ids` less than or equal to the client's current `lastMutationID` must be ignored" (dedupe), and "All mutations with `ids` greater than the client's current `lastMutationID+1` must be ignored" (no gaps, strict order). — [Replicache Push reference](https://doc.replicache.dev/reference/server-push)
- Atomicity: the mutation's effects and the new `lastMutationID` "must be revealed atomically by the datastore". A batch is allowed only if effects and the new `lastMutationID` commit in one transaction. — [Replicache Push reference](https://doc.replicache.dev/reference/server-push)
- First contact: "The first time a client pushes or pulls, it will have no client record on the server". Create it in the push handler. — [Replicache Push reference](https://doc.replicache.dev/reference/server-push)
- Security: verify on the server that the `clientID` belongs to the authenticated user, otherwise one user could push mutations for another. Don't treat `clientID` as a stable user, machine, or profile identifier, because each tab load usually gets a new one. — [Replicache Launch Checklist](https://doc.replicache.dev/howto/launch)
- Mutations are named mutators with arguments. "Replicache does not handle mutator versioning", so changing a mutator's arguments requires a new mutator name. — [Replicache Launch Checklist](https://doc.replicache.dev/howto/launch)
- Pull returns a cookie, a patch, and `lastMutationIDChanges`. "Pokes" carry no data and only tell the client to pull. — [How Replicache Works](https://doc.replicache.dev/concepts/how-it-works)
- Replicache is in maintenance mode "after five years… We have open-sourced the code and no longer charge for its use." Focus moved to Zero. — [replicache.dev](https://replicache.dev/); Zero's core protocol "still works the same way" per Aaron Boodman (paraphrased in search results of his HN comments; [HN aboodman](https://news.ycombinator.com/threads?id=aboodman), not directly verified)

**Zero (Rocicorp; 1.0 shipped ~June 2026)**
- Mutators run first on the client against the local datastore, then the push endpoint runs the server-side mutator in a transaction. Changes replicate back through `zero-cache`. The endpoint records "the fact that the mutation ran". — [Zero: Writing Data / Mutators](https://zero.rocicorp.dev/docs/mutators)
- Zero 1.0 GA reported June 2026. — [InfoQ](https://infoq.com/news/2026/06/zero-version-1)
- An `OutOfOrderMutation(clientID, receivedMutationID, lastMutationID)` error exists in the server API, so the Replicache-style strict ordering carries over. — search-result snippet of [Rocicorp mono API docs (mintlify)](https://www.mintlify.com/rocicorp/mono/api/server/mutations) (secondary)

**Linear (reverse-engineered, wzhudev)**
- Client changes are "transactions". Those created in the same event loop share a `batchIndex`. — [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)
- Offline: "transactions are temporarily cached in IndexedDB and automatically resent once the connection is reestablished". They are stored in a `_transaction` table and reloaded on restart. — [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)
- The author warns of a rare duplicate-send risk: "Since some transactions are not idempotent, users may encounter errors." Linear apparently lacks a Replicache-style per-client dedupe on all transaction types. — [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)
- The server orders everything with a **global** `lastSyncId` that increments by one per server-executed transaction. Clients compare it with their local value to detect missed deltas. — [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)
- The server broadcasts delta packets "to all clients—including the client that initiated the transaction". Local models update from the delta, not from the optimistic write. — [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)

**Figma (2019, Evan Wallace)**
- WebSocket to a per-document server process. The model is state sync: last-writer-wins per (object, property). — [How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)
- Client-generated IDs: each client has a unique client ID embedded in the IDs of objects it creates, because "object creation needs to be able to work offline". — [Figma blog](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)

**PowerSync**
- Local writes go to SQLite immediately and into an upload queue (`ps_crud`), a "blocking FIFO queue". Your `uploadData()` calls your own backend API, so "you can apply your own backend business logic, validations and authorization". — [PowerSync client architecture](https://docs.powersync.com/architecture/client-architecture)
- "This upload queue must be sequentially drained against a write endpoint that the developer implements." "The operations must be idempotent." Each operation carries a per-client incrementing ID the backend can use to dedupe, or the operation can be made idempotent by design. — [PowerSync: handling update conflicts](https://docs.powersync.com/handling-writes/handling-update-conflicts)
- A retry resends the whole transaction or batch, including writes already applied, so writes must be safe to repeat. — [PowerSync: write validation errors](https://docs.powersync.com/handling-writes/handling-write-validation-errors)

**ElectricSQL (new architecture, since July 2024)**
- "Electric does not do write-path sync." Writes go through your own API. The guide offers four patterns: online writes, optimistic state, shared persistent optimistic state, and through-the-database sync. — [Electric writes guide](https://electric.ax/docs/guides/writes)
- In the "shared persistent optimistic state" pattern, each pending write gets a client `write_id` that is sent with the request. The pending write is removed when a change with that `write_id` arrives on the read stream (by `id` for deletes). — [Electric writes guide](https://electric.ax/docs/guides/writes)

### Inferences
- Our per-till gap-free sequence matches Replicache's `mutationID` and our till matches its `clientID`. The UUIDv7 key is a second, global dedupe key, similar to Electric's `write_id`. Recommendation: on the server keep a `till_last_seq` row and update it **in the same DB transaction** as the Sales Invoice insert, as Replicache requires. With UUID-only dedupe, a crash between "invoice committed" and "ack recorded" is safe, but a gap or reorder would go undetected.
- Decide explicitly whether a gap (seq N+2 arriving before N+1) is **rejected/held** (Replicache: ignore and wait for the client to resend in order) or **accepted and flagged**. Replicache's strictness assumes one client always resends from the front of its queue. That holds for our outbox if batches are always taken from the head.
- Linear's "some transactions are not idempotent" caveat shows the failure mode of skipping per-client dedupe. For money, dedupe is mandatory (our UUIDv7 covers it).
- Make the till identity stable across tabs and reinstalls (unlike Replicache's per-tab `clientID`), and bind it server-side to an authenticated POS Profile/user, per Replicache's ownership-check advice.

### Gaps
- Linear's own primary description of its transaction dedupe was not found. Only the third-party study was available.
- Zero's current docs page for the push protocol wire format was not fetched in full.

## 2. Handling server rejection of a client mutation (rebase, rollback, revert, conflict UI)

### Takeaway
There are two families. In **rebase engines** (Replicache, Zero, Figma, Linear), the server result is authoritative, the client rewinds to the server state and replays still-pending mutations, and a rejected mutation simply vanishes or is reverted. In **queue engines** (PowerSync, Electric patterns), a rejection must **not block the FIFO queue**: return success-with-reason, record the rejection somewhere visible, and accept that local state converges to the server state. Everyone agrees on one rule: **a permanently-failed mutation must still be marked processed**, otherwise the queue jams. Nobody except our design offers a first-class "held for human review" outcome. PowerSync's "dead-letter queue" is the closest analogue, and its docs warn about ordering hazards.

### Cited Findings
**Replicache**
- The server is authoritative. The push endpoint "is _not necessarily_ expected to compute the same result that the mutator on the client did." — [How Replicache Works](https://doc.replicache.dev/concepts/how-it-works)
- Rebase: on pull, Replicache "rewinds the state of the Client View to the last version it got from the server", applies the patch, then replays pending mutations, and reveals the result atomically like a git branch. "It's possible and common for mutations to calculate a different effect when they run during rebase." — [How Replicache Works](https://doc.replicache.dev/concepts/how-it-works)
- Rejection: "**If a mutation is invalid or cannot be handled, the server must still mark the mutation as processed**." Permanent error: "ignore that mutation and increment the `lastMutationID` as if it were applied". Temporary error: "abort processing without updating the `lastMutationID`". — [Replicache Push reference](https://doc.replicache.dev/reference/server-push)
- HTTP: 200 means success, 401 triggers re-auth via `getAuth`, and other non-200 responses trigger exponential backoff. Retries continue until the mutation is marked processed. — [Replicache Push reference](https://doc.replicache.dev/reference/server-push)
- Conflicts are domain logic. The docs' example is a mutator that records a failed booking in client-visible state. — [How Replicache Works](https://doc.replicache.dev/concepts/how-it-works)

**Zero**
- When a server mutator throws, `handleMutateRequest` "skips any mutations that throw" and "The optimistic mutation on the client will be reverted." The error is recorded. A mutator may opt into server retries, up to 5 runs per mutation per request. — [Zero mutators](https://zero.rocicorp.dev/docs/mutators)
- The client gets two promises: `.client` (local result) and `.server` (authoritative result, including app errors). Return values are "saved in your database with the mutation's result". — [Zero mutators](https://zero.rocicorp.dev/docs/mutators)
- Endpoint: "Responses other than 200, 401, or 403 enter the error state". Zero "will retry on `5xx` up to four times". On 401/403 the client enters a needs-auth state that requires a manual reconnect. — [Zero mutators](https://zero.rocicorp.dev/docs/mutators)
- Maintainer (Boodman, Feb 2026): when a server mutator throws, the mutation is marked processed. For offline mutations this is wrong: "offline mutations should never be rejected this way". Supporting that would need a different implementation. — [Rocicorp bug 246605 "Offline Writes"](https://bugs.rocicorp.dev/p/zero/issue/246605)

**Linear (reverse-engineered)**
- If the server rejects a transaction, its rollback method "undo[es] any changes made on the client side". Local tables are not written until the server's delta arrives, because the local DB "is a subset of the server database (the SSOT)". — [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)

**Figma**
- The server is "the ultimate authority" and rejects, for example, parent updates that would create a cycle. To avoid flicker, the client discards incoming server values that conflict with its own *unacknowledged* property changes and shows its best prediction until acked. — [Figma blog](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)

**PowerSync**
- On a validation error, return a rejection "preferably with a 2xx response that includes the reason" so `uploadData()` completes the write and the queue moves on. A non-2xx response can block the queue, and "a change that stays at the front holds back every write behind it." — [PowerSync: write validation errors](https://docs.powersync.com/handling-writes/handling-write-validation-errors)
- Recommended: write the rejection reason "to a table that syncs back to the client". A backend **dead-letter queue** helps inspection, but applying those writes later is risky "because newer writes from the same client may already exist", so they would apply out of order. Also consider relaxing unnecessary constraints so fewer writes are rejected. — [PowerSync: write validation errors](https://docs.powersync.com/handling-writes/handling-write-validation-errors)
- There is no explicit rollback. Local changes stay on the device until the queue is empty and the client has synced to its latest write checkpoint. Then local data is replaced by the source DB state, and rejected changes disappear at that point. — [PowerSync: write validation errors](https://docs.powersync.com/handling-writes/handling-write-validation-errors)
- Conflict defaults: "Deletes always win". Otherwise last write received per field wins. The server may reject writes that break business rules, for example edits to a completed order. — [PowerSync: handling update conflicts](https://docs.powersync.com/handling-writes/handling-update-conflicts)

**Electric**
- A suggested baseline is to "clear all local state if any write is rejected". Nuanced alternatives are marking writes for manual resolution or clearing only causally dependent writes. Through-the-database rollback is harder because "the original write context is much harder to reconstruct". Blunt strategies are "perfectly serviceable" for many apps, citing Muse's finding that "conflicts are extremely rare". — [Electric writes guide](https://electric.ax/docs/guides/writes)

### Inferences
- Our "accept-with-warning" and "hold for review" outcomes fit PowerSync's advice: **ack with 2xx + status** so the till's queue drains, and keep the problem on the server (dashboard) instead of in the browser. This matches the user's requirement that the ERPNext dashboard is where the manager acts.
- "Hold" must count as *processed* for sequence purposes (advance `till_last_seq`), or later sales jam behind it. PowerSync's dead-letter warning applies here: if a held sale is later approved, apply it as a new server-side action with its original timestamp, not as a replay, and be aware that later sales (for example stock moves) already landed.
- A POS sale is a fact that already happened (goods left the store), so "revert the optimistic write" (Zero, Linear) is not acceptable. Boodman's own comment that offline mutations "should never be rejected" this way supports treating rejection as an exception workflow, not a rollback.
- Keep 5xx/network failures as retry-without-advance (Replicache "temporary error"), and keep 401 as a separate re-auth state (Zero, Replicache) so an expired session doesn't look like a poison message.
- Like Zero's `.client`/`.server` split: print the receipt off the local result, and show server status (synced / warning / held) separately.

### Gaps
- No engine documents a human-in-the-loop "hold" state. This is novel territory for us.

## 3. Keeping the local copy of reference data fresh and bounded

### Takeaway
The field has moved from "sync the whole dataset" (old Replicache client view, Linear full bootstrap) to **declarative partial sync**: Linear sync groups plus lazy loading, PowerSync buckets / Sync Streams, Electric Shapes over HTTP, and Zero query-driven sync. Freshness comes from a **server-ordered change log plus a client cursor** (Linear `lastSyncId`, Replicache cookie, PowerSync checkpoints/op_id). Two lessons: (a) at scale, *serving* the change log needs a dedicated index (Linear 2026), and (b) store synced rows schema-flexibly (PowerSync JSON) so schema changes don't need client migrations.

### Cited Findings
- **Linear bootstrap modes** (reverse-engineered): *full* (no local store, no `lastSyncId`, or outdated models; streamed `/sync/bootstrap`), *partial* (models loaded by load strategy and sync groups, "loaded on demand"), and *local* (IndexedDB, then catch up with deltas). — [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)
- **Linear sync groups**: "a SyncGroup is essentially a collection of models linked to either a specific 'User' or 'Team'". This scopes access and data volume. — [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)
- **Linear IndexedDB layout**: a separate `linear_(hash)` DB per workspace per user. Each model has its own table, and `_meta` holds `lastSyncId`. — [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)
- **Linear delta sync at scale (Aug 18, 2026, Peter Travers)**:
  - "Each workspace has its own immutable ordered sync action log." Large workspaces produce about 1M sync actions/day, a client offline a few hours can return "hundreds of thousands of actions behind", and the logs total over 20 TB.
  - The old Postgres read path burned CPU intersecting ID ranges with permission and subscription arrays, and "Adding read replicas did not reduce the amount of intersection work required per request."
  - The fix moved the serving index to turbopuffer posting lists per sync group (CDC lag about 1s p50), with Postgres serving the recent tail and fallback. It was shadow-tested before cutover.
  - Lessons: "storing a change log and serving a change log are different problems"; "Postgres is the right place to commit and retain our client-facing WAL".
  - — [Rebuilding Linear's delta sync read path](https://linear.app/now/rebuilding-delta-sync-read-path)
- Linear's 2023 talk "Scaling the Linear Sync Engine" (Tuomas Artman, June 2023) covers "the challenges we've had scaling the sync engine" and how the API formed around them. It is a sequel to his React Helsinki talk on internals. — [Linear blog: Scaling the Linear Sync Engine](https://linear.app/blog/scaling-the-linear-sync-engine) (transcript not retrieved)
- **Replicache pull**: an opaque cookie that, in the simplest form, "encapsulates the entire state of all data in the client view". The server returns a patch from the cookie. — [How Replicache Works](https://doc.replicache.dev/concepts/how-it-works)
- **Zero**: partial sync by writing normal queries in app code instead of "syncing whole tables or relying on static sync rules". It reuses cached data and falls back to the server. — [Zero introduction](https://zero.rocicorp.dev/docs/introduction). Limitation: "ZQL reads only return data already cached on the client" when offline. — [Zero mutators](https://zero.rocicorp.dev/docs/mutators)
- **PowerSync**:
  - Clients always read local SQLite, online or offline.
  - Data syncs per active Sync Streams / buckets. Overlapping buckets keep one row copy, "the one with the highest op_id".
  - Data is copied from `ps_oplog` into tables only "When a full checkpoint has been downloaded", which gives consistent snapshots.
  - Rows are stored as JSON, so the table "schema does not change when columns are added, removed or changed". Unknown tables go to `ps_untyped` and migrate later.
  - — [PowerSync client architecture](https://docs.powersync.com/architecture/client-architecture)
- **PowerSync**: if the app connects without an uploader, "pending mutations stop synced data from updating". Downloads wait for the upload queue. — [PowerSync JS web SDK](https://docs.powersync.com/client-sdk-references/javascript-web)
- **Electric (new)**: partial replication from Postgres using **Shapes** over a plain HTTP API, which "minimises state and works with standard proxies and CDNs". It replaced the Satellite WebSocket protocol. — [Electric Next blog, 2024-07-17](https://electric.ax/blog/2024/07/17/electric-next)
- **Figma**: on reconnect, the client "downloads a fresh copy of the document, reapplies any offline edits on top of this latest state". Re-bootstrap is used in place of incremental catch-up. — [Figma blog](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)

### Inferences
- For POS reference data (items, prices, stock for one POS Profile/warehouse), a Linear-style "sync group = POS Profile + warehouse + price list" scope with a server-ordered change cursor (modified timestamp + name, or a change-log seq) is enough. Figma's "just re-download on reconnect" is a valid fallback when the cursor is too old or the schema changed.
- PowerSync's rule that downloads apply only at a full checkpoint, and only once the upload queue has drained, is worth copying for **stock**. Otherwise a fresh server stock figure that doesn't yet include the till's own unsynced sales gets overlaid, and the shown quantity flips. Alternatively, compute displayed stock as server snapshot minus local pending sales, like Replicache's rebase.
- Store reference rows as JSON blobs keyed by doctype/name (PowerSync approach) to survive ERPNext field changes without IndexedDB migrations.

### Gaps
- Linear's 2023 talk content (beyond the abstract) was not retrieved as a primary transcript.

## 4. What went wrong / what each team changed

### Takeaway
The recurring lesson is to **simplify and narrow scope**. Electric threw away a vertically integrated, CRDT/permissions/migrations platform for a read-path-only HTTP sync engine. Rocicorp retired Reflect, put Replicache in maintenance mode, and made Zero **online-first, explicitly deprioritising offline writes**. Figma rejected OT and pure CRDTs because a central authority makes them unnecessary. Linear's scaling pain is in serving the change log to reconnecting clients.

### Cited Findings
- **Electric rewrite (2024-07-17)**:
  - "we often picked the more complex solution from the design space". "The complexity of the stack has provided a wide surface for bugs." Early adopters saw performance and reliability issues, and the team spent time on Docker networking, migration tooling, and client build tools.
  - The team cites Gall's law and "Worse is Better".
  - New stance: "Electric Next is a sync engine, not a local-first software platform". The write path is no longer prescribed. Finality of local writes is a long-term goal, "no longer a core design tenet". The DDLX permission rules gave way to options like Postgres RLS or middleware.
  - — [Electric Next](https://electric.ax/blog/2024/07/17/electric-next)
- **Rocicorp**: Reflect was retired (announced 2024-06-19, shut down 2024-11-01) to focus on Zero, "a new sync engine that builds on what we've learned from Replicache and Reflect". — [Retiring Reflect](https://rocicorp.dev/blog/retiring-reflect). Replicache was moved to maintenance mode and open-sourced. — [replicache.dev](https://replicache.dev/)
- **Zero and offline (Rocicorp bug 246605, created 2026-02-07, maintainer Aaron Boodman)**:
  - "Zero doesn't currently support offline writes." Writes made while `connecting` persist and replay across restarts.
  - **If the app restarts with a new Zero version or schema version, queued writes are stranded in the old storage area and effectively lost.** Replicache's "mutation recovery" had solved this and still needs porting.
  - With many queued mutations, reconnect is very slow because of local rebase.
  - Feb 23, 2026: the team "had chosen to focus on online for the foreseeable future" and pointed users to LiveStore. One user reported moving to PowerSync because offline was a hard blocker.
  - — [bug 246605](https://bugs.rocicorp.dev/p/zero/issue/246605)
- **Figma (2019)**: OTs were "unnecessarily complex for our problem space". The design is "inspired by CRDTs" but not a true CRDT, because a central server removes the overhead decentralised CRDTs need. Lessons: "CRDT literature can be relevant even if you're not creating a decentralized system", and "Taking time to research and prototype in the beginning really paid off." — [Figma blog](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)
- **Linear (2026)**: "Adding read replicas did not reduce the amount of intersection work". A GIN index was rejected for its write cost. The team split commit/retain (Postgres) from serve (turbopuffer). — [Linear delta sync read path](https://linear.app/now/rebuilding-delta-sync-read-path). Linear later replaced `subscribedSyncGroups` with `userSyncGroups`. — [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)

### Inferences
- Our design is already in the "simple" camp: a server-authoritative, op-log outbox with no CRDTs. That matches what Figma, Electric (post-rewrite) and PowerSync converged on.
- Zero's stranded-mutations-on-upgrade bug is the most directly relevant failure: **our outbox must survive POS app/asset upgrades and IndexedDB schema bumps**. Never key the outbox store by app version, and migrate it in place.
- Rebase cost growing with queue length (Zero) argues for keeping the client from recomputing state over hundreds of pending sales. Our sales are independent facts, so no rebase is needed beyond adjusting local stock.

### Gaps
- No primary Linear postmortem on offline-write failures was found.
- No Electric statement on the old architecture's SQLite-in-browser/CRDT specifics was found in the fetched post (it focuses on complexity generally).

## 5. Client storage durability, multiple tabs, and app upgrades with pending mutations

### Takeaway
All engines persist the queue in IndexedDB (or SQLite-on-IndexedDB/OPFS) *before* acknowledging the user action. They handle multiple tabs either by **sharing one store and electing one syncing tab** (PowerSync SharedWorker, Replicache client groups) or by per-tab clients sharing a cache. Upgrades with pending mutations are the weakest area across the industry. Replicache built "mutation recovery" to push pending mutations from old-schema client groups, and Zero lost it.

### Cited Findings
- **Replicache durability**: pending mutations are "persisted in case the tab closes before it can be pushed". — [How Replicache Works](https://doc.replicache.dev/concepts/how-it-works)
- **Replicache tabs**: same-`name` clients in one profile share a cache, and "Changes made by one client are visible to other clients, even while offline". "for brief periods during schema migrations, two client groups can coexist in the same browser profile". — [How Replicache Works](https://doc.replicache.dev/concepts/how-it-works)
- **Replicache mutation recovery (v9.0.0-beta.1)**: a new instance checks storage for other instances' unsent mutations (same `name`) and pushes them, including from older schema versions, using legacy pull/mutation versions. — [Replicache v9.0.0-beta.1 release](https://github.com/rocicorp/replicache/releases/tag/v9.0.0-beta.1); [Replicache v12 API docs](https://v12.doc.replicache.dev/api/classes/Replicache) (via search snippets; versions vary). `schemaVersion` is sent on pull and push so the server can serve old and new clients during rollout. — [Replicache Push reference](https://doc.replicache.dev/reference/server-push); [Replicache Launch Checklist](https://doc.replicache.dev/howto/launch) ("set it early")
- **Zero upgrades**: a new Zero or schema version creates a new storage area, and queued writes in the old one are effectively lost until mutation recovery is ported. — [bug 246605](https://bugs.rocicorp.dev/p/zero/issue/246605)
- **Linear schema migration** (reverse-engineered): a `schemaHash` from model metadata is stored per workspace DB. If it changes, the `schemaVersion` counter increments and is passed to `IndexedDB.open` to trigger migration. The pending `_transaction` table lives in the same DB. — [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)
- **PowerSync tabs**: `enableMultiTabs` (default true where SharedWorker exists) makes tabs "share one sync connection through a shared worker". With it off, "only one tab syncs at a time for a given database name". Multi-tab is off by default on Android, iOS, and Safari. Without `vfs`, the SDK uses IndexedDB. Client schema is applied via SQLite views, so client migrations are generally unnecessary. — [PowerSync JS web SDK](https://docs.powersync.com/client-sdk-references/javascript-web)
- **Electric**: the "shared persistent optimistic state" example persists pending writes to localStorage via valtio, which "makes offline writes more resilient". — [Electric writes guide](https://electric.ax/docs/guides/writes)

### Inferences
- For a till, enforce **one syncing tab per till** (Web Locks or BroadcastChannel leader election, like PowerSync's "one tab syncs at a time"). Allocate the gap-free sequence number inside the same IndexedDB transaction that writes the outbox row, so two tabs can never mint the same seq.
- Treat outbox schema as a long-lived, versioned contract. On upgrade, migrate in place, and have the server accept old payload versions (Replicache `schemaVersion` / mutator-renaming rule). Test "upgrade with 50 pending sales" explicitly, because Zero shipped without that path.
- Our heartbeat ("what the client still holds") is something none of these engines expose. The closest is Replicache's server-side `lastMutationID` per client plus the client's own pending list. It adds an operator-visible signal that a till holds unsynced sales, which suits the session-close guard the user wants.
- Request `navigator.storage.persist()` to reduce eviction risk. No engine source fetched here documented this, so it is not sourced.

### Gaps
- None of the fetched sources quantified IndexedDB eviction or durability failures in production. A search for incident reports would be needed.
- Linear's multi-tab coordination is not described in the reverse-engineering study's fetched portion.
