import "fake-indexeddb/auto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { openOutbox } from "../../pos_outbox/public/js/pos_outbox/outbox_store.js";
import { installTransferButtons } from "../../pos_outbox/public/js/pos_outbox/transfer.js";

let counter = 0;
const openHandles = [];

async function freshOutbox(device = { uuid: "dev-src", code: "T1", secret: "secret-src" }) {
	const name = `pos_outbox_export_test_${process.pid}_${counter++}`;
	const outbox = await openOutbox(name);
	openHandles.push(outbox);
	await outbox.setDevice(device);
	return { outbox, name };
}

function sale(amount = 100, overrides = {}) {
	return {
		payload: {
			doctype: "POS Invoice",
			customer: "Walk-in Customer",
			items: [{ item_code: "ITEM-1", qty: 1, rate: amount }],
			payments: [{ mode_of_payment: "Cash", amount }],
		},
		user: "cashier@example.com",
		opening_entry: "POS-OPEN-0001",
		pos_profile: "Main POS",
		sale_time: "2026-12-19 10:00:00",
		...overrides,
	};
}

function makeElement(tag) {
	return {
		tagName: tag.toUpperCase(),
		id: "",
		className: "",
		textContent: "",
		type: "",
		href: "",
		download: "",
		value: "",
		files: null,
		attrs: {},
		style: {},
		listeners: {},
		children: [],
		setAttribute(name, value) {
			this.attrs[name] = String(value);
		},
		addEventListener(type, cb) {
			(this.listeners[type] ||= []).push(cb);
		},
		removeEventListener(type, cb) {
			this.listeners[type] = (this.listeners[type] || []).filter((fn) => fn !== cb);
		},
		appendChild(child) {
			this.children.push(child);
			return child;
		},
		remove() {
			this.removed = true;
		},
		click() {
			this.clicked = true;
		},
	};
}

function makeDoc() {
	const body = makeElement("body");
	const created = [];
	return {
		body,
		documentElement: body,
		created,
		createElement(tag) {
			const el = makeElement(tag);
			created.push(el);
			return el;
		},
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	while (openHandles.length) openHandles.pop().close();
});

describe("Outbox importAll", () => {
	it("round-trips exported entries and next_seq into an empty outbox without touching device identity", async () => {
		const source = (await freshOutbox()).outbox;
		const first = await source.commitSale(sale(10));
		const second = await source.commitSale(
			sale(20, {
				mode: "offline",
				sale_time: "2026-12-19 10:01:00",
				receipt: {
					customer: "Walk-in Customer",
					items: [{ item_name: "Tea", qty: 1, rate: 20, amount: 20 }],
					grand_total: 20,
				},
			})
		);
		await source.incrementReprint(second.uuid);
		const blob = await source.exportAll();

		const target = (
			await freshOutbox({ uuid: "dev-target", code: "T2", secret: "secret-target" })
		).outbox;
		const result = await target.importAll(blob);

		expect(result).toEqual({ added: 2, skipped: 0, conflicts: [] });
		const pending = await target.pending(100);
		expect(pending.map((entry) => entry.uuid)).toEqual([first.uuid, second.uuid]);
		expect(pending[1].receipt).toEqual({
			customer: "Walk-in Customer",
			items: [{ item_name: "Tea", qty: 1, rate: 20, amount: 20 }],
			grand_total: 20,
		});
		expect(pending[1].reprint_count).toBe(1);
		expect(await target.getDevice()).toMatchObject({
			uuid: "dev-target",
			code: "T2",
			secret: "secret-target",
		});

		const next = await target.commitSale(sale(30));
		expect(next.seq).toBe(3);
		expect(next.device).toBe("dev-target");
		expect(next.till_receipt_no).toBe("T2-000003");
	});

	it("accepts exported JSON strings and object inputs", async () => {
		const source = (await freshOutbox()).outbox;
		const entry = await source.commitSale(sale(10));
		const text = await (await source.exportAll()).text();
		const parsed = JSON.parse(text);

		const fromString = (await freshOutbox()).outbox;
		expect(await fromString.importAll(text)).toEqual({
			added: 1,
			skipped: 0,
			conflicts: [],
		});
		expect((await fromString.getEntry(entry.uuid)).uuid).toBe(entry.uuid);

		const fromObject = (await freshOutbox()).outbox;
		expect(await fromObject.importAll(parsed)).toEqual({
			added: 1,
			skipped: 0,
			conflicts: [],
		});
	});

	it("skips existing UUIDs with the same payload hash (idempotent)", async () => {
		const source = (await freshOutbox()).outbox;
		const entry = await source.commitSale(sale(10));
		const blob = await source.exportAll();

		const target = (await freshOutbox()).outbox;
		expect(await target.importAll(blob)).toEqual({
			added: 1,
			skipped: 0,
			conflicts: [],
		});
		expect(await target.importAll(blob)).toEqual({
			added: 0,
			skipped: 1,
			conflicts: [],
		});
		expect((await target.pending(100)).length).toBe(1);
		expect((await target.getEntry(entry.uuid)).payload_hash).toBe(entry.payload_hash);
	});

	it("records a conflict for the same UUID with a different payload hash and keeps the stored entry", async () => {
		const source = (await freshOutbox()).outbox;
		const entry = await source.commitSale(sale(10));
		const doc = JSON.parse(await (await source.exportAll()).text());

		const target = (await freshOutbox()).outbox;
		await target.importAll(doc);
		const changed = {
			...doc,
			entries: [
				{
					...entry,
					payload_hash: "different-hash",
					payload: { ...entry.payload, changed: true },
				},
			],
		};
		const result = await target.importAll(changed);
		expect(result).toEqual({ added: 0, skipped: 0, conflicts: [entry.uuid] });
		const stored = await target.getEntry(entry.uuid);
		expect(stored.payload_hash).toBe(entry.payload_hash);
		expect(stored.payload).toEqual(entry.payload);
	});

	it("rejects malformed files with invalid_export_file", async () => {
		const target = (await freshOutbox()).outbox;
		const badInputs = [
			"not-json",
			{ schema_version: 2, entries: [] },
			{ schema_version: 1, entries: {} },
			{ schema_version: 1 },
			{ schema_version: 1, entries: [{ uuid: "only-uuid" }] },
			{
				schema_version: 1,
				entries: [{ uuid: "u", payload_hash: "h", kind: "sale", payload: null }],
			},
		];
		for (const bad of badInputs) {
			await expect(target.importAll(bad)).rejects.toThrow("invalid_export_file");
		}
		expect((await target.pending(100)).length).toBe(0);
	});

	it("never deletes existing entries and advances next_seq from the imported max", async () => {
		const target = (await freshOutbox()).outbox;
		const own = await target.commitSale(sale(5));

		const source = (await freshOutbox()).outbox;
		await source.commitSale(sale(10));
		await source.commitSale(sale(20, { sale_time: "2026-12-19 10:01:00" }));
		await source.commitSale(sale(30, { sale_time: "2026-12-19 10:02:00" }));
		const blob = await source.exportAll();

		const result = await target.importAll(blob);
		expect(result).toEqual({ added: 3, skipped: 0, conflicts: [] });
		const pending = await target.pending(100);
		expect(pending.map((entry) => entry.uuid)).toContain(own.uuid);
		expect(pending.length).toBe(4);

		const next = await target.commitSale(sale(40));
		expect(next.seq).toBe(4);
	});
});

describe("installTransferButtons", () => {
	it("exports a timestamped blob download and imports a picked file with an alert", async () => {
		const doc = makeDoc();
		const win = {
			URL: { createObjectURL: vi.fn(() => "blob:fake"), revokeObjectURL: vi.fn() },
			alert: vi.fn(),
		};
		const blob = new Blob(["{}"], { type: "application/json" });
		const outbox = {
			exportAll: vi.fn(async () => blob),
			getDevice: vi.fn(async () => ({ uuid: "dev", code: "T1" })),
			importAll: vi.fn(async () => ({ added: 2, skipped: 1, conflicts: ["u1"] })),
		};
		const buttons = installTransferButtons({ outbox, doc, win });

		expect(buttons.exportButton.textContent).toBe("Export outbox");
		expect(buttons.importButton.textContent).toBe("Import outbox file");

		for (const cb of buttons.exportButton.listeners.click) await cb({});
		expect(outbox.exportAll).toHaveBeenCalledTimes(1);
		expect(win.URL.createObjectURL).toHaveBeenCalledWith(blob);
		const link = doc.created.find((el) => el.tagName === "A");
		expect(link).toBeTruthy();
		expect(link.download).toMatch(/^pos-outbox-T1-.*\.json$/);
		expect(link.clicked).toBe(true);

		buttons.importButton.listeners.click.forEach((cb) => cb({}));
		expect(buttons.input.clicked).toBe(true);

		const file = new Blob(["{}"], { type: "application/json" });
		for (const cb of buttons.input.listeners.change) {
			await cb({ target: { files: [file] } });
		}
		expect(outbox.importAll).toHaveBeenCalledWith(file);
		expect(win.alert).toHaveBeenCalledTimes(1);
		expect(win.alert.mock.calls[0][0]).toContain("2 added");
		expect(win.alert.mock.calls[0][0]).toContain("1 skipped");
		expect(win.alert.mock.calls[0][0]).toContain("1 conflicts");
		expect(buttons.input.value).toBe("");

		buttons.destroy();
		expect(buttons.element.removed).toBe(true);
	});
});
