/**
 * Durable IndexedDB journal for POS sales.
 *
 * Layout (DB version 1, additive migrations only):
 *   meta    keyPath "key": { key: "device", uuid, code, secret } and
 *                          { key: "next_seq", value }
 *   entries keyPath "uuid": one record per sale/void; indexes "status" and "seq"
 *   cart    keyPath "key": { key: "current", doc, saved_at }
 *
 * Every sale commit is one readwrite transaction over meta, entries and cart with
 * { durability: "strict" }; it resolves only on tx.oncomplete, and rejects on any
 * error/abort/QuotaExceededError without touching the cart, the entry or next_seq.
 */

import { payloadHash } from "./canonical.js";
import { newId } from "./uuid.js";

const DB_VERSION = 1;
const FINAL_STATUSES = new Set(["accepted", "rejected", "held", "voided", "duplicate_payload"]);
const SALES_STORES = ["meta", "entries", "cart"];
const COMMIT_STORES = ["meta", "entries"];

function requestToPromise(request) {
	return new Promise((resolve, reject) => {
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

function runTransaction(db, stores, mode, options, work) {
	return new Promise((resolve, reject) => {
		let tx;
		try {
			tx = options ? db.transaction(stores, mode, options) : db.transaction(stores, mode);
		} catch (err) {
			reject(err);
			return;
		}

		let result;
		let failure = null;
		let settled = false;

		const rejectOnce = (err) => {
			if (settled) return;
			settled = true;
			reject(err);
		};

		tx.oncomplete = () => {
			if (settled) return;
			settled = true;
			resolve(result);
		};
		tx.onabort = () => {
			rejectOnce(
				failure ?? tx.error ?? new DOMException("Transaction aborted", "AbortError"),
			);
		};
		tx.onerror = () => {
			failure = failure ?? tx.error ?? null;
		};

		(async () => {
			result = await work(tx);
		})().catch((err) => {
			failure = failure ?? err;
			try {
				tx.abort();
			} catch (abortErr) {
				// The transaction already finished on its own; surface the original error.
				rejectOnce(failure ?? abortErr);
			}
		});
	});
}

function entryAmount(entry) {
	const payments = Array.isArray(entry?.payload?.payments) ? entry.payload.payments : [];
	return payments.reduce((sum, row) => sum + (Number(row?.amount) || 0), 0);
}

function receiptNo(code, seq) {
	return `${code}-${String(seq).padStart(6, "0")}`;
}

function nextSeqOf(record) {
	return Number.isInteger(record?.value) ? record.value : 1;
}

export class Outbox {
	constructor(db, name) {
		this._db = db;
		this.name = name;
		this._commitInFlight = false;
	}

	close() {
		this._db.close();
	}

	async setDevice(device = {}) {
		await runTransaction(this._db, ["meta"], "readwrite", undefined, async (tx) => {
			const store = tx.objectStore("meta");
			const existing = (await requestToPromise(store.get("device"))) || {};
			const record = {
				key: "device",
				uuid: device.uuid ?? device.device ?? existing.uuid ?? null,
				code: device.code ?? existing.code ?? null,
				secret: device.secret ?? existing.secret ?? null,
			};
			if (!record.uuid || !record.code) {
				throw new Error("outbox_device_not_configured");
			}
			store.put(record);
			const seq = await requestToPromise(store.get("next_seq"));
			if (!seq) store.put({ key: "next_seq", value: 1 });
		});
	}

	async getDevice() {
		return runTransaction(this._db, ["meta"], "readonly", undefined, async (tx) => {
			const record = await requestToPromise(tx.objectStore("meta").get("device"));
			if (!record) return null;
			return { uuid: record.uuid, code: record.code, secret: record.secret };
		});
	}

	async commitSale({
		payload,
		user,
		opening_entry,
		pos_profile,
		mode = "online",
		sale_time,
	} = {}) {
		if (this._commitInFlight) throw new Error("commit_in_progress");
		this._commitInFlight = true;
		try {
			const payload_hash = await payloadHash(payload);
			const uuid = newId();
			return await this._writeEntry(SALES_STORES, async (tx, metaStore, entriesStore) => {
				const device = await requestToPromise(metaStore.get("device"));
				if (!device?.uuid || !device?.code) throw new Error("outbox_device_not_configured");
				const seqRecord = await requestToPromise(metaStore.get("next_seq"));
				const seq = nextSeqOf(seqRecord);

				const entry = {
					uuid,
					device: device.uuid,
					seq,
					till_receipt_no: receiptNo(device.code, seq),
					user,
					opening_entry,
					pos_profile,
					schema_version: 1,
					payload_hash,
					payload,
					mode,
					sale_time,
					kind: "sale",
					status: "pending",
					created_at: new Date().toISOString(),
				};

				entriesStore.put(entry);
				metaStore.put({ key: "next_seq", value: seq + 1 });
				// Same transaction as the entry write (R2-M8): a reload can never re-sell.
				tx.objectStore("cart").delete("current");
				return entry;
			});
		} finally {
			this._commitInFlight = false;
		}
	}

	async commitVoid(uuid) {
		const payload = { voids: uuid };
		const payload_hash = await payloadHash(payload);
		const entryUuid = newId();
		return this._writeEntry(COMMIT_STORES, async (tx, metaStore, entriesStore) => {
			const device = await requestToPromise(metaStore.get("device"));
			if (!device?.uuid || !device?.code) throw new Error("outbox_device_not_configured");
			const target = await requestToPromise(entriesStore.get(uuid));
			if (!target) throw new Error("void_target_not_found");
			const seqRecord = await requestToPromise(metaStore.get("next_seq"));
			const seq = nextSeqOf(seqRecord);

			const entry = {
				uuid: entryUuid,
				device: device.uuid,
				seq,
				till_receipt_no: receiptNo(device.code, seq),
				user: target.user,
				opening_entry: target.opening_entry,
				pos_profile: target.pos_profile,
				schema_version: 1,
				payload_hash,
				payload,
				mode: target.mode ?? "online",
				sale_time: new Date().toISOString(),
				kind: "void",
				status: "pending",
				created_at: new Date().toISOString(),
			};

			entriesStore.put(entry);
			metaStore.put({ key: "next_seq", value: seq + 1 });
			return entry;
		});
	}

	_writeEntry(stores, build) {
		return runTransaction(this._db, stores, "readwrite", { durability: "strict" }, (tx) => {
			const metaStore = tx.objectStore("meta");
			const entriesStore = tx.objectStore("entries");
			return build(tx, metaStore, entriesStore);
		});
	}

	async _allEntries() {
		return runTransaction(this._db, ["entries"], "readonly", undefined, (tx) =>
			requestToPromise(tx.objectStore("entries").getAll()),
		);
	}

	async getEntry(uuid) {
		const entry = await runTransaction(this._db, ["entries"], "readonly", undefined, (tx) =>
			requestToPromise(tx.objectStore("entries").get(uuid)),
		);
		return entry ?? null;
	}

	async pending(limit = 5) {
		const entries = await runTransaction(
			this._db,
			["entries"],
			"readonly",
			undefined,
			(tx) => {
				const index = tx.objectStore("entries").index("status");
				return requestToPromise(index.getAll(IDBKeyRange.only("pending")));
			},
		);
		entries.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
		const max = limit === undefined || limit === null ? 5 : Math.max(0, Math.trunc(limit));
		return entries.slice(0, max);
	}

	async markResult(uuid, result) {
		const status = typeof result === "string" ? result : result?.status;
		if (!status || !FINAL_STATUSES.has(status)) return;
		await runTransaction(this._db, ["entries"], "readwrite", undefined, async (tx) => {
			const store = tx.objectStore("entries");
			const entry = await requestToPromise(store.get(uuid));
			if (!entry) return;
			entry.status = status;
			if (result && typeof result === "object") {
				if (result.invoice !== undefined) entry.pos_invoice = result.invoice ?? null;
				if (result.message !== undefined) entry.message = result.message ?? null;
				if (result.warning !== undefined) entry.warning = result.warning ?? null;
			}
			store.put(entry);
		});
	}

	async waiting() {
		const entries = await this._allEntries();
		const pendingEntries = entries.filter((entry) => entry.status === "pending");
		const amount = pendingEntries.reduce((sum, entry) => sum + entryAmount(entry), 0);
		let oldest = null;
		for (const entry of pendingEntries) {
			const when = entry.sale_time ?? entry.created_at ?? null;
			if (when && (oldest === null || when < oldest)) oldest = when;
		}
		let highest_seq_created = 0;
		for (const entry of entries) {
			if (typeof entry.seq === "number" && entry.seq > highest_seq_created) {
				highest_seq_created = entry.seq;
			}
		}
		return {
			count: pendingEntries.length,
			amount,
			oldest,
			highest_seq_created,
		};
	}

	async saveCart(doc) {
		await runTransaction(this._db, ["cart"], "readwrite", undefined, (tx) => {
			const store = tx.objectStore("cart");
			if (doc === null || doc === undefined) {
				store.delete("current");
				return;
			}
			store.put({ key: "current", doc, saved_at: new Date().toISOString() });
		});
	}

	async loadCart() {
		const record = await runTransaction(this._db, ["cart"], "readonly", undefined, (tx) =>
			requestToPromise(tx.objectStore("cart").get("current")),
		);
		return record ? record.doc : null;
	}

	async exportAll() {
		const entries = await this._allEntries();
		entries.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
		const doc = {
			schema_version: 1,
			exported_at: new Date().toISOString(),
			entries,
		};
		return new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
	}
}

export function openOutbox(name = "pos_outbox") {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(name, DB_VERSION);
		request.onupgradeneeded = () => {
			const db = request.result;
			// Additive-only migrations: never drop or recreate existing stores/indexes.
			if (!db.objectStoreNames.contains("meta")) {
				db.createObjectStore("meta", { keyPath: "key" });
			}
			if (!db.objectStoreNames.contains("entries")) {
				const entries = db.createObjectStore("entries", { keyPath: "uuid" });
				if (!entries.indexNames.contains("status")) {
					entries.createIndex("status", "status", { unique: false });
				}
				if (!entries.indexNames.contains("seq")) {
					entries.createIndex("seq", "seq", { unique: false });
				}
			}
			if (!db.objectStoreNames.contains("cart")) {
				db.createObjectStore("cart", { keyPath: "key" });
			}
		};
		request.onsuccess = () => resolve(new Outbox(request.result, name));
		request.onerror = () => reject(request.error);
	});
}
