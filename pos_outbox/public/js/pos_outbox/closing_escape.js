/**
 * "Close without till" escape hatch on the POS Closing Entry form.
 *
 * The closing gate (design §5.11, decision 20) blocks a session until every
 * till confirms it stopped selling. A dead till (lost laptop, cleared browser
 * profile) can never confirm, so a manager needs the documented escape hatch:
 * release the till with a mandatory note before closing the session.
 */

const MANAGER_ROLES = ["Accounts Manager", "System Manager"];

function translate(text, args) {
	if (typeof globalThis.__ === "function") return globalThis.__(text, args);
	if (!args) return text;
	return args.reduce((out, value, index) => out.replace(`{${index}}`, String(value)), text);
}

export function escapeHtml(value) {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export function blockersHtml(blockers) {
	const rows = (blockers || []).map((item) => `<li>${escapeHtml(item.reason)}</li>`).join("");
	return (
		"<p>" +
		escapeHtml(
			translate(
				"These tills have not confirmed they stopped selling. Releasing a till records your name and note. Any late sales from it become held sales you can post into the next session."
			)
		) +
		`</p><ul style="padding-left: 20px">${rows}</ul>`
	);
}

function isManager(frappe) {
	try {
		if (frappe.session?.user === "Administrator") return true;
		return Boolean(frappe.user?.has_role?.(MANAGER_ROLES));
	} catch {
		return false;
	}
}

function callServer(frappe, method, args) {
	return new Promise((resolve, reject) => {
		frappe.call({
			method,
			args,
			callback: (response) => resolve(response),
			error: (error) => reject(error),
		});
	});
}

function serverMessages(response) {
	const raw = response?._server_messages;
	if (!raw) return [];
	let list = raw;
	if (typeof raw === "string") {
		try {
			list = JSON.parse(raw);
		} catch {
			return [];
		}
	}
	if (!Array.isArray(list)) return [];
	const messages = [];
	for (const item of list) {
		let parsed = item;
		if (typeof item === "string") {
			try {
				parsed = JSON.parse(item);
			} catch {
				parsed = item;
			}
		}
		const text = String(parsed?.message ?? parsed ?? "").replace(/<[^>]*>/g, "");
		if (text) messages.push(text);
	}
	return messages;
}

function errorMessage(error) {
	if (!error) return translate("Request failed");
	if (typeof error === "string") return error;
	const response = error.responseJSON || error.response || null;
	const messages = serverMessages(response);
	if (messages.length) return messages.join("\n");
	if (response?.message) return String(response.message);
	return error.message || error.statusText || translate("Request failed");
}

export function installClosingEscape(frappe, options = {}) {
	if (!frappe?.ui?.form?.on) return { installed: false };
	const translate_ = options.translate || translate;

	function blockerLabel(item) {
		return item.code || item.device;
	}

	async function releaseAll(openingEntry, remaining, note) {
		while (remaining.length) {
			const item = remaining[0];
			await callServer(frappe, "pos_outbox.api.actions.close_without_device", {
				opening_entry: openingEntry,
				device: item.device,
				note,
			});
			remaining.shift();
		}
	}

	function openDialog(frm) {
		const openingEntry = frm?.doc?.pos_opening_entry;
		if (!openingEntry) return;
		frappe.call({
			method: "pos_outbox.api.actions.closing_blockers",
			args: { opening_entry: openingEntry },
			callback: (response) => {
				const result = response?.message || {};
				const blockers = result.blocking || [];
				const remaining = [...blockers];
				if (result.clear || !blockers.length) {
					frappe.msgprint({
						title: translate_("Closing is not blocked"),
						message: translate_("Every till has confirmed it stopped selling."),
						indicator: "green",
					});
					return;
				}
				const dialog = new frappe.ui.Dialog({
					title: translate_("Close without till"),
					fields: [
						{
							fieldtype: "HTML",
							fieldname: "blockers",
							options: blockersHtml(blockers),
						},
						{
							fieldtype: "Small Text",
							fieldname: "note",
							label: translate_("Reason (required)"),
							reqd: 1,
						},
					],
					primary_action_label: translate_("Close without these tills"),
					primary_action: async (values) => {
						const note = String(values?.note || "").trim();
						if (!note) {
							frappe.msgprint(
								translate_("A note is required to close without a till.")
							);
							return;
						}
						// Keep the dialog open on failure so the note is not lost.
						// Released tills leave `remaining`, so a retry skips them.
						try {
							await releaseAll(openingEntry, remaining, note);
						} catch (error) {
							const released = blockers.slice(0, blockers.length - remaining.length);
							const detail = errorMessage(error);
							const message = released.length
								? translate_("Released {0}. Could not release the rest: {1}", [
										released.map(blockerLabel).join(", "),
										detail,
								  ])
								: translate_("Could not release the till: {0}", [detail]);
							frappe.msgprint({
								title: translate_("Close without till failed"),
								message,
								indicator: "red",
							});
							return;
						}
						dialog.hide();
						frappe.msgprint({
							title: translate_("Tills released"),
							message: translate_(
								"Closed without {0}. Submit the closing entry again to finish closing the session.",
								[blockers.map(blockerLabel).join(", ")]
							),
							indicator: "green",
						});
					},
				});
				dialog.show();
			},
			error: (error) => {
				frappe.msgprint({
					title: translate_("Could not read closing blockers"),
					message: errorMessage(error),
					indicator: "red",
				});
			},
		});
	}

	frappe.ui.form.on("POS Closing Entry", {
		refresh(frm) {
			if (!frm?.doc || frm.doc.docstatus !== 0 || !frm.doc.pos_opening_entry) return;
			if (!isManager(frappe)) return;
			frm.add_custom_button?.(translate_("Close without till"), () => openDialog(frm));
		},
	});
	return { installed: true, openDialog };
}
