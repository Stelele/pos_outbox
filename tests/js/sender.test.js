import "fake-indexeddb/auto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { Health } from "../../pos_outbox/public/js/pos_outbox/health.js";
import { openOutbox } from "../../pos_outbox/public/js/pos_outbox/outbox_store.js";
import { Sender } from "../../pos_outbox/public/js/pos_outbox/sender.js";

let counter = 0;
const openHandles = [];

function createFakeLocks() {
	const held = new Set();
	return {
		async request(name, options, callback) {
			if (typeof options === "function") {
				callback = options;
				options = undefined;
			}
			if (held.has(name)) {
				if (options?.ifAvailable) return callback(null);
				return callback(null);
			}
			held.add(name);
			try {
				return await callback({ name, mode: options?.mode ?? "exclusive" });
			} finally {
				held.delete(name);
			}
		},
	};
}

async function freshOutbox() {
	const name = `pos_outbox_sender_test_${process.pid}_${counter++}`;
	const outbox = await openOutbox(name);
	openHandles.push(outbox);
	await outbox.setDevice({ uuid: "dev-1", code: "T1", secret: "secret-1" });
	return outbox;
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

async function seedSales(outbox, count) {
	const entries = [];
	for (let i = 0; i < count; i += 1) {
		entries.push(
			await outbox.commitSale(sale(10 + i, { sale_time: `2026-12-19 10:0${i}:00` }))
		);
	}
	return entries;
}

function acceptedAll(entries) {
	return {
		status: 200,
		body: {
			results: entries.map((entry) => ({
				uuid: entry.uuid,
				status: "accepted",
				invoice: `INV-${entry.seq}`,
				doc: { name: `INV-${entry.seq}` },
				message: null,
			})),
		},
		retryAfter: null,
	};
}

afterEach(() => {
	vi.restoreAllMocks();
	while (openHandles.length) openHandles.pop().close();
});

describe("Sender", () => {
	it("sends at most 5 per call", async () => {
		const outbox = await freshOutbox();
		const entries = await seedSales(outbox, 7);
		const calls = [];
		const post = vi.fn(async (method, args) => {
			calls.push({ method, args });
			return acceptedAll(args.entries);
		});
		const health = new Health({ now: () => 0 });
		const results = [];
		const sender = new Sender({
			outbox,
			post,
			health,
			lock: createFakeLocks(),
			now: () => 0,
			sleep: async () => {},
		});
		sender.onResult((result) => results.push(result));

		await sender.flushNow();

		expect(post).toHaveBeenCalledTimes(2);
		expect(calls.map((call) => call.args.entries.length)).toEqual([5, 2]);
		for (const call of calls) {
			expect(call.method).toBe("pos_outbox.api.ingest.ingest");
			expect(call.args.device).toBe("dev-1");
			expect(call.args.secret).toBe("secret-1");
			expect(call.args.interactive).toBe(0);
		}
		expect(calls[0].args.entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5]);
		expect(calls[1].args.entries.map((entry) => entry.seq)).toEqual([6, 7]);
		expect(calls[0].args.entries[0]).toMatchObject({
			device: "dev-1",
			kind: "sale",
			schema_version: 1,
			till_receipt_no: "T1-000001",
		});
		expect(calls[0].args.entries[0]).not.toHaveProperty("status");

		expect(await outbox.pending()).toEqual([]);
		expect(results).toHaveLength(7);
		expect(results.map((result) => result.uuid)).toEqual(entries.map((entry) => entry.uuid));
		expect(results.every((result) => result.status === "accepted")).toBe(true);
		expect(health.state).toBe("online");
	});

	it("wires reprint_count and omits client-only fields", async () => {
		const outbox = await freshOutbox();
		const entry = await outbox.commitSale(
			sale(10, { mode: "offline", receipt: { customer: "X", items: [] } })
		);
		await outbox.incrementReprint(entry.uuid);
		await outbox.incrementReprint(entry.uuid);
		const calls = [];
		const post = vi.fn(async (method, args) => {
			calls.push({ method, args });
			return acceptedAll(args.entries);
		});
		const sender = new Sender({
			outbox,
			post,
			health: new Health({ now: () => 0 }),
			lock: createFakeLocks(),
			now: () => 0,
			sleep: async () => {},
		});
		await sender.flushNow();

		const wire = calls[0].args.entries[0];
		expect(wire.reprint_count).toBe(2);
		expect(wire).not.toHaveProperty("receipt");
		expect(wire).not.toHaveProperty("created_at");
		expect(wire).toMatchObject({
			uuid: entry.uuid,
			device: "dev-1",
			seq: 1,
			till_receipt_no: "T1-000001",
			kind: "sale",
			mode: "offline",
			schema_version: 1,
		});
	});

	it("stops and keeps entries on 401", async () => {
		const outbox = await freshOutbox();
		await seedSales(outbox, 2);
		const health = new Health({ now: () => 0 });
		const sleeps = [];
		const results = [];
		const post = vi.fn(async () => ({
			status: 401,
			body: { exc_type: "AuthenticationError", message: "Session expired" },
			retryAfter: null,
		}));
		const sender = new Sender({
			outbox,
			post,
			health,
			lock: createFakeLocks(),
			now: () => 0,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});
		sender.onResult((result) => results.push(result));

		await sender.flushNow();

		expect(post).toHaveBeenCalledTimes(1);
		expect(sleeps).toEqual([]);
		expect(results).toEqual([{ status: "auth_required" }]);
		const pending = await outbox.pending();
		expect(pending).toHaveLength(2);
		expect(pending.every((entry) => entry.status === "pending")).toBe(true);
		const blob = await outbox.exportAll();
		const exported = JSON.parse(await blob.text());
		expect(exported.entries.map((entry) => entry.status)).toEqual(["pending", "pending"]);
		expect(health.state).toBe("online");
	});

	it("treats 403 and 417 as auth and keeps entries pending", async () => {
		for (const status of [403, 417]) {
			const outbox = await freshOutbox();
			await seedSales(outbox, 1);
			const results = [];
			const post = vi.fn(async () => ({
				status,
				body: { exc_type: status === 417 ? "CSRFTokenError" : "PermissionError" },
				retryAfter: null,
			}));
			const sender = new Sender({
				outbox,
				post,
				health: new Health({ now: () => 0 }),
				lock: createFakeLocks(),
				now: () => 0,
				sleep: async () => {},
			});
			sender.onResult((result) => results.push(result));

			await sender.flushNow();

			expect(post).toHaveBeenCalledTimes(1);
			expect(results).toEqual([{ status: "auth_required" }]);
			expect(await outbox.pending()).toHaveLength(1);
		}
	});

	it("honours Retry-After on 429", async () => {
		const outbox = await freshOutbox();
		await seedSales(outbox, 1);
		const health = new Health({ now: () => 0 });
		const sleeps = [];
		let attempt = 0;
		const post = vi.fn(async (method, args) => {
			attempt += 1;
			if (attempt === 1) {
				return {
					status: 429,
					body: { exc_type: "RateLimitExceededError" },
					retryAfter: "3",
				};
			}
			return acceptedAll(args.entries);
		});
		const sender = new Sender({
			outbox,
			post,
			health,
			lock: createFakeLocks(),
			now: () => 0,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});

		await sender.flushNow();

		expect(sleeps).toEqual([3000]);
		expect(post).toHaveBeenCalledTimes(2);
		expect(await outbox.pending()).toEqual([]);
		expect(health.state).toBe("slow");
	});

	it("backs off with jitter on status 0", async () => {
		const outbox = await freshOutbox();
		await seedSales(outbox, 1);
		const health = new Health({ now: () => 0 });
		const sleeps = [];
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const post = vi.fn(async () => ({ status: 0, body: "", retryAfter: null }));
		const sender = new Sender({
			outbox,
			post,
			health,
			lock: createFakeLocks(),
			now: () => 0,
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});

		await sender.flushNow();

		expect(post).toHaveBeenCalledTimes(3);
		expect(sleeps).toEqual([500, 1000, 2000]);
		expect(health.state).toBe("offline");
		expect(await outbox.pending()).toHaveLength(1);
	});

	it("only the lock holder sends", async () => {
		const outbox = await freshOutbox();
		await seedSales(outbox, 2);
		const health = new Health({ now: () => 0 });
		const lock = createFakeLocks();
		let releasePost;
		const gate = new Promise((resolve) => {
			releasePost = resolve;
		});
		let signalPostStarted;
		const postStarted = new Promise((resolve) => {
			signalPostStarted = resolve;
		});
		const post = vi.fn(async (method, args) => {
			signalPostStarted();
			await gate;
			return acceptedAll(args.entries);
		});
		const senderOne = new Sender({
			outbox,
			post,
			health,
			lock,
			now: () => 0,
			sleep: async () => {},
		});
		const senderTwo = new Sender({
			outbox,
			post,
			health,
			lock,
			now: () => 0,
			sleep: async () => {},
		});

		const first = senderOne.flushNow();
		await postStarted;
		await senderTwo.flushNow();
		expect(post).toHaveBeenCalledTimes(1);

		releasePost();
		await first;
		expect(post).toHaveBeenCalledTimes(1);
		expect(await outbox.pending()).toEqual([]);
	});

	it("does nothing while health is offline", async () => {
		const outbox = await freshOutbox();
		await seedSales(outbox, 1);
		const health = new Health({ now: () => 0 });
		health.record("connectivity");
		health.record("connectivity");
		health.record("connectivity");
		expect(health.state).toBe("offline");
		const post = vi.fn();
		const sender = new Sender({
			outbox,
			post,
			health,
			lock: createFakeLocks(),
			now: () => 0,
			sleep: async () => {},
		});

		await sender.flushNow();

		expect(post).not.toHaveBeenCalled();
		expect(await outbox.pending()).toHaveLength(1);
	});

	it("keeps a retry result pending without spinning", async () => {
		const outbox = await freshOutbox();
		const [entry] = await seedSales(outbox, 1);
		const health = new Health({ now: () => 0 });
		const post = vi.fn(async () => ({
			status: 200,
			body: {
				results: [
					{
						uuid: entry.uuid,
						status: "retry",
						invoice: null,
						doc: null,
						message: "deadlock",
					},
				],
			},
			retryAfter: null,
		}));
		const sender = new Sender({
			outbox,
			post,
			health,
			lock: createFakeLocks(),
			now: () => 0,
			sleep: async () => {},
		});

		await sender.flushNow();

		expect(post).toHaveBeenCalledTimes(1);
		expect(await outbox.pending()).toHaveLength(1);
	});

	it("sends only the selected entry interactively when asked", async () => {
		const outbox = await freshOutbox();
		const entries = await seedSales(outbox, 2);
		const calls = [];
		const post = vi.fn(async (method, args) => {
			calls.push({ method, args });
			return acceptedAll(args.entries);
		});
		const sender = new Sender({
			outbox,
			post,
			health: new Health({ now: () => 0 }),
			lock: createFakeLocks(),
			now: () => 0,
			sleep: async () => {},
		});

		await sender.flushNow({ interactive: 1, uuid: entries[1].uuid });

		expect(post).toHaveBeenCalledTimes(1);
		expect(calls[0].args.interactive).toBe(1);
		expect(calls[0].args.entries.map((entry) => entry.uuid)).toEqual([entries[1].uuid]);
		expect((await outbox.pending()).map((entry) => entry.uuid)).toEqual([entries[0].uuid]);
	});

	it("targeted flush sends the newest entry even with 6 older pending", async () => {
		const outbox = await freshOutbox();
		const entries = await seedSales(outbox, 6);
		const newest = entries[5];
		const calls = [];
		const post = vi.fn(async (method, args) => {
			calls.push({ method, args });
			return acceptedAll(args.entries);
		});
		const sender = new Sender({
			outbox,
			post,
			health: new Health({ now: () => 0 }),
			lock: createFakeLocks(),
			now: () => 0,
			sleep: async () => {},
		});

		await sender.flushNow({ interactive: 1, uuid: newest.uuid });

		expect(post).toHaveBeenCalledTimes(1);
		expect(calls[0].args.interactive).toBe(1);
		expect(calls[0].args.entries.map((entry) => entry.uuid)).toEqual([newest.uuid]);
		expect(await outbox.getEntry(newest.uuid)).toMatchObject({ status: "accepted" });
		expect((await outbox.pending()).map((entry) => entry.uuid)).toEqual(
			entries.slice(0, 5).map((entry) => entry.uuid)
		);
	});
});
