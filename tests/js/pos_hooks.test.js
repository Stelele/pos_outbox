import { describe, expect, it, vi } from "vitest";

import { installPosHooks } from "../../pos_outbox/public/js/pos_outbox/pos_hooks.js";

const INVOICE = "ACC-PINV-2026-TEST-1";
const TILL_RECEIPT = "T1-000001";

function makeHarness(options = {}) {
	const invoiceDoc = {
		doctype: "POS Invoice",
		name: INVOICE,
		docstatus: 1,
		items: [],
	};
	const printed = [];
	const getDocDb =
		options.failDocLoad === false
			? vi.fn().mockResolvedValue(invoiceDoc)
			: vi
					.fn()
					.mockRejectedValueOnce(new Error("network blip"))
					.mockResolvedValue(invoiceDoc);
	const frappe = {
		session: { user: "cashier@example.com" },
		datetime: { now_datetime: () => "2026-12-19 12:00:00" },
		ui: { form: { check_mandatory: () => true } },
		model: {
			sync: vi.fn((doc) => [doc]),
			get_doc: vi.fn(() => invoiceDoc),
		},
		db: {
			get_doc: getDocDb,
			get_value: vi.fn(),
		},
		msgprint: vi.fn((data) => {
			printed.push(data);
			return { hide: vi.fn() };
		}),
		show_alert: vi.fn(),
		msg_dialog: { hide: vi.fn() },
		call: vi.fn(),
	};

	const frm = {
		doc: {
			doctype: "POS Invoice",
			name: "new-pos-invoice-test",
			__islocal: 1,
			docstatus: 0,
			company: "Test Company",
			customer: "Walk-in Customer",
			is_pos: 1,
			items: [
				{
					item_code: "Coke 2L",
					qty: 1,
					rate: 10,
					uom: "Nos",
					conversion_factor: 1,
					warehouse: "Stores - TC",
					price_list_rate: 10,
					amount: 10,
				},
			],
			payments: [{ mode_of_payment: "Cash", amount: 10 }],
		},
		validate_form_action: vi.fn(),
		script_manager: { trigger: vi.fn(async () => {}) },
		cscript: { calculate_taxes_and_totals: vi.fn() },
		refresh_fields: vi.fn(),
	};

	const proto = {
		init_payments() {
			this.payment = { events: { submit_invoice: () => {} } };
		},
		save_and_checkout: vi.fn(),
		close_pos: vi.fn(),
		make_new_invoice: vi.fn(),
		on_cart_update: vi.fn(),
	};

	const commitSale = vi.fn(async () => ({
		uuid: "entry-uuid-1",
		seq: 1,
		till_receipt_no: TILL_RECEIPT,
		status: "pending",
	}));
	const listeners = new Set();
	const sender = {
		onResult(callback) {
			listeners.add(callback);
			return () => listeners.delete(callback);
		},
		flushNow: vi.fn(async ({ uuid }) => {
			for (const callback of [...listeners]) {
				callback({
					uuid,
					status: "accepted",
					invoice: INVOICE,
					doc: null,
					...(options.result || {}),
				});
			}
		}),
	};
	const deps = {
		frappe,
		outbox: { commitSale },
		sender,
		health: { state: "online", record: vi.fn() },
		cartGuard: {
			enqueue: (fn) => Promise.resolve().then(fn),
			mirror: vi.fn(async () => {}),
			restore: vi.fn(async () => false),
			isResetting: () => false,
			beginReset: vi.fn(),
			endReset: vi.fn(),
		},
		chip: { refresh: vi.fn() },
		state: options.state || {},
		resultCache: new Map(),
		ensureRegistered: vi.fn(async () => {}),
		ready: Promise.resolve(),
	};

	const result = installPosHooks(proto, deps);
	expect(result.installed).toBe(true);

	const ctrl = Object.create(proto);
	ctrl.frm = frm;
	ctrl.pos_profile = "Till 1";
	ctrl.pos_opening = "POS-OPE-TEST";
	ctrl.toggle_components = vi.fn();
	ctrl.toggle_submitted_invoice_summary = vi.fn();
	ctrl.cart = { load_invoice: vi.fn(), update_totals_section: vi.fn() };
	ctrl.init_payments();

	return { ctrl, frappe, printed, commitSale, getDocDb, invoiceDoc, frm };
}

describe("pos hooks till closing", () => {
	it("lets the cart in progress finish after closing is requested, then blocks the next sale", async () => {
		const state = { stopSelling: true, stopBlocked: false };
		const { ctrl, commitSale, frm, printed } = makeHarness({ state, failDocLoad: false });

		await ctrl.payment.events.submit_invoice();
		expect(commitSale).toHaveBeenCalledTimes(1);
		expect(state.stopBlocked).toBe(true);

		frm.doc = {
			doctype: "POS Invoice",
			name: "new-pos-invoice-test-2",
			__islocal: 1,
			docstatus: 0,
			items: [{ item_code: "Coke 2L", qty: 1, rate: 10, uom: "Nos" }],
			payments: [{ mode_of_payment: "Cash", amount: 10 }],
		};
		await ctrl.payment.events.submit_invoice();
		expect(commitSale).toHaveBeenCalledTimes(1);
		expect(printed[printed.length - 1].title).toBe("Till closing");
	});

	it("blocks checkout when the cart is empty or the till already stopped selling", async () => {
		const empty = makeHarness({ state: { stopSelling: true, stopBlocked: false } });
		empty.frm.doc.items = [];
		await empty.ctrl.payment.events.submit_invoice();
		expect(empty.commitSale).not.toHaveBeenCalled();
		expect(empty.printed[0].title).toBe("Till closing");

		const stopped = makeHarness({ state: { stopSelling: true, stopBlocked: true } });
		await stopped.ctrl.payment.events.submit_invoice();
		expect(stopped.commitSale).not.toHaveBeenCalled();
		expect(stopped.printed[0].title).toBe("Till closing");
	});
});

describe("pos_hooks recorded results", () => {
	it.each([
		["held", "Sale held"],
		["voided", "Sale voided"],
		["duplicate_payload", "Sale already recorded"],
	])("does not restore the cart on %s and starts a fresh invoice", async (status, title) => {
		const state = { stopSelling: true, stopBlocked: false };
		const { ctrl, printed, frm } = makeHarness({
			state,
			failDocLoad: false,
			result: { status, message: "Server detail", invoice: null, doc: null },
		});

		await ctrl.payment.events.submit_invoice();

		expect(state.stopBlocked).toBe(true);
		const last = printed[printed.length - 1];
		expect(last.title).toBe(title);
		expect(last.message).toContain("Server detail");
		expect(frm.refresh_fields).not.toHaveBeenCalled();
		expect(ctrl.cart.load_invoice).not.toHaveBeenCalled();
		expect(ctrl.toggle_components).toHaveBeenCalledWith(false);
		expect(ctrl.__outboxSubmitting).toBe(false);
	});
});

describe("pos_hooks payload fields", () => {
	it("keeps return, loyalty, coupon, sales_order and tax rows in the payload", async () => {
		const { ctrl, commitSale, frm } = makeHarness({ failDocLoad: false });
		Object.assign(frm.doc, {
			is_return: 1,
			return_against: "ACC-PINV-2026-TEST-0",
			coupon_code: "SAVE10",
			loyalty_points: 10,
			loyalty_amount: 5,
			redeem_loyalty_points: 1,
			loyalty_program: "Loyalty Program",
			loyalty_redemption_account: "Loyalty - TC",
			loyalty_redemption_cost_center: "Main - TC",
			taxes: [
				{
					doctype: "Sales Taxes and Charges",
					name: "tax-row-1",
					charge_type: "Actual",
					account_head: "Freight - TC",
					cost_center: "Main - TC",
					description: "Freight",
					rate: 0,
					tax_amount: 5,
				},
			],
		});
		frm.doc.items[0].sales_order = "SAL-ORD-2026-0001";
		frm.doc.items[0].so_detail = "SO-DET-0001";
		frm.doc.items[0].item_tax_template = "VAT 5";
		frm.doc.items[0].item_tax_rate = '{"VAT - TC":5}';

		await ctrl.payment.events.submit_invoice();

		const payload = commitSale.mock.calls[0][0].payload;
		expect(payload).toMatchObject({
			is_return: 1,
			return_against: "ACC-PINV-2026-TEST-0",
			coupon_code: "SAVE10",
			loyalty_points: 10,
			loyalty_amount: 5,
			redeem_loyalty_points: 1,
			loyalty_program: "Loyalty Program",
			loyalty_redemption_account: "Loyalty - TC",
			loyalty_redemption_cost_center: "Main - TC",
		});
		expect(payload.items[0]).toMatchObject({
			sales_order: "SAL-ORD-2026-0001",
			so_detail: "SO-DET-0001",
			item_tax_template: "VAT 5",
			item_tax_rate: '{"VAT - TC":5}',
		});
		expect(payload.taxes).toEqual([
			{
				charge_type: "Actual",
				account_head: "Freight - TC",
				cost_center: "Main - TC",
				description: "Freight",
				rate: 0,
				tax_amount: 5,
			},
		]);
	});
});

describe("pos_hooks print and summary", () => {
	it("auto-prints an accepted online sale when print_receipt_on_order_complete is set", async () => {
		const { ctrl } = makeHarness({ failDocLoad: false });
		ctrl.settings = { print_receipt_on_order_complete: true };
		ctrl.order_summary = { print_receipt: vi.fn() };

		await ctrl.payment.events.submit_invoice();

		expect(ctrl.order_summary.print_receipt).toHaveBeenCalledTimes(1);
	});

	it("does not auto-print when print_receipt_on_order_complete is off", async () => {
		const { ctrl } = makeHarness({ failDocLoad: false });
		ctrl.settings = { print_receipt_on_order_complete: false };
		ctrl.order_summary = { print_receipt: vi.fn() };

		await ctrl.payment.events.submit_invoice();

		expect(ctrl.order_summary.print_receipt).not.toHaveBeenCalled();
	});

	it("uses controller methods for a submitted draft and auto-prints", async () => {
		vi.useFakeTimers();
		try {
			const { ctrl, frappe, frm } = makeHarness({ failDocLoad: false });
			frm.doc.__islocal = 0;
			frm.doc.name = "ACC-PINV-DRAFT-1";
			ctrl.settings = { print_receipt_on_order_complete: true };
			ctrl.order_summary = { print_receipt: vi.fn() };
			ctrl.toggle_components = vi.fn();
			ctrl.toggle_submitted_invoice_summary = vi.fn();
			frappe.db.get_value = vi.fn((doctype, name, field, callback) => callback(1));

			ctrl.payment.events.submit_invoice();
			await vi.advanceTimersByTimeAsync(800);

			expect(ctrl.toggle_components).toHaveBeenCalledWith(false);
			expect(ctrl.toggle_submitted_invoice_summary).toHaveBeenCalledWith(true);
			expect(ctrl.order_summary.print_receipt).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("pos_hooks accepted-sale latch", () => {
	it("an accepted-but-unresolved sale cannot be resubmitted and retries doc resolution instead", async () => {
		const { ctrl, frappe, printed, commitSale, getDocDb, invoiceDoc } = makeHarness();

		await ctrl.payment.events.submit_invoice();
		expect(commitSale).toHaveBeenCalledTimes(1);
		expect(ctrl.__outboxSubmitting).toBe(false);
		expect(ctrl.__outboxAcceptedPending).toMatchObject({
			uuid: "entry-uuid-1",
			invoice: INVOICE,
			tillReceiptNo: TILL_RECEIPT,
		});
		expect(printed).toHaveLength(1);
		expect(printed[0].title).toBe("Sale recorded");
		expect(printed[0].message).toContain(INVOICE);
		expect(printed[0].message).toContain(TILL_RECEIPT);
		expect(printed[0].primary_action).toBeTruthy();

		// Second Complete Order: must not commit a new outbox entry; retries doc load.
		await ctrl.payment.events.submit_invoice();
		expect(commitSale).toHaveBeenCalledTimes(1);
		expect(getDocDb).toHaveBeenCalledTimes(2);
		expect(frappe.model.sync).toHaveBeenCalledWith(invoiceDoc);
		expect(ctrl.toggle_submitted_invoice_summary).toHaveBeenCalledWith(true);
		expect(ctrl.__outboxAcceptedPending).toBeUndefined();
		expect(ctrl.__outboxSubmitting).toBe(false);
	});
});
