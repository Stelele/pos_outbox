import { describe, expect, it, vi } from "vitest";

import { MSG } from "../../pos_outbox/public/js/pos_outbox/messages.js";
import {
	installReprintButton,
	renderTillReceipt,
} from "../../pos_outbox/public/js/pos_outbox/till_receipt.js";

function makeCopy(overrides = {}) {
	return {
		pos_profile: "Till 1",
		company: {
			name: "Acme",
			company_name: "Acme & Sons",
			address: "1 Main <St>",
			logo: "https://example.test/logo.png?a=1&b=2",
			footer: "Company footer",
			...overrides.company,
		},
		profile: {
			footer: "Keep your bill",
			...overrides.profile,
		},
	};
}

function makeEntry(overrides = {}) {
	return {
		uuid: "entry-uuid-1",
		user: "cashier@example.com",
		till_receipt_no: "T1-000003",
		sale_time: "2026-12-26T10:00:00.000Z",
		pos_profile: "Till 1",
		payload: {
			customer: "CUST-1",
			items: [{ item_name: "Tea", qty: 2, rate: 10 }],
		},
		receipt: {
			customer: "CUST-1",
			customer_name: "A & B <x>",
			cashier: "cashier@example.com",
			pos_profile: "Till 1",
			items: [{ item_name: "Tea <Large>", qty: 2, uom: "Nos", rate: 10, amount: 20 }],
			taxes: [{ description: "VAT 5%", tax_amount: 1 }],
			total: 20,
			grand_total: 22,
			rounded_total: 21,
			rounding_adjustment: -1,
			payments: [{ mode_of_payment: "Cash", amount: 25 }],
			paid_total: 25,
			change: 3,
		},
		...overrides,
	};
}

function makeElement(tag = "div") {
	return {
		tagName: tag.toUpperCase(),
		id: "",
		textContent: "",
		className: "",
		style: {},
		attrs: {},
		listeners: {},
		children: [],
		setAttribute(name, value) {
			this.attrs[name] = String(value);
		},
		getAttribute(name) {
			return this.attrs[name];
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
		async click() {
			for (const cb of [...(this.listeners.click || [])]) await cb({ preventDefault() {} });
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

describe("renderTillReceipt", () => {
	it("renders every required field, banner and footer", () => {
		const html = renderTillReceipt(makeEntry(), makeCopy());
		expect(html).toContain("Acme &amp; Sons");
		expect(html).toContain("1 Main &lt;St&gt;");
		expect(html).toContain("https://example.test/logo.png?a=1&amp;b=2");
		expect(html).toContain("Keep your bill");
		expect(html).toContain("Tea &lt;Large&gt;");
		expect(html).toContain("2");
		expect(html).toContain("10.00");
		expect(html).toContain("20.00");
		expect(html).toContain("VAT 5%");
		expect(html).toContain("1.00");
		expect(html).toContain("22.00");
		expect(html).toContain("21.00");
		expect(html).toContain("Cash");
		expect(html).toContain("25.00");
		expect(html).toContain("3.00");
		expect(html).toContain("cashier@example.com");
		expect(html).toContain("T1-000003");
		expect(html).toContain("Sale time");
		expect(html).toContain("2026");
		expect(html).toContain(MSG.TILL_RECEIPT_BANNER);
		expect(html).toContain(MSG.TILL_RECEIPT_FOOTER);
		expect(html).not.toContain("COPY ");
		expect(html).not.toContain("<script");
	});

	it("escapes customer name and item names", () => {
		const entry = makeEntry();
		entry.receipt.customer_name = "A & B <x>";
		entry.receipt.items[0].item_name = "<script>alert(1)</script>";
		const html = renderTillReceipt(entry, makeCopy());
		expect(html).toContain("A &amp; B &lt;x&gt;");
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(html).not.toContain("<script>alert(1)</script>");
	});

	it("renders COPY n only when copyNo > 0", () => {
		const entry = makeEntry();
		const copy = makeCopy();
		expect(renderTillReceipt(entry, copy, { copyNo: 0 })).not.toContain("COPY ");
		expect(renderTillReceipt(entry, copy, { copyNo: 1 })).toContain("COPY 1");
		const second = renderTillReceipt(entry, copy, { copyNo: 2 });
		expect(second).toContain("COPY 2");
		expect(second).not.toContain("COPY 1");
	});

	it("falls back to payload items without a receipt snapshot", () => {
		const entry = makeEntry({ receipt: undefined });
		const html = renderTillReceipt(entry, makeCopy());
		expect(html).toContain("Tea");
		expect(html).toContain("10.00");
		expect(html).toContain("20.00");
		expect(html).toContain(MSG.TILL_RECEIPT_BANNER);
		expect(html).toContain(MSG.TILL_RECEIPT_FOOTER);
	});
});

describe("installReprintButton", () => {
	it("shows only with last_receipt and prints increasing COPY n on click", async () => {
		const entry = makeEntry();
		const doc = makeDoc();
		const win = { addEventListener: vi.fn(), removeEventListener: vi.fn() };
		let meta = null;
		const outbox = {
			getMeta: vi.fn(async (key) => (key === "last_receipt" ? meta : null)),
			incrementReprint: vi.fn(
				async () => (entry.reprint_count = (entry.reprint_count || 0) + 1)
			),
			getEntry: vi.fn(async (uuid) => (uuid === entry.uuid ? entry : null)),
		};
		const printed = [];
		const button = installReprintButton({
			outbox,
			getCopy: () => makeCopy(),
			doc,
			win,
			print: (html) => printed.push(html),
		});
		await button.refresh();
		expect(button.element.style.display).toBe("none");
		expect(button.element.textContent).toBe("Reprint last receipt");

		meta = { uuid: entry.uuid, at: "2026-12-26T10:00:01.000Z" };
		await button.refresh();
		expect(button.element.style.display).toBe("block");

		await button.element.click();
		await button.element.click();

		expect(outbox.incrementReprint).toHaveBeenCalledTimes(2);
		expect(outbox.incrementReprint).toHaveBeenCalledWith(entry.uuid);
		expect(printed).toHaveLength(2);
		expect(printed[0]).toContain("COPY 1");
		expect(printed[0]).toContain("T1-000003");
		expect(printed[1]).toContain("COPY 2");
		expect(printed[1]).toContain("T1-000003");
		button.destroy();
		expect(button.element.removed).toBe(true);
	});
});
