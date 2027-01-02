import { describe, expect, it, vi } from "vitest";

import { MSG } from "../../pos_outbox/public/js/pos_outbox/messages.js";
import { createOfflineResponder } from "../../pos_outbox/public/js/pos_outbox/offline_responder.js";

const WAREHOUSE = "Stores - TC";

function makeCopy(overrides = {}) {
	const item1 = {
		item_code: "ITEM-1",
		item_name: "Tea",
		description: "Tea bags",
		item_group: "Beverages",
		stock_uom: "Nos",
		uoms: [{ uom: "Box", conversion_factor: 10 }],
		barcodes: [{ barcode: "111", barcode_type: "EAN", uom: "Nos" }],
		is_stock_item: 1,
		has_batch_no: 0,
		has_serial_no: 0,
		item_tax_template: "VAT 5",
		income_account: "Income - TC",
		expense_account: "Expense - TC",
		cost_center: "Main - TC",
		max_discount: 0,
		price_list_rate_by_uom: { Nos: 10, Box: 120 },
		price_list_rate: 10,
		currency: "USD",
	};
	const item2 = {
		item_code: "ITEM-2",
		item_name: "Serial Widget",
		description: "Widget with serial",
		item_group: "Snacks",
		stock_uom: "Nos",
		uoms: [],
		barcodes: [],
		is_stock_item: 1,
		has_batch_no: 0,
		has_serial_no: 1,
		item_tax_template: null,
		income_account: "Income - TC",
		expense_account: "Expense - TC",
		cost_center: "Main - TC",
		max_discount: 0,
		price_list_rate_by_uom: { Nos: 50 },
		price_list_rate: 50,
		currency: "USD",
	};
	const customer = {
		name: "CUST-1",
		customer_name: "Alice",
		customer_group: "Commercial",
		territory: "All Territories",
		default_currency: "USD",
		default_price_list: "Standard Selling",
		default_warehouse: WAREHOUSE,
	};
	return {
		schema: 1,
		captured_at: "2026-12-26T10:00:00.000Z",
		stamp: { app_build: "0.0.1", pos_asset_hash: "", outbox_asset_hash: "" },
		pos_profile: "Main POS",
		profile: {
			company: "_Test Company",
			currency: "USD",
			selling_price_list: "Standard Selling",
			price_list_currency: "USD",
			plc_conversion_rate: 1,
			warehouse: WAREHOUSE,
			write_off_account: "Write Off - TC",
			write_off_cost_center: "Main - TC",
			allow_rate_change: false,
			allow_discount_change: false,
			offline_device_slots: 1,
			offline_time_limit_hours: 4,
			taxes_and_charges: null,
			tax_category: null,
			apply_discount_on: "Grand Total",
			payment_modes: [{ mode_of_payment: "Cash", type: "Cash", account: "Cash - TC" }],
			item_groups: ["Beverages"],
			default_customer: "CUST-1",
		},
		template: {
			company: "_Test Company",
			currency: "USD",
			conversion_rate: 1,
			selling_price_list: "Standard Selling",
			price_list_currency: "USD",
			plc_conversion_rate: 1,
			taxes_and_charges: null,
			taxes: [
				{
					charge_type: "On Net Total",
					account_head: "VAT - TC",
					description: "VAT",
					rate: 5,
				},
			],
			apply_discount_on: "Grand Total",
			payments: [
				{
					default: 1,
					mode_of_payment: "Cash",
					amount: 0,
					account: "Cash - TC",
					type: "Cash",
					doctype: "Sales Invoice Payment",
				},
			],
			update_stock: 1,
			set_warehouse: WAREHOUSE,
			response: {
				print_format: "POS Invoice",
				utm_source: null,
				utm_campaign: null,
				utm_medium: null,
				allow_print_before_pay: true,
				set_default_payment: true,
			},
		},
		items: [item1, item2],
		item_tax_rates: { "VAT 5": { "VAT - TC": 5 } },
		taxes: [
			{ charge_type: "On Net Total", account_head: "VAT - TC", description: "VAT", rate: 5 },
		],
		customers: [customer],
		stock: { [WAREHOUSE]: { "ITEM-1": 10, "ITEM-2": 4 } },
		company: { name: "_Test Company", company_name: "_Test Company" },
		...overrides,
	};
}

function makeEntries(entries = []) {
	return vi.fn(async () => entries);
}

function makeResponder({
	copy = makeCopy(),
	entries = [],
	pending = [],
	getProfile = () => "Main POS",
} = {}) {
	// `pending` is kept as an alias for older tests that only pass pending sales.
	const rows = entries.length ? entries : pending;
	const outbox = {
		allEntries: makeEntries(rows),
		pending: makeEntries(rows.filter((entry) => entry?.status === "pending")),
	};
	const responder = createOfflineResponder({
		tillCopy: () => copy,
		outbox,
		getProfile,
	});
	return { responder, copy, outbox };
}

function getItemsCall(args = {}) {
	return {
		method: "erpnext.selling.page.point_of_sale.point_of_sale.get_items",
		docMethod: null,
		args: {
			start: 0,
			page_length: 40,
			price_list: "Standard Selling",
			item_group: "Beverages",
			pos_profile: "Main POS",
			search_term: "",
			...args,
		},
		opts: {},
	};
}

describe("offline_responder", () => {
	describe("handles", () => {
		it("accepts the allow-listed calls and rejects everything else", () => {
			const { responder } = makeResponder();
			const allowed = [
				{ method: "run_doc_method", docMethod: "set_missing_values" },
				{ method: "run_doc_method", docMethod: "process_item_selection" },
				{ method: "erpnext.stock.get_item_details.get_item_details" },
				{ method: "erpnext.stock.get_item_details.apply_price_list" },
				{
					method: "erpnext.accounts.doctype.pricing_rule.pricing_rule.apply_pricing_rule",
				},
				{
					method: "erpnext.accounts.doctype.pricing_rule.pricing_rule.remove_pricing_rule_for_item",
				},
				{ method: "erpnext.selling.page.point_of_sale.point_of_sale.get_items" },
				{ method: "erpnext.stock.utils.scan_barcode" },
				{ method: "frappe.client.validate_link_and_fetch" },
				{ method: "erpnext.accounts.party.get_party_details" },
				{ method: "erpnext.selling.page.point_of_sale.point_of_sale.get_party_details" },
				{
					method: "erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability",
				},
			];
			for (const call of allowed) {
				expect(responder.handles({ docMethod: null, args: {}, opts: {}, ...call })).toBe(
					true
				);
			}
			const rejected = [
				{ method: "pos_outbox.api.ingest.ingest" },
				{ method: "frappe.client.insert" },
				{ method: "run_doc_method", docMethod: "apply_discount" },
				{ method: "erpnext.stock.get_item_details.get_item_tax_template" },
			];
			for (const call of rejected) {
				expect(responder.handles({ docMethod: null, args: {}, opts: {}, ...call })).toBe(
					false
				);
			}
		});
	});

	describe("get_items", () => {
		it("filters by profile item groups and returns the price list", async () => {
			const { responder } = makeResponder();
			const result = await responder.respond(getItemsCall());

			expect(result.price_list).toBe("Standard Selling");
			expect(result.items.map((row) => row.item_code)).toEqual(["ITEM-1"]);
			expect(result.items[0]).toMatchObject({
				item_code: "ITEM-1",
				item_name: "Tea",
				description: "Tea bags",
				stock_uom: "Nos",
				uom: "Nos",
				is_stock_item: 1,
				price_list_rate: 10,
				currency: "USD",
			});
		});

		it("treats All Item Groups as no group filter", async () => {
			const copy = makeCopy({
				profile: { ...makeCopy().profile, item_groups: [] },
			});
			const { responder } = makeResponder({ copy });
			const result = await responder.respond(
				getItemsCall({ item_group: "All Item Groups", search_term: "tea" })
			);
			expect(result.items.map((row) => row.item_code)).toEqual(["ITEM-1"]);
			const all = await responder.respond(
				getItemsCall({ item_group: "All Item Groups", search_term: "" })
			);
			expect(all.items.map((row) => row.item_code)).toEqual(["ITEM-1", "ITEM-2"]);
		});

		it("filters by search term across code, name and barcode, and paginates", async () => {
			const two = makeCopy({
				items: [
					...makeCopy().items,
					{
						...makeCopy().items[0],
						item_code: "ITEM-3",
						item_name: "Coffee",
						barcodes: [],
					},
				],
				profile: { ...makeCopy().profile, item_groups: ["Beverages"] },
			});
			two.items[2].item_group = "Beverages";
			const copy = makeCopy({
				items: [
					{ ...two.items[0], item_group: "Beverages" },
					{ ...two.items[2], item_group: "Beverages" },
				],
				profile: { ...two.profile, item_groups: ["Beverages"] },
			});
			const { responder } = makeResponder({ copy });

			const byName = await responder.respond(getItemsCall({ search_term: "cof" }));
			expect(byName.items.map((row) => row.item_code)).toEqual(["ITEM-3"]);

			const byBarcode = await responder.respond(getItemsCall({ search_term: "111" }));
			expect(byBarcode.items.map((row) => row.item_code)).toEqual(["ITEM-1"]);

			const page = await responder.respond(
				getItemsCall({ start: 1, page_length: 1, search_term: "" })
			);
			expect(page.items.map((row) => row.item_code)).toEqual(["ITEM-3"]);
		});
	});

	describe("barcode lookup", () => {
		it("finds an item by barcode and returns empty for an unknown barcode", async () => {
			const { responder } = makeResponder();
			const call = (search_value) => ({
				method: "erpnext.stock.utils.scan_barcode",
				docMethod: null,
				args: { search_value },
				opts: {},
			});

			const found = await responder.respond(call("111"));
			expect(found).toMatchObject({
				barcode: "111",
				item_code: "ITEM-1",
				uom: "Nos",
			});

			const missing = await responder.respond(call("999"));
			expect(missing).toEqual({});
		});
	});

	describe("process_item_selection", () => {
		it("fills item details from the copy without pricing rules", async () => {
			const { responder } = makeResponder();
			const doc = {
				doctype: "POS Invoice",
				items: [
					{
						doctype: "POS Invoice Item",
						name: "row-1",
						idx: 1,
						item_code: "ITEM-1",
						qty: 2,
					},
				],
			};
			const result = await responder.respond({
				method: "run_doc_method",
				docMethod: "process_item_selection",
				args: { item_idx: 1, reset_item_details: true, parentfield: "items" },
				opts: { doc },
			});

			expect(result.docs[0]).toBe(doc);
			expect(result.message).toMatchObject({
				item_name: "Tea",
				description: "Tea bags",
				stock_uom: "Nos",
				uom: "Nos",
				conversion_factor: 1,
				price_list_rate: 10,
				max_discount: 0,
				rate: 10,
				warehouse: WAREHOUSE,
				income_account: "Income - TC",
				expense_account: "Expense - TC",
				cost_center: "Main - TC",
				item_tax_template: "VAT 5",
				item_tax_rate: '{"VAT - TC":5}',
				item_group: "Beverages",
				stock_qty: 2,
				has_batch_no: 0,
				has_serial_no: 0,
				pricing_rules: "",
			});
			expect(doc.items[0].price_list_rate).toBe(10);
			expect(doc.items[0].rate).toBe(10);
		});

		it("uses the requested UOM conversion for the price and stock qty", async () => {
			const { responder } = makeResponder();
			const doc = {
				doctype: "POS Invoice",
				items: [
					{
						doctype: "POS Invoice Item",
						name: "row-1",
						idx: 1,
						item_code: "ITEM-1",
						qty: 2,
						uom: "Box",
					},
				],
			};
			const result = await responder.respond({
				method: "run_doc_method",
				docMethod: "process_item_selection",
				args: { item_idx: 1 },
				opts: { doc },
			});

			expect(result.message).toMatchObject({
				uom: "Box",
				conversion_factor: 10,
				price_list_rate: 120,
				rate: 120,
				stock_qty: 20,
			});
		});

		it("refuses serial and batch items with the exact message", async () => {
			const { responder } = makeResponder();
			const doc = {
				doctype: "POS Invoice",
				items: [
					{
						doctype: "POS Invoice Item",
						name: "row-1",
						idx: 1,
						item_code: "ITEM-2",
						qty: 1,
					},
				],
			};
			await expect(
				responder.respond({
					method: "run_doc_method",
					docMethod: "process_item_selection",
					args: { item_idx: 1 },
					opts: { doc },
				})
			).rejects.toMatchObject({
				exc_type: "ValidationError",
				message: MSG.SERIAL_BATCH_OFFLINE,
			});
		});
	});

	describe("set_missing_values", () => {
		it("copies template fields and taxes onto the doc and resolves the template response", async () => {
			const { responder, copy } = makeResponder();
			const doc = { doctype: "POS Invoice", items: [], taxes: [] };

			const result = await responder.respond({
				method: "run_doc_method",
				docMethod: "set_missing_values",
				args: {},
				opts: { doc },
			});

			expect(doc.company).toBe("_Test Company");
			expect(doc.currency).toBe("USD");
			expect(doc.selling_price_list).toBe("Standard Selling");
			expect(doc.update_stock).toBe(1);
			expect(doc.set_warehouse).toBe(WAREHOUSE);
			expect(doc.taxes[0]).toMatchObject(copy.template.taxes[0]);
			expect(doc.taxes[0].name).toMatch(/^new-taxes-/);
			expect(doc.payments).toHaveLength(1);
			expect(doc.payments[0]).toMatchObject({
				doctype: "Sales Invoice Payment",
				parent: doc.name,
				parentfield: "payments",
				parenttype: "POS Invoice",
				idx: 1,
				mode_of_payment: "Cash",
				amount: 0,
			});
			expect(doc.payments[0].name).toMatch(/^new-sales-invoice-payment-/);
			expect(doc.response).toBeUndefined();
			expect(result.message).toEqual(copy.template.response);
			expect(result.docs).toHaveLength(1);
			expect(result.docs[0]).toBe(doc);
		});
	});

	describe("get_item_details", () => {
		it("computes item details from args without pricing rules", async () => {
			const { responder } = makeResponder();
			const result = await responder.respond({
				method: "erpnext.stock.get_item_details.get_item_details",
				docMethod: null,
				args: {
					ctx: { item_code: "ITEM-1", uom: "Nos", qty: 3, warehouse: WAREHOUSE },
					doc: { doctype: "POS Invoice" },
				},
				opts: {},
			});

			expect(result).toMatchObject({
				item_code: "ITEM-1",
				item_name: "Tea",
				description: "Tea bags",
				stock_uom: "Nos",
				uom: "Nos",
				conversion_factor: 1,
				price_list_rate: 10,
				rate: 10,
				qty: 3,
				stock_qty: 3,
				warehouse: WAREHOUSE,
				income_account: "Income - TC",
				expense_account: "Expense - TC",
				cost_center: "Main - TC",
				item_tax_template: "VAT 5",
				item_tax_rate: '{"VAT - TC":5}',
				has_batch_no: 0,
				has_serial_no: 0,
				pricing_rules: "",
			});
		});
	});

	describe("apply_price_list", () => {
		it("mirrors the server shape with parent and children", async () => {
			const { responder } = makeResponder();
			const inputRow = {
				doctype: "POS Invoice Item",
				name: "row-1",
				item_code: "ITEM-1",
				uom: "Box",
				qty: 2,
			};
			const result = await responder.respond({
				method: "erpnext.stock.get_item_details.apply_price_list",
				docMethod: null,
				args: {
					ctx: {
						items: [inputRow],
						price_list: "Standard Selling",
						price_list_currency: "USD",
						plc_conversion_rate: 1,
					},
					doc: {},
				},
				opts: {},
			});

			expect(result.parent).toMatchObject({
				price_list_currency: "USD",
				plc_conversion_rate: 1,
			});
			expect(result.children).toHaveLength(1);
			expect(result.children[0]).toMatchObject({
				doctype: "POS Invoice Item",
				name: "row-1",
				item_code: "ITEM-1",
				uom: "Box",
				conversion_factor: 10,
				price_list_rate: 120,
				rate: 120,
				discount_percentage: 0,
				discount_amount: 0,
			});
			expect(result.items).toBeUndefined();
		});
	});

	describe("pricing rule no-ops", () => {
		it("apply_pricing_rule returns items unchanged", async () => {
			const { responder } = makeResponder();
			const items = [{ doctype: "POS Invoice Item", name: "row-1", item_code: "ITEM-1" }];
			const result = await responder.respond({
				method: "erpnext.accounts.doctype.pricing_rule.pricing_rule.apply_pricing_rule",
				docMethod: null,
				args: { args: { items }, doc: {} },
				opts: {},
			});
			expect(result).toEqual(items);
		});

		it("remove_pricing_rule_for_item returns the item row unchanged", async () => {
			const { responder } = makeResponder();
			const itemDetails = { name: "row-1", item_code: "ITEM-1", price_list_rate: 10 };
			const result = await responder.respond({
				method: "erpnext.accounts.doctype.pricing_rule.pricing_rule.remove_pricing_rule_for_item",
				docMethod: null,
				args: {
					pricing_rules: "",
					item_details: itemDetails,
					item_code: "ITEM-1",
					rate: 10,
				},
				opts: {},
			});
			expect(result).toEqual(itemDetails);
		});
	});

	describe("validate_link_and_fetch", () => {
		it("accepts link values from the till copy so a new invoice can reset offline", async () => {
			const { responder } = makeResponder();
			const result = await responder.respond({
				method: "frappe.client.validate_link_and_fetch",
				docMethod: null,
				args: {
					txt: "Retail USD",
					docname: "Retail USD",
					doctype: "Price List",
					fields_to_fetch: [],
				},
				opts: {},
			});
			expect(result).toEqual({ name: "Retail USD" });
		});
	});

	describe("get_party_details", () => {
		it("returns an existing customer's details", async () => {
			const { responder } = makeResponder();
			for (const method of [
				"erpnext.accounts.party.get_party_details",
				"erpnext.selling.page.point_of_sale.point_of_sale.get_party_details",
			]) {
				const result = await responder.respond({
					method,
					docMethod: null,
					args: { party: "CUST-1", party_type: "Customer" },
					opts: {},
				});
				expect(result).toMatchObject({
					customer: "CUST-1",
					customer_name: "Alice",
					customer_group: "Commercial",
					territory: "All Territories",
					default_currency: "USD",
					default_price_list: "Standard Selling",
					default_warehouse: WAREHOUSE,
				});
			}
		});

		it("refuses an unknown customer with the exact message", async () => {
			const { responder } = makeResponder();
			await expect(
				responder.respond({
					method: "erpnext.accounts.party.get_party_details",
					docMethod: null,
					args: { party: "NEW-CUSTOMER", party_type: "Customer" },
					opts: {},
				})
			).rejects.toMatchObject({
				exc_type: "ValidationError",
				message: MSG.NEW_CUSTOMER_OFFLINE,
			});
		});
	});

	describe("get_stock_availability", () => {
		const call = (item_code, warehouse = WAREHOUSE) => ({
			method: "erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability",
			docMethod: null,
			args: { item_code, warehouse },
			opts: {},
		});

		it("equals the snapshot when there are no pending sales", async () => {
			const { responder } = makeResponder();
			const result = await responder.respond(call("ITEM-1"));
			expect(result).toEqual([10, true, false]);
		});

		it("subtracts pending outbox sale quantities and reads all outbox entries", async () => {
			const pending = [
				{
					uuid: "entry-1",
					status: "pending",
					payload: {
						items: [
							{ item_code: "ITEM-1", qty: 2 },
							{ item_code: "ITEM-1", qty: 1 },
							{ item_code: "ITEM-2", qty: 4 },
						],
					},
				},
			];
			const { responder, outbox } = makeResponder({ pending });

			expect(await responder.respond(call("ITEM-1"))).toEqual([7, true, false]);
			expect(await responder.respond(call("ITEM-2"))).toEqual([0, true, false]);
			expect(outbox.allEntries).toHaveBeenCalled();
		});

		it("falls back to pending entries when the store has no allEntries reader", async () => {
			const pending = [
				{
					uuid: "entry-1",
					status: "pending",
					payload: { items: [{ item_code: "ITEM-1", qty: 2 }] },
				},
			];
			const outbox = { pending: vi.fn(async () => pending) };
			const responder = createOfflineResponder({ tillCopy: () => makeCopy(), outbox });

			expect(await responder.respond(call("ITEM-1"))).toEqual([8, true, false]);
			expect(outbox.pending).toHaveBeenCalledWith(Number.MAX_SAFE_INTEGER);
		});

		it("reserves pending, held and accepted sales not yet in the snapshot", async () => {
			const entries = [
				{
					uuid: "pending-1",
					status: "pending",
					payload: { items: [{ item_code: "ITEM-1", qty: 1 }] },
				},
				{
					uuid: "held-1",
					status: "held",
					payload: { items: [{ item_code: "ITEM-1", qty: 2 }] },
				},
				{
					uuid: "accepted-new",
					status: "accepted",
					resolved_at: "2026-12-26T10:05:00.000Z",
					payload: { items: [{ item_code: "ITEM-1", qty: 1 }] },
				},
			];
			const { responder } = makeResponder({ entries });
			expect(await responder.respond(call("ITEM-1"))).toEqual([6, true, false]);
		});

		it("does not add pending or held returns back to available stock", async () => {
			const entries = [
				{
					uuid: "pending-return",
					status: "pending",
					payload: { items: [{ item_code: "ITEM-1", qty: -3 }] },
				},
				{
					uuid: "held-return",
					status: "held",
					payload: { items: [{ item_code: "ITEM-1", qty: -2 }] },
				},
			];
			const { responder } = makeResponder({ entries });
			expect(await responder.respond(call("ITEM-1"))).toEqual([10, true, false]);
		});

		it("adds an accepted return resolved after the snapshot", async () => {
			const entries = [
				{
					uuid: "accepted-return",
					status: "accepted",
					resolved_at: "2026-12-26T10:05:00.000Z",
					payload: { items: [{ item_code: "ITEM-1", qty: -4 }] },
				},
			];
			const { responder } = makeResponder({ entries });
			expect(await responder.respond(call("ITEM-1"))).toEqual([14, true, false]);
		});

		it("does not reserve rejected, voided, duplicate, void or pre-snapshot accepted entries", async () => {
			const entries = [
				{
					uuid: "rejected-1",
					status: "rejected",
					payload: { items: [{ item_code: "ITEM-1", qty: 5 }] },
				},
				{
					uuid: "voided-1",
					status: "voided",
					payload: { items: [{ item_code: "ITEM-1", qty: 5 }] },
				},
				{
					uuid: "duplicate-1",
					status: "duplicate_payload",
					payload: { items: [{ item_code: "ITEM-1", qty: 5 }] },
				},
				{
					uuid: "void-1",
					kind: "void",
					status: "pending",
					payload: { voids: "accepted-old" },
				},
				{
					uuid: "accepted-old",
					status: "accepted",
					resolved_at: "2026-12-26T09:59:00.000Z",
					payload: { items: [{ item_code: "ITEM-1", qty: 5 }] },
				},
			];
			const { responder } = makeResponder({ entries });
			expect(await responder.respond(call("ITEM-1"))).toEqual([10, true, false]);
		});

		it("never rejects negative stock", async () => {
			const pending = [
				{
					uuid: "entry-1",
					status: "pending",
					payload: { items: [{ item_code: "ITEM-1", qty: 25 }] },
				},
			];
			const { responder } = makeResponder({ pending });
			expect(await responder.respond(call("ITEM-1"))).toEqual([-15, true, false]);
		});

		it("shows reserved stock in the item list used by get_items", async () => {
			const entries = [
				{
					uuid: "pending-1",
					status: "pending",
					payload: { items: [{ item_code: "ITEM-1", qty: 4 }] },
				},
			];
			const { responder } = makeResponder({ entries });
			const result = await responder.respond(getItemsCall());
			expect(result.items[0].actual_qty).toBe(6);
		});
	});
});
