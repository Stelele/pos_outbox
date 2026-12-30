import { describe, expect, it, vi } from "vitest";

import {
	blockersHtml,
	installClosingEscape,
} from "../../pos_outbox/public/js/pos_outbox/closing_escape.js";

function makeFrappe(options = {}) {
	const handlers = {};
	const calls = [];
	const printed = [];
	const dialogs = [];
	class Dialog {
		constructor(opts) {
			this.opts = opts;
			this.hide = vi.fn();
			this.show = vi.fn();
			dialogs.push(this);
		}
	}
	const frappe = {
		session: { user: options.user || "manager@example.com" },
		user: { has_role: vi.fn(() => options.manager !== false) },
		msgprint: vi.fn((data) => printed.push(data)),
		ui: {
			form: {
				on: vi.fn((doctype, handler) => {
					handlers[doctype] = handler;
				}),
			},
			Dialog,
		},
		call: vi.fn(({ method, args, callback, error }) => {
			calls.push({ method, args });
			if (method === "pos_outbox.api.actions.closing_blockers") {
				callback({
					message: options.blockers || {
						clear: false,
						blocking: [
							{
								device: "dev-659",
								code: "T659",
								reason: "Till T659 last seen never — has not confirmed it stopped selling",
							},
						],
					},
				});
				return;
			}
			if (method === "pos_outbox.api.actions.close_without_device") {
				if (options.failClose) {
					error?.({ message: "Not permitted" });
					return;
				}
				if (options.failCloseWith) {
					error?.(options.failCloseWith);
					return;
				}
				if (
					options.failOnceDevice &&
					args.device === options.failOnceDevice &&
					!options.__failedOnce
				) {
					options.__failedOnce = true;
					error?.({ message: "Temporary failure" });
					return;
				}
				callback?.({ message: null });
			}
		}),
	};
	return { frappe, handlers, calls, printed, dialogs };
}

function makeFrm(overrides = {}) {
	const buttons = {};
	return {
		doc: { docstatus: 0, pos_opening_entry: "POS-OPE-1" },
		add_custom_button: vi.fn((label, fn) => {
			buttons[label] = fn;
		}),
		buttons,
		...overrides,
	};
}

describe("closing escape on POS Closing Entry", () => {
	it("adds a Close without till button only for managers on a draft closing with an opening", () => {
		const { frappe, handlers } = makeFrappe();
		const result = installClosingEscape(frappe);
		expect(result.installed).toBe(true);

		const frm = makeFrm();
		handlers["POS Closing Entry"].refresh(frm);
		expect(frm.add_custom_button).toHaveBeenCalledTimes(1);
		expect(frm.buttons["Close without till"]).toBeTypeOf("function");

		const submitted = makeFrm({ doc: { docstatus: 1, pos_opening_entry: "POS-OPE-1" } });
		handlers["POS Closing Entry"].refresh(submitted);
		expect(submitted.add_custom_button).not.toHaveBeenCalled();

		const noOpening = makeFrm({ doc: { docstatus: 0 } });
		handlers["POS Closing Entry"].refresh(noOpening);
		expect(noOpening.add_custom_button).not.toHaveBeenCalled();

		const nonManager = makeFrappe({ manager: false });
		installClosingEscape(nonManager.frappe);
		const blocked = makeFrm();
		nonManager.handlers["POS Closing Entry"].refresh(blocked);
		expect(blocked.add_custom_button).not.toHaveBeenCalled();
	});

	it("lists blocking tills and releases each with the note, then tells the user to submit again", async () => {
		const { frappe, handlers, calls, printed, dialogs } = makeFrappe();
		installClosingEscape(frappe);
		const frm = makeFrm();
		handlers["POS Closing Entry"].refresh(frm);

		frm.buttons["Close without till"]();
		expect(calls[0]).toEqual({
			method: "pos_outbox.api.actions.closing_blockers",
			args: { opening_entry: "POS-OPE-1" },
		});
		expect(dialogs).toHaveLength(1);
		const dialog = dialogs[0];
		expect(dialog.opts.fields[0].options).toContain("Till T659");
		expect(dialog.show).toHaveBeenCalled();

		await dialog.opts.primary_action({ note: "  T659 is a dead test browser  " });
		const releases = calls.filter(
			(item) => item.method === "pos_outbox.api.actions.close_without_device"
		);
		expect(releases).toEqual([
			{
				method: "pos_outbox.api.actions.close_without_device",
				args: {
					opening_entry: "POS-OPE-1",
					device: "dev-659",
					note: "T659 is a dead test browser",
				},
			},
		]);
		expect(dialog.hide).toHaveBeenCalled();
		expect(printed[0].title).toBe("Tills released");
		expect(printed[0].message).toContain("T659");
	});

	it("requires a note and keeps the dialog open when it is empty", async () => {
		const { frappe, handlers, calls, dialogs } = makeFrappe();
		installClosingEscape(frappe);
		const frm = makeFrm();
		handlers["POS Closing Entry"].refresh(frm);
		frm.buttons["Close without till"]();

		const dialog = dialogs[0];
		await dialog.opts.primary_action({ note: "   " });
		expect(
			calls.filter((item) => item.method.endsWith("close_without_device"))
		).toHaveLength(0);
		expect(dialog.hide).not.toHaveBeenCalled();
	});

	it("keeps the dialog open and reports the reason when releasing fails", async () => {
		const { frappe, handlers, printed, dialogs } = makeFrappe({ failClose: true });
		installClosingEscape(frappe);
		const frm = makeFrm();
		handlers["POS Closing Entry"].refresh(frm);
		frm.buttons["Close without till"]();

		const dialog = dialogs[0];
		await dialog.opts.primary_action({ note: "Till is dead" });
		expect(dialog.hide).not.toHaveBeenCalled();
		expect(printed[0].title).toBe("Close without till failed");
		expect(printed[0].message).toContain("Not permitted");
	});

	it("reports a clear closing without opening the dialog", () => {
		const { frappe, handlers, dialogs, printed } = makeFrappe({
			blockers: { clear: true, blocking: [] },
		});
		installClosingEscape(frappe);
		const frm = makeFrm();
		handlers["POS Closing Entry"].refresh(frm);
		frm.buttons["Close without till"]();
		expect(dialogs).toHaveLength(0);
		expect(printed[0].title).toBe("Closing is not blocked");
	});

	it("skips tills already released when retrying after a partial failure", async () => {
		const blockers = {
			clear: false,
			blocking: [
				{ device: "dev-1", code: "T1", reason: "Till T1 blocked" },
				{ device: "dev-2", code: "T2", reason: "Till T2 blocked" },
			],
		};
		const { frappe, handlers, calls, printed, dialogs } = makeFrappe({
			blockers,
			failOnceDevice: "dev-2",
		});
		installClosingEscape(frappe);
		const frm = makeFrm();
		handlers["POS Closing Entry"].refresh(frm);
		frm.buttons["Close without till"]();

		const dialog = dialogs[0];
		await dialog.opts.primary_action({ note: "Both tills are dead" });
		expect(dialog.hide).not.toHaveBeenCalled();
		expect(printed[0].title).toBe("Close without till failed");
		expect(printed[0].message).toContain("Released T1");
		expect(printed[0].message).toContain("Temporary failure");

		await dialog.opts.primary_action({ note: "Both tills are dead" });
		const releases = calls.filter(
			(item) => item.method === "pos_outbox.api.actions.close_without_device"
		);
		expect(releases.map((item) => item.args.device)).toEqual([
			"dev-1",
			"dev-2",
			"dev-2",
		]);
		expect(releases.every((item) => item.args.note === "Both tills are dead")).toBe(true);
		expect(dialog.hide).toHaveBeenCalled();
		expect(printed[1].title).toBe("Tills released");
		expect(printed[1].message).toContain("T1, T2");
	});

	it("shows the Frappe server message from _server_messages", async () => {
		const { frappe, handlers, printed, dialogs } = makeFrappe({
			failCloseWith: {
				responseJSON: {
					_server_messages: JSON.stringify([
						JSON.stringify({ message: "Not permitted: <b>only managers</b>" }),
					]),
				},
			},
		});
		installClosingEscape(frappe);
		const frm = makeFrm();
		handlers["POS Closing Entry"].refresh(frm);
		frm.buttons["Close without till"]();

		const dialog = dialogs[0];
		await dialog.opts.primary_action({ note: "Till is dead" });
		expect(dialog.hide).not.toHaveBeenCalled();
		expect(printed[0].message).toContain("Not permitted: only managers");
	});

	it("escapes blocker text in the dialog html", () => {
		const html = blockersHtml([{ reason: "Till <b>T1</b> & more" }]);
		expect(html).toContain("&lt;b&gt;T1&lt;/b&gt; &amp; more");
		expect(html).not.toContain("<b>");
	});
});
