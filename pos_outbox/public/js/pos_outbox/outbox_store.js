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
 *
 * All transaction work is callback-driven (requests are chained synchronously
 * inside onsuccess handlers) so Firefox never sees an inactive transaction
 * between awaits.
 */

import { payloadHash } from "./canonical.js";
import { newId } from "./uuid.js";

const DB_VERSION = 1;
const FINAL_STATUSES = new Set(["accepted", "rejected", "held", "voided", "duplicate_payload"]);
const SALES_STORES = ["meta", "entries", "cart"];

function runTransaction(db, stores, mode, options, setup) {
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

		const fail = (err) => {
			if (err !== undefined && failure === null) failure = err;
			if (settled) return;
			try {
				tx.abort();
			} catch (abortErr) {
				rejectOnce(failure ?? abortErr);
			}
		};

		tx.oncomplete = () => {
			if (settled) return;
			settled = true;
			resolve(result);
		};
		tx.onabort = () => {
			rejectOnce(
				failure ?? tx.error ?? new DOMException("Transaction aborted", "AbortError")
			);
		};
		tx.onerror = () => {
			if (failure === null) failure = tx.error ?? null;
		};

		try {
			setup(
				tx,
				(value) => {
					result = value;
				},
				fail
			);
		} catch (err) {
			fail(err);
		}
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
		await runTransaction(this._db, ["meta"], "readwrite", undefined, (tx, setResult, fail) => {
			const store = tx.objectStore("meta");
			const deviceReq = store.get("device");
			const seqReq = store.get("next_seq");
			let existing = {};
			let seq = null;
			let ready = 0;
			const proceed = () => {
				ready += 1;
				if (ready < 2) return;
				try {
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
					if (!seq) store.put({ key: "next_seq", value: 1 });
					setResult(undefined);
				} catch (err) {
					fail(err);
				}
			};
			deviceReq.onsuccess = () => {
				existing = deviceReq.result || {};
				proceed();
			};
			seqReq.onsuccess = () => {
				seq = seqReq.result;
				proceed();
			};
		});
	}

	async getDevice() {
		return runTransaction(this._db, ["meta"], "readonly", undefined, (tx, setResult) => {
			const request = tx.objectStore("meta").get("device");
			request.onsuccess = () => {
				const record = request.result;
				setResult(
					record ? { uuid: record.uuid, code: record.code, secret: record.secret } : null
				);
			};
		});
	}

	async getMeta(key) {
		return runTransaction(this._db, ["meta"], "readonly", undefined, (tx, setResult) => {
			const request = tx.objectStore("meta").get(key);
			request.onsuccess = () => {
				const record = request.result;
				setResult(
					record && Object.prototype.hasOwnProperty.call(record, "value")
						? record.value
						: null
				);
			};
		});
	}

	async setMeta(key, value) {
		await runTransaction(this._db, ["meta"], "readwrite", undefined, (tx, setResult, fail) => {
			try {
				tx.objectStore("meta").put({ key, value });
				setResult(undefined);
			} catch (err) {
				fail(err);
			}
		});
	}

	async deleteMeta(key) {
		await runTransaction(this._db, ["meta"], "readwrite", undefined, (tx, setResult, fail) => {
			try {
				tx.objectStore("meta").delete(key);
				setResult(undefined);
			} catch (err) {
				fail(err);
			}
		});
	}

	async getTillCopy() {
		return this.getMeta("till_copy");
	}

	async saveTillCopy(copy) {
		await this.setMeta("till_copy", copy ?? null);
	}

	async clearTillCopy() {
		await this.deleteMeta("till_copy");
	}

	async commitSale({
		payload,
		user,
		opening_entry,
		pos_profile,
		mode = "online",
		sale_time,
		receipt = null,
	} = {}) {
		if (this._commitInFlight) throw new Error("commit_in_progress");
		this._commitInFlight = true;
		try {
			const payload_hash = await payloadHash(payload);
			const uuid = newId();
			return await runTransaction(
				this._db,
				SALES_STORES,
				"readwrite",
				{ durability: "strict" },
				(tx, setResult, fail) => {
					const metaStore = tx.objectStore("meta");
					const entriesStore = tx.objectStore("entries");
					const deviceReq = metaStore.get("device");
					const seqReq = metaStore.get("next_seq");
					let device = null;
					let seqRecord = null;
					let ready = 0;
					const proceed = () => {
						ready += 1;
						if (ready < 2) return;
						try {
							if (!device?.uuid || !device?.code) {
								throw new Error("outbox_device_not_configured");
							}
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
							if (receipt && typeof receipt === "object") entry.receipt = receipt;

							entriesStore.put(entry);
							metaStore.put({ key: "next_seq", value: seq + 1 });
							// Same transaction as the entry write (R2-M8): a reload can never re-sell.
							tx.objectStore("cart").delete("current");
							setResult(entry);
						} catch (err) {
							fail(err);
						}
					};
					deviceReq.onsuccess = () => {
						device = deviceReq.result;
						proceed();
					};
					seqReq.onsuccess = () => {
						seqRecord = seqReq.result;
						proceed();
					};
				}
			);
		} finally {
			this._commitInFlight = false;
		}
	}

	async commitVoid(uuid) {
		const targetEntry = await this.getEntry(uuid);
		if (!targetEntry) throw new Error("void_target_not_found");
		const payload = { voids: uuid, seq: targetEntry.seq };
		const payload_hash = await payloadHash(payload);
		const entryUuid = newId();
		return runTransaction(
			this._db,
			["meta", "entries"],
			"readwrite",
			{ durability: "strict" },
			(tx, setResult, fail) => {
				const metaStore = tx.objectStore("meta");
				const entriesStore = tx.objectStore("entries");
				const deviceReq = metaStore.get("device");
				const targetReq = entriesStore.get(uuid);
				const seqReq = metaStore.get("next_seq");
				let device = null;
				let target = null;
				let seqRecord = null;
				let ready = 0;
				const proceed = () => {
					ready += 1;
					if (ready < 3) return;
					try {
						if (!device?.uuid || !device?.code) {
							throw new Error("outbox_device_not_configured");
						}
						if (!target) throw new Error("void_target_not_found");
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
						setResult(entry);
					} catch (err) {
						fail(err);
					}
				};
				deviceReq.onsuccess = () => {
					device = deviceReq.result;
					proceed();
				};
				targetReq.onsuccess = () => {
					target = targetReq.result;
					proceed();
				};
				seqReq.onsuccess = () => {
					seqRecord = seqReq.result;
					proceed();
				};
			}
		);
	}

	async _allEntries() {
		return runTransaction(this._db, ["entries"], "readonly", undefined, (tx, setResult) => {
			const request = tx.objectStore("entries").getAll();
			request.onsuccess = () => setResult(request.result || []);
		});
	}

	async allEntries() {
		return this._allEntries();
	}

	async incrementReprint(uuid) {
		if (!uuid) throw new Error("outbox_entry_not_found");
		return await runTransaction(
			this._db,
			["entries"],
			"readwrite",
			{ durability: "strict" },
			(tx, setResult, fail) => {
				const store = tx.objectStore("entries");
				const request = store.get(uuid);
				request.onerror = () => fail(request.error);
				request.onsuccess = () => {
					try {
						const entry = request.result;
						if (!entry) throw new Error("outbox_entry_not_found");
						const count = (Number(entry.reprint_count) || 0) + 1;
						entry.reprint_count = count;
						store.put(entry);
						setResult(count);
					} catch (err) {
						fail(err);
					}
				};
			}
		);
	}

	async getEntry(uuid) {
		const entry = await runTransaction(
			this._db,
			["entries"],
			"readonly",
			undefined,
			(tx, setResult) => {
				const request = tx.objectStore("entries").get(uuid);
				request.onsuccess = () => setResult(request.result ?? null);
			}
		);
		return entry ?? null;
	}

	async pending(limit = 5) {
		const entries = await runTransaction(
			this._db,
			["entries"],
			"readonly",
			undefined,
			(tx, setResult) => {
				const index = tx.objectStore("entries").index("status");
				const request = index.getAll(IDBKeyRange.only("pending"));
				request.onsuccess = () => setResult(request.result || []);
			}
		);
		entries.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
		const max = limit === undefined || limit === null ? 5 : Math.max(0, Math.trunc(limit));
		return entries.slice(0, max);
	}

	async markResult(uuid, result) {
		const status = typeof result === "string" ? result : result?.status;
		if (!status || !FINAL_STATUSES.has(status)) return;
		await runTransaction(
			this._db,
			["entries"],
			"readwrite",
			undefined,
			(tx, setResult, fail) => {
				const store = tx.objectStore("entries");
				const getReq = store.get(uuid);
				getReq.onsuccess = () => {
					const entry = getReq.result;
					if (!entry) {
						setResult(undefined);
						return;
					}
					try {
						entry.status = status;
						const serverResolvedAt =
							result && typeof result === "object" ? result.resolved_at : null;
						entry.resolved_at = Number.isFinite(Date.parse(serverResolvedAt || ""))
							? serverResolvedAt
							: new Date().toISOString();
						if (result && typeof result === "object") {
							if (result.invoice !== undefined)
								entry.pos_invoice = result.invoice ?? null;
							if (result.message !== undefined)
								entry.message = result.message ?? null;
							if (result.warning !== undefined)
								entry.warning = result.warning ?? null;
						}
						store.put(entry);
						setResult(undefined);
					} catch (err) {
						fail(err);
					}
				};
			}
		);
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
		await runTransaction(this._db, ["cart"], "readwrite", undefined, (tx, setResult, fail) => {
			try {
				const store = tx.objectStore("cart");
				if (doc === null || doc === undefined) {
					store.delete("current");
				} else {
					store.put({ key: "current", doc, saved_at: new Date().toISOString() });
				}
				setResult(undefined);
			} catch (err) {
				fail(err);
			}
		});
	}

	async loadCart() {
		const record = await runTransaction(
			this._db,
			["cart"],
			"readonly",
			undefined,
			(tx, setResult) => {
				const request = tx.objectStore("cart").get("current");
				request.onsuccess = () => setResult(request.result);
			}
		);
		return record ? record.doc : null;
	}

	async importAll(input) {
		let doc = input;
		if (doc && typeof doc !== "string" && typeof doc.text === "function") {
			try {
				doc = await doc.text();
			} catch {
				throw new Error("invalid_export_file");
			}
		}
		if (typeof doc === "string") {
			try {
				doc = JSON.parse(doc);
			} catch {
				throw new Error("invalid_export_file");
			}
		}
		if (
			!doc ||
			typeof doc !== "object" ||
			Array.isArray(doc) ||
			doc.schema_version !== 1 ||
			!Array.isArray(doc.entries)
		) {
			throw new Error("invalid_export_file");
		}
		const imported = doc.entries;
		for (const entry of imported) {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
				throw new Error("invalid_export_file");
			}
			if (typeof entry.uuid !== "string" || !entry.uuid) {
				throw new Error("invalid_export_file");
			}
			if (typeof entry.payload_hash !== "string" || !entry.payload_hash) {
				throw new Error("invalid_export_file");
			}
			if (typeof entry.kind !== "string" || !entry.kind) {
				throw new Error("invalid_export_file");
			}
			if (!entry.payload || typeof entry.payload !== "object") {
				throw new Error("invalid_export_file");
			}
		}
		return await runTransaction(
			this._db,
			["meta", "entries"],
			"readwrite",
			{ durability: "strict" },
			(tx, setResult, fail) => {
				const entriesStore = tx.objectStore("entries");
				const metaStore = tx.objectStore("meta");
				const allReq = entriesStore.getAll();
				const seqReq = metaStore.get("next_seq");
				let existing = null;
				let seqRecord = null;
				let ready = 0;
				const proceed = () => {
					ready += 1;
					if (ready < 2) return;
					try {
						const existingByUuid = new Map();
						for (const row of existing || []) {
							if (row && row.uuid) existingByUuid.set(row.uuid, row);
						}
						let added = 0;
						let skipped = 0;
						const conflicts = [];
						let maxSeq = null;
						for (const entry of imported) {
							const seq = Number(entry.seq);
							if (Number.isFinite(seq)) {
								const whole = Math.trunc(seq);
								if (maxSeq === null || whole > maxSeq) maxSeq = whole;
							}
							const current = existingByUuid.get(entry.uuid);
							if (current) {
								if (current.payload_hash === entry.payload_hash) {
									skipped += 1;
								} else {
									conflicts.push(entry.uuid);
								}
								continue;
							}
							entriesStore.put(entry);
							existingByUuid.set(entry.uuid, entry);
							added += 1;
						}
						if (maxSeq !== null) {
							const nextSeq = Math.max(nextSeqOf(seqRecord), maxSeq + 1);
							metaStore.put({ key: "next_seq", value: nextSeq });
						}
						setResult({ added, skipped, conflicts });
					} catch (err) {
						fail(err);
					}
				};
				allReq.onsuccess = () => {
					existing = allReq.result || [];
					proceed();
				};
				seqReq.onsuccess = () => {
					seqRecord = seqReq.result;
					proceed();
				};
			}
		);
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
