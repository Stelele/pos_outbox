/**
 * Prototype-level hooks into ERPNext's POS controller.
 *
 * Every wrapper chains to the function it found on the prototype (ERPNext's
 * own or another app's), so pos_expenses keeps its buttons and guards.
 */

import { MSG } from "./messages.js";
import { reserveStockEntries, reservedStockQty } from "./offline_responder.js";

const REQUIRED_METHODS = [
	"init_payments",
	"save_and_checkout",
	"close_pos",
	"make_new_invoice",
	"on_cart_update",
];

const FINAL_RESULT_STATUSES = new Set([
	"accepted",
	"rejected",
	"held",
	"voided",
	"duplicate_payload",
]);

const installedProtos = new WeakSet();

function translate(text, args) {
	if (typeof globalThis.__ === "function") return globalThis.__(text, args);
	if (!args) return text;
	return args.reduce((out, value, index) => out.replace(`{${index}}`, String(value)), text);
}

function clone(value) {
	try {
		return JSON.parse(JSON.stringify(value));
	} catch {
		return null;
	}
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function omitUndefined(obj) {
	const out = {};
	for (const [key, value] of Object.entries(obj || {})) {
		if (value !== undefined) out[key] = value;
	}
	return out;
}

function pick(source, keys) {
	return omitUndefined(
		Object.fromEntries(keys.map((key) => [key, source ? source[key] : undefined]))
	);
}

function snapshotDoc(doc) {
	return clone(doc);
}

function buildPayload(doc) {
	const itemKeys = [
		"item_code",
		"item_name",
		"description",
		"qty",
		"rate",
		"uom",
		"stock_uom",
		"conversion_factor",
		"warehouse",
		"batch_no",
		"serial_no",
		"use_serial_batch_fields",
		"pricing_rules",
		"price_list_rate",
		"max_discount",
		"discount_percentage",
		"discount_amount",
		"margin_type",
		"margin_rate_or_amount",
		"income_account",
		"expense_account",
		"cost_center",
		"project",
		"serial_and_batch_bundle",
		"item_tax_template",
		"item_tax_rate",
		"sales_order",
		"so_detail",
	];
	const paymentKeys = ["mode_of_payment", "amount", "type", "account", "base_amount"];
	const taxKeys = [
		"charge_type",
		"row_id",
		"account_head",
		"cost_center",
		"description",
		"included_in_print_rate",
		"included_in_paid_amount",
		"rate",
		"tax_amount",
		"total",
		"tax_amount_after_discount_amount",
		"base_tax_amount",
		"base_total",
		"base_tax_amount_after_discount_amount",
		"dont_recompute_tax",
		"set_by_item_tax_template",
		"project",
	];
	const docKeys = [
		"customer",
		"customer_name",
		"company",
		"pos_profile",
		"currency",
		"conversion_rate",
		"selling_price_list",
		"price_list_currency",
		"plc_conversion_rate",
		"ignore_pricing_rule",
		"is_return",
		"return_against",
		"coupon_code",
		"loyalty_points",
		"loyalty_amount",
		"redeem_loyalty_points",
		"loyalty_program",
		"loyalty_redemption_account",
		"loyalty_redemption_cost_center",
		"taxes_and_charges",
		"tax_category",
		"apply_discount_on",
		"additional_discount_percentage",
		"discount_amount",
		"set_warehouse",
		"update_stock",
		"write_off_amount",
		"write_off_account",
		"write_off_cost_center",
		"sales_order",
		"remarks",
		"po_no",
	];
	const items = (doc.items || []).map((row) => pick(row, itemKeys));
	const taxes = (doc.taxes || [])
		.filter((row) => row && typeof row === "object")
		.map((row) => pick(row, taxKeys));
	const allPayments = (doc.payments || [])
		.filter((row) => row && row.mode_of_payment)
		.map((row) => pick(row, paymentKeys));
	const nonZeroPayments = allPayments.filter(
		(row) => Math.abs(Number(row.amount) || 0) > 0.000000001
	);
	const payload = {
		...pick(doc, docKeys),
		doctype: doc.doctype || "POS Invoice",
		is_pos: 1,
		items,
		taxes,
		payments: nonZeroPayments.length ? nonZeroPayments : allPayments,
	};
	if (!payload.update_stock) payload.update_stock = 1;
	if (!payload.set_warehouse && doc.warehouse) payload.set_warehouse = doc.warehouse;
	return payload;
}

function numberOr(value, fallback = 0) {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : fallback;
}

export function buildReceipt(doc, user = null) {
	const items = (doc.items || []).map((row) => ({
		item_name: row.item_name || row.item_code || "",
		qty: numberOr(row.qty),
		uom: row.uom || row.stock_uom || "",
		rate: numberOr(row.rate),
		amount: numberOr(row.amount, numberOr(row.qty) * numberOr(row.rate)),
	}));
	const taxes = (doc.taxes || []).map((row) => ({
		description: row.description || row.account_head || "",
		tax_amount: numberOr(row.tax_amount),
	}));
	const payments = (doc.payments || [])
		.filter((row) => row && row.mode_of_payment)
		.map((row) => ({
			mode_of_payment: row.mode_of_payment,
			amount: numberOr(row.amount),
		}));
	const paid_total = payments.reduce((sum, row) => sum + row.amount, 0);
	const grand_total = numberOr(doc.grand_total, numberOr(doc.total));
	const rounded_total =
		doc.rounded_total !== undefined && doc.rounded_total !== null && doc.rounded_total !== ""
			? numberOr(doc.rounded_total, grand_total)
			: grand_total;
	return {
		customer: doc.customer || null,
		customer_name: doc.customer_name || null,
		cashier: doc.cashier || user || null,
		pos_profile: doc.pos_profile || null,
		items,
		taxes,
		total: numberOr(doc.total, grand_total),
		grand_total,
		rounded_total,
		rounding_adjustment: numberOr(doc.rounding_adjustment),
		payments,
		paid_total,
		change: Math.max(0, paid_total - grand_total),
	};
}

function restoreDoc(frm, snapshot) {
	if (!frm || !frm.doc || !snapshot) return false;
	const target = frm.doc;
	const currentName = target.name;
	const doctype = snapshot.doctype || target.doctype || "POS Invoice";
	for (const key of Object.keys(target)) {
		if (key === "doctype") continue;
		delete target[key];
	}
	Object.assign(target, clone(snapshot) || {});
	target.name = currentName;
	target.doctype = doctype;
	target.__islocal = 1;
	target.__unsaved = 1;
	for (const fieldname of ["items", "payments", "taxes"]) {
		if (!Array.isArray(target[fieldname])) continue;
		for (const row of target[fieldname]) {
			if (!row || typeof row !== "object") continue;
			row.parent = currentName;
			row.parenttype = doctype;
			row.parentfield = fieldname;
			if (row.doctype && row.name) {
				const store = globalThis.locals;
				if (store) {
					store[row.doctype] = store[row.doctype] || {};
					store[row.doctype][row.name] = row;
				}
			}
		}
	}
	if (!Array.isArray(target.items)) target.items = [];
	if (!Array.isArray(target.payments)) target.payments = [];
	return true;
}

function getDocstatus(frappe, doctype, name) {
	return new Promise((resolve) => {
		let done = false;
		const finish = (value) => {
			if (done) return;
			done = true;
			resolve(value);
		};
		try {
			const result = frappe.db.get_value(doctype, name, "docstatus", (message) => {
				const value = message && typeof message === "object" ? message.docstatus : message;
				finish(Number(value));
			});
			if (result && typeof result.catch === "function") {
				result.catch(() => finish(null));
			}
		} catch {
			finish(null);
		}
		setTimeout(() => finish(null), 8000);
	});
}

function getDocByName(frappe, doctype, name) {
	return new Promise((resolve) => {
		try {
			const result = frappe.db.get_doc(doctype, name);
			if (result && typeof result.then === "function") {
				result.then(resolve).catch(() => resolve(null));
				return;
			}
		} catch {
			// Fall through to null.
		}
		resolve(null);
	});
}

function makeTranslator(getFrappe) {
	const frappe = getFrappe();
	const showAlert = (message, indicator = "blue", seconds = 7) => {
		try {
			frappe?.show_alert?.({ message: translate(message), indicator }, seconds);
		} catch {
			// Never let a UI alert break a sale.
		}
	};
	const msgprint = ({
		title,
		message,
		indicator = "orange",
		clear = false,
		primary_action,
		secondary_action,
	}) => {
		if (!frappe?.msgprint) return null;
		const data = {
			title: translate(title),
			message: translate(message),
			indicator,
			clear,
		};
		if (primary_action) data.primary_action = primary_action;
		if (secondary_action) data.secondary_action = secondary_action;
		try {
			return frappe.msgprint(data);
		} catch {
			return null;
		}
	};
	const hideModal = () => {
		try {
			if (frappe?.msg_dialog) frappe.msg_dialog.hide?.();
		} catch {
			// Nothing to hide.
		}
	};
	return { showAlert, msgprint, hideModal };
}

async function readOutboxEntriesForStock(outbox) {
	if (!outbox) return [];
	try {
		if (typeof outbox.allEntries === "function") return (await outbox.allEntries()) || [];
		if (typeof outbox.pending === "function") {
			return (await outbox.pending(Number.MAX_SAFE_INTEGER)) || [];
		}
	} catch {
		// If the store cannot be read, do not invent stock limits.
	}
	return [];
}

function cartStockQty(row, item) {
	if (row.stock_qty !== undefined && row.stock_qty !== null && row.stock_qty !== "") {
		return Number(row.stock_qty) || 0;
	}
	const qty = Number(row.qty) || 0;
	let factor = Number(row.conversion_factor);
	if (!Number.isFinite(factor) || factor <= 0) {
		const uom = row.uom || item?.stock_uom;
		if (!uom || uom === item?.stock_uom) {
			factor = 1;
		} else {
			const found = (item?.uoms || []).find((entry) => entry.uom === uom);
			const parsed = Number(found?.conversion_factor);
			factor = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
		}
	}
	return qty * factor;
}

/**
 * Return a user-facing refusal when the cart needs more of a stock item than the till copy
 * knows is left after local outbox sales. Returns null when the copy has no stock data for the
 * item, so stock the till cannot know about never blocks a sale.
 */
export function offlineStockBlock(doc, copy, entries) {
	const stock = copy?.stock;
	if (!stock || typeof stock !== "object") return null;
	const items = Array.isArray(copy.items) ? copy.items : [];
	if (!items.length) return null;
	const itemByCode = new Map(items.map((item) => [item.item_code, item]));
	const reserved = reserveStockEntries(entries, copy);
	const needed = new Map();
	for (const row of doc?.items || []) {
		if (!row?.item_code) continue;
		const item = itemByCode.get(row.item_code);
		if (!item?.is_stock_item) continue;
		const warehouse = row.warehouse || doc.set_warehouse || copy.profile?.warehouse;
		if (!warehouse) continue;
		const snapshot = stock[warehouse]?.[row.item_code];
		if (snapshot === undefined || snapshot === null) continue;
		const key = `${warehouse}\u0000${row.item_code}`;
		needed.set(key, (needed.get(key) || 0) + cartStockQty(row, item));
	}
	for (const [key, qty] of needed) {
		const [warehouse, itemCode] = key.split("\u0000");
		const snapshot = Number(stock[warehouse]?.[itemCode]) || 0;
		const available = snapshot - reservedStockQty(reserved, itemCode, warehouse);
		if (qty > available + 1e-9) {
			const label = itemByCode.get(itemCode)?.item_name || itemCode;
			return translate(MSG.STOCK_OFFLINE, [label, Math.max(available, 0)]);
		}
	}
	return null;
}

export function installPosHooks(proto, deps = {}) {
	const getFrappe = () => deps.frappe || globalThis.frappe;
	const frappe = getFrappe();
	const reportMissing = (missing) => {
		const message = "POS Outbox disabled: this ERPNext version is not supported";
		console.error("[pos_outbox]", message, missing);
		try {
			frappe?.show_alert?.({ message: translate(message), indicator: "red" }, 60);
		} catch {
			// Ignore UI failures during self-check.
		}
		try {
			if (globalThis.document?.body) {
				const banner = globalThis.document.createElement("div");
				banner.className = "pos-outbox-self-check-banner";
				banner.textContent = message;
				banner.style.cssText =
					"position:fixed;top:0;left:0;right:0;z-index:3000;padding:8px 16px;" +
					"background:#b42318;color:#fff;font-weight:600;text-align:center";
				globalThis.document.body.appendChild(banner);
			}
		} catch {
			// Ignore DOM failures.
		}
		try {
			frappe?.call?.("pos_outbox.api.boot.report_self_check_failure", { missing });
		} catch {
			// The server log is best effort.
		}
	};

	if (!proto) {
		reportMissing(["Controller.prototype"]);
		return { installed: false, missing: ["Controller.prototype"] };
	}
	if (installedProtos.has(proto)) {
		return { installed: true, already: true };
	}

	const missing = REQUIRED_METHODS.filter((name) => typeof proto[name] !== "function");
	if (missing.length) {
		reportMissing(missing);
		return { installed: false, missing };
	}

	const ui = makeTranslator(getFrappe);
	const runtime = deps.runtime || deps.state || {};
	const cartGuard = deps.cartGuard;
	const outbox = deps.outbox;
	const sender = deps.sender;
	const health = deps.health;

	function awaitResults(uuid) {
		if (!sender || typeof sender.onResult !== "function") {
			return { promise: Promise.resolve(null), unsubscribe: () => {} };
		}
		let unsub = null;
		const promise = new Promise((resolve) => {
			let done = false;
			const finish = (result) => {
				if (done) return;
				done = true;
				try {
					unsub?.();
				} catch {
					// Already removed.
				}
				resolve(result);
			};
			unsub = sender.onResult((result) => {
				if (!result || result.uuid !== uuid) return;
				if (FINAL_RESULT_STATUSES.has(result.status)) finish(result);
			});
			const cached = deps.resultCache?.get?.(uuid);
			if (cached && FINAL_RESULT_STATUSES.has(cached.status)) finish(cached);
		});
		return {
			promise,
			unsubscribe: () => {
				try {
					unsub?.();
				} catch {
					// Already removed.
				}
			},
		};
	}

	async function resolveAcceptedDoc(result, fallbackDoctype) {
		if (result?.doc) return result.doc;
		if (!result?.invoice) return null;
		const doctype = fallbackDoctype || "POS Invoice";
		return await getDocByName(getFrappe(), doctype, result.invoice);
	}

	function acceptedSaleDetails(pending) {
		return [
			pending?.invoice ? `invoice ${pending.invoice}` : null,
			pending?.tillReceiptNo ? `till receipt ${pending.tillReceiptNo}` : null,
		]
			.filter(Boolean)
			.join(", ");
	}

	function printReceiptIfConfigured(ctrl) {
		if (!ctrl?.settings?.print_receipt_on_order_complete) return;
		try {
			ctrl.order_summary?.print_receipt?.();
		} catch (error) {
			console.error("[pos_outbox] auto-print failed", error);
		}
	}

	function latchAcceptedSale(ctrl, result, entry) {
		const invoice = result?.invoice || result?.doc?.name || null;
		const tillReceiptNo = entry?.till_receipt_no || null;
		if (!ctrl.__outboxAcceptedPending) {
			ctrl.__outboxAcceptedPending = {
				uuid: result?.uuid || entry?.uuid || null,
				invoice,
				tillReceiptNo,
				result,
			};
		}
		return ctrl.__outboxAcceptedPending;
	}

	async function retryAcceptedResolution(ctrl) {
		const pending = ctrl?.__outboxAcceptedPending;
		if (!pending || pending.resolving) return;
		pending.resolving = true;
		try {
			await finishAccepted(ctrl, pending.result, {
				till_receipt_no: pending.tillReceiptNo,
			});
		} finally {
			pending.resolving = false;
		}
	}

	async function finishAccepted(ctrl, result, entry) {
		try {
			// Latch first: once ingest says accepted, this sale is final and the
			// cart must never be committed as a second sale while recovery is pending.
			const pending = ctrl.__outboxAcceptedPending || latchAcceptedSale(ctrl, result, entry);
			const details = acceptedSaleDetails(pending);
			const frm = ctrl.frm;
			if (!frm) {
				ui.msgprint({
					clear: true,
					title: "Sale recorded",
					message: details
						? translate(
								"Sale recorded ({0}), but the POS screen is not available. Refresh the page to see the invoice.",
								[details]
						  )
						: translate(
								"Sale recorded, but the POS screen is not available. Refresh the page to see the invoice."
						  ),
					indicator: "orange",
				});
				return;
			}
			let doc = null;
			try {
				doc = await resolveAcceptedDoc(result, frm.doc?.doctype);
			} catch (error) {
				console.error("[pos_outbox] could not load accepted invoice", error);
			}
			if (!doc) {
				ui.msgprint({
					clear: true,
					title: "Sale recorded",
					message: details
						? translate(
								"Sale recorded ({0}), but the invoice could not be loaded. Retry loading it, or check Recent Orders before taking another sale.",
								[details]
						  )
						: translate(
								"Sale recorded, but the invoice could not be loaded. Retry loading it, or check Recent Orders before taking another sale."
						  ),
					indicator: "orange",
					primary_action: {
						label: "Retry",
						action: () => {
							ui.hideModal();
							retryAcceptedResolution(ctrl);
						},
					},
				});
				return;
			}
			const f = getFrappe();
			ui.hideModal();
			try {
				f?.model?.sync?.(doc);
				const synced = f?.model?.get_doc?.(doc.doctype, doc.name) || doc;
				frm.doc = synced;
				frm.docname = synced.name;
			} catch (error) {
				console.error("[pos_outbox] could not sync accepted invoice", error);
			}
			try {
				ctrl.toggle_components?.(false);
				ctrl.toggle_submitted_invoice_summary?.(true);
				printReceiptIfConfigured(ctrl);
				ui.showAlert(
					translate("POS invoice {0} created successfully", [
						result.doc?.name || result.invoice,
					]),
					"green",
					10
				);
			} catch (error) {
				console.error("[pos_outbox] summary failed", error);
			}
			if (runtime.stopSelling) runtime.stopBlocked = true;
			delete ctrl.__outboxAcceptedPending;
		} finally {
			ctrl.__outboxSubmitting = false;
			deps.chip?.refresh?.();
		}
	}

	function finishRecorded(ctrl, result, { title, message, indicator = "orange" }) {
		ui.hideModal();
		ui.msgprint({ clear: true, title, message, indicator });
		try {
			ctrl.toggle_components?.(false);
			const pending = ctrl.make_new_invoice?.();
			if (pending && typeof pending.catch === "function") {
				pending.catch((error) =>
					console.error("[pos_outbox] reset after recorded result failed", error)
				);
			}
		} catch (error) {
			console.error("[pos_outbox] reset after recorded result failed", error);
		}
		if (runtime.stopSelling) runtime.stopBlocked = true;
		ctrl.__outboxSubmitting = false;
		deps.chip?.refresh?.();
	}

	function finishRejected(ctrl, snapshot, result) {
		const message = result?.message || translate("Sale not accepted.");
		ui.hideModal();
		ui.msgprint({ clear: true, title: "Sale not accepted", message, indicator: "red" });
		restoreDoc(ctrl.frm, snapshot);
		try {
			ctrl.frm?.refresh_fields?.();
			ctrl.cart?.load_invoice?.();
			ctrl.payment?.update_totals_section?.(ctrl.frm?.doc);
		} catch (error) {
			console.error("[pos_outbox] cart restore failed", error);
		}
		const promise = cartGuard?.mirror?.(ctrl.frm?.doc);
		if (promise && typeof promise.catch === "function") promise.catch(() => {});
		ctrl.__outboxSubmitting = false;
		deps.chip?.refresh?.();
	}

	async function voidPendingSale(ctrl, entry, snapshot, cleanup) {
		try {
			cleanup?.();
			ui.hideModal();
			if (outbox?.commitVoid) {
				const voidEntry = await outbox.commitVoid(entry.uuid);
				sender?.flushNow?.({ interactive: 1, uuid: voidEntry.uuid })?.catch?.(() => {});
			}
			restoreDoc(ctrl.frm, snapshot);
			try {
				ctrl.frm?.refresh_fields?.();
				ctrl.cart?.load_invoice?.();
				ctrl.payment?.update_totals_section?.(ctrl.frm?.doc);
			} catch {
				// Ignore UI refresh errors after a void.
			}
			cartGuard?.mirror?.(ctrl.frm?.doc);
			ui.showAlert(translate("Sale voided."), "orange", 10);
		} catch (error) {
			console.error("[pos_outbox] void failed", error);
			ui.msgprint({
				clear: true,
				title: "Void failed",
				message: error?.message || String(error),
				indicator: "red",
			});
		} finally {
			ctrl.__outboxSubmitting = false;
			deps.chip?.refresh?.();
		}
	}

	function hasCartItems(ctrl) {
		return (ctrl?.frm?.doc?.items?.length || 0) > 0;
	}

	function isOfflineSale() {
		try {
			return Boolean(deps.isOfflineSale?.());
		} catch (error) {
			console.error("[pos_outbox] isOfflineSale failed", error);
			return false;
		}
	}

	function offlineTillCopy() {
		const copy = typeof deps.tillCopy === "function" ? deps.tillCopy() : deps.tillCopy;
		return copy && typeof copy === "object" ? copy : null;
	}

	function isCashOnlyOffline(copy, doc) {
		const modes = copy?.profile?.payment_modes || [];
		const cashModes = new Set(
			modes
				.filter((row) => row && row.type === "Cash" && row.mode_of_payment)
				.map((row) => row.mode_of_payment)
		);
		for (const row of doc.payments || []) {
			if (!row) continue;
			const amount = Number(row.amount) || 0;
			if (Math.abs(amount) <= 0.000000001) continue;
			if (!row.mode_of_payment || !cashModes.has(row.mode_of_payment)) return false;
		}
		return true;
	}

	function offlineDisabledReason(doc, copy) {
		if (
			Number(doc.loyalty_points) > 0 ||
			Number(doc.loyalty_amount) > 0 ||
			Number(doc.redeem_loyalty_points) > 0
		) {
			return "Loyalty points need internet — remove them or wait.";
		}
		if (doc.coupon_code) return "Coupon codes need internet — remove the coupon or wait.";
		for (const row of doc.items || []) {
			if (!row) continue;
			if (
				row.serial_no ||
				row.batch_no ||
				row.serial_and_batch_bundle ||
				(row.use_serial_batch_fields && (row.has_batch_no || row.has_serial_no))
			) {
				return MSG.SERIAL_BATCH_OFFLINE;
			}
		}
		const customers = Array.isArray(copy?.customers) ? copy.customers : [];
		const known = new Set(
			customers.map((row) => (typeof row === "string" ? row : row?.name)).filter(Boolean)
		);
		if (!doc.customer || !known.has(doc.customer)) return MSG.NEW_CUSTOMER_OFFLINE;
		return null;
	}

	async function submitOfflineViaOutbox(ctrl) {
		const f = getFrappe();
		const frm = ctrl.frm;
		const doc = frm.doc;
		const release = () => {
			ctrl.__outboxSubmitting = false;
			try {
				deps.chip?.refresh?.();
			} catch {
				// Chip refresh is best effort.
			}
		};
		const block = (message) => {
			ui.msgprint({ title: "No internet", message, indicator: "red" });
			release();
		};

		const copy = offlineTillCopy();
		if (!copy) {
			block(MSG.REFUSED_OFFLINE);
			return;
		}
		if (!isCashOnlyOffline(copy, doc)) {
			block(MSG.OFFLINE_CARD_BLOCK);
			return;
		}
		const disabled = offlineDisabledReason(doc, copy);
		if (disabled) {
			block(disabled);
			return;
		}
		const stockEntries = await readOutboxEntriesForStock(outbox);
		const stockBlocked = offlineStockBlock(doc, copy, stockEntries);
		if (stockBlocked) {
			block(stockBlocked);
			return;
		}

		let clock = null;
		try {
			clock = deps.offlineClock?.sample?.() || null;
		} catch (error) {
			console.error("[pos_outbox] offline clock sample failed", error);
		}
		if (!clock || clock.state === "no_anchor") {
			block(MSG.REFUSED_OFFLINE);
			return;
		}
		if (clock.state === "tampered") {
			block(MSG.OFFLINE_CLOCK_TAMPERED);
			return;
		}
		if (clock.state === "day_end") {
			block(MSG.OFFLINE_DAY_END);
			return;
		}
		if (clock.state === "reached") {
			if (!runtime.offlineGraceCart) {
				block(MSG.OFFLINE_TOO_LONG);
				return;
			}
			runtime.offlineGraceCart = false;
		} else if (clock.state === "ok") {
			runtime.offlineGraceCart = false;
		}

		const payload = buildPayload(doc);
		const receipt = buildReceipt(doc, f.session?.user);
		let entry;
		try {
			entry = await outbox.commitSale({
				payload,
				receipt,
				user: f.session?.user,
				opening_entry: ctrl.pos_opening || null,
				pos_profile: ctrl.pos_profile || doc.pos_profile,
				mode: "offline",
				sale_time:
					clock.sale_time || f.datetime?.now_datetime?.() || new Date().toISOString(),
			});
		} catch (error) {
			console.error("[pos_outbox] offline commit failed", error);
			ui.hideModal();
			ui.showAlert(
				translate("Sale not recorded — {0}", [error?.message || String(error)]),
				"red",
				12
			);
			release();
			return;
		}
		ctrl.__outboxCurrent = entry;
		runtime.offlineGraceCart = false;
		if (runtime.stopSelling) runtime.stopBlocked = true;

		if (ctrl?.settings?.print_receipt_on_order_complete) {
			try {
				await deps.printTillReceipt?.(entry, copy);
			} catch (error) {
				console.error("[pos_outbox] till receipt print failed", error);
			}
		}
		try {
			await deps.onOfflineSaleCommitted?.(entry);
		} catch (error) {
			console.error("[pos_outbox] offline post-commit failed", error);
		}

		ui.showAlert(
			translate(
				"Offline sale recorded — till receipt {0}. Give this receipt; it syncs when internet returns.",
				[entry?.till_receipt_no || ""]
			),
			"green",
			12
		);
		try {
			await deps.chip?.refresh?.();
		} catch {
			// Chip refresh is best effort.
		}
		try {
			ui.hideModal();
			ctrl.toggle_components?.(false);
			const pending = ctrl.make_new_invoice?.();
			if (pending && typeof pending.then === "function") await pending;
			// Return to the selling screen: show the item list and empty cart again.
			ctrl.toggle_components?.(true);
		} catch (error) {
			console.error("[pos_outbox] new invoice after offline sale failed", error);
		}
		release();
	}

	async function submitViaOutbox(ctrl) {
		const state = runtime;
		const f = getFrappe();
		if (ctrl.__outboxSubmitting) return;
		if (ctrl.__outboxAcceptedPending) {
			// The accepted sale is already final on the server; never mint a new
			// outbox entry for this cart — only retry loading its invoice.
			await retryAcceptedResolution(ctrl);
			return;
		}
		if (state.stopSelling && (state.stopBlocked || !hasCartItems(ctrl))) {
			ui.msgprint({
				title: "Till closing",
				message: MSG.CLOSING_REQUESTED,
				indicator: "orange",
			});
			return;
		}
		const frm = ctrl.frm;
		if (!frm || !frm.doc) return;
		ctrl.__outboxSubmitting = true;

		let unsub = null;
		let sendingTimer = null;
		let notConfirmedTimer = null;
		let stopped = false;
		let voided = false;
		let snapshot = null;
		let entry = null;

		const cleanupTimers = () => {
			if (sendingTimer) clearTimeout(sendingTimer);
			if (notConfirmedTimer) clearTimeout(notConfirmedTimer);
			sendingTimer = null;
			notConfirmedTimer = null;
		};
		const cleanup = () => {
			stopped = true;
			cleanupTimers();
			try {
				unsub?.();
			} catch {
				// Already removed.
			}
			unsub = null;
		};

		try {
			try {
				frm.validate_form_action?.("Submit");
			} catch (error) {
				ctrl.__outboxSubmitting = false;
				return;
			}
			await frm.script_manager?.trigger?.("validate");
			try {
				frm.cscript?.calculate_taxes_and_totals?.();
			} catch (error) {
				console.error("[pos_outbox] calculate_taxes_and_totals failed", error);
			}
			const mandatoryOk = f?.ui?.form?.check_mandatory
				? f.ui.form.check_mandatory(frm)
				: true;
			if (!mandatoryOk) {
				ctrl.__outboxSubmitting = false;
				return;
			}

			if (isOfflineSale()) {
				await submitOfflineViaOutbox(ctrl);
				return;
			}

			if (health?.state === "offline") {
				ui.msgprint({
					title: "No internet",
					message: MSG.REFUSED_OFFLINE,
					indicator: "red",
				});
				ctrl.__outboxSubmitting = false;
				return;
			}

			await deps.ensureRegistered?.(ctrl);
			await deps.ready;
			if (health?.state === "offline") {
				ui.msgprint({
					title: "No internet",
					message: MSG.REFUSED_OFFLINE,
					indicator: "red",
				});
				ctrl.__outboxSubmitting = false;
				return;
			}

			snapshot = snapshotDoc(frm.doc);
			const payload = buildPayload(frm.doc);
			entry = await outbox.commitSale({
				payload,
				user: f.session?.user,
				opening_entry: ctrl.pos_opening || null,
				pos_profile: ctrl.pos_profile || frm.doc.pos_profile,
				mode: "online",
				sale_time: f.datetime?.now_datetime?.() || new Date().toISOString(),
			});
			ctrl.__outboxCurrent = entry;
			await deps.chip?.refresh?.();

			const waiter = awaitResults(entry.uuid);
			unsub = waiter.unsubscribe;

			sendingTimer = setTimeout(() => {
				if (stopped || voided) return;
				ui.msgprint({
					clear: true,
					title: "Sending",
					message: MSG.SENDING,
					indicator: "orange",
				});
			}, 5000);

			notConfirmedTimer = setTimeout(() => {
				if (stopped || voided) return;
				const dialog = ui.msgprint({
					clear: true,
					title: "Not confirmed",
					message: MSG.NOT_CONFIRMED,
					indicator: "red",
					primary_action: {
						label: "Wait",
						action: () => {
							ui.hideModal();
						},
					},
					secondary_action: {
						label: "Void",
						action: () => {
							voided = true;
							dialog?.hide?.();
							voidPendingSale(ctrl, entry, snapshot, cleanup);
						},
					},
				});
			}, 30000);

			sender?.flushNow?.({ interactive: 1, uuid: entry.uuid })?.catch?.(() => {});

			const result = await waiter.promise;
			if (stopped || voided) return;
			if (result?.status === "accepted") {
				cleanup();
				await finishAccepted(ctrl, result, entry);
				return;
			}
			cleanup();
			const status = result?.status;
			if (status === "held") {
				const detail = result?.message || "";
				finishRecorded(ctrl, result, {
					title: "Sale held",
					message: detail
						? translate(
								"Sale held by the server: {0}. Ask the owner to release it — do not take this sale again.",
								[detail]
						  )
						: translate(
								"Sale held by the server. Ask the owner to release it — do not take this sale again."
						  ),
					indicator: "orange",
				});
				return;
			}
			if (status === "voided") {
				finishRecorded(ctrl, result, {
					title: "Sale voided",
					message: result?.message || translate("Sale voided."),
					indicator: "orange",
				});
				return;
			}
			if (status === "duplicate_payload") {
				const detail = result?.message || "";
				finishRecorded(ctrl, result, {
					title: "Sale already recorded",
					message: detail
						? translate(
								"This sale was already received with different details ({0}). Check Recent Orders — do not take this sale again.",
								[detail]
						  )
						: translate(
								"This sale was already received with different details. Check Recent Orders — do not take this sale again."
						  ),
					indicator: "red",
				});
				return;
			}
			finishRejected(ctrl, snapshot, result);
		} catch (error) {
			cleanup();
			ui.hideModal();
			ui.showAlert(
				translate("Sale not recorded — {0}", [error?.message || String(error)]),
				"red",
				12
			);
			console.error("[pos_outbox] submit failed", error);
			if (snapshot) {
				restoreDoc(ctrl.frm, snapshot);
				cartGuard?.mirror?.(ctrl.frm?.doc);
			}
			ctrl.__outboxSubmitting = false;
		}
	}

	function submitSavedDraft(ctrl, nativeSubmit, frappe) {
		const frm = ctrl.frm;
		if (!frm || !frm.doc?.name) return;
		const doctype = frm.doc.doctype;
		const name = frm.doc.name;
		const startedAt = Date.now();
		let finished = false;
		let timer = null;
		let unsub = null;

		const cleanup = () => {
			finished = true;
			if (timer) clearTimeout(timer);
			timer = null;
			try {
				unsub?.();
			} catch {
				// Already removed.
			}
			unsub = null;
		};

		const check = async () => {
			if (finished) return;
			const current = ctrl.frm;
			if (!current || current.doc?.name !== name) {
				cleanup();
				return;
			}
			const status = await getDocstatus(frappe, doctype, name);
			if (finished) return;
			if (status === 1) {
				cleanup();
				ui.hideModal();
				try {
					frappe.model.sync(await getDocByName(frappe, doctype, name));
				} catch {
					// Keep whatever the native handler synced.
				}
				try {
					ctrl.toggle_components?.(false);
					ctrl.toggle_submitted_invoice_summary?.(true);
					printReceiptIfConfigured(ctrl);
					ui.showAlert(
						translate("POS invoice {0} created successfully", [name]),
						"green",
						10
					);
				} catch {
					// Ignore summary failures.
				}
				return;
			}
			if (Date.now() - startedAt >= 5000) {
				try {
					ctrl.toggle_submitted_invoice_summary?.(false);
				} catch {
					// Ignore.
				}
				ui.msgprint({
					clear: true,
					title: "Not confirmed",
					message: MSG.NOT_CONFIRMED,
					indicator: "red",
				});
			}
			timer = setTimeout(check, 5000);
		};

		try {
			nativeSubmit?.call(ctrl);
		} catch (error) {
			console.error("[pos_outbox] draft submit failed", error);
		}
		setTimeout(check, 700);
	}

	function patchPaymentHandler(ctrl) {
		const payment = ctrl?.payment;
		if (!payment?.events) return;
		if (payment.__pos_outbox_patched) return;
		const nativeSubmit =
			typeof payment.events.submit_invoice === "function"
				? payment.events.submit_invoice
				: null;
		payment.__pos_outbox_native_submit = nativeSubmit;
		payment.__pos_outbox_patched = true;
		payment.events.submit_invoice = function () {
			const frm = ctrl.frm;
			const isNew =
				Boolean(frm?.doc?.__islocal) ||
				(typeof frm?.is_new === "function" && frm.is_new());
			if (isNew) return submitViaOutbox(ctrl);
			return submitSavedDraft(ctrl, nativeSubmit, getFrappe());
		};
	}

	// Expose the payment hook for late controller creation (also appended below).
	deps._attachSubmitHandler = patchPaymentHandler;

	// ---- init_payments: install the outbox submit handler after the original ----
	const origInitPayments = proto.init_payments;
	proto.init_payments = function (...args) {
		const result = origInitPayments.apply(this, args);
		patchPaymentHandler(this);
		deps._controllerForSummary = () => this;
		return result;
	};

	// ---- save_and_checkout: never save a new local invoice on the server ----
	const origSaveAndCheckout = proto.save_and_checkout;
	proto.save_and_checkout = async function (...args) {
		const ctrl = this;
		const frm = ctrl.frm;
		if (ctrl.__outboxAcceptedPending) {
			await retryAcceptedResolution(ctrl);
			return;
		}
		if (frm?.doc?.__islocal) {
			try {
				await frm.script_manager?.trigger?.("validate");
				try {
					frm.cscript?.calculate_taxes_and_totals?.();
				} catch (error) {
					console.error("[pos_outbox] calculate_taxes_and_totals failed", error);
				}
				await cartGuard?.mirror?.(frm.doc);
				ctrl.payment?.checkout?.();
			} catch (error) {
				console.error("[pos_outbox] checkout validation failed", error);
			}
			return;
		}
		return origSaveAndCheckout.apply(this, args);
	};

	// ---- close_pos: refuse while the outbox still has pending sales ----
	const origClosePos = proto.close_pos;
	proto.close_pos = function (...args) {
		const ctrl = this;
		if (!outbox?.waiting) return origClosePos.apply(this, args);
		return outbox
			.waiting()
			.then((waiting) => {
				if (Number(waiting?.count) > 0) {
					ui.msgprint({
						title: "Sales still sending",
						message: translate(MSG.CLOSE_WAITING, [waiting.count]),
						indicator: "orange",
					});
					return;
				}
				return origClosePos.apply(ctrl, args);
			})
			.catch(() => origClosePos.apply(ctrl, args));
	};

	// ---- make_new_invoice: buffer scans during reset, restore mirrored cart ----
	const origMakeNewInvoice = proto.make_new_invoice;
	proto.make_new_invoice = function (...args) {
		const ctrl = this;
		const guard = cartGuard;
		const execute = async () => {
			if (guard) {
				guard.beginReset({
					selector: () => ctrl.item_selector,
					getItems: () => ctrl.frm?.doc?.items?.length || 0,
				});
			}
			try {
				const result = await origMakeNewInvoice.apply(ctrl, args);
				if (guard) {
					try {
						await guard.restore?.(ctrl);
					} catch (error) {
						console.error("[pos_outbox] cart restore failed", error);
					}
					await guard.mirror?.(ctrl.frm?.doc);
					guard.endReset?.(() => ctrl.item_selector);
				}
				return result;
			} catch (error) {
				guard?.endReset?.(() => ctrl.item_selector);
				throw error;
			}
		};
		if (!guard) return origMakeNewInvoice.apply(this, args);
		return guard.enqueue(execute);
	};

	// ---- on_cart_update: serialise through the cart guard and mirror ----
	const origOnCartUpdate = proto.on_cart_update;
	proto.on_cart_update = function (args) {
		const ctrl = this;
		if (!cartGuard) return origOnCartUpdate.call(this, args);
		// A click on a stale item-list row during reset has no price yet; re-add
		// it through the fresh search once the reset finishes.
		if (cartGuard.isResetting?.() && args?.item?.item_code && !(Number(args.item.rate) > 0)) {
			cartGuard.bufferScan(args.item.item_code);
			return Promise.resolve();
		}
		return cartGuard.enqueue(async () => {
			try {
				return await origOnCartUpdate.call(ctrl, args);
			} finally {
				await cartGuard.mirror(ctrl.frm?.doc);
			}
		});
	};

	installedProtos.add(proto);
	return { installed: true, attachPayment: patchPaymentHandler };
}

export function attachSubmitHandler(ctrl, attach) {
	if (typeof attach === "function") {
		attach(ctrl);
		return true;
	}
	return false;
}
