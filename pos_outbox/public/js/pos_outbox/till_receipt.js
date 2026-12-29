/**
 * Till receipt rendering, printing and the "Reprint last receipt" button.
 *
 * The receipt is built from the client-only snapshot stored on the outbox entry
 * (`entry.receipt`) and the till copy (company/profile details). All dynamic
 * text is HTML-escaped.
 */

import { MSG } from "./messages.js";

function translate(text, args) {
	if (typeof globalThis.__ === "function") return globalThis.__(text, args);
	if (!args) return text;
	return args.reduce((out, value, index) => out.replace(`{${index}}`, String(value)), text);
}

function escapeHtml(value) {
	if (value === null || value === undefined) return "";
	return String(value)
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function numberOr(value, fallback = 0) {
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : fallback;
}

function money(value) {
	return numberOr(value).toFixed(2);
}

function qtyText(value) {
	const parsed = numberOr(value);
	return Number.isInteger(parsed) ? String(parsed) : String(parsed);
}

function formatSaleTime(value) {
	if (!value) return "";
	const text = String(value);
	let ms = NaN;
	if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(text)) {
		ms = new Date(text.replace(" ", "T")).getTime();
	} else {
		ms = new Date(text).getTime();
	}
	if (!Number.isFinite(ms)) return text;
	try {
		return new Date(ms).toLocaleString();
	} catch {
		return text;
	}
}

function fallbackReceipt(entry) {
	const payload = entry?.payload && typeof entry.payload === "object" ? entry.payload : {};
	const items = (payload.items || []).map((row) => {
		const qty = numberOr(row?.qty);
		const rate = numberOr(row?.rate);
		return {
			item_name: row?.item_name || row?.item_code || "",
			qty,
			uom: row?.uom || row?.stock_uom || "",
			rate,
			amount: qty * rate,
		};
	});
	const payments = (payload.payments || [])
		.filter((row) => row && row.mode_of_payment)
		.map((row) => ({ mode_of_payment: row.mode_of_payment, amount: numberOr(row.amount) }));
	const paidTotal = payments.reduce((sum, row) => sum + row.amount, 0);
	const total = items.reduce((sum, row) => sum + row.amount, 0);
	return {
		customer: payload.customer || null,
		customer_name: payload.customer_name || null,
		cashier: entry?.user || null,
		pos_profile: entry?.pos_profile || payload.pos_profile || null,
		items,
		taxes: [],
		total,
		grand_total: total,
		rounded_total: total,
		rounding_adjustment: 0,
		payments,
		paid_total: paidTotal,
		change: Math.max(0, paidTotal - total),
	};
}

function resolveReceipt(entry) {
	if (entry?.receipt && typeof entry.receipt === "object") return entry.receipt;
	return fallbackReceipt(entry);
}

export function renderTillReceipt(entry, copy, { copyNo = 0 } = {}) {
	const receipt = resolveReceipt(entry);
	const company = copy?.company && typeof copy.company === "object" ? copy.company : {};
	const profile = copy?.profile && typeof copy.profile === "object" ? copy.profile : {};
	const companyName = company.company_name || company.name || profile.company || "";
	const address = company.address || "";
	const logo = company.logo || "";
	const footerText = profile.footer || company.footer || "";
	const items = Array.isArray(receipt.items) ? receipt.items : [];
	const taxes = Array.isArray(receipt.taxes) ? receipt.taxes : [];
	const payments = Array.isArray(receipt.payments) ? receipt.payments : [];
	const cashier = receipt.cashier || entry?.user || "";
	const posProfile = receipt.pos_profile || entry?.pos_profile || copy?.pos_profile || "";
	const copyLabel = copyNo > 0 ? translate(MSG.TILL_RECEIPT_COPY, [copyNo]) : "";

	const lines = [];
	lines.push('<div class="till-receipt">');
	lines.push('<div class="till-receipt-header">');
	if (logo) {
		lines.push(
			`<img class="till-receipt-logo" src="${escapeHtml(logo)}" alt="${escapeHtml(
				companyName
			)}">`
		);
	}
	if (companyName) {
		lines.push(`<div class="till-receipt-company">${escapeHtml(companyName)}</div>`);
	}
	if (address) {
		lines.push(`<div class="till-receipt-address">${escapeHtml(address)}</div>`);
	}
	lines.push("</div>");
	lines.push(
		`<div class="till-receipt-banner">${escapeHtml(translate(MSG.TILL_RECEIPT_BANNER))}</div>`
	);
	if (copyLabel) {
		lines.push(`<div class="till-receipt-copy">${escapeHtml(copyLabel)}</div>`);
	} else {
		lines.push('<div class="till-receipt-copy"></div>');
	}
	lines.push('<div class="till-receipt-meta">');
	lines.push(
		`<div><span>${escapeHtml(translate("Till receipt no"))}:</span> ${escapeHtml(
			entry?.till_receipt_no || ""
		)}</div>`
	);
	lines.push(
		`<div><span>${escapeHtml(translate("Sale time"))}:</span> ${escapeHtml(
			formatSaleTime(entry?.sale_time)
		)}</div>`
	);
	lines.push(
		`<div><span>${escapeHtml(translate("Cashier"))}:</span> ${escapeHtml(cashier)}</div>`
	);
	const customerName = receipt.customer_name || receipt.customer || "";
	if (customerName) {
		lines.push(
			`<div><span>${escapeHtml(translate("Customer"))}:</span> ${escapeHtml(
				customerName
			)}</div>`
		);
	}
	if (posProfile) {
		lines.push(
			`<div><span>${escapeHtml(translate("POS Profile"))}:</span> ${escapeHtml(
				posProfile
			)}</div>`
		);
	}
	lines.push("</div>");

	lines.push('<table class="till-receipt-items">');
	lines.push(
		`<thead><tr><th>${escapeHtml(translate("Item"))}</th><th>${escapeHtml(
			translate("Qty")
		)}</th><th>${escapeHtml(translate("Rate"))}</th><th>${escapeHtml(
			translate("Amount")
		)}</th></tr></thead>`
	);
	lines.push("<tbody>");
	for (const row of items) {
		const name = row?.item_name || row?.item_code || "";
		const uom = row?.uom ? ` ${row.uom}` : "";
		lines.push(
			`<tr><td class="till-receipt-item-name">${escapeHtml(name)}</td><td>${escapeHtml(
				qtyText(row?.qty)
			)}${escapeHtml(uom)}</td><td>${escapeHtml(money(row?.rate))}</td><td>${escapeHtml(
				money(row?.amount)
			)}</td></tr>`
		);
	}
	lines.push("</tbody>");
	lines.push("</table>");

	lines.push('<div class="till-receipt-totals">');
	lines.push(
		`<div><span>${escapeHtml(translate("Total"))}:</span> ${escapeHtml(
			money(receipt.total)
		)}</div>`
	);
	if (taxes.length) {
		lines.push('<div class="till-receipt-taxes">');
		for (const tax of taxes) {
			lines.push(
				`<div><span>${escapeHtml(
					tax?.description || translate("Tax")
				)}:</span> ${escapeHtml(money(tax?.tax_amount))}</div>`
			);
		}
		lines.push("</div>");
	}
	lines.push(
		`<div><span>${escapeHtml(translate("Grand total"))}:</span> ${escapeHtml(
			money(receipt.grand_total)
		)}</div>`
	);
	lines.push(
		`<div><span>${escapeHtml(translate("Rounded total"))}:</span> ${escapeHtml(
			money(receipt.rounded_total)
		)}</div>`
	);
	if (numberOr(receipt.rounding_adjustment) !== 0) {
		lines.push(
			`<div><span>${escapeHtml(translate("Rounding adjustment"))}:</span> ${escapeHtml(
				money(receipt.rounding_adjustment)
			)}</div>`
		);
	}
	lines.push("</div>");

	lines.push('<div class="till-receipt-payments">');
	for (const payment of payments) {
		lines.push(
			`<div><span>${escapeHtml(
				payment?.mode_of_payment || translate("Payment")
			)}:</span> ${escapeHtml(money(payment?.amount))}</div>`
		);
	}
	lines.push(
		`<div><span>${escapeHtml(translate("Paid"))}:</span> ${escapeHtml(
			money(receipt.paid_total)
		)}</div>`
	);
	lines.push(
		`<div><span>${escapeHtml(translate("Change"))}:</span> ${escapeHtml(
			money(receipt.change)
		)}</div>`
	);
	lines.push("</div>");

	if (footerText) {
		lines.push(`<div class="till-receipt-shop-footer">${escapeHtml(footerText)}</div>`);
	}
	lines.push(
		`<div class="till-receipt-footer">${escapeHtml(translate(MSG.TILL_RECEIPT_FOOTER))}</div>`
	);
	lines.push("</div>");
	return lines.join("");
}

export function printTillReceipt(html) {
	const doc = globalThis.document;
	if (!doc) return;
	try {
		const iframe = doc.createElement("iframe");
		iframe.setAttribute("aria-hidden", "true");
		iframe.style.cssText =
			"position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;";
		(doc.body || doc.documentElement)?.appendChild?.(iframe);
		const frameWindow = iframe.contentWindow;
		const frameDoc = frameWindow?.document;
		if (!frameDoc) {
			iframe.remove?.();
			return;
		}
		frameDoc.open();
		frameDoc.write(
			`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(
				translate("Till receipt")
			)}</title></head><body>${html}</body></html>`
		);
		frameDoc.close();
		try {
			frameWindow.focus?.();
			frameWindow.print?.();
		} catch (error) {
			console.error("[pos_outbox] print dialog failed", error);
		}
		setTimeout(() => {
			try {
				iframe.remove?.();
			} catch {
				// Already removed.
			}
		}, 1000);
	} catch (error) {
		console.error("[pos_outbox] could not print till receipt", error);
	}
}

export function installReprintButton({
	outbox,
	getCopy,
	doc = globalThis.document,
	win = globalThis.window,
	print = printTillReceipt,
} = {}) {
	void win;
	if (!doc || typeof doc.createElement !== "function") {
		return { element: null, refresh: async () => false, destroy() {} };
	}
	const el = doc.createElement("button");
	el.id = "pos-outbox-reprint";
	el.className = "pos-outbox-reprint";
	el.type = "button";
	el.textContent = translate("Reprint last receipt");
	el.style.cssText = [
		"position: fixed",
		"right: 16px",
		"bottom: 16px",
		"z-index: 2100",
		"padding: 7px 12px",
		"border-radius: 6px",
		"border: 1px solid #1f7a3d",
		"background: #ffffff",
		"color: #1f7a3d",
		"font-size: 12px",
		"font-weight: 600",
		"cursor: pointer",
		"display: none",
	].join(";");
	el.setAttribute("aria-label", translate("Reprint last receipt"));
	el.style.display = "none";
	(doc.body || doc.documentElement)?.appendChild?.(el);

	let destroyed = false;
	let busy = false;

	async function refresh() {
		if (destroyed) return false;
		let visible = false;
		try {
			const meta = await outbox?.getMeta?.("last_receipt");
			visible = Boolean(meta && meta.uuid);
		} catch {
			visible = false;
		}
		el.style.display = visible ? "block" : "none";
		el.setAttribute?.("aria-hidden", visible ? "false" : "true");
		return visible;
	}

	async function onClick() {
		if (destroyed || busy) return;
		busy = true;
		try {
			const meta = await outbox?.getMeta?.("last_receipt");
			if (!meta?.uuid) return;
			const count = await outbox.incrementReprint(meta.uuid);
			const entry = await outbox.getEntry(meta.uuid);
			if (!entry) return;
			const copy = typeof getCopy === "function" ? getCopy() : getCopy;
			const html = renderTillReceipt(entry, copy, { copyNo: count });
			if (typeof print === "function") print(html);
		} catch (error) {
			console.error("[pos_outbox] reprint failed", error);
		} finally {
			busy = false;
		}
	}

	el.addEventListener?.("click", onClick);
	refresh();

	return {
		element: el,
		refresh,
		destroy() {
			destroyed = true;
			el.removeEventListener?.("click", onClick);
			el.remove?.();
		},
	};
}
