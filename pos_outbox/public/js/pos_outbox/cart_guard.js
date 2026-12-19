/**
 * Serialises cart mutations, mirrors the local cart and catches scanner input
 * while the POS is resetting for a new invoice.
 */

const RESET_REPLAY_DELAY_MS = 400;
const SEARCH_RESULT_TIMEOUT_MS = 10000;

function clone(value) {
	try {
		return JSON.parse(JSON.stringify(value));
	} catch {
		return null;
	}
}

function wait(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function childDoctypeFor(fieldname, parentDoctype) {
	if (fieldname === "items") return `${parentDoctype} Item`;
	if (fieldname === "payments") return "Sales Invoice Payment";
	if (fieldname === "taxes") return "Sales Taxes and Charges";
	return undefined;
}

function applySnapshotToDoc(target, saved) {
	if (!target || !saved) return false;
	const currentName = target.name;
	const parentDoctype = saved.doctype || target.doctype || "POS Invoice";
	for (const key of Object.keys(target)) {
		if (key === "doctype") continue;
		delete target[key];
	}
	Object.assign(target, clone(saved) || {});
	target.name = currentName;
	target.doctype = parentDoctype;
	target.__islocal = 1;
	target.__unsaved = 1;
	for (const fieldname of ["items", "payments", "taxes"]) {
		if (!Array.isArray(target[fieldname])) continue;
		for (const row of target[fieldname]) {
			if (!row || typeof row !== "object") continue;
			row.parent = currentName;
			row.parenttype = parentDoctype;
			row.parentfield = fieldname;
			if (!row.doctype) row.doctype = childDoctypeFor(fieldname, parentDoctype);
			if (row.name) {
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
	if (globalThis.locals) {
		globalThis.locals[parentDoctype] = globalThis.locals[parentDoctype] || {};
		globalThis.locals[parentDoctype][target.name] = target;
	}
	return true;
}

export function createCartGuard({ outbox } = {}) {
	const doc = globalThis.document;
	const win = globalThis.window;

	let chain = Promise.resolve();
	let runningReplay = null;

	let resetting = false;
	let resetContext = null;
	let resetTimer = null;
	let typedBuffer = "";
	let pendingInput = "";
	let lastKeyAt = 0;
	const pendingScans = [];
	let restoredOnce = false;

	function enqueue(fn) {
		const run = () => Promise.resolve().then(fn);
		const next = chain.then(run, run);
		chain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	function clearPendingScans() {
		typedBuffer = "";
		pendingInput = "";
		pendingScans.length = 0;
	}

	function bufferScan(code) {
		if (code === null || code === undefined) return;
		const value = String(code).trim();
		if (!value) return;
		pendingScans.push(value);
	}

	function onKeydown(event) {
		if (!resetting) return;
		if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
		const target = event.target;
		const isSearchInput =
			target && typeof target.matches === "function" && target.matches(".search-field input");
		const isEditable =
			target &&
			(target.tagName === "INPUT" ||
				target.tagName === "TEXTAREA" ||
				target.tagName === "SELECT" ||
				target.isContentEditable);
		if (isEditable && !isSearchInput) return;

		if (event.key === "Enter") {
			lastKeyAt = Date.now();
			if (typedBuffer) {
				bufferScan(typedBuffer);
				typedBuffer = "";
				pendingInput = "";
			} else if (pendingInput) {
				bufferScan(pendingInput);
				pendingInput = "";
			}
			event.preventDefault();
			event.stopImmediatePropagation();
			return;
		}
		if (event.key === "Backspace") {
			lastKeyAt = Date.now();
			typedBuffer = typedBuffer.slice(0, -1);
			event.preventDefault();
			event.stopImmediatePropagation();
			return;
		}
		if (typeof event.key === "string" && event.key.length === 1) {
			lastKeyAt = Date.now();
			typedBuffer += event.key;
			pendingInput = typedBuffer;
			event.preventDefault();
			event.stopImmediatePropagation();
		}
	}

	function onInput(event) {
		if (!resetting) return;
		const target = event.target;
		if (!target || typeof target.matches !== "function") return;
		if (!target.matches(".search-field input")) return;
		if (target.value) {
			pendingInput = target.value;
			lastKeyAt = Date.now();
		}
	}

	if (doc && typeof doc.addEventListener === "function") {
		doc.addEventListener("keydown", onKeydown, true);
		doc.addEventListener("input", onInput, true);
	}

	function beginReset(context = {}) {
		resetting = true;
		clearTimeout(resetTimer);
		typedBuffer = "";
		pendingInput = "";
		resetContext = {
			selector:
				typeof context.selector === "function"
					? context.selector
					: context.selector,
			getItems:
				typeof context.getItems === "function" ? context.getItems : null,
			itemsBefore:
				typeof context.getItems === "function" ? Number(context.getItems()) || 0 : null,
		};
	}

	function currentSelector(ctx) {
		if (!ctx) return null;
		if (typeof ctx.selector === "function") {
			try {
				return ctx.selector();
			} catch {
				return null;
			}
		}
		return ctx.selector || null;
	}

	function endReset(selectorOrProvider, delay = RESET_REPLAY_DELAY_MS) {
		const ctx = {
			...(resetContext || {}),
			...(selectorOrProvider !== undefined ? { selector: selectorOrProvider } : {}),
		};
		clearTimeout(resetTimer);
		const schedule = (waitMs) => {
			resetTimer = setTimeout(async () => {
				if (resetting && (typedBuffer || Date.now() - lastKeyAt < 160)) {
					// A scan is still being typed; keep capturing until it finishes.
					schedule(100);
					return;
				}
				resetTimer = null;
				resetting = false;
				const itemsNow =
					ctx.getItems !== null && ctx.getItems !== undefined
						? Number(ctx.getItems()) || 0
						: null;
				const alreadyAdded =
					ctx.itemsBefore !== null &&
					ctx.itemsBefore !== undefined &&
					itemsNow !== null &&
					itemsNow > ctx.itemsBefore;
				if (alreadyAdded) {
					clearPendingScans();
				} else if (pendingInput && !pendingScans.includes(pendingInput)) {
					pendingScans.push(pendingInput);
				}
				pendingInput = "";
				typedBuffer = "";
				resetContext = null;
				const selector = currentSelector(ctx);
				if (selector) await replayScans(selector);
			}, waitMs);
			return resetTimer;
		};
		return schedule(delay);
	}

	async function waitForResult(selector, code) {
		const deadline = Date.now() + SEARCH_RESULT_TIMEOUT_MS;
		while (Date.now() < deadline) {
			const container = selector?.$items_container;
			const wrappers = container?.find
				? [...container.find(".item-wrapper")]
				: [...(doc?.querySelectorAll(".item-wrapper") || [])];
			if (wrappers.length) {
				const exact = wrappers.find(
					(el) =>
						(el.getAttribute && el.getAttribute("data-item-code")) === code ||
						el.dataset?.itemCode === code,
				);
				if (exact) return exact;
				if (wrappers.length === 1) return wrappers[0];
			}
			await wait(100);
		}
		return null;
	}

	async function waitForIdle(timeoutMs) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const count = Number(globalThis.frappe?.request?.ajax_count) || 0;
			if (count === 0) return true;
			await wait(100);
		}
		return false;
	}

	async function replayOne(selector, code) {
		if (!selector) return false;
		await waitForVisible(selector, 5000);
		await waitForIdle(6000);
		// Never click a row left over from the previous cart's item list.
		try {
			selector.$items_container?.html?.("");
		} catch {
			// Ignore container replacement.
		}
		if (typeof selector.set_search_value === "function") {
			selector.set_search_value(code);
		} else if (selector.search_field?.$input?.length) {
			$(selector.search_field.$input[0]).val(code).trigger("input");
		} else {
			return false;
		}
		const wrapper = await waitForResult(selector, code);
		if (!wrapper) {
			try {
				selector.set_search_value?.("");
			} catch {
				// Search field may already be gone.
			}
			return false;
		}
		wrapper.click();
		await Promise.resolve();
		await chain;
		try {
			selector.set_search_value?.("");
		} catch {
			// Ignore a field that has since been replaced.
		}
		return true;
	}

	async function waitForVisible(selector, timeoutMs) {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			try {
				if (!selector?.$component || selector.$component.is(":visible")) return true;
			} catch {
				return true;
			}
			await wait(100);
		}
		return false;
	}

	async function replayScans(selector) {
		if (runningReplay) await runningReplay.catch(() => {});
		if (!selector) return [];
		const codes = pendingScans.splice(0);
		if (pendingInput && !codes.includes(pendingInput)) {
			codes.push(pendingInput);
			pendingInput = "";
		}
		const results = [];
		runningReplay = (async () => {
			for (const code of codes) {
				results.push(await replayOne(selector, code));
			}
		})();
		await runningReplay.catch(() => {});
		runningReplay = null;
		return results;
	}

	function mirror(docToMirror) {
		if (!outbox) return Promise.resolve();
		let snapshot = null;
		if (
			docToMirror &&
			!docToMirror.docstatus &&
			(docToMirror.__islocal || docToMirror.__unsaved) &&
			Array.isArray(docToMirror.items) &&
			docToMirror.items.length
		) {
			snapshot = clone(docToMirror);
		}
		return outbox.saveCart(snapshot).catch((error) => {
			console.error("[pos_outbox] could not mirror cart", error);
		});
	}

	async function restore(controller) {
		if (restoredOnce) return false;
		if (!outbox) return false;
		const frm = controller?.frm;
		if (!frm || !frm.doc) return false;
		let saved = null;
		try {
			saved = await outbox.loadCart();
		} catch (error) {
			console.error("[pos_outbox] could not load mirrored cart", error);
			return false;
		}
		if (!saved || !Array.isArray(saved.items) || !saved.items.length) {
			restoredOnce = true;
			return false;
		}
		if (Array.isArray(frm.doc.items) && frm.doc.items.length) {
			restoredOnce = true;
			return false;
		}
		if (
			saved.pos_profile &&
			controller.pos_profile &&
			saved.pos_profile !== controller.pos_profile
		) {
			restoredOnce = true;
			return false;
		}
		restoredOnce = true;
		applySnapshotToDoc(frm.doc, saved);
		try {
			frm.refresh_fields?.();
			controller.cart?.load_invoice?.();
			controller.payment?.update_totals_section?.(frm.doc);
			controller.cart?.update_totals_section?.(frm);
		} catch (error) {
			console.error("[pos_outbox] could not re-render restored cart", error);
		}
		return true;
	}

	function destroy() {
		clearTimeout(resetTimer);
		if (doc && typeof doc.removeEventListener === "function") {
			doc.removeEventListener("keydown", onKeydown, true);
			doc.removeEventListener("input", onInput, true);
		}
	}

	return {
		enqueue,
		bufferScan,
		replayScans,
		mirror,
		restore,
		beginReset,
		endReset,
		destroy,
		isResetting: () => resetting,
	};
}
