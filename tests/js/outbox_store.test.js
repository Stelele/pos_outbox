import "fake-indexeddb/auto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { payloadHash } from "../../pos_outbox/public/js/pos_outbox/canonical.js";
import { openOutbox } from "../../pos_outbox/public/js/pos_outbox/outbox_store.js";

const PAYLOAD_HASH_FIXTURE = "67329794277157d4420ba86e139830ec4e88708e9bb6b06819176719fb2fa5d0";

let counter = 0;
const openHandles = [];

async function freshOutbox() {
	const name = `pos_outbox_store_test_${process.pid}_${counter++}`;
	const outbox = await openOutbox(name);
	openHandles.push(outbox);
	await outbox.setDevice({ uuid: "dev-1", code: "T1", secret: "secret-1" });
	return { outbox, name };
}

function sale(overrides = {}) {
	return {
		payload: {
			doctype: "POS Invoice",
			customer: "Walk-in Customer",
			items: [{ item_code: "ITEM-1", qty: 1, rate: 100 }],
			payments: [{ mode_of_payment: "Cash", amount: 100 }],
		},
		user: "cashier@example.com",
		opening_entry: "POS-OPEN-0001",
		pos_profile: "Main POS",
		sale_time: "2026-12-19 10:00:00",
		...overrides,
	};
}

async function exportedEntries(outbox) {
	const blob = await outbox.exportAll();
	return JSON.parse(await blob.text()).entries;
}

afterEach(() => {
	vi.restoreAllMocks();
	while (openHandles.length) openHandles.pop().close();
});

describe("Outbox store", () => {
	it("commitSale assigns contiguous seq and receipt numbers", async () => {
		const { outbox } = await freshOutbox();
		const first = await outbox.commitSale(sale());
		const second = await outbox.commitSale(sale({ sale_time: "2026-12-19 10:01:00" }));

		expect(first.seq).toBe(1);
		expect(first.till_receipt_no).toBe("T1-000001");
		expect(second.seq).toBe(2);
		expect(second.till_receipt_no).toBe("T1-000002");
		expect(first.uuid).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
		);
		expect(second.uuid).not.toBe(first.uuid);
		expect(first).toMatchObject({
			device: "dev-1",
			kind: "sale",
			schema_version: 1,
			status: "pending",
			mode: "online",
			user: "cashier@example.com",
			opening_entry: "POS-OPEN-0001",
			pos_profile: "Main POS",
			sale_time: "2026-12-19 10:00:00",
		});
		expect(first.payload_hash).toBe(await payloadHash(first.payload));
		expect(second.payload_hash).toBe(await payloadHash(second.payload));

		const pending = await outbox.pending();
		expect(pending.map((entry) => entry.uuid)).toEqual([first.uuid, second.uuid]);
		expect(pending.map((entry) => entry.seq)).toEqual([1, 2]);
	});

	it("commitSale stores an optional receipt snapshot on the entry", async () => {
		const { outbox } = await freshOutbox();
		const receipt = {
			customer: "CUST-1",
			items: [{ item_name: "Tea", qty: 1 }],
			grand_total: 10,
		};
		const offline = await outbox.commitSale(sale({ mode: "offline", receipt }));
		expect(offline.receipt).toEqual(receipt);
		const [stored] = await outbox.pending();
		expect(stored.receipt).toEqual(receipt);

		const online = await outbox.commitSale(sale({ sale_time: "2026-12-19 10:01:00" }));
		expect("receipt" in online).toBe(false);
	});

	it("incrementReprint increments and persists across reload", async () => {
		const { outbox, name } = await freshOutbox();
		const entry = await outbox.commitSale(sale({ mode: "offline", receipt: { a: 1 } }));
		expect(entry.reprint_count).toBeUndefined();
		expect(await outbox.incrementReprint(entry.uuid)).toBe(1);
		expect(await outbox.incrementReprint(entry.uuid)).toBe(2);
		expect((await outbox.getEntry(entry.uuid)).reprint_count).toBe(2);

		const other = await openOutbox(name);
		openHandles.push(other);
		expect((await other.getEntry(entry.uuid)).reprint_count).toBe(2);
		await expect(outbox.incrementReprint("missing-uuid")).rejects.toThrow();
	});

	it("commitSale stores the canonical payload hash matching Python", async () => {
		const { outbox } = await freshOutbox();
		const payload = { a: 1, b: [{ x: 1.5, y: "z" }] };
		const entry = await outbox.commitSale(sale({ payload }));

		expect(entry.payload_hash).toBe(PAYLOAD_HASH_FIXTURE);
	});

	it("commitSale clears the cart in the same transaction", async () => {
		const { outbox } = await freshOutbox();
		const cart = {
			customer: "Walk-in Customer",
			items: [{ item_code: "ITEM-1", qty: 2, rate: 50 }],
			total: 100,
		};
		await outbox.saveCart(cart);
		expect(await outbox.loadCart()).toEqual(cart);

		const originalPut = IDBObjectStore.prototype.put;
		vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (...args) {
			if (this.name === "entries") throw new Error("simulated abort");
			return originalPut.apply(this, args);
		});

		await expect(outbox.commitSale(sale())).rejects.toThrow("simulated abort");

		// Aborting rolled back the whole transaction: cart, entries and seq untouched.
		expect(await outbox.loadCart()).toEqual(cart);
		expect(await outbox.pending()).toEqual([]);
		expect(await exportedEntries(outbox)).toEqual([]);

		vi.restoreAllMocks();
		const committed = await outbox.commitSale(sale());
		expect(committed.seq).toBe(1);
		expect(committed.till_receipt_no).toBe("T1-000001");
		expect(await outbox.loadCart()).toBeNull();
	});

	it("commitSale is one strict-durability transaction over meta, entries and cart", async () => {
		const { outbox } = await freshOutbox();
		await outbox.saveCart({ customer: "Walk-in Customer", items: [] });

		const spy = vi.spyOn(IDBDatabase.prototype, "transaction");
		const entry = await outbox.commitSale(sale());

		expect(entry.seq).toBe(1);
		expect(spy).toHaveBeenCalledTimes(1);
		const [stores, mode, options] = spy.mock.calls[0];
		expect([...stores].sort()).toEqual(["cart", "entries", "meta"]);
		expect(mode).toBe("readwrite");
		expect(options).toEqual({ durability: "strict" });

		vi.restoreAllMocks();
		expect(await outbox.loadCart()).toBeNull();
	});

	it("commitSale rejects a concurrent second commit", async () => {
		const { outbox } = await freshOutbox();
		const first = outbox.commitSale(sale());
		const second = outbox.commitSale(sale());

		const error = await second.catch((err) => err);
		expect(error).toBeInstanceOf(Error);
		expect(error.message).toBe("commit_in_progress");

		const entry = await first;
		expect(entry.seq).toBe(1);
		expect(await exportedEntries(outbox)).toHaveLength(1);

		const third = await outbox.commitSale(sale());
		expect(third.seq).toBe(2);
	});

	it("commitSale rejects on QuotaExceededError", async () => {
		const { outbox } = await freshOutbox();
		const cart = { customer: "Walk-in Customer", items: [{ item_code: "ITEM-1" }] };
		await outbox.saveCart(cart);

		vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function () {
			throw new DOMException("", "QuotaExceededError");
		});

		const error = await outbox.commitSale(sale()).catch((err) => err);
		expect(error).toBeInstanceOf(DOMException);
		expect(error.name).toBe("QuotaExceededError");
		expect(await outbox.loadCart()).toEqual(cart);
		expect(await outbox.pending()).toEqual([]);

		vi.restoreAllMocks();
		const committed = await outbox.commitSale(sale());
		expect(committed.seq).toBe(1);
	});

	it("waiting counts rows not memory", async () => {
		const { outbox, name } = await freshOutbox();
		const first = await outbox.commitSale(
			sale({
				payload: {
					doctype: "POS Invoice",
					items: [],
					payments: [{ mode_of_payment: "Cash", amount: 100 }],
				},
				sale_time: "2026-12-19 10:00:00",
			})
		);
		const second = await outbox.commitSale(
			sale({
				payload: {
					doctype: "POS Invoice",
					items: [],
					payments: [{ mode_of_payment: "Cash", amount: 50 }],
				},
				sale_time: "2026-12-19 10:05:00",
			})
		);

		expect(await outbox.waiting()).toEqual({
			count: 2,
			amount: 150,
			oldest: "2026-12-19 10:00:00",
			highest_seq_created: 2,
		});

		const other = await openOutbox(name);
		openHandles.push(other);
		expect(await other.waiting()).toEqual(await outbox.waiting());

		await outbox.markResult(first.uuid, { status: "accepted", invoice: "INV-1" });
		expect(await outbox.waiting()).toEqual({
			count: 1,
			amount: 50,
			oldest: "2026-12-19 10:05:00",
			highest_seq_created: 2,
		});

		await new Promise((resolve, reject) => {
			const request = indexedDB.open(name, 1);
			request.onerror = () => reject(request.error);
			request.onsuccess = () => {
				const db = request.result;
				const tx = db.transaction("entries", "readwrite");
				tx.objectStore("entries").delete(second.uuid);
				tx.oncomplete = () => {
					db.close();
					resolve();
				};
				tx.onerror = () => reject(tx.error);
			};
		});

		expect(await outbox.waiting()).toEqual({
			count: 0,
			amount: 0,
			oldest: null,
			highest_seq_created: 1,
		});
	});

	it("markResult keeps retry pending", async () => {
		const { outbox } = await freshOutbox();
		const entry = await outbox.commitSale(sale());

		await outbox.markResult(entry.uuid, {
			uuid: entry.uuid,
			status: "retry",
			message: "deadlock",
		});
		let pending = await outbox.pending();
		expect(pending).toHaveLength(1);
		expect(pending[0].status).toBe("pending");

		await outbox.markResult(entry.uuid, { uuid: entry.uuid, status: "in_progress" });
		pending = await outbox.pending();
		expect(pending).toHaveLength(1);
		expect(pending[0].status).toBe("pending");

		await outbox.markResult(entry.uuid, {
			uuid: entry.uuid,
			status: "accepted",
			invoice: "INV-0001",
			doc: { name: "INV-0001" },
			message: null,
		});
		expect(await outbox.pending()).toEqual([]);
		const [stored] = await exportedEntries(outbox);
		expect(stored).toMatchObject({
			uuid: entry.uuid,
			status: "accepted",
			pos_invoice: "INV-0001",
		});
	});

	it("markResult stores the server resolved_at when present", async () => {
		const { outbox } = await freshOutbox();
		const entry = await outbox.commitSale(sale());

		await outbox.markResult(entry.uuid, {
			uuid: entry.uuid,
			status: "accepted",
			invoice: "INV-0001",
			resolved_at: "2026-12-26T10:00:00.123Z",
		});

		const [stored] = await exportedEntries(outbox);
		expect(stored.resolved_at).toBe("2026-12-26T10:00:00.123Z");
	});

	it("markResult maps final server statuses", async () => {
		const { outbox } = await freshOutbox();
		const entries = [];
		for (let i = 0; i < 5; i += 1) {
			entries.push(await outbox.commitSale(sale({ sale_time: `2026-12-19 10:0${i}:00` })));
		}
		const statuses = ["accepted", "rejected", "held", "voided", "duplicate_payload"];
		for (let i = 0; i < entries.length; i += 1) {
			await outbox.markResult(entries[i].uuid, {
				uuid: entries[i].uuid,
				status: statuses[i],
				message: `status ${statuses[i]}`,
			});
		}

		expect(await outbox.pending()).toEqual([]);
		const stored = await exportedEntries(outbox);
		expect(stored.map((entry) => entry.status)).toEqual(statuses);
	});

	it("commitVoid allocates the next seq and references the target", async () => {
		const { outbox } = await freshOutbox();
		const target = await outbox.commitSale(sale());
		const voidEntry = await outbox.commitVoid(target.uuid);

		expect(voidEntry.seq).toBe(2);
		expect(voidEntry.till_receipt_no).toBe("T1-000002");
		expect(voidEntry.kind).toBe("void");
		expect(voidEntry.payload).toEqual({ voids: target.uuid, seq: target.seq });
		expect(voidEntry.payload_hash).toBe(
			await payloadHash({ voids: target.uuid, seq: target.seq })
		);
		expect(voidEntry).toMatchObject({
			device: "dev-1",
			status: "pending",
			schema_version: 1,
			user: "cashier@example.com",
			opening_entry: "POS-OPEN-0001",
			pos_profile: "Main POS",
			mode: "online",
		});
		expect(voidEntry.uuid).not.toBe(target.uuid);
		expect((await outbox.pending()).map((entry) => entry.uuid)).toEqual([
			target.uuid,
			voidEntry.uuid,
		]);
	});

	it("saveCart and loadCart round-trip", async () => {
		const { outbox, name } = await freshOutbox();
		expect(await outbox.loadCart()).toBeNull();

		const cart = { customer: "Walk-in Customer", items: [{ item_code: "ITEM-1", qty: 1 }] };
		await outbox.saveCart(cart);
		expect(await outbox.loadCart()).toEqual(cart);

		const other = await openOutbox(name);
		openHandles.push(other);
		expect(await other.loadCart()).toEqual(cart);
	});

	it("setMeta/getMeta/deleteMeta round-trip without disturbing device or next_seq", async () => {
		const { outbox, name } = await freshOutbox();
		expect(await outbox.getMeta("offline_clock")).toBeNull();
		expect(await outbox.getMeta("device")).toBeNull();

		const clockState = {
			anchor_server_iso: "2026-12-26T10:00:00.000Z",
			anchor_wall_ms: 1_000_000,
			anchor_monotonic_ms: 5_000,
			highest_seen_wall_ms: 1_000_000,
			limit_hours: 4,
			day_end_iso: "2026-12-26T22:00:00.000Z",
			tampered: false,
			tamper_reported: false,
		};
		await outbox.setMeta("offline_clock", clockState);
		expect(await outbox.getMeta("offline_clock")).toEqual(clockState);

		const other = await openOutbox(name);
		openHandles.push(other);
		expect(await other.getMeta("offline_clock")).toEqual(clockState);

		await outbox.setMeta("till_copy_stamp", "stamp-1");
		await outbox.setMeta("zero", 0);
		await outbox.setMeta("flag", false);
		expect(await outbox.getMeta("till_copy_stamp")).toBe("stamp-1");
		expect(await outbox.getMeta("zero")).toBe(0);
		expect(await outbox.getMeta("flag")).toBe(false);

		// Device and next_seq records are untouched by meta helpers.
		expect(await outbox.getDevice()).toEqual({
			uuid: "dev-1",
			code: "T1",
			secret: "secret-1",
		});
		const first = await outbox.commitSale(sale());
		expect(first.seq).toBe(1);

		await outbox.deleteMeta("offline_clock");
		expect(await outbox.getMeta("offline_clock")).toBeNull();
		expect(await outbox.getMeta("till_copy_stamp")).toBe("stamp-1");
		await outbox.deleteMeta("never-existed");

		expect(await outbox.getDevice()).toEqual({
			uuid: "dev-1",
			code: "T1",
			secret: "secret-1",
		});
		const second = await outbox.commitSale(sale({ sale_time: "2026-12-19 10:01:00" }));
		expect(second.seq).toBe(2);
	});

	it("saveTillCopy/getTillCopy/clearTillCopy round-trip in meta", async () => {
		const { outbox, name } = await freshOutbox();
		expect(await outbox.getTillCopy()).toBeNull();

		const tillCopy = {
			schema: 1,
			captured_at: "2026-12-26T10:00:00.000Z",
			stamp: {
				app_build: "0.0.1",
				pos_asset_hash: "/assets/erpnext/dist/js/point-of-sale.bundle.ABC.js",
				outbox_asset_hash: "/assets/pos_outbox/dist/js/pos_outbox.bundle.XYZ.js",
			},
			pos_profile: "Main POS",
			profile: { company: "_Test Company" },
			items: [],
			stock: { "Stores - _TC": { ITEM: 3 } },
		};
		await outbox.saveTillCopy(tillCopy);
		expect(await outbox.getTillCopy()).toEqual(tillCopy);
		expect(await outbox.getMeta("till_copy")).toEqual(tillCopy);

		const other = await openOutbox(name);
		openHandles.push(other);
		expect(await other.getTillCopy()).toEqual(tillCopy);

		// Till copy lives in meta only; entries and device stay untouched.
		expect(await outbox.getDevice()).toEqual({
			uuid: "dev-1",
			code: "T1",
			secret: "secret-1",
		});
		expect(await outbox.pending()).toEqual([]);

		await outbox.clearTillCopy();
		expect(await outbox.getTillCopy()).toBeNull();
		expect(await other.getTillCopy()).toBeNull();
		expect(await outbox.getMeta("till_copy")).toBeNull();

		const entry = await outbox.commitSale(sale());
		expect(entry.seq).toBe(1);
		expect(await outbox.getTillCopy()).toBeNull();
	});

	it("clearTillCopy preserves pending outbox entries and next_seq", async () => {
		const { outbox } = await freshOutbox();
		const first = await outbox.commitSale(sale());
		await outbox.saveTillCopy({
			schema: 1,
			captured_at: "2026-12-26T10:00:00.000Z",
			stamp: { app_build: "0.0.1", pos_asset_hash: "", outbox_asset_hash: "" },
			pos_profile: "Main POS",
		});

		await outbox.clearTillCopy();

		expect(await outbox.getTillCopy()).toBeNull();
		expect(await outbox.getMeta("till_copy")).toBeNull();
		const pending = await outbox.pending();
		expect(pending.map((entry) => entry.uuid)).toEqual([first.uuid]);
		const second = await outbox.commitSale(sale({ sale_time: "2026-12-19 10:01:00" }));
		expect(second.seq).toBe(2);
	});

	it("exportAll returns a JSON Blob of all entries", async () => {
		const { outbox } = await freshOutbox();
		const first = await outbox.commitSale(sale());
		const second = await outbox.commitSale(sale({ sale_time: "2026-12-19 10:01:00" }));

		const blob = await outbox.exportAll();
		expect(blob).toBeInstanceOf(Blob);
		expect(blob.type).toBe("application/json");
		const parsed = JSON.parse(await blob.text());
		expect(parsed.entries.map((entry) => entry.uuid)).toEqual([first.uuid, second.uuid]);
	});
});
