/**
 * Pure offline responder for allow-listed POS calls.
 *
 * Answers catalogue, item, party and stock calls from the till copy while the
 * till is offline (or as a provisional fallback after a failed item read).
 * Never writes anything and never applies pricing rules.
 */

import { MSG } from "./messages.js";

const ALLOWED_METHODS = new Set([
	"erpnext.stock.get_item_details.get_item_details",
	"erpnext.stock.get_item_details.apply_price_list",
	"erpnext.accounts.doctype.pricing_rule.pricing_rule.apply_pricing_rule",
	"erpnext.accounts.doctype.pricing_rule.pricing_rule.remove_pricing_rule_for_item",
	"erpnext.selling.page.point_of_sale.point_of_sale.get_items",
	"erpnext.stock.utils.scan_barcode",
	"erpnext.stock.utils.search_by_term",
	"erpnext.selling.page.point_of_sale.point_of_sale.search_by_term",
	"erpnext.selling.page.point_of_sale.point_of_sale.search_for_serial_or_batch_or_barcode_number",
	"erpnext.accounts.party.get_party_details",
	"erpnext.selling.page.point_of_sale.point_of_sale.get_party_details",
	"erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability",
	"frappe.client.validate_link_and_fetch",
]);

const DOC_METHODS = new Set(["set_missing_values", "process_item_selection"]);

const BARCODE_METHODS = new Set([
	"erpnext.stock.utils.scan_barcode",
	"erpnext.stock.utils.search_by_term",
	"erpnext.selling.page.point_of_sale.point_of_sale.search_by_term",
	"erpnext.selling.page.point_of_sale.point_of_sale.search_for_serial_or_batch_or_barcode_number",
]);

const PARTY_METHODS = new Set([
	"erpnext.accounts.party.get_party_details",
	"erpnext.selling.page.point_of_sale.point_of_sale.get_party_details",
]);

let localRowSequence = 0;

function prepareTableRows(doc, fieldname, rows) {
	const frappe = globalThis.frappe;
	let childDoctype = null;
	try {
		childDoctype = frappe?.meta?.get_docfield?.(doc.doctype, fieldname)?.options || null;
	} catch {
		childDoctype = null;
	}
	return rows.map((raw, index) => {
		const row = clone(raw);
		if (!row.doctype && childDoctype) row.doctype = childDoctype;
		row.parent = doc.name;
		row.parentfield = fieldname;
		row.parenttype = doc.doctype;
		row.idx = index + 1;
		if (!row.name) {
			localRowSequence += 1;
			const slug = String(row.doctype || fieldname)
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-");
			row.name = `new-${slug}-${Date.now().toString(36)}${localRowSequence}`;
		}
		try {
			frappe?.model?.add_to_locals?.(row);
		} catch {
			// Local registration is best effort; names still keep row edits working.
		}
		return row;
	});
}

function clone(value) {
	if (value === undefined) return undefined;
	return JSON.parse(JSON.stringify(value));
}

function validationError(message) {
	const err = new Error(message);
	err.exc_type = "ValidationError";
	return err;
}

function parseMaybeJson(value) {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

function findItem(copy, itemCode) {
	return (copy.items || []).find((item) => item.item_code === itemCode) || null;
}

function findItemByBarcode(copy, value) {
	if (!value) return null;
	const needle = String(value);
	for (const item of copy.items || []) {
		for (const barcode of item.barcodes || []) {
			if (String(barcode.barcode) === needle) {
				return { item, barcode };
			}
		}
	}
	return null;
}

function rateForUom(item, uom) {
	const rates = item.price_list_rate_by_uom || {};
	const stockRate =
		item.price_list_rate !== null && item.price_list_rate !== undefined
			? item.price_list_rate
			: rates[item.stock_uom] ?? null;
	if (!uom || uom === item.stock_uom) return stockRate;
	if (rates[uom] !== null && rates[uom] !== undefined) return rates[uom];
	return null;
}

function conversionFactor(item, uom) {
	if (!uom || uom === item.stock_uom) return 1;
	const row = (item.uoms || []).find((entry) => entry.uom === uom);
	const factor = Number(row?.conversion_factor);
	return Number.isFinite(factor) && factor > 0 ? factor : 1;
}

function itemTaxRateFor(copy, item) {
	const template = item.item_tax_template;
	if (!template) return "{}";
	const rates = copy.item_tax_rates?.[template];
	if (!rates || typeof rates !== "object") return "{}";
	return JSON.stringify(rates);
}

function detailFor(copy, item, options = {}) {
	const uom = options.uom || item.stock_uom;
	const factor = conversionFactor(item, uom);
	const qty = Number(options.qty) > 0 ? Number(options.qty) : 1;
	const rate = rateForUom(item, uom) ?? 0;
	const warehouse = options.warehouse || options.set_warehouse || copy.profile?.warehouse || "";
	const currency = item.currency || copy.profile?.currency || null;
	return {
		item_code: item.item_code,
		item_name: item.item_name || item.item_code,
		description: item.description || item.item_name || item.item_code,
		item_group: item.item_group,
		stock_uom: item.stock_uom,
		uom,
		conversion_factor: factor,
		price_list_rate: rate,
		base_price_list_rate: rate,
		max_discount: item.max_discount ?? 0,
		rate,
		base_rate: rate,
		qty,
		stock_qty: qty * factor,
		discount_percentage: 0,
		discount_amount: 0,
		warehouse,
		income_account: item.income_account ?? null,
		expense_account: item.expense_account ?? null,
		cost_center: item.cost_center ?? null,
		item_tax_template: item.item_tax_template ?? null,
		item_tax_rate: itemTaxRateFor(copy, item),
		has_batch_no: item.has_batch_no ?? 0,
		has_serial_no: item.has_serial_no ?? 0,
		is_stock_item: item.is_stock_item ?? 0,
		batch_no: "",
		serial_no: "",
		pricing_rules: "",
		currency,
	};
}

function itemListRow(copy, item, reservedQty = 0) {
	const warehouse = copy.profile?.warehouse;
	const stock = copy.stock?.[warehouse]?.[item.item_code];
	return {
		item_code: item.item_code,
		item_name: item.item_name,
		description: item.description,
		item_group: item.item_group,
		stock_uom: item.stock_uom,
		item_image: item.image ?? null,
		is_stock_item: item.is_stock_item,
		actual_qty: (Number(stock) || 0) - (Number(reservedQty) || 0),
		price_list_rate: rateForUom(item, item.stock_uom),
		currency: item.currency || copy.profile?.currency || null,
		uom: item.stock_uom,
		batch_no: null,
	};
}

function findRow(doc, args) {
	const items = Array.isArray(doc?.items) ? doc.items : [];
	if (!items.length) return null;
	const idx = args?.item_idx;
	if (idx !== undefined && idx !== null) {
		const byIdx = items.find((row) => Number(row.idx) === Number(idx));
		if (byIdx) return byIdx;
		const byName = items.find((row) => row.name === idx);
		if (byName) return byName;
		const position = Number(idx) - 1;
		if (Number.isInteger(position) && position >= 0 && position < items.length) {
			return items[position];
		}
	}
	if (args?.name) {
		const byName = items.find((row) => row.name === args.name);
		if (byName) return byName;
	}
	return items[items.length - 1];
}

// Statuses whose sale still consumes local stock on top of the till-copy snapshot.
const RESERVED_STATUSES = new Set(["pending", "held", "accepted"]);

/**
 * Return the outbox entries that still reserve local stock.
 *
 * `pending` and `held` sales are not in the server stock snapshot yet. An `accepted` sale is
 * only reserved while the till-copy snapshot predates its resolution (the snapshot was
 * captured before the invoice decremented stock); an older snapshot would otherwise double
 * count. Void, rejected, voided and duplicate entries never reserve stock.
 */
export function reserveStockEntries(entries, copy) {
	const capturedMs = Date.parse(copy?.captured_at || "");
	return (entries || []).filter((entry) => {
		if (!entry || entry.kind === "void") return false;
		if (!RESERVED_STATUSES.has(entry.status)) return false;
		if (entry.status !== "accepted") return true;
		const resolvedMs = Date.parse(entry.resolved_at || "");
		if (!Number.isFinite(capturedMs) || !Number.isFinite(resolvedMs)) return true;
		return resolvedMs > capturedMs;
	});
}

export function reservedStockQty(entries, itemCode, warehouse) {
	let total = 0;
	for (const entry of entries || []) {
		if (!entry || entry.kind === "void") continue;
		// A pending or held return has not restocked anything on the server yet, so its
		// negative quantity must not add local stock that can be sold.
		const unconfirmed = entry.status === "pending" || entry.status === "held";
		for (const row of entry?.payload?.items || []) {
			if (row.item_code !== itemCode) continue;
			if (row.warehouse && warehouse && row.warehouse !== warehouse) continue;
			let qty;
			if (row.stock_qty !== undefined && row.stock_qty !== null && row.stock_qty !== "") {
				qty = Number(row.stock_qty) || 0;
			} else {
				const factor = Number(row.conversion_factor) || 1;
				qty = (Number(row.qty) || 0) * factor;
			}
			if (unconfirmed && qty < 0) continue;
			total += qty;
		}
	}
	return total;
}

async function readOutboxEntries(outbox) {
	if (!outbox) return [];
	try {
		if (typeof outbox.allEntries === "function") {
			return (await outbox.allEntries()) || [];
		}
		if (typeof outbox.pending === "function") {
			return (await outbox.pending(Number.MAX_SAFE_INTEGER)) || [];
		}
	} catch {
		// A store read failure must not break the offline catalogue.
	}
	return [];
}

export function createOfflineResponder({ tillCopy, outbox, getProfile } = {}) {
	function resolveCopy() {
		try {
			const copy = typeof tillCopy === "function" ? tillCopy() : tillCopy;
			return copy && typeof copy === "object" ? copy : null;
		} catch {
			return null;
		}
	}

	function hasCopy() {
		return Boolean(resolveCopy());
	}

	function copyOrThrow() {
		const copy = resolveCopy();
		if (!copy) {
			throw validationError("The till copy is not available offline. Reconnect to load it.");
		}
		return copy;
	}

	function profileName(copy) {
		let profile = null;
		try {
			profile = typeof getProfile === "function" ? getProfile() : null;
		} catch {
			profile = null;
		}
		if (typeof profile === "string" && profile) return profile;
		if (profile && typeof profile === "object") {
			return profile.name || profile.pos_profile || copy.pos_profile;
		}
		return copy.pos_profile;
	}

	function handles(call) {
		const method = call?.method;
		if (!method) return false;
		if (method === "run_doc_method") {
			return DOC_METHODS.has(call?.docMethod);
		}
		return ALLOWED_METHODS.has(method);
	}

	async function getItems(call) {
		const copy = copyOrThrow();
		const args = call?.args || {};
		const allowedGroups = new Set(copy.profile?.item_groups || []);
		const itemGroups = new Set((copy.items || []).map((item) => item.item_group));
		const groupFilter =
			args.item_group &&
			args.item_group !== "All Item Groups" &&
			itemGroups.has(args.item_group)
				? args.item_group
				: null;
		const term = String(args.search_term || "")
			.trim()
			.toLowerCase();

		let items = (copy.items || []).filter((item) => {
			if (allowedGroups.size && !allowedGroups.has(item.item_group)) return false;
			if (groupFilter && item.item_group !== groupFilter) return false;
			if (!term) return true;
			if (
				String(item.item_code || "")
					.toLowerCase()
					.includes(term)
			)
				return true;
			if (
				String(item.item_name || "")
					.toLowerCase()
					.includes(term)
			)
				return true;
			return (item.barcodes || []).some((barcode) =>
				String(barcode.barcode || "")
					.toLowerCase()
					.includes(term)
			);
		});

		const start = Math.max(0, Math.trunc(Number(args.start) || 0));
		const pageLengthRaw = Math.trunc(Number(args.page_length) || 0);
		const pageLength = pageLengthRaw > 0 ? pageLengthRaw : 40;
		items = items.slice(start, start + pageLength);
		const warehouse = copy.profile?.warehouse;
		const reserved = reserveStockEntries(await readOutboxEntries(outbox), copy);
		return {
			items: items.map((item) =>
				itemListRow(copy, item, reservedStockQty(reserved, item.item_code, warehouse))
			),
			price_list: args.price_list || copy.profile?.selling_price_list || null,
		};
	}

	function barcodeLookup(call) {
		const copy = copyOrThrow();
		const searchValue = call?.args?.search_value ?? call?.args?.search_term ?? "";
		const match = findItemByBarcode(copy, searchValue);
		if (!match) return {};
		const { item, barcode } = match;
		return {
			barcode: barcode.barcode,
			item_code: item.item_code,
			uom: barcode.uom || item.stock_uom,
			has_batch_no: item.has_batch_no ?? 0,
			has_serial_no: item.has_serial_no ?? 0,
		};
	}

	function processItemSelection(call) {
		const copy = copyOrThrow();
		const doc = call?.opts?.doc;
		const args = call?.args || {};
		const row = findRow(doc, args);
		if (!row) throw validationError("No item row is available to select.");
		const item = findItem(copy, row.item_code || args.item_code);
		if (!item) {
			throw validationError(`Item ${row.item_code || ""} is not available offline.`);
		}
		if (item.has_serial_no || item.has_batch_no) {
			throw validationError(MSG.SERIAL_BATCH_OFFLINE);
		}
		const requestedUom = row.uom || args.uom;
		const knownUom =
			requestedUom &&
			(requestedUom === item.stock_uom ||
				(item.uoms || []).some((entry) => entry.uom === requestedUom));
		const detail = detailFor(copy, item, {
			uom: knownUom ? requestedUom : item.stock_uom,
			qty: row.qty,
			warehouse: row.warehouse || args.warehouse || doc?.set_warehouse,
		});
		const fields = [
			"item_code",
			"item_name",
			"description",
			"item_group",
			"stock_uom",
			"uom",
			"conversion_factor",
			"price_list_rate",
			"base_price_list_rate",
			"max_discount",
			"rate",
			"base_rate",
			"warehouse",
			"income_account",
			"expense_account",
			"cost_center",
			"item_tax_template",
			"item_tax_rate",
			"stock_qty",
			"has_batch_no",
			"has_serial_no",
			"is_stock_item",
			"batch_no",
			"serial_no",
			"discount_percentage",
			"discount_amount",
			"pricing_rules",
			"currency",
		];
		for (const field of fields) row[field] = detail[field];
		return { docs: [doc], message: row };
	}

	function setMissingValues(call) {
		const copy = copyOrThrow();
		const doc = call?.opts?.doc;
		if (!doc || typeof doc !== "object") {
			throw validationError("No document is available to complete offline.");
		}
		const template = copy.template || {};
		for (const [key, value] of Object.entries(template)) {
			if (key === "response") continue;
			if (
				(key === "payments" || key === "taxes") &&
				Array.isArray(value) &&
				value.every((row) => row && typeof row === "object")
			) {
				doc[key] = prepareTableRows(doc, key, value);
			} else {
				doc[key] = clone(value);
			}
		}
		return {
			docs: [doc],
			message: clone(template.response || {}),
		};
	}

	function getItemDetailsCall(call) {
		const copy = copyOrThrow();
		const args = call?.args || {};
		const ctx = parseMaybeJson(args.ctx) || args;
		let item = ctx.item_code ? findItem(copy, ctx.item_code) : null;
		if (!item && ctx.barcode) {
			item = findItemByBarcode(copy, ctx.barcode)?.item || null;
		}
		if (!item) {
			throw validationError(
				`Item ${ctx.item_code || ctx.barcode || ""} is not available offline.`
			);
		}
		const requestedUom = ctx.uom;
		const knownUom =
			requestedUom &&
			(requestedUom === item.stock_uom ||
				(item.uoms || []).some((entry) => entry.uom === requestedUom));
		return detailFor(copy, item, {
			uom: knownUom ? requestedUom : item.stock_uom,
			qty: ctx.qty,
			warehouse: ctx.warehouse || ctx.set_warehouse,
		});
	}

	function applyPriceList(call) {
		const copy = copyOrThrow();
		const args = call?.args || {};
		const ctx = parseMaybeJson(args.ctx) || {};
		const rows = Array.isArray(ctx.items) ? ctx.items : [];
		const children = rows.map((row) => {
			const item = findItem(copy, row.item_code);
			if (!item) {
				throw validationError(`Item ${row.item_code || ""} is not available offline.`);
			}
			const uom = row.uom || item.stock_uom;
			const factor = conversionFactor(item, uom);
			const qty = Number(row.qty) > 0 ? Number(row.qty) : 1;
			const rate = rateForUom(item, uom) ?? 0;
			return {
				...clone(row),
				item_code: item.item_code,
				uom,
				conversion_factor: factor,
				stock_qty: qty * factor,
				price_list_rate: rate,
				base_price_list_rate: rate,
				max_discount: item.max_discount ?? 0,
				rate,
				base_rate: rate,
				discount_percentage: 0,
				discount_amount: 0,
				pricing_rules: "",
			};
		});
		const profile = copy.profile || {};
		return {
			parent: {
				price_list_currency: profile.price_list_currency || profile.currency || null,
				plc_conversion_rate: profile.plc_conversion_rate ?? 1,
				selling_price_list: profile.selling_price_list || ctx.price_list || null,
				currency: profile.currency || null,
			},
			children,
		};
	}

	function applyPricingRule(call) {
		const args = call?.args || {};
		const inner = parseMaybeJson(args.args) || {};
		return Array.isArray(inner.items) ? clone(inner.items) : [];
	}

	function removePricingRuleForItem(call) {
		const args = call?.args || {};
		const itemDetails = parseMaybeJson(args.item_details);
		return itemDetails && typeof itemDetails === "object" ? itemDetails : {};
	}

	function validateLinkAndFetch(call) {
		const args = call?.args || {};
		const value = args.docname ?? args.txt ?? "";
		return { name: value ? String(value) : "" };
	}

	function getPartyDetails(call) {
		const copy = copyOrThrow();
		const args = call?.args || {};
		const party = args.party;
		const customer = (copy.customers || []).find((row) => row.name === party);
		if (!customer) throw validationError(MSG.NEW_CUSTOMER_OFFLINE);
		const priceList = customer.default_price_list || copy.profile?.selling_price_list || null;
		return {
			customer: customer.name,
			customer_name: customer.customer_name,
			customer_group: customer.customer_group,
			territory: customer.territory,
			default_currency: customer.default_currency,
			default_price_list: customer.default_price_list,
			default_warehouse: customer.default_warehouse,
			currency: customer.default_currency || copy.profile?.currency || null,
			selling_price_list: priceList,
			price_list: priceList,
			party_type: "Customer",
		};
	}

	async function getStockAvailability(call) {
		const copy = copyOrThrow();
		const args = call?.args || {};
		const itemCode = args.item_code;
		const warehouse = args.warehouse || copy.profile?.warehouse;
		const item = findItem(copy, itemCode);
		const reserved = reserveStockEntries(await readOutboxEntries(outbox), copy);
		const snapshot = Number(copy.stock?.[warehouse]?.[itemCode]) || 0;
		const available = snapshot - reservedStockQty(reserved, itemCode, warehouse);
		const isStockItem = Boolean(item?.is_stock_item);
		// Known local stock is enforced offline: sales already made on this till are subtracted
		// from the snapshot, and negative stock is not allowed for that known quantity. Stock
		// changes the till cannot know about (another till, a delivery) still update on sync.
		return [available, isStockItem, false];
	}

	async function respond(call) {
		const method = call?.method;
		if (method === "run_doc_method") {
			if (call?.docMethod === "process_item_selection") {
				return processItemSelection(call);
			}
			if (call?.docMethod === "set_missing_values") {
				return setMissingValues(call);
			}
		}
		if (method === "erpnext.selling.page.point_of_sale.point_of_sale.get_items") {
			return await getItems(call);
		}
		if (method === "frappe.client.validate_link_and_fetch") {
			return validateLinkAndFetch(call);
		}
		if (BARCODE_METHODS.has(method)) return barcodeLookup(call);
		if (method === "erpnext.stock.get_item_details.get_item_details") {
			return getItemDetailsCall(call);
		}
		if (method === "erpnext.stock.get_item_details.apply_price_list") {
			return applyPriceList(call);
		}
		if (method === "erpnext.accounts.doctype.pricing_rule.pricing_rule.apply_pricing_rule") {
			return applyPricingRule(call);
		}
		if (
			method ===
			"erpnext.accounts.doctype.pricing_rule.pricing_rule.remove_pricing_rule_for_item"
		) {
			return removePricingRuleForItem(call);
		}
		if (PARTY_METHODS.has(method)) return getPartyDetails(call);
		if (method === "erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability") {
			return getStockAvailability(call);
		}
		throw validationError(`This action needs internet — ${method} is not available offline.`);
	}

	return { handles, respond, hasCopy };
}
