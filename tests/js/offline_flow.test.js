import { describe, expect, it, vi } from "vitest";

import { installPosHooks } from "../../pos_outbox/public/js/pos_outbox/pos_hooks.js";
import { MSG } from "../../pos_outbox/public/js/pos_outbox/messages.js";

const INVOICE = "ACC-PINV-2026-TEST-1";
const TILL_RECEIPT = "T1-000003";

function makeCopy(overrides = {}) {
	return {
		schema: 1,
		captured_at: "2026-12-26T10:00:00.000Z",
		stamp: { app_build: "0.0.1", pos_asset_hash: "", outbox_asset_hash: "" },
		pos_profile: "Till 1",
		profile: {
			company: "Test Company",
			currency: "USD",
			selling_price_list: "Standard Selling",
			warehouse: "Stores - TC",
			payment_modes: [
				{ mode_of_payment: "Cash", type: "Cash" },
				{ mode_of_payment: "Card", type: "Bank" },
			],
			item_groups: [],
		},
		template: { company: "Test Company", taxes: [] },
		items: [],
		taxes: [],
		customers: [{ name: "CUST-1", customer_name: "Walk-in Customer" }],
		stock: {},
		...overrides,
	};
}

function makeHarness(options = {}) {
	const state = {
		healthState: options.healthState || "offline",
		offlineEligible: options.offlineEligible ?? true,
		clockSample: options.clockSample || {
			state: "ok",
			sale_time: "2026-12-26T10:00:00.000Z",
			minutes_left: 120,
		},
		tillCopy: options.tillCopy === undefined ? makeCopy() : options.tillCopy,
	};
	const printed = [];
	const alerts = [];
	const invoiceDoc = { doctype: "POS Invoice", name: INVOICE, docstatus: 1, items: [] };
	const frappe = {
		session: { user: "cashier@example.com" },
		datetime: { now_datetime: () => "2026-12-26 10:00:00" },
		ui: { form: { check_mandatory: vi.fn(() => true) } },
		model: {
			sync: vi.fn(),
			get_doc: vi.fn((doctype, name) => ({ doctype, name, docstatus: 1, items: [] })),
		},
		db: { get_doc: vi.fn(async () => invoiceDoc), get_value: vi.fn(async () => 1) },
		msgprint: vi.fn((data) => {
			printed.push(data);
			return { hide: vi.fn() };
		}),
		show_alert: vi.fn((data, seconds) => {
			alerts.push({ ...data, seconds });
		}),
		msg_dialog: { hide: vi.fn() },
		call: vi.fn(),
	};
	globalThis.frappe = frappe;

	const doc = {
		doctype: "POS Invoice",
		name: "new-pos-invoice-offline",
		__islocal: 1,
		docstatus: 0,
		company: "Test Company",
		customer: "CUST-1",
		customer_name: "Walk-in Customer",
		pos_profile: "Till 1",
		is_pos: 1,
		items: [
			{
				item_code: "ITEM-1",
				item_name: "Tea",
				qty: 2,
				rate: 10,
				uom: "Nos",
				amount: 20,
			},
		],
		payments: [{ mode_of_payment: "Cash", amount: 30 }],
		taxes: [{ description: "VAT", tax_amount: 2 }],
		total: 20,
		grand_total: 22,
		rounded_total: 21,
		rounding_adjustment: -1,
	};
	const frm = {
		doc,
		validate_form_action: vi.fn(),
		script_manager: { trigger: vi.fn(async () => {}) },
		cscript: { calculate_taxes_and_totals: vi.fn() },
		refresh_fields: vi.fn(),
	};
	const calls = [];
	const proto = {
		init_payments() {
			this.payment = { events: { submit_invoice: () => {} } };
		},
		save_and_checkout: vi.fn(),
		close_pos: vi.fn(),
		make_new_invoice: vi.fn(() => calls.push("make_new_invoice")),
		on_cart_update: vi.fn(),
	};
	const outbox = {
		commitSale: vi.fn(async () => ({
			uuid: "entry-uuid-1",
			seq: 3,
			till_receipt_no: TILL_RECEIPT,
			status: "pending",
		})),
		allEntries: vi.fn(async () => options.outboxEntries || []),
	};
	const listeners = new Set();
	const sender = {
		onResult(cb) {
			listeners.add(cb);
			return () => listeners.delete(cb);
		},
		flushNow: vi.fn(async ({ uuid }) => {
			for (const cb of [...listeners]) {
				cb({ uuid, status: "accepted", invoice: INVOICE, doc: null });
			}
		}),
	};
	const runtime = {
		stopSelling: false,
		stopBlocked: false,
		offlineGraceCart: Boolean(options.offlineGraceCart),
	};
	const printTillReceipt = vi.fn(() => calls.push("print"));
	const onOfflineSaleCommitted = vi.fn(async () => {
		calls.push("committed");
	});
	const deps = {
		frappe,
		outbox,
		sender,
		health: { state: state.healthState, record: vi.fn() },
		cartGuard: {
			enqueue: (fn) => Promise.resolve().then(fn),
			mirror: vi.fn(async () => {}),
			restore: vi.fn(async () => false),
			isResetting: () => false,
			beginReset: vi.fn(),
			endReset: vi.fn(),
		},
		chip: { refresh: vi.fn() },
		state: runtime,
		runtime,
		resultCache: new Map(),
		ensureRegistered: vi.fn(async () => {}),
		ready: Promise.resolve(),
		isOfflineSale: () => state.offlineEligible && state.healthState !== "online",
		offlineClock: { sample: vi.fn(() => state.clockSample) },
		tillCopy: () => state.tillCopy,
		printTillReceipt,
		onOfflineSaleCommitted,
	};
	const makeNewInvoice = proto.make_new_invoice;
	installPosHooks(proto, deps);
	const ctrl = Object.create(proto);
	ctrl.frm = frm;
	ctrl.pos_profile = "Till 1";
	ctrl.pos_opening = "POS-OPE-TEST";
	ctrl.settings = { print_receipt_on_order_complete: options.printOnComplete ?? true };
	ctrl.toggle_components = vi.fn(() => calls.push("toggle_components"));
	ctrl.toggle_submitted_invoice_summary = vi.fn();
	ctrl.cart = { load_invoice: vi.fn(), update_totals_section: vi.fn() };
	ctrl.init_payments();
	return {
		ctrl,
		frappe,
		frm,
		doc,
		outbox,
		sender,
		state,
		runtime,
		deps,
		calls,
		printed,
		alerts,
		printTillReceipt,
		onOfflineSaleCommitted,
		makeNewInvoice,
	};
}

function blockedMessage(harness) {
	return harness.printed.map((row) => row.message);
}

describe("pos_hooks offline completion flow", () => {
	it("completes a cash sale locally only after the strict commit resolves", async () => {
		const harness = makeHarness();
		let resolveCommit;
		const deferred = new Promise((resolve) => {
			resolveCommit = resolve;
		});
		harness.outbox.commitSale.mockImplementationOnce(() => deferred);

		const flow = harness.ctrl.payment.events.submit_invoice();
		await vi.waitFor(() => expect(harness.outbox.commitSale).toHaveBeenCalledTimes(1));

		expect(harness.printTillReceipt).not.toHaveBeenCalled();
		expect(harness.makeNewInvoice).not.toHaveBeenCalled();
		expect(harness.sender.flushNow).not.toHaveBeenCalled();

		const entry = {
			uuid: "entry-uuid-1",
			seq: 3,
			till_receipt_no: TILL_RECEIPT,
			status: "pending",
		};
		resolveCommit(entry);
		await flow;

		expect(harness.outbox.commitSale).toHaveBeenCalledTimes(1);
		const call = harness.outbox.commitSale.mock.calls[0][0];
		expect(call).toMatchObject({
			mode: "offline",
			sale_time: "2026-12-26T10:00:00.000Z",
			user: "cashier@example.com",
			opening_entry: "POS-OPE-TEST",
			pos_profile: "Till 1",
		});
		expect(call.payload).toMatchObject({
			doctype: "POS Invoice",
			customer: "CUST-1",
			is_pos: 1,
			items: [{ item_code: "ITEM-1", item_name: "Tea", qty: 2, rate: 10, uom: "Nos" }],
			payments: [{ mode_of_payment: "Cash", amount: 30 }],
		});
		expect(call.receipt).toEqual({
			customer: "CUST-1",
			customer_name: "Walk-in Customer",
			cashier: "cashier@example.com",
			pos_profile: "Till 1",
			items: [{ item_name: "Tea", qty: 2, uom: "Nos", rate: 10, amount: 20 }],
			taxes: [{ description: "VAT", tax_amount: 2 }],
			total: 20,
			grand_total: 22,
			rounded_total: 21,
			rounding_adjustment: -1,
			payments: [{ mode_of_payment: "Cash", amount: 30 }],
			paid_total: 30,
			change: 8,
		});

		expect(harness.printTillReceipt).toHaveBeenCalledWith(entry, harness.state.tillCopy);
		expect(harness.onOfflineSaleCommitted).toHaveBeenCalledWith(entry);
		expect(harness.calls.indexOf("print")).toBeGreaterThanOrEqual(0);
		expect(harness.calls.indexOf("print")).toBeLessThan(harness.calls.indexOf("committed"));
		expect(harness.calls.indexOf("committed")).toBeLessThan(
			harness.calls.indexOf("make_new_invoice")
		);
		expect(harness.ctrl.toggle_components).toHaveBeenCalledWith(false);
		expect(harness.ctrl.toggle_components).toHaveBeenCalledWith(true);
		expect(harness.calls.lastIndexOf("toggle_components")).toBeGreaterThan(
			harness.calls.indexOf("make_new_invoice")
		);
		expect(harness.makeNewInvoice).toHaveBeenCalledTimes(1);
		expect(harness.sender.flushNow).not.toHaveBeenCalled();
		expect(harness.ctrl.__outboxSubmitting).toBe(false);
		expect(harness.frappe.msg_dialog.hide).toHaveBeenCalled();

		const summary = harness.alerts.find((alert) =>
			String(alert.message).includes(`Offline sale recorded — till receipt ${TILL_RECEIPT}`)
		);
		expect(summary).toBeTruthy();
		expect(summary.message).toContain("Give this receipt; it syncs when internet returns.");
		expect(summary.indicator).toBe("green");
	});

	it("does not auto-print the till receipt when the POS Profile print setting is off", async () => {
		const harness = makeHarness({ printOnComplete: false });

		await harness.ctrl.payment.events.submit_invoice();

		expect(harness.outbox.commitSale).toHaveBeenCalledTimes(1);
		expect(harness.printTillReceipt).not.toHaveBeenCalled();
		expect(harness.onOfflineSaleCommitted).toHaveBeenCalledTimes(1);
		expect(harness.ctrl.toggle_components).toHaveBeenCalledWith(true);
	});

	it("blocks a non-cash payment offline with the exact copy and keeps the cart", async () => {
		const harness = makeHarness();
		harness.doc.payments = [{ mode_of_payment: "Card", amount: 30 }];
		const before = JSON.parse(JSON.stringify(harness.doc));

		await harness.ctrl.payment.events.submit_invoice();

		expect(blockedMessage(harness)).toContain(MSG.OFFLINE_CARD_BLOCK);
		expect(harness.outbox.commitSale).not.toHaveBeenCalled();
		expect(harness.makeNewInvoice).not.toHaveBeenCalled();
		expect(harness.doc).toEqual(before);
		expect(harness.ctrl.__outboxSubmitting).toBe(false);
	});

	it("blocks a payment mode missing from the till copy as non-cash", async () => {
		const harness = makeHarness();
		harness.doc.payments = [{ mode_of_payment: "EcoCash", amount: 30 }];

		await harness.ctrl.payment.events.submit_invoice();

		expect(blockedMessage(harness)).toContain(MSG.OFFLINE_CARD_BLOCK);
		expect(harness.outbox.commitSale).not.toHaveBeenCalled();
	});

	it("blocks serial/batch rows offline", async () => {
		const harness = makeHarness();
		harness.doc.items[0].serial_no = "SN-1";
		const before = JSON.parse(JSON.stringify(harness.doc));

		await harness.ctrl.payment.events.submit_invoice();

		expect(blockedMessage(harness)).toContain(MSG.SERIAL_BATCH_OFFLINE);
		expect(harness.outbox.commitSale).not.toHaveBeenCalled();
		expect(harness.doc).toEqual(before);
	});

	it("does not treat the POS use_serial_batch_fields default as a serial row", async () => {
		const harness = makeHarness();
		harness.doc.items[0].use_serial_batch_fields = 1;
		harness.doc.items[0].has_batch_no = 0;
		harness.doc.items[0].has_serial_no = 0;

		await harness.ctrl.payment.events.submit_invoice();

		expect(harness.outbox.commitSale).toHaveBeenCalledTimes(1);
		expect(harness.frappe.msg_dialog.hide).toHaveBeenCalled();
	});

	it("blocks a batch/serial item that carries the POS default flag", async () => {
		const harness = makeHarness();
		harness.doc.items[0].use_serial_batch_fields = 1;
		harness.doc.items[0].has_batch_no = 1;

		await harness.ctrl.payment.events.submit_invoice();

		expect(blockedMessage(harness)).toContain(MSG.SERIAL_BATCH_OFFLINE);
		expect(harness.outbox.commitSale).not.toHaveBeenCalled();
	});

	it("blocks a new customer that is not in the till copy", async () => {
		const harness = makeHarness();
		harness.doc.customer = "NEW-CUST-99";
		const before = JSON.parse(JSON.stringify(harness.doc));

		await harness.ctrl.payment.events.submit_invoice();

		expect(blockedMessage(harness)).toContain(MSG.NEW_CUSTOMER_OFFLINE);
		expect(harness.outbox.commitSale).not.toHaveBeenCalled();
		expect(harness.doc).toEqual(before);
	});

	it("blocks at the time limit, allows one in-progress cart, then blocks again", async () => {
		const blocked = makeHarness({
			clockSample: {
				state: "reached",
				sale_time: "2026-12-26T14:00:00.000Z",
				minutes_left: 0,
			},
		});
		await blocked.ctrl.payment.events.submit_invoice();
		expect(blockedMessage(blocked)).toContain(MSG.OFFLINE_TOO_LONG);
		expect(blocked.outbox.commitSale).not.toHaveBeenCalled();

		const graced = makeHarness({
			offlineGraceCart: true,
			clockSample: {
				state: "reached",
				sale_time: "2026-12-26T14:00:00.000Z",
				minutes_left: 0,
			},
		});
		await graced.ctrl.payment.events.submit_invoice();
		expect(graced.outbox.commitSale).toHaveBeenCalledTimes(1);
		expect(graced.runtime.offlineGraceCart).toBe(false);

		await graced.ctrl.payment.events.submit_invoice();
		expect(graced.outbox.commitSale).toHaveBeenCalledTimes(1);
		expect(blockedMessage(graced)).toContain(MSG.OFFLINE_TOO_LONG);
	});

	it("blocks at the session day boundary immediately without using grace", async () => {
		const harness = makeHarness({
			offlineGraceCart: true,
			clockSample: {
				state: "day_end",
				sale_time: "2026-12-26T23:59:59.000Z",
				minutes_left: 0,
			},
		});

		await harness.ctrl.payment.events.submit_invoice();

		expect(blockedMessage(harness)).toContain(MSG.OFFLINE_DAY_END);
		expect(harness.outbox.commitSale).not.toHaveBeenCalled();
		expect(harness.ctrl.__outboxSubmitting).toBe(false);
	});

	it("blocks a tampered clock without committing", async () => {
		const harness = makeHarness({
			clockSample: {
				state: "tampered",
				sale_time: "2026-12-26T09:00:00.000Z",
				minutes_left: 60,
			},
		});

		await harness.ctrl.payment.events.submit_invoice();

		expect(blockedMessage(harness)).toContain(MSG.OFFLINE_CLOCK_TAMPERED);
		expect(harness.outbox.commitSale).not.toHaveBeenCalled();
		expect(harness.ctrl.__outboxSubmitting).toBe(false);
	});

	it("keeps the Safe mode refusal when offline selling is not eligible", async () => {
		const harness = makeHarness({ offlineEligible: false });

		await harness.ctrl.payment.events.submit_invoice();

		expect(blockedMessage(harness)).toContain(MSG.REFUSED_OFFLINE);
		expect(harness.outbox.commitSale).not.toHaveBeenCalled();
		expect(harness.ctrl.__outboxSubmitting).toBe(false);
	});

	it("uses the local completion path on slow internet when offline selling is eligible", async () => {
		const harness = makeHarness({ healthState: "slow", offlineEligible: true });

		await harness.ctrl.payment.events.submit_invoice();

		expect(harness.outbox.commitSale).toHaveBeenCalledTimes(1);
		expect(harness.outbox.commitSale.mock.calls[0][0].mode).toBe("offline");
		expect(harness.printTillReceipt).toHaveBeenCalledTimes(1);
		expect(harness.makeNewInvoice).toHaveBeenCalledTimes(1);
		expect(harness.sender.flushNow).not.toHaveBeenCalled();
	});

	it("blocks an offline sale that exceeds known stock left after local sales", async () => {
		const tillCopy = makeCopy({
			items: [
				{
					item_code: "ITEM-1",
					item_name: "Tea",
					stock_uom: "Nos",
					uoms: [],
					is_stock_item: 1,
				},
			],
			stock: { "Stores - TC": { "ITEM-1": 5 } },
		});
		const harness = makeHarness({
			tillCopy,
			outboxEntries: [
				{
					uuid: "pending-1",
					status: "pending",
					payload: { items: [{ item_code: "ITEM-1", qty: 4 }] },
				},
			],
		});
		const before = JSON.parse(JSON.stringify(harness.doc));

		await harness.ctrl.payment.events.submit_invoice();

		expect(blockedMessage(harness)).toContain(
			"Not enough stock offline — Tea has only 1 left."
		);
		expect(harness.outbox.commitSale).not.toHaveBeenCalled();
		expect(harness.makeNewInvoice).not.toHaveBeenCalled();
		expect(harness.doc).toEqual(before);
		expect(harness.ctrl.__outboxSubmitting).toBe(false);
	});

	it("blocks when cart rows together exceed known stock left", async () => {
		const tillCopy = makeCopy({
			items: [
				{
					item_code: "ITEM-1",
					item_name: "Tea",
					stock_uom: "Nos",
					uoms: [],
					is_stock_item: 1,
				},
			],
			stock: { "Stores - TC": { "ITEM-1": 3 } },
		});
		const harness = makeHarness({ tillCopy });
		harness.doc.items.push({
			item_code: "ITEM-1",
			item_name: "Tea",
			qty: 2,
			rate: 10,
			uom: "Nos",
		});

		await harness.ctrl.payment.events.submit_invoice();

		expect(blockedMessage(harness)).toContain(
			"Not enough stock offline — Tea has only 3 left."
		);
		expect(harness.outbox.commitSale).not.toHaveBeenCalled();
	});

	it("allows a sale covered by snapshot minus local sales and uses UOM conversion", async () => {
		const tillCopy = makeCopy({
			items: [
				{
					item_code: "ITEM-1",
					item_name: "Tea",
					stock_uom: "Nos",
					uoms: [{ uom: "Box", conversion_factor: 10 }],
					is_stock_item: 1,
				},
			],
			stock: { "Stores - TC": { "ITEM-1": 25 } },
		});
		const harness = makeHarness({
			tillCopy,
			outboxEntries: [
				{
					uuid: "pending-1",
					status: "pending",
					payload: { items: [{ item_code: "ITEM-1", qty: 4 }] },
				},
			],
		});
		harness.doc.items = [
			{ item_code: "ITEM-1", item_name: "Tea", qty: 2, uom: "Box", rate: 100, amount: 200 },
		];

		await harness.ctrl.payment.events.submit_invoice();

		expect(harness.outbox.commitSale).toHaveBeenCalledTimes(1);
	});

	it("allows a sale when the till copy has no stock data for the item", async () => {
		const tillCopy = makeCopy({
			items: [
				{
					item_code: "ITEM-1",
					item_name: "Tea",
					stock_uom: "Nos",
					uoms: [],
					is_stock_item: 1,
				},
			],
			stock: {},
		});
		const harness = makeHarness({ tillCopy });

		await harness.ctrl.payment.events.submit_invoice();

		expect(harness.outbox.commitSale).toHaveBeenCalledTimes(1);
	});

	it("keeps the existing online path and sends the sale to the server", async () => {
		const harness = makeHarness({ healthState: "online", offlineEligible: true });

		await harness.ctrl.payment.events.submit_invoice();

		expect(harness.outbox.commitSale).toHaveBeenCalledTimes(1);
		const call = harness.outbox.commitSale.mock.calls[0][0];
		expect(call.mode).toBe("online");
		expect("receipt" in call).toBe(false);
		expect(harness.sender.flushNow).toHaveBeenCalledTimes(1);
		expect(harness.printTillReceipt).not.toHaveBeenCalled();
	});
});
