# Papers and theory: offline-first sync and reliable delivery (for the ERPNext offline POS outbox)

Scope: the academic and foundational writing behind our design. A browser POS writes each sale to an IndexedDB outbox with a client UUIDv7 idempotency key and a gap-free per-till sequence number. It sends batches of 1 to 5 sales to an authoritative server, which ingests them idempotently and either accepts each one (possibly with a warning) or holds it for human review. Offline selling is bounded by a time limit counted from the last server contact. The server uses heartbeats plus that limit to decide when a session may close. Stock may go negative offline; that is accepted and flagged.

Verification legend:
- **[V]**: read or quoted from the primary source during this session (text extracted from the paper or page).
- **[K]**: canonical, widely cited content stated from background knowledge. The URL is the canonical location, but the page was not re-fetched this session. The report writer should treat [K] items as well established but not freshly quoted.

Each finding says what the source says. Each "Inferences" section gives our interpretation for the POS.

---

## Q1. Local-first software, Automerge and CRDTs: when they fit and when they don't (money, inventory, invariants)

### Takeaway
Local-first and CRDTs are built for collaborative documents where every concurrent edit can be merged with no central arbiter. The local-first essay itself puts banking-style systems outside that scope, and CRDTs cannot enforce invariants that span replicas, such as "stock >= 0" or "gap-free invoice numbers". We should borrow the local-first UX ideals (no spinners, network optional) and the "append immutable operations" idea, but keep the ERPNext server as the single authority. We should not build a CRDT-based ledger.

### Cited Findings
- **Citation [V]:** Martin Kleppmann, Adam Wiggins, Peter van Hardenberg, Mark McGranaghan. "Local-first software: you own your data, in spite of the cloud." *Onward! 2019* (ACM SIGPLAN), pp. 154–178. DOI 10.1145/3359591.3359737. https://www.inkandswitch.com/essay/local-first/
- **Seven ideals [V]:** (1) No spinners: your work at your fingertips; (2) your work is not trapped on one device; (3) the network is optional; (4) seamless collaboration; (5) the Long Now; (6) security and privacy by default; (7) you retain ultimate ownership and control. — [Ink & Switch](https://www.inkandswitch.com/essay/local-first/)
- **CRDT limits the paper admits [V]:** when "multiple users concurrently update the same property of the same object," a CRDT keeps all the conflicting values and leaves the choice to the app or the user. CRDTs "accumulate a large change history, which creates performance problems." "Network communication remains an unsolved problem." — [Ink & Switch](https://www.inkandswitch.com/essay/local-first/)
- **Scope exclusion [V]:** the essay sets aside banking and similar services as "well served by centralized systems." In local-first, servers are "in a supporting role, not the source of truth." — [Ink & Switch](https://www.inkandswitch.com/essay/local-first/)
- **Automerge [V]:** an open-source JavaScript CRDT from Ink & Switch. The authors "do not claim that these libraries fully realize local-first ideals." — [Ink & Switch](https://www.inkandswitch.com/essay/local-first/); project site https://automerge.org/
- **CRDT foundations [K]:** Marc Shapiro, Nuno Preguiça, Carlos Baquero, Marek Zawirski. "Conflict-free Replicated Data Types." *SSS 2011* (LNCS 6976), pp. 386–400; the long version is INRIA RR-7506, "A comprehensive study of Convergent and Commutative Replicated Data Types" (2011). https://inria.hal.science/inria-00609399 and https://inria.hal.science/inria-00555588. Core result: strong eventual consistency follows when states form a join-semilattice with monotone merges (CvRDT) or when concurrent operations commute (CmRDT). Examples include G-Counter, PN-Counter, OR-Set and LWW-Register.
- **Why CRDTs can't guard invariants [V, via Bailis]:** a PN-counter can track stock, but the invariant "counter > 0" is *not* I-confluent under decrement (Table 2, row 13, "> / Decrement [Counter] / No"). Two replicas can each decrement safely, yet the merged result can fall below zero. An LWW balance loses concurrent withdrawals, "a classic example of the Lost Update anomaly." — [Bailis et al., VLDB 2015](https://www.vldb.org/pvldb/vol8/p185-bailis.pdf)
- **Later Ink & Switch work [K]:** follow-on work includes Kleppmann's "Making CRDTs Byzantine fault tolerant" (PaPoC 2022), the Peritext rich-text CRDT (CSCW 2022), and the "Keyhive" and "Beehive" access-control research. All of it targets collaborative documents, not ledgers. https://www.inkandswitch.com/

### Inferences
- A POS sale is not a collaborative document. It is a **single-writer, append-only fact** (one till creates it and nobody edits it concurrently). The merge problem is trivial, because sales merge by set union keyed on the idempotency key. That union is in effect a G-Set CRDT: union is commutative, associative and idempotent, so sync converges whatever the order or duplication. We get CRDT-like convergence for the outbox without any CRDT library.
- The hard parts (stock, gap-free legal invoice numbers, payment reconciliation) are invariant problems that CRDTs explicitly cannot solve. That supports keeping ERPNext as the authority and treating offline effects as provisional until the server ingests them. It also supports the "accept with warning / hold" outcomes instead of auto-merging.
- Ideals 1 and 3 (no spinners, network optional) are good UX acceptance criteria for the till. Ideal 7 (the user owns the data) does not apply, because the business's books are owned by the server.

### Gaps
- I found no peer-reviewed paper that applies CRDTs to retail POS or double-entry ledgers in production. Claims that CRDTs are "used in POS" (in vendor blogs, for example) were not verified.

---

## Q2. Bayou (1995): tentative vs committed writes, dependency checks, merge procedures

### Takeaway
Bayou is the closest academic match to our design. Each write carries an application-defined **dependency check**, which can express a constraint such as "balance >= $100", plus a **merge procedure**. Writes stay **tentative** until a single **primary** commits them in a total order. When automatic merging fails, the conflict goes to an **error log for a human**. That maps directly onto "accepted / accepted with warning / held for review".

### Cited Findings
- **Citation [V]:** Douglas B. Terry, Marvin M. Theimer, Karin Petersen, Alan J. Demers, Mike J. Spreitzer, Carl H. Hauser. "Managing Update Conflicts in Bayou, a Weakly Connected Replicated Storage System." *SOSP '95*, ACM, pp. 172–183. DOI 10.1145/224056.224070. PDF: https://www.cs.utexas.edu/~lorenzo/corsi/cs380d/papers/p172-terry.pdf
- **Dependency checks [V]:** "Each Write operation includes a dependency check consisting of an application-supplied query and its expected result. A conflict is detected if [the query] does not return the expected result." Because the queries can read any data, "dependency checks can enforce arbitrary, multi-item integrity constraints." Example: for a $100 transfer, "the real requirement, however, is that the account have at least $100", which is weaker and more useful than checking that the balance is unchanged. — [Terry et al.](https://www.cs.utexas.edu/~lorenzo/corsi/cs380d/papers/p172-terry.pdf) §4.2
- **Merge procedures and human fallback [V]:** "In the case where automatic resolution is not possible, the merge procedure will still run to completion, but is expected to produce a revised update that logs the detected conflict in some fashion that will enable a person to resolve the conflict later... By convention, most Bayou data collections include an error log for unresolvable conflicts." Replicas stay available while conflicts are unresolved, unlike Coda and Ficus, which lock. The paper names the risk: new writes may depend on conflicted data, which "may lead to cascaded conflict resolution." — §4.3
- **Tentative vs committed [V]:** writes stay tentative until committed. "Committed Writes, in commit order, are placed ahead of any tentative Writes in each server's Write log." Bayou uses "a primary commit scheme... one server designated as the primary takes responsibility for committing updates," chosen over two-phase commit because "it alleviates the need to gather a majority quorum" among mostly disconnected nodes. — §5 (stability and commit)
- **Tentative identifiers [V]:** in the bibliography example, "An entry's key is tentatively assigned when the entry is added. A user must be aware that the assigned keys are only tentative and may change when the entry is 'committed.'" A user who embeds the tentative key elsewhere "must also remember later to check that the key assigned when the entry was committed is in fact the expected one." — §2
- **UI exposure [V]:** in the meeting room app, tentative reservations are shown as tentative in the UI until they become committed. — §2

### Inferences
- Mapping: Bayou write = outbox sale; dependency check = the server's ingest validations (price, stock, customer credit, POS profile, session open); merge procedure = deterministic auto-resolution (allow negative stock and set a flag); error log = the "held" queue on the ERPNext dashboard; primary commit = ERPNext submitting the invoice and assigning its legal name.
- **Express checks as the real business requirement, not as "nothing changed".** Bayou's $100 example argues against rejecting a sale just because an item price changed while the till was offline. The check should be "price is within tolerance" or "the till used the price list valid at sale time".
- **The tentative-key lesson matches our offline receipt number.** A receipt printed offline shows a client-side number (till prefix plus per-till sequence) before the server's ERPNext invoice name exists. As Bayou warns, anything that references it (returns, reprints, search) must resolve both identifiers. That supports the user's requirement that search covers the offline number.
- **Cascaded conflicts:** a held sale can make later sales from the same till questionable (for example, a return against a held sale). The design needs a rule for dependent items in the outbox, such as processing the outbox strictly in per-till sequence order or holding dependents.
- **Mark tentative state in the UI**, for example "Pending sync" on receipts and the till's history, as Bayou did for reservations.

### Gaps
- Bayou's session guarantees paper (Terry et al., "Session Guarantees for Weakly Consistent Replicated Data," PDIS 1994) is relevant to read-your-writes on the till but was not fetched this session [K].

---

## Q3. Dynamo (2007): shopping cart, vector clocks, "add to cart never lost"

### Takeaway
Dynamo shows that a business-critical write path can be "always writeable" if the application tolerates divergent versions and reconciles them semantically. It also shows the known cost: merging carts by union means **deleted items can resurface**. Our append-only sales avoid that problem because sales are never deleted, only voided by a new compensating document.

### Cited Findings
- **Citation [K]:** Giuseppe DeCandia, Deniz Hastorun, Madan Jampani, Gunavardhan Kakulapati, Avinash Lakshman, Alex Pilchin, Swaminathan Sivasubramanian, Peter Vosshall, Werner Vogels. "Dynamo: Amazon's Highly Available Key-value Store." *SOSP '07*, pp. 205–220. DOI 10.1145/1294261.1294281. https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf
- **[K]** Design goal: the shopping cart must let customers add or remove items "even if disks are failing, network routes are flapping, or data centers are being destroyed by tornados." Dynamo is an "always writeable" store that pushes conflict resolution to reads.
- **[K]** Versions are tracked with vector clocks. When versions diverge, the client gets all the siblings and reconciles them; the cart merges them by union. The paper notes that "deleted items can resurface" as a result, and accepts this because an add-to-cart is never lost.
- **[K]** Vector clock size is capped by truncating the oldest (node, counter) pairs past a threshold (about 10). The paper calls this a theoretical risk to reconciliation accuracy that was not seen in production.
- **[K]** Sloppy quorum (N, R, W), hinted handoff and Merkle-tree anti-entropy keep the store available during partitions.

### Inferences
- "Never lose an add-to-cart" corresponds to "never lose a completed sale". Our durability boundary is the IndexedDB commit before the receipt prints. The sale must be durably in the outbox before we print or report success.
- We don't need vector clocks. Each sale has exactly one writer (its till), so there is no concurrent-version problem per document. Causality only matters within a till, and the per-till sequence number already captures it as a total order per writer. Session-level ordering (open, sales, close) is also per till.
- The "resurfacing deletes" problem is why sales should never be deleted or edited in the outbox after creation. Voids and returns should be new immutable records (see Helland, Q4).

### Gaps
- The Dynamo PDF was not re-fetched this session. The quotes above are canonical and widely reproduced, but the page numbers were not checked.

---

## Q4. Pat Helland: entities and activities, memories/guesses/apologies, quicksand, immutability

### Takeaway
Helland gives the business framing for our design. Without synchronous coordination, every local action is a **guess** grounded in local **memories**, and the business must be ready to **apologize** (compensate), automatically where possible and through a human queue otherwise. Requests need a **uniquifier** so retries collapse into one (idempotence). The risk tolerance can be chosen **per operation**: coordinate for high-value cases and act locally for low-value ones.

### Cited Findings
- **Building on Quicksand, citation [V]:** Pat Helland, Dave Campbell. "Building on Quicksand." *CIDR 2009*. https://www.cidrdb.org/cidr2009/Paper_133.pdf (also arXiv:0909.1788)
- **Uniquifier [V]:** "each request is submitted with a 'uniquifier' that ensures the request is unique (and ensures retries will be associated with the original request)". "The uniquifier allows the system to recognize multiple executions of the same request. In this fashion, they can be collapsed and the work becomes idempotent." — [Quicksand](https://www.cidrdb.org/cidr2009/Paper_133.pdf) §2, §5.4
- **Probabilistic business rules [V]:** when business-rule enforcement is asynchronously tied to the primary, "the enforcement of these rules inevitably becomes probabilistic!" (Distribution + Asynchrony → Probabilities of Enforcement). — §5.2
- **Escrow and commutativity [V]:** with commutative add and subtract operations and worst-case bounds, "The system simply needs to track the worst case for all the transactions pending commitment. A new operation will be delayed if it MIGHT cause the value to fall out of bounds." Escrow "offers crisp semantics because it is functioning on a centralized location." In contrast, "WRITES to a database are not commutative!", although application operations can be. — §5.3
- **Memories, Guesses, Apologies [V]:** "Memories: Your local replica has seen what it has seen..." "Guesses: Any time an application takes an action based upon local information, it may be wrong... It is simply a matter of business choice as to the quality of the guess." "Apologies: ... Every business includes apologies... these may be manual with the software enqueuing the problem for human work. Alternatively, application code may issue some apologies for which it has specially designed apology code while asking for human help for those apologies beyond its designed cases." — §5.4
- **Per-operation risk [V]:** "it is possible to have multiple business rules with different guarantees." Examples: "Locally clear a check if the face value is less than $10,000. If it exceeds $10,000, double check with all the replicas"; ship a Harry Potter book "based on a local opinion of the inventory. In contrast, the one and only one Gutenberg bible requires strict coordination!" — §5.5
- **ACID 2.0 [V]:** "Associative, Commutative, Idempotent, and Distributed". The goal is to succeed if the pieces of work happen "At least once, Anywhere in the system, In any order." — §8
- **Life beyond Distributed Transactions [K]:** Pat Helland. "Life beyond Distributed Transactions: an Apostate's Opinion." *CIDR 2007*, https://www.cidrdb.org/cidr2007/papers/cidr07p15.pdf; revised in *ACM Queue* 14(5), 2016, https://queue.acm.org/detail.cfm?id=3025012 (the Queue page returned 403 to the fetcher this session). Key ideas: data lives in **entities** with unique keys, and atomic transactions are confined to one entity. Entities talk through messages that are delivered **at least once**, so receivers must be **idempotent**. An entity keeps per-partner state ("activities") to remember which messages it has processed. Agreement across entities uses tentative operations followed by confirm or cancel, a workflow with uncertainty instead of 2PC.
- **Memories, Guesses, and Apologies blog post [K]:** Pat Helland, MSDN blog, May 2007 (archived copies vary; originally at blogs.msdn.com/pathelland). It expands the same triad: businesses have always run on apologies, such as overbooked flights and out-of-stock orders.
- **Immutability Changes Everything [K]:** Pat Helland. *CIDR 2015*, https://www.cidrdb.org/cidr2015/Papers/CIDR15_Paper16.pdf; also *ACM Queue* 13(9), 2015 and *CACM* 59(1), 2016. Thesis: "Accountants don't use erasers." Append-only logs of immutable facts, with derived views computed from them, make replication and idempotence tractable. Corrections are new entries, not overwrites.

### Inferences
- **Our outcome states are Helland's apology taxonomy.** "Accepted" means the guess was right. "Accepted with warning" means an apology handled by designed code: negative stock is flagged and replenishment or recount follows. "Held for review" means the apology is "enqueued for human work", which belongs on the manager's ERPNext dashboard. The dashboard actions the user requested are the human-apology workflow.
- **The idempotency key is Helland's uniquifier.** It should be generated once, at sale creation, and stored with the sale. It must never be regenerated on retry.
- **The offline time limit is the "stomach for risk" dial.** Helland's per-operation tiers suggest that thresholds could vary by operation later. For example, cap the offline sale value, or block offline returns and refunds, which work like the $10,000 check, while allowing ordinary sales (the Harry Potter case). That extension is our suggestion, not something already in the design.
- **Negative stock offline is the Harry Potter case**: an action taken "based on a local opinion of the inventory," whose occasional failure the business accepts and corrects with a stock adjustment, which is the apology.
- **Immutability:** outbox entries should be immutable facts. A void or return is a new fact referencing the original, which matches ERPNext's own cancel/amend and return-against model. The server's warnings and held states are additional facts about a sale, not edits to it.

### Gaps
- The 2016 Queue revision of "Life beyond" could not be fetched (403). Its content is summarized from knowledge of the 2007 CIDR paper.

---

## Q5. Exactly-once delivery: impossible end-to-end; at-least-once plus idempotent receiver

### Takeaway
Exactly-once *delivery* is impossible over an unreliable network (Two Generals). What systems actually provide is **exactly-once processing (effect)**: at-least-once retries plus an idempotent receiver that remembers what it has processed. Kafka's "exactly-once semantics" is this pattern inside a closed system. It does not cover external side effects. Our browser-to-server hop must be designed as at-least-once plus dedup.

### Cited Findings
- **[V]** Tyler Treat. "You Cannot Have Exactly-Once Delivery." *Brave New Geek*, 25 March 2015. https://bravenewgeek.com/you-cannot-have-exactly-once-delivery/. The post cites Two Generals, Byzantine Generals and FLP as "impossibility results". A sender cannot tell a lost message from a lost acknowledgment, a dead receiver or a slow one. Acknowledging before processing gives at-most-once; acknowledging after processing gives at-least-once with duplicates. "The way we achieve exactly-once delivery in practice is by faking it" through idempotent operations or consumer-side dedup. "There is no now" in a distributed system. Commenters point out that FLP assumes reliable links and concerns liveness, and that "exactly-once" in practice means at-least-once plus dedup.
- **Two Generals [K]:** E. A. Akkoyunlu, K. Ekanadham, R. V. Huber. "Some Constraints and Tradeoffs in the Design of Network Communications." *SOSP '75*, DOI 10.1145/800213.806523. The name "Two Generals" comes from Jim Gray, "Notes on Data Base Operating Systems" (1978). No finite exchange of messages over a lossy channel can guarantee common knowledge.
- **FLP [K]:** Fischer, Lynch, Paterson. "Impossibility of Distributed Consensus with One Faulty Process." *JACM* 32(2), 1985. DOI 10.1145/3149.214121.
- **End-to-end argument [K]:** J. H. Saltzer, D. P. Reed, D. D. Clark. "End-to-End Arguments in System Design." *ACM TOCS* 2(4), 1984. https://web.mit.edu/Saltzer/www/publications/endtoend/endtoend.pdf. Reliability guarantees such as duplicate suppression can only be complete when the application endpoints implement them. Their example, "careful file transfer", covers duplicate message suppression. Lower-layer guarantees, like TCP's or HTTP retries, are performance optimizations only.
- **Kafka EOS [K]:** Neha Narkhede. "Exactly-once Semantics are Possible: Here's How Kafka Does It." Confluent blog, June 2017. https://www.confluent.io/blog/exactly-once-semantics-are-possible-heres-how-apache-kafka-does-it/. Mechanism: an idempotent producer (producer ID plus a per-partition sequence number, so the broker drops duplicates) and transactions across partitions with read_committed consumers. The scope is Kafka-to-Kafka read-process-write. External side effects still need the sink to be idempotent. Related KIP-98: https://cwiki.apache.org/confluence/display/KAFKA/KIP-98+-+Exactly+Once+Delivery+and+Transactional+Messaging

### Inferences
- **The Kafka idempotent producer is structurally our design.** Kafka uses (producer ID, monotonically increasing sequence per partition), and the broker rejects duplicates and detects gaps. Ours is (till/session ID, per-till sequence). That gives the server two independent dedup mechanisms: the UUIDv7 key gives exact dedup, and the per-till sequence gives gap and reorder detection ("I have seq 1–41 and 43, so 42 is missing"). The server should use the sequence to **detect missing sales**, not only to order them, which is a strong argument for keeping the gap-free per-till sequence.
- **The end-to-end argument says browser fetch retries, service workers or HTTP-level guarantees do not replace server-side dedup.** Dedup must live in the ERPNext ingest endpoint, keyed on the business-level key.
- **The ambiguous response is the normal case to design for.** When a request times out after the server committed, the client must retry with the same key and get back the original result. The netlab memory's "submit-as-success" bug is exactly a failure to treat an ambiguous outcome as unknown.
- **Batching (1–5 sales):** processing must be idempotent per item, not per batch, and the response must report each item's outcome. A partially processed batch is then safe to resend whole.

### Gaps
- No primary academic paper titled "exactly-once is impossible" exists. The claim rests on Two Generals and the end-to-end argument plus practitioner write-ups (Treat). The report should present it that way.

---

## Q6. Transactional outbox, inbox / idempotent consumer, Stripe-style idempotency keys

### Takeaway
The client side is a transactional outbox: the sale and its "to send" record are committed atomically in IndexedDB. The server side is an idempotent consumer, or inbox: the dedup record is committed in the same DB transaction as the invoice. Brandur's Stripe-style design adds the details we need: **key scope**, **request-fingerprint mismatch → 409**, **in-flight locking**, **recovery points** for multi-step work, a **completer** for abandoned requests, and a **reaper** with a retention horizon.

### Cited Findings
- **Brandur Leach [V]**, "Implementing Stripe-like Idempotency Keys in Postgres," brandur.org, 2017. https://brandur.org/idempotency-keys
  - Key is client-supplied (max 100 chars) with a **unique index on (user_id, idempotency_key)**, so keys are scoped per user.
  - `request_method`, `request_path` and `request_params` are stored. Reusing a key with different params returns **409**, because sending different requests under one key "is a bug."
  - `locked_at` marks the key as in progress. A concurrent retry gets **409** while the lock is held, and a stale lock (older than a timeout) can be reacquired.
  - `recovery_point` records the last completed phase (`started` → … → `finished`) and is written in the **same transaction** as that phase's work. Retries resume from the last committed point, and the phases form "a directed and acyclic state machine."
  - **Foreign state mutations**, such as charges or emails, can't be rolled back and each gets its own phase: "We've pushed data into a system beyond our own boundaries and we shouldn't lose track of it."
  - Phases run under SERIALIZABLE isolation. Serialization failures and concurrent unique-key inserts map to 409.
  - `response_code` and `response_body` are stored, and replays return them.
  - Keys are "not meant to be used as a permanent request archive." Recycle them after "say 24 hours or so". The reaper section suggests "about 72 hours" so a Friday bug can be retried on Monday.
  - **Completer:** pushes abandoned requests to completion. **Reaper:** deletes expired keys and records anything that couldn't be cleaned up for human review.
  - The post does not cover client backoff or jitter (verified absent).
- **Transactional outbox [K]:** Chris Richardson, "Pattern: Transactional outbox," microservices.io. https://microservices.io/patterns/data/transactional-outbox.html. The business record and an outbox message are inserted in one local transaction, and a separate relay publishes the messages. The pattern notes that the relay may publish a message more than once, so consumers must be idempotent.
- **Idempotent consumer [K]:** Chris Richardson, "Pattern: Idempotent Consumer," microservices.io. https://microservices.io/patterns/communication-style/idempotent-consumer.html. The consumer records processed message IDs in a table, in the same transaction as its business updates.
- **Debezium outbox [K]:** Gunnar Morling, "Reliable Microservices Data Exchange With the Outbox Pattern," Debezium blog, 2019. https://debezium.io/blog/2019/02/19/reliable-microservices-data-exchange-with-the-outbox-pattern/. CDC tails the outbox table and carries the message ID for consumer dedup.
- **Stripe API docs [K]:** Stripe idempotent requests, https://docs.stripe.com/api/idempotent_requests. Keys up to 255 chars, V4 UUIDs suggested. Results are saved for the first request, including 500s. Keys can be pruned after at least 24 hours, and parameter mismatches error. Related: Brandur, "Designing robust and predictable APIs with idempotency," Stripe blog, 2017, https://stripe.com/blog/idempotency (recommends exponential backoff with jitter on clients).

### Inferences
- **Client outbox:** one IndexedDB transaction must write the sale record, the outbox entry and the sequence counter increment together. If the counter increments in a separate transaction, a crash can create a gap or a duplicate sequence number. Gap-free per till means "allocate the number and persist the sale atomically".
- **Server inbox:** the dedup row (idempotency key, till, sequence, request hash, status, resulting invoice name, outcome JSON) must be committed in the **same DB transaction** as the POS Invoice insert. ERPNext/Frappe commits per request by default. Watch out for code paths that call `frappe.db.commit()` mid-ingest, or that enqueue jobs before commit, because they break the atomicity (see the memory note on ERPNext closing commits).
- **Key scope:** scope uniqueness to (company or POS Profile, idempotency key), or simply globally, since UUIDv7 collisions are negligible. Also enforce uniqueness on (till/session, sequence) as a second guard.
- **Request fingerprint:** store a hash of the canonical sale payload. The same key with a different payload means a client bug or tampering, so hold it and alert. Never overwrite silently.
- **Recovery points:** ingest may involve several steps (create invoice, submit, allocate payments, stock ledger). Each step should be resumable, or the whole thing should be one transaction. Where a step touches something external, such as printing or an e-receipt SMS, treat it as a "foreign state mutation" in its own phase.
- **Retention differs from Stripe's:** a till can be offline for the whole offline limit plus time to notice. Dedup records must outlive the maximum offline window plus a margin. In practice, keep them as long as the invoices exist, which is permanent, because the key belongs on the invoice itself. Stripe's 24h does **not** carry over.
- **Locking / 409:** two tabs, or a retry racing the original, must not double-ingest. Use a row lock or unique constraint on the key, and return "in progress, retry later" to the loser.
- **Completer:** this corresponds to the server noticing sessions whose heartbeats stopped with sales outstanding (per-till sequence gaps). The dashboard should surface them.

### Gaps
- The microservices.io, Debezium and Stripe docs pages were not re-fetched this session. Their content is standard and described from knowledge.

---

## Q7. Time and clocks: Lamport, HLC, client clock skew, UUIDv7 monotonicity; escrow and bounded staleness for inventory

### Takeaway
Wall-clock time on a till cannot be trusted for ordering or for security decisions. Use **per-till sequence numbers (a Lamport-style counter per writer) for ordering**, keep the **device timestamp as an informational "claimed time"**, and record **server receive time** as authoritative. Measure the offline time limit from the last server contact using a **monotonic clock** (`performance.now()` plus persisted checkpoints), not `Date.now()`. UUIDv7 gives sortable keys, but RFC 9562 makes no promise about clock accuracy, so UUIDv7s must not be treated as timestamps. Escrow is the textbook way to make inventory decrements safe offline. It is noted here as a possible future upgrade over "allow negative with flag".

### Cited Findings
- **Lamport [K]:** Leslie Lamport. "Time, Clocks, and the Ordering of Events in a Distributed System." *CACM* 21(7):558–565, 1978. DOI 10.1145/359545.359563. https://lamport.azurewebsites.net/pubs/time-clocks.pdf. Defines happened-before and logical clocks: a ⟶ b implies C(a) < C(b), but not the converse.
- **HLC [V]:** Sandeep Kulkarni, Murat Demirbas, Deepak Madeppa, Bharadwaj Avva, Marcelo Leone. "Logical Physical Clocks and Consistent Snapshots in Globally Distributed Databases." Univ. at Buffalo Tech Report 2014-04 (published at *OPODIS 2014*, LNCS 8878). https://cse.buffalo.edu/tech-reports/2014-04.pdf. "HLC captures the causality relationship like logical clocks... HLC can be used in lieu of physical/NTP clocks since it maintains its logical clock to be always close to the NTP clock. Moreover HLC fits in to 64 bits NTP timestamp format, and is masking tolerant to NTP kinks and uncertainties."
- **RFC 9562 [V]:** K. Davis, B. Peabody, P. Leach. "Universally Unique IDentifiers (UUIDs)." *RFC 9562*, IETF, May 2024 (obsoletes RFC 4122). https://www.rfc-editor.org/rfc/rfc9562.html
  - §5.7: UUIDv7 = 48-bit Unix epoch milliseconds plus 74 bits of random (or counter and random) data. "Implementations SHOULD utilize UUIDv7 instead of UUIDv1 and UUIDv6 if possible."
  - §6.1: "This specification makes no requirement or guarantee about how close the clock value needs to be to the actual time." If generation outruns the clock, implementations may error or stall, and they "MUST NOT knowingly return duplicate values due to a counter rollover."
  - §6.2: monotonicity within a millisecond via Method 1 (a dedicated counter seeded randomly per tick), Method 2 (a monotonic random increment) or Method 3 (12 bits of sub-millisecond precision). "Counter rollovers MUST be handled by the application." If the clock goes backwards, the application should detect it and, for example, reuse the previous timestamp and increment the counter.
  - §6.11 and §6.12: UUIDv7s sort as opaque bytes and give good index locality. Applications should treat UUIDs as opaque where possible.
- **Escrow [K]:** Patrick E. O'Neil. "The Escrow Transactional Method." *ACM TODS* 11(4):405–430, 1986. DOI 10.1145/7239.7265. Quantities are reserved in escrow, and concurrent commutative decrements proceed as long as the worst case stays within bounds. Helland [V] summarizes this in Quicksand §5.3 (quoted in Q4).
- **Bounded divergence / reservations [K]:** Haifeng Yu, Amin Vahdat. "Design and Evaluation of a Conit-Based Continuous Consistency Model for Replicated Services." *ACM TOCS* 20(3), 2002 (TACT). Bounds numerical error, order error and staleness per replica. Also: Balegas et al., "Putting Consistency Back into Eventual Consistency" (Indigo, *EuroSys 2015*), DOI 10.1145/2741948.2741972. Reservations or escrow-style rights are pre-distributed to replicas so that numeric invariants such as stock >= 0 hold without coordination.
- **Bounded staleness [K]:** Bailis et al. "Probabilistically Bounded Staleness for Practical Partial Quorums." *VLDB 2012*. https://vldb.org/pvldb/vol5/p776_peterbailis_vldb2012.pdf

### Inferences
- **Ordering:** the per-till sequence is a per-writer logical clock. It is sufficient because sales from different tills don't causally depend on each other, apart from returns referencing an original sale, which the reference makes explicit. HLCs would only matter if tills exchanged data peer to peer, which they don't.
- **The offline time limit must survive device clock tampering or drift.** If a cashier moves the clock back, `Date.now()` arithmetic would extend offline selling indefinitely. Safer: on each server contact, persist (server_time, client monotonic reading, wall time). While offline, measure elapsed time with `performance.now()` within a page lifetime, and take the maximum of the monotonic and wall-clock estimates. A page reload resets `performance.now()`, so also persist "elapsed so far" checkpoints and never let elapsed time decrease. If the wall clock goes backwards across a reload, treat that as suspicious, fail closed and stop offline selling. (This is our design inference; no paper prescribes it.)
- **UUIDv7 generation in the browser:** use a library that implements §6.2 monotonicity, Method 1 or 2. Don't use the UUIDv7 timestamp as the sale time, and don't trust it for ordering across tills. Clock skew can make one till's keys sort far in the past or future. Ordering for display should come from server receive time plus the per-till sequence. The UUIDv7 is only a unique key that happens to index well.
- **Server-side time:** record both `client_claimed_at` and `server_received_at`. Flag large skew, for example over 10 minutes, as a warning attribute on the sale. This matters for daily totals and closing-period boundaries.
- **Escrow as a future option:** instead of allowing negative stock, the server could grant each till an offline allowance per item while it is online (an escrow reservation). That allowance is enforced locally, so stock can never go negative. The cost is complexity and stranded reservations, so "allow negative and flag" (Phase 1) is a reasonable simplification. This is our inference.

### Gaps
- I didn't find literature specifically on browser clock tampering for offline licensing or time limits. The monotonic-clock guidance above is engineering inference.

---

## Q8. Invariant confluence (Bailis et al., VLDB 2015): which invariants can hold without coordination

### Takeaway
I-confluence gives a precise test. An invariant can be kept without coordination if and only if merging any two independently valid states is still valid. In Table 2 of the paper: **uniqueness of a chosen value: No**; **uniqueness of a system-chosen value: Yes** (given replica IDs); **AUTO_INCREMENT/sequential IDs: No**; **counter > k under decrement: No** (so non-negative stock needs coordination); **foreign key insert: Yes**. The paper's TPC-C solution, which uses **a temporary unique ID and assigns the real sequential ID at commit with a tmpID→realID lookup table**, is our offline receipt number → ERPNext invoice name design.

### Cited Findings
- **Citation [V]:** Peter Bailis, Alan Fekete, Michael J. Franklin, Ali Ghodsi, Joseph M. Hellerstein, Ion Stoica. "Coordination Avoidance in Database Systems." *PVLDB* 8(3):185–196, 2014 (presented at VLDB 2015). https://www.vldb.org/pvldb/vol8/p185-bailis.pdf. Extended version: arXiv:1402.2237.
- **Definition [V]:** I-confluence analysis "provides a necessary and sufficient condition for safe, coordination-free execution." Informally: "If two independent decisions to commit can result in invalid converged state, then replicas must coordinate." §4
- **Table 2 [V]** (invariant / operation / I-confluent?):
  - Attribute equality or inequality / any: Yes
  - Uniqueness / choose specific value: **No**
  - Uniqueness / choose some value: **Yes**
  - AUTO_INCREMENT / insert: **No**
  - Foreign key / insert: Yes; foreign key / delete: No; cascading delete: Yes
  - Secondary indexing and materialized views / update: Yes
  - `>` / increment counter: Yes; `<` / increment: No; **`>` / decrement: No**; `<` / decrement: Yes
- **Uniqueness [V]:** "uniqueness is not I-confluent for inserts of unique values (Claim 3)". But for system-assigned IDs, "we can achieve uniqueness without coordination—as long as we have a notion of replica membership (e.g., server or replica IDs)." §5.1
- **Lost update [V]:** an LWW account balance with two concurrent withdrawals "might result in a database state reflecting only one transaction (a classic example of the Lost Update anomaly)." §5.2
- **TPC-C [V]:** of 12 TPC-C consistency criteria, 10 are I-confluent. The two that aren't are "Per-district order IDs are sequential" and "New order IDs are sequentially assigned" (sequential ID assignment, in New-Order and Delivery). §6.1, Table 3
- **Deferred sequential ID pattern [V]:** "New-Order can defer ID assignment until commit time by introducing a layer of indirection. New-Order transactions can generate a temporary, unique, but non-sequential ID (tmpID) and perform updates using this ID... Immediately prior to transaction commit, the New-Order transaction can assign a 'real' ID by atomically incrementing the current district's 'next ID' record (yielding realID) and recording the [tmpID, realID] mapping in a special ID lookup table. Any read requests for the ID column... can be safely satisfied (transparently to the end user) by joining with the ID lookup table on tmpID." §6.1
- **Results [V]:** coordination-avoiding New-Order execution scaled "linearly, to over 12.7M TPC-C New-Order transactions per second" on 200 servers, "a 25-fold improvement over prior TPC-C New-Order performance." Abstract and §1
- **Related [K]:** Hellerstein & Alvaro, "Keeping CALM: When Distributed Consistency Is Easy," *CACM* 63(9), 2020 (arXiv:1901.01930). Programs that are monotone (they never retract conclusions) have consistent, coordination-free implementations. Kleppmann's *Designing Data-Intensive Applications* (O'Reilly, 2017), ch. 9 and 12, covers uniqueness constraints and "timeliness vs integrity" in a practitioner framing.

### Inferences
Applied to our invariants:
- **Unique sale identity → I-confluent.** UUIDv7 is "choose some value", and (till ID, per-till seq) is "uniqueness with replica membership". Both are safe offline. ✔
- **Gap-free per-till sequence → safe, because the till is the only writer of its own sequence.** Per-replica sequential IDs need no cross-replica coordination; only a *global* sequence does. Gap-freedom then depends on the client's atomic allocate-and-persist (Q6) and on never deleting outbox entries. ✔ (Sequential IDs are only non-I-confluent when several replicas share a sequence.)
- **Gap-free legal invoice numbers across the company or POS profile → NOT I-confluent.** They must be assigned by the server at ingest. This is exactly the TPC-C tmpID→realID pattern: the offline receipt number plays tmpID, ERPNext's naming series plays realID, and the mapping (stored on the invoice as `offline_receipt_no` or the idempotency key) must be searchable "transparently to the end user". That matches the user's requirement that search, reprint and returns work by either number. ✔ design matches the literature.
- **Non-negative stock → NOT I-confluent under decrement.** Offline, it can be guaranteed only through escrow/reservations (Q7) or by refusing to sell. The design consciously gives up the invariant and turns violations into flagged apologies (Helland). The literature supports that as a legitimate choice. ✔
- **Foreign keys (a sale references an item, customer or price list) under insert → I-confluent**, *unless* the referenced record is deleted or disabled on the server while the till is offline (FK delete is not I-confluent). Disabled items, deleted customers and closed price lists are therefore predictable "hold or warn" triggers. The ingest path must handle them explicitly.
- **"Session may close only when all its sales are synced" → this is a coordination point by design.** Closing is the moment where the server needs a complete, gap-free view of the till's sequence. Heartbeats plus the offline limit bound how long that coordination can be delayed. This is consistent with I-confluence: we coordinate only at the non-confluent step (closing), and offline selling stays coordination-free.
- **Materialized views (dashboard totals, Z-reports) → I-confluent.** They can be recomputed from synced sales. Late sales just update the views, so the dashboard should show "as of last sync per till".

### Gaps
- I did not verify how ERPNext's naming series behaves under concurrent ingest (gap-freedom on cancel or rollback). That is a code question outside this literature review.

---

## Cross-cutting checklist derived from the literature (interpretation)

1. Sale = immutable, single-writer fact. Merge by union on the idempotency key (G-Set semantics). Never edit or delete; compensate with new documents. *(Helland Immutability; Shapiro; Dynamo's resurrection lesson)*
2. The idempotency key is generated once at creation and persisted atomically with the sale and its sequence number. *(Helland uniquifier; Richardson outbox)*
3. Server dedup row in the same transaction as the invoice. Fingerprint mismatch → hold. Concurrent duplicate → "in progress". Retain keys for the life of the invoice, not 24h. *(Brandur; idempotent consumer)*
4. The per-till sequence is used for gap detection like Kafka's producer sequence, not just ordering. Closing requires no gaps. *(Kafka KIP-98; Bailis)*
5. Server ingest checks express real business requirements, not "unchanged state". *(Bayou dependency checks)*
6. Three outcomes = guess confirmed / coded apology (warning) / human apology (held), shown on the manager dashboard. *(Bayou error log; Helland apologies)*
7. Offline receipt number = tentative ID, invoice name = committed ID, with a lookup mapping used everywhere (search, reprint, returns). *(Bayou tentative keys; Bailis tmpID→realID)*
8. Don't trust client clocks. Use the sequence for order, server time for the books, and monotonic, persisted elapsed time for the offline limit. UUIDv7 stays an opaque key. *(Lamport; HLC; RFC 9562 §6.1, §6.12)*
9. Coordinate only at non-confluent points: legal numbering (server), session close (server), and optionally stock via a future escrow. *(Bailis; O'Neil; Indigo)*
10. Per-operation risk tiers are a future extension: low-value sales offline, high-risk operations such as large refunds online only. *(Helland Quicksand §5.5)*
