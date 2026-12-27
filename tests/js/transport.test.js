import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Health } from "../../pos_outbox/public/js/pos_outbox/health.js";
import { installTransport } from "../../pos_outbox/public/js/pos_outbox/transport.js";

// jQuery's Deferred module only needs `window` to exist (with timers) to load;
// no DOM is used. Vitest runs this file in Node, so provide the minimal shim.
if (typeof globalThis.window === "undefined") {
	globalThis.window = {
		setTimeout: (...args) => globalThis.setTimeout(...args),
		clearTimeout: (...args) => globalThis.clearTimeout(...args),
	};
}
const { jQuery: $ } = await import("jquery/src/deferred.js");

const READ_ALLOW_LIST = new Set([
	"erpnext.selling.page.point_of_sale.point_of_sale.get_items",
	"erpnext.selling.page.point_of_sale.point_of_sale.get_past_order_list",
	"erpnext.stock.get_item_details.get_item_details",
	"erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability",
	"frappe.client.get",
	"frappe.client.get_value",
	"frappe.client.get_list",
	"run_doc_method",
]);

// Minimal `frappe.call` stand-in built on a jQuery Deferred, mirroring how the
// real frappe.call resolves the jqXHR and invokes opts.callback/error/always.
function createFakeFrappe({ online = true } = {}) {
	const toast = vi.fn();
	const calls = [];
	const frappe = {
		is_online: vi.fn(() => online),
		ui: { toast },
		call(...args) {
			let opts;
			if (typeof args[0] === "string") {
				opts = {
					method: args[0],
					args: args[1],
					callback: args[2],
					headers: args[3],
				};
			} else {
				opts = { ...(args[0] ?? {}) };
			}

			let method = opts.method;
			if (opts.doc) {
				method = "run_doc_method";
			} else if (opts.module && opts.page) {
				method = `${opts.module}.page.${opts.page}.${opts.page}.${opts.method}`;
			}

			if (!frappe.is_online()) {
				frappe.ui.toast({
					id: "connection-status",
					type: "warning",
					message: "Connection Lost",
				});
			}

			const deferred = $.Deferred();
			let settled = false;
			const record = {
				method,
				opts,
				args: opts.args,
				abortCount: 0,
				status: 0,
				responseText: "",
				responseJSON: undefined,
			};

			const xhr = {
				then: (...a) => deferred.then(...a),
				catch: (onRejected) => deferred.then(undefined, onRejected),
				done: (...a) => {
					deferred.done(...a);
					return xhr;
				},
				fail: (...a) => {
					deferred.fail(...a);
					return xhr;
				},
				always: (...a) => {
					deferred.always(...a);
					return xhr;
				},
				state: () => deferred.state(),
				abort: () => {
					record.abortCount += 1;
					if (settled) return;
					record.fail({ status: 0, responseText: "", aborted: true });
				},
				get status() {
					return record.status;
				},
				get responseText() {
					return record.responseText;
				},
				get responseJSON() {
					return record.responseJSON;
				},
				getResponseHeader: () => null,
			};

			record.xhr = xhr;
			record.respond = (data) => {
				if (settled) return;
				settled = true;
				record.status = 200;
				record.responseText = JSON.stringify(data ?? {});
				if (typeof opts.callback === "function") {
					opts.callback(data, record.responseText);
				}
				if (typeof opts.always === "function") opts.always(data);
				deferred.resolve(data);
			};
			record.fail = (failure = {}) => {
				if (settled) return;
				settled = true;
				record.status = failure.status ?? 0;
				record.responseText = failure.responseText ?? "";
				record.responseJSON = failure.responseJSON;
				if (typeof opts.error === "function") opts.error(xhr);
				if (typeof opts.always === "function") opts.always(xhr);
				deferred.reject(xhr);
			};

			calls.push(record);
			return xhr;
		},
	};
	return { frappe, calls, toast };
}

function createHealth() {
	const health = new Health({ now: () => 0 });
	const records = [];
	const originalRecord = health.record.bind(health);
	health.record = (kind) => {
		records.push(kind);
		return originalRecord(kind);
	};
	return { health, records };
}

function setup({
	online = true,
	active = true,
	allowList = READ_ALLOW_LIST,
	timeouts,
	offlineResponder = null,
	offline = false,
} = {}) {
	const fake = createFakeFrappe({ online });
	const original = fake.frappe.call;
	const { health, records } = createHealth();
	if (offline) {
		for (let i = 0; i < 3; i += 1) health.record("connectivity");
		records.length = 0;
	}
	const state = { active };
	const uninstall = installTransport({
		frappe: fake.frappe,
		health,
		isActive: () => state.active,
		readAllowList: allowList,
		offlineResponder,
		...(timeouts ? { timeouts } : {}),
	});
	return { ...fake, original, health, records, state, uninstall };
}

describe("installTransport", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("timeout aborts and reports connectivity", async () => {
		const { frappe, calls, records } = setup();
		const callback = vi.fn();
		const error = vi.fn();
		const always = vi.fn();

		const promise = frappe.call({
			method: "erpnext.selling.page.point_of_sale.point_of_sale.get_opening_entry",
			args: {},
			callback,
			error,
			always,
		});

		expect(calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(29_999);
		expect(calls[0].abortCount).toBe(0);
		expect(error).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(calls[0].abortCount).toBe(1);
		expect(callback).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledTimes(1);
		expect(error.mock.calls[0][0]).toMatchObject({ timedOut: true, status: 0 });
		expect(always).toHaveBeenCalledTimes(1);
		expect(records).toEqual(["connectivity"]);
		await expect(Promise.resolve(promise)).rejects.toMatchObject({
			timedOut: true,
			status: 0,
		});
	});

	it("applies item and read timeout classes", async () => {
		const item = setup({ allowList: new Set() });
		const itemError = vi.fn();
		item.frappe.call({
			method: "erpnext.stock.get_item_details.get_item_details",
			args: {},
			error: itemError,
		});
		await vi.advanceTimersByTimeAsync(2_999);
		expect(item.calls[0].abortCount).toBe(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(item.calls[0].abortCount).toBe(1);
		expect(itemError).toHaveBeenCalledTimes(1);
		expect(item.records).toEqual(["connectivity"]);

		const read = setup({ allowList: new Set(["frappe.client.get"]) });
		const readError = vi.fn();
		const readPromise = read.frappe.call({
			method: "frappe.client.get",
			args: {},
			error: readError,
		});
		await vi.advanceTimersByTimeAsync(14_999);
		expect(read.calls[0].abortCount).toBe(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(read.calls[0].abortCount).toBe(1);
		expect(readError).not.toHaveBeenCalled();
		expect(read.records).toEqual(["connectivity"]);
		readPromise.abort();
		expect(readError).toHaveBeenCalledTimes(1);
	});

	it("get_items uses the item timeout class, not the read timeout", async () => {
		const method = "erpnext.selling.page.point_of_sale.point_of_sale.get_items";
		const { frappe, calls, records } = setup({
			allowList: new Set([method]),
		});
		const error = vi.fn();
		const promise = frappe.call({
			method,
			args: {},
			error,
		});
		await vi.advanceTimersByTimeAsync(2_999);
		expect(calls[0].abortCount).toBe(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(calls[0].abortCount).toBe(1);
		expect(records).toEqual(["connectivity"]);
		promise.abort();
		expect(error).toHaveBeenCalledTimes(1);
	});

	it("allow-listed read retries then succeeds, callback fired once", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const { frappe, calls, records } = setup();
		const callback = vi.fn();
		const error = vi.fn();
		const always = vi.fn();
		const doneHandler = vi.fn();
		const failHandler = vi.fn();
		const alwaysHandler = vi.fn();

		const promise = frappe.call({
			method: "frappe.client.get_value",
			args: { doctype: "Item", fieldname: "stock_uom", filters: { name: "A" } },
			callback,
			error,
			always,
		});
		promise.done(doneHandler).fail(failHandler).always(alwaysHandler);

		expect(calls).toHaveLength(1);
		expect(calls[0].method).toBe("frappe.client.get_value");
		expect(calls[0].opts.callback).toBeUndefined();
		expect(calls[0].opts.error).toBeUndefined();
		expect(calls[0].opts.always).toBeUndefined();

		calls[0].fail({ status: 0, responseText: "" });
		expect(error).not.toHaveBeenCalled();
		expect(always).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(249);
		expect(calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(calls).toHaveLength(2);
		expect(calls[1].args).toEqual(calls[0].args);

		calls[1].respond({ message: "Nos" });
		await expect(Promise.resolve(promise)).resolves.toEqual({ message: "Nos" });

		expect(callback).toHaveBeenCalledTimes(1);
		expect(callback).toHaveBeenCalledWith(
			{ message: "Nos" },
			JSON.stringify({ message: "Nos" })
		);
		expect(error).not.toHaveBeenCalled();
		expect(always).toHaveBeenCalledTimes(1);
		expect(doneHandler).toHaveBeenCalledTimes(1);
		expect(failHandler).not.toHaveBeenCalled();
		expect(alwaysHandler).toHaveBeenCalledTimes(1);
		expect(records).toEqual(["connectivity", "success"]);
	});

	it("non-allow-listed call is not retried", async () => {
		const { frappe, calls, records } = setup();
		const error = vi.fn();
		const always = vi.fn();

		const promise = frappe.call({
			method: "frappe.client.insert",
			args: { doc: {} },
			error,
			always,
		});

		calls[0].fail({ status: 503, responseText: "" });
		expect(error).toHaveBeenCalledTimes(1);
		expect(always).toHaveBeenCalledTimes(1);
		expect(records).toEqual(["connectivity"]);

		await vi.advanceTimersByTimeAsync(10_000);
		expect(calls).toHaveLength(1);
		await expect(Promise.resolve(promise)).rejects.toMatchObject({ status: 503 });
	});

	it("error callback fired once after final failure", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const { frappe, calls, health, records } = setup();
		const callback = vi.fn();
		const error = vi.fn();
		const always = vi.fn();
		const failHandler = vi.fn();
		const alwaysHandler = vi.fn();

		const promise = frappe.call({
			method: "frappe.client.get_list",
			args: { doctype: "Item" },
			callback,
			error,
			always,
		});
		promise.fail(failHandler).always(alwaysHandler);

		expect(calls).toHaveLength(1);
		calls[0].fail({ status: 0, responseText: "" });
		await vi.advanceTimersByTimeAsync(249);
		expect(calls).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(calls).toHaveLength(2);

		calls[1].fail({ status: 0, responseText: "" });
		await vi.advanceTimersByTimeAsync(499);
		expect(calls).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(calls).toHaveLength(3);

		calls[2].fail({ status: 0, responseText: "" });
		await vi.advanceTimersByTimeAsync(999);
		expect(calls).toHaveLength(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(calls).toHaveLength(4);

		calls[3].fail({ status: 0, responseText: "" });
		expect(error).toHaveBeenCalledTimes(1);
		expect(always).toHaveBeenCalledTimes(1);
		expect(callback).not.toHaveBeenCalled();
		expect(records).toEqual(["connectivity", "connectivity", "connectivity", "connectivity"]);
		expect(health.state).toBe("offline");

		await expect(Promise.resolve(promise)).rejects.toMatchObject({ status: 0 });
		expect(failHandler).toHaveBeenCalledTimes(1);
		expect(alwaysHandler).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(10_000);
		expect(calls).toHaveLength(4);
	});

	it("inactive route passes through untouched", () => {
		const { frappe, calls, records, state } = setup();
		state.active = false;
		const callback = vi.fn();

		const result = frappe.call("frappe.client.get", { doctype: "Item" }, callback);

		expect(calls).toHaveLength(1);
		expect(result).toBe(calls[0].xhr);
		expect(calls[0].opts.callback).toBe(callback);
		calls[0].respond({ message: [] });
		expect(callback).toHaveBeenCalledTimes(1);
		expect(callback).toHaveBeenCalledWith({ message: [] }, JSON.stringify({ message: [] }));
		expect(records).toEqual([]);

		vi.advanceTimersByTime(60_000);
		expect(calls[0].abortCount).toBe(0);
	});

	it("uninstall restores the original", () => {
		const { frappe, calls, original, uninstall } = setup();
		expect(frappe.call).not.toBe(original);

		uninstall();
		expect(frappe.call).toBe(original);

		const result = frappe.call({ method: "frappe.client.get", args: {} });
		expect(result).toBe(calls[0].xhr);

		uninstall();
		expect(frappe.call).toBe(original);
	});

	it("run_doc_method retries only for process_item_selection", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const { frappe, calls } = setup();
		const callback = vi.fn();

		const promise = frappe.call({
			doc: { doctype: "POS Invoice", name: "POS-INV-0001" },
			method: "process_item_selection",
			args: { items: [] },
			callback,
		});
		expect(calls[0].method).toBe("run_doc_method");
		calls[0].fail({ status: 503, responseText: "" });
		await vi.advanceTimersByTimeAsync(250);
		expect(calls).toHaveLength(2);
		expect(calls[1].opts.doc).toEqual({ doctype: "POS Invoice", name: "POS-INV-0001" });
		calls[1].respond({ message: {} });
		expect(callback).toHaveBeenCalledTimes(1);
		await expect(Promise.resolve(promise)).resolves.toEqual({ message: {} });

		const error = vi.fn();
		const other = frappe.call({
			doc: { doctype: "POS Invoice", name: "POS-INV-0001" },
			method: "apply_discount",
			args: {},
			error,
		});
		calls[2].fail({ status: 503, responseText: "" });
		expect(error).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(calls).toHaveLength(3);
		await expect(Promise.resolve(other)).rejects.toMatchObject({ status: 503 });
	});

	it("server_busy and auth failures are reported but never retried", async () => {
		const busy = setup();
		const busyError = vi.fn();
		const busyPromise = busy.frappe.call({
			method: "erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability",
			args: {},
			error: busyError,
		});
		busy.calls[0].fail({ status: 429, responseText: "" });
		expect(busyError).toHaveBeenCalledTimes(1);
		expect(busy.records).toEqual(["server_busy"]);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(busy.calls).toHaveLength(1);
		await expect(Promise.resolve(busyPromise)).rejects.toMatchObject({ status: 429 });

		const auth = setup();
		const authError = vi.fn();
		const authPromise = auth.frappe.call({
			method: "frappe.client.get",
			args: {},
			error: authError,
		});
		auth.calls[0].fail({ status: 401, responseText: "" });
		expect(authError).toHaveBeenCalledTimes(1);
		expect(auth.records).toEqual(["auth"]);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(auth.calls).toHaveLength(1);
		await expect(Promise.resolve(authPromise)).rejects.toMatchObject({ status: 401 });
	});

	it("suppresses the native offline toast while active and restores it after", () => {
		const { frappe, calls, toast, state } = setup({ online: false });
		const callback = vi.fn();

		const promise = frappe.call({
			method: "erpnext.selling.page.point_of_sale.point_of_sale.get_opening_entry",
			args: {},
			callback,
		});
		expect(toast).not.toHaveBeenCalled();
		expect(frappe.is_online()).toBe(false);
		calls[0].respond({ message: {} });
		expect(callback).toHaveBeenCalledTimes(1);
		expect(typeof promise.then).toBe("function");

		state.active = false;
		frappe.call({
			method: "erpnext.selling.page.point_of_sale.point_of_sale.get_opening_entry",
			args: {},
		});
		expect(toast).toHaveBeenCalledTimes(1);
	});

	it("exposes the jqXHR contract and abort fires error/always once", async () => {
		const { frappe, calls, records } = setup();
		const error = vi.fn();
		const always = vi.fn();

		const promise = frappe.call({
			method: "frappe.client.get",
			args: {},
			error,
			always,
		});
		for (const method of ["then", "done", "fail", "always", "abort"]) {
			expect(typeof promise[method]).toBe("function");
		}

		promise.abort();
		expect(calls[0].abortCount).toBe(1);
		expect(error).toHaveBeenCalledTimes(1);
		expect(always).toHaveBeenCalledTimes(1);
		expect(records).toEqual([]);

		await vi.advanceTimersByTimeAsync(60_000);
		expect(calls).toHaveLength(1);
		await expect(Promise.resolve(promise)).rejects.toMatchObject({ aborted: true });
	});

	it("offline + handled call answers locally without calling the server", async () => {
		const responder = {
			handles: vi.fn(() => true),
			respond: vi.fn(async () => ({ items: [{ item_code: "ITEM-1" }] })),
		};
		const { frappe, calls, records, health } = setup({
			offline: true,
			offlineResponder: responder,
		});
		const callback = vi.fn();
		const error = vi.fn();
		const always = vi.fn();

		const promise = frappe.call({
			method: "erpnext.selling.page.point_of_sale.point_of_sale.get_items",
			args: { start: 0, search_term: "tea" },
			callback,
			error,
			always,
		});

		await expect(Promise.resolve(promise)).resolves.toEqual({
			message: { items: [{ item_code: "ITEM-1" }] },
		});
		expect(calls).toHaveLength(0);
		expect(responder.handles).toHaveBeenCalledWith(
			expect.objectContaining({
				method: "erpnext.selling.page.point_of_sale.point_of_sale.get_items",
				args: { start: 0, search_term: "tea" },
			})
		);
		expect(responder.respond).toHaveBeenCalledTimes(1);
		expect(callback).toHaveBeenCalledTimes(1);
		expect(callback.mock.calls[0][0]).toEqual({
			message: { items: [{ item_code: "ITEM-1" }] },
		});
		expect(error).not.toHaveBeenCalled();
		expect(always).toHaveBeenCalledTimes(1);
		expect(records).toEqual([]);
		expect(health.state).toBe("offline");
	});

	it("offline + unhandled call fails with OfflineUnsupported without retries", async () => {
		const responder = { handles: vi.fn(() => false), respond: vi.fn() };
		const { frappe, calls, records } = setup({ offline: true, offlineResponder: responder });
		const error = vi.fn();
		const always = vi.fn();

		const promise = frappe.call({
			method: "frappe.client.insert",
			args: { doc: {} },
			error,
			always,
		});

		await expect(Promise.resolve(promise)).rejects.toMatchObject({
			status: 0,
			exc_type: "OfflineUnsupported",
			message: "This action needs internet — frappe.client.insert is not available offline.",
		});
		expect(calls).toHaveLength(0);
		expect(responder.respond).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledTimes(1);
		expect(error.mock.calls[0][0]).toMatchObject({
			status: 0,
			exc_type: "OfflineUnsupported",
			message: "This action needs internet — frappe.client.insert is not available offline.",
		});
		expect(always).toHaveBeenCalledTimes(1);
		expect(records).toEqual([]);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(calls).toHaveLength(0);
	});

	it("offline + handled call that refuses settles a ValidationError without health records", async () => {
		const responder = {
			handles: vi.fn(() => true),
			respond: vi.fn(async () => {
				const err = new Error(
					"New customers need internet — use an existing customer or wait."
				);
				err.exc_type = "ValidationError";
				throw err;
			}),
		};
		const { frappe, calls, records } = setup({ offline: true, offlineResponder: responder });
		const error = vi.fn();
		const always = vi.fn();

		const promise = frappe.call({
			method: "erpnext.accounts.party.get_party_details",
			args: { party: "NEW" },
			error,
			always,
		});

		await expect(Promise.resolve(promise)).rejects.toMatchObject({
			exc_type: "ValidationError",
			message: "New customers need internet — use an existing customer or wait.",
		});
		expect(calls).toHaveLength(0);
		expect(error).toHaveBeenCalledTimes(1);
		expect(always).toHaveBeenCalledTimes(1);
		expect(records).toEqual([]);
	});

	it("slow + item read falls back to provisional responder result on final connectivity failure", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const responder = {
			handles: vi.fn(() => true),
			hasCopy: vi.fn(() => true),
			respond: vi.fn(async () => ({ price_list_rate: 10, rate: 10 })),
		};
		const { frappe, calls, records } = setup({ offlineResponder: responder });
		const callback = vi.fn();
		const error = vi.fn();
		const always = vi.fn();

		const promise = frappe.call({
			method: "erpnext.stock.get_item_details.get_item_details",
			args: { ctx: { item_code: "ITEM-1" }, doc: {} },
			callback,
			error,
			always,
		});

		calls[0].fail({ status: 0, responseText: "" });
		await vi.advanceTimersByTimeAsync(250);
		calls[1].fail({ status: 0, responseText: "" });
		await vi.advanceTimersByTimeAsync(500);
		calls[2].fail({ status: 0, responseText: "" });
		await vi.advanceTimersByTimeAsync(1000);
		expect(calls).toHaveLength(4);
		expect(responder.respond).not.toHaveBeenCalled();

		calls[3].fail({ status: 0, responseText: "" });
		await expect(Promise.resolve(promise)).resolves.toEqual({
			message: {
				price_list_rate: 10,
				rate: 10,
				provisional: true,
			},
		});
		expect(responder.respond).toHaveBeenCalledTimes(1);
		expect(callback).toHaveBeenCalledTimes(1);
		expect(callback.mock.calls[0][0]).toMatchObject({
			message: { provisional: true },
		});
		expect(error).not.toHaveBeenCalled();
		expect(always).toHaveBeenCalledTimes(1);
		expect(records).toEqual(["connectivity", "connectivity", "connectivity", "connectivity"]);
	});

	it("slow + non-item read does not fall back to the responder", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const responder = {
			handles: vi.fn(() => true),
			hasCopy: vi.fn(() => true),
			respond: vi.fn(async () => ({ message: "should not be used" })),
		};
		const { frappe, calls } = setup({ offlineResponder: responder });
		const error = vi.fn();
		const always = vi.fn();

		const promise = frappe.call({
			method: "frappe.client.get",
			args: { doctype: "Item" },
			error,
			always,
		});

		calls[0].fail({ status: 0, responseText: "" });
		await vi.advanceTimersByTimeAsync(250);
		calls[1].fail({ status: 0, responseText: "" });
		await vi.advanceTimersByTimeAsync(500);
		calls[2].fail({ status: 0, responseText: "" });
		await vi.advanceTimersByTimeAsync(1000);
		calls[3].fail({ status: 0, responseText: "" });

		await expect(Promise.resolve(promise)).rejects.toMatchObject({ status: 0 });
		expect(responder.respond).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledTimes(1);
		expect(always).toHaveBeenCalledTimes(1);
	});

	it("item read does not fall back when no till copy exists", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const responder = {
			handles: vi.fn(() => true),
			hasCopy: vi.fn(() => false),
			respond: vi.fn(),
		};
		const { frappe, calls } = setup({ offlineResponder: responder });
		const error = vi.fn();

		const promise = frappe.call({
			method: "erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability",
			args: { item_code: "ITEM-1", warehouse: "W" },
			error,
		});

		calls[0].fail({ status: 0, responseText: "" });
		await vi.advanceTimersByTimeAsync(250);
		calls[1].fail({ status: 0, responseText: "" });
		await vi.advanceTimersByTimeAsync(500);
		calls[2].fail({ status: 0, responseText: "" });
		await vi.advanceTimersByTimeAsync(1000);
		calls[3].fail({ status: 0, responseText: "" });

		await expect(Promise.resolve(promise)).rejects.toMatchObject({ status: 0 });
		expect(responder.respond).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledTimes(1);
	});

	it("a responder result containing docs triggers frappe.model.sync once before callbacks", async () => {
		const order = [];
		const doc = { doctype: "POS Invoice", name: "POS-INV-0001" };
		const responder = {
			handles: vi.fn(() => true),
			respond: vi.fn(async () => ({
				docs: [doc],
				message: { print_format: "POS Invoice" },
			})),
		};
		const { frappe, calls } = setup({ offline: true, offlineResponder: responder });
		frappe.model = { sync: vi.fn((data) => order.push(["sync", data])) };
		const callback = vi.fn((data) => order.push(["callback", data.docs[0]]));
		const always = vi.fn(() => order.push(["always"]));

		const promise = frappe.call({
			doc: doc,
			method: "set_missing_values",
			args: {},
			callback,
			always,
		});

		const result = await Promise.resolve(promise);
		expect(result.docs[0]).toBe(doc);
		expect(calls).toHaveLength(0);
		expect(frappe.model.sync).toHaveBeenCalledTimes(1);
		expect(frappe.model.sync).toHaveBeenCalledWith(result);
		expect(order).toEqual([["sync", result], ["callback", doc], ["always"]]);
	});
});
