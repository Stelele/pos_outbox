/**
 * POS-scoped `frappe.call` transport wrapper.
 *
 * While `isActive()` (POS route + lifecycle flag), wraps `frappe.call` to:
 * - abort calls that exceed a class-based client timeout (item / read / default),
 * - retry allow-listed reads up to 3 times with backoff + jitter on connectivity
 *   failures only (writes and unknown methods are never retried),
 * - honour the jqXHR contract (`then`, `done`, `fail`, `always`, `abort`) and
 *   invoke the caller's `callback` / `error` / `always` exactly once,
 * - report every outcome to `Health`,
 * - suppress the native "Connection Lost" per-call toast in favour of the chip.
 */

import { classifyFailure } from "./classify.js";

export const DEFAULT_TIMEOUTS = { item: 3000, read: 15000, default: 30000 };

export const READ_ALLOW_LIST = new Set([
	"erpnext.selling.page.point_of_sale.point_of_sale.get_items",
	"erpnext.selling.page.point_of_sale.point_of_sale.get_past_order_list",
	"erpnext.stock.get_item_details.get_item_details",
	"erpnext.stock.get_item_details.apply_price_list",
	"erpnext.accounts.doctype.pricing_rule.pricing_rule.apply_pricing_rule",
	"erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability",
	"frappe.client.get",
	"frappe.client.get_value",
	"frappe.client.get_list",
	"run_doc_method",
]);

export const ITEM_METHODS = new Set([
	"erpnext.selling.page.point_of_sale.point_of_sale.get_items",
	"erpnext.stock.get_item_details.get_item_details",
	"erpnext.stock.get_item_details.apply_price_list",
	"erpnext.accounts.doctype.pricing_rule.pricing_rule.apply_pricing_rule",
	"erpnext.accounts.doctype.pos_invoice.pos_invoice.get_stock_availability",
	"run_doc_method",
]);

const RUN_DOC_METHOD_ALLOWED = "process_item_selection";
const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 4000;
const RECORDABLE_HEALTH_KINDS = new Set(["success", "connectivity", "server_busy", "auth"]);

function normalizeAllowList(readAllowList) {
	if (typeof readAllowList === "function") {
		return { predicate: readAllowList, entries: null };
	}
	if (readAllowList === null || readAllowList === undefined) {
		return { predicate: null, entries: new Set() };
	}
	if (typeof readAllowList === "string") {
		return { predicate: null, entries: new Set([readAllowList]) };
	}
	const entries = new Set();
	if (typeof readAllowList?.[Symbol.iterator] === "function") {
		for (const entry of readAllowList) entries.add(entry);
		return { predicate: null, entries };
	}
	if (typeof readAllowList === "object") {
		for (const [method, docMethods] of Object.entries(readAllowList)) {
			if (docMethods === true || docMethods === undefined) {
				entries.add(method);
			} else if (Array.isArray(docMethods)) {
				for (const docMethod of docMethods) entries.add(`${method}:${docMethod}`);
			} else if (typeof docMethods === "string") {
				entries.add(`${method}:${docMethods}`);
			}
		}
	}
	return { predicate: null, entries };
}

function isAllowListed(allow, method, docMethod) {
	if (!method) return false;
	if (allow.predicate) return Boolean(allow.predicate({ method, docMethod }));
	const entries = allow.entries;
	if (method === "run_doc_method") {
		if (entries.has(`${method}:${docMethod}`)) return true;
		return docMethod === RUN_DOC_METHOD_ALLOWED && entries.has("run_doc_method");
	}
	return entries.has(method);
}

function isDocMethodCall(method, docMethod) {
	return method === "run_doc_method" && docMethod === RUN_DOC_METHOD_ALLOWED;
}

function timeoutClassFor(method, docMethod, allow, timeouts) {
	const item =
		ITEM_METHODS.has(method) &&
		(method !== "run_doc_method" || isDocMethodCall(method, docMethod));
	if (item) return timeouts.item ?? DEFAULT_TIMEOUTS.item;
	if (isAllowListed(allow, method, docMethod)) return timeouts.read ?? DEFAULT_TIMEOUTS.read;
	return timeouts.default ?? DEFAULT_TIMEOUTS.default;
}

function normalizeCall(callArgs) {
	let opts;
	if (typeof callArgs[0] === "string") {
		opts = {
			method: callArgs[0],
			args: callArgs[1],
			callback: callArgs[2],
			headers: callArgs[3],
		};
	} else {
		opts = { ...(callArgs[0] ?? {}) };
	}

	const callback = typeof opts.callback === "function" ? opts.callback : null;
	const error = typeof opts.error === "function" ? opts.error : null;
	const always = typeof opts.always === "function" ? opts.always : null;

	let method = null;
	let docMethod = null;
	if (opts.doc) {
		method = "run_doc_method";
		docMethod = opts.method ?? null;
	} else if (opts.module && opts.page && opts.method) {
		method = `${opts.module}.page.${opts.page}.${opts.page}.${opts.method}`;
	} else if (opts.method) {
		method = opts.method;
		if (method === "run_doc_method") docMethod = opts.args?.method ?? null;
	} else if (opts.cmd) {
		method = opts.cmd;
	} else if (opts.args?.cmd) {
		method = opts.args.cmd;
	}

	const forwarded = { ...opts };
	delete forwarded.callback;
	delete forwarded.error;
	delete forwarded.always;

	return {
		forwarded,
		method,
		docMethod,
		args: forwarded.args ?? null,
		opts: forwarded,
		callback,
		error,
		always,
	};
}

function normalizeFailure(args) {
	const first = args[0];
	const obj = first && typeof first === "object" ? first : {};
	let responseText = "";
	if (typeof obj.responseText === "string") {
		responseText = obj.responseText;
	} else if (typeof first === "string") {
		responseText = first;
	} else if (typeof args[2] === "string") {
		responseText = args[2];
	} else if (typeof first?.message === "string") {
		responseText = first.message;
	}

	const responseJSON = obj.responseJSON;
	let excType = obj.exc_type ?? responseJSON?.exc_type;
	if (!excType && responseText) {
		try {
			excType = JSON.parse(responseText)?.exc_type;
		} catch {
			// Response body is not JSON; classifyFailure uses the raw text.
		}
	}

	return {
		status: typeof obj.status === "number" ? obj.status : undefined,
		responseText,
		responseJSON,
		exc_type: excType,
		timedOut: Boolean(obj.timedOut),
		aborted: Boolean(obj.aborted),
		xhr: first,
	};
}

function retryDelay(index) {
	const cap = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * 2 ** index);
	return Math.floor(Math.random() * cap);
}

function invokeSafely(fn, args) {
	if (typeof fn !== "function") return;
	try {
		fn(...args);
	} catch (err) {
		// A broken UI callback must not prevent settlement or `always`.
		console.error(err);
	}
}

export function installTransport({
	frappe,
	health,
	isActive,
	readAllowList,
	timeouts = DEFAULT_TIMEOUTS,
	offlineResponder = null,
}) {
	const originalCall = frappe.call;
	const allow = normalizeAllowList(readAllowList);
	const timeoutConfig = { ...DEFAULT_TIMEOUTS, ...(timeouts ?? {}) };

	function handledByResponder(call) {
		if (
			!offlineResponder ||
			typeof offlineResponder.handles !== "function" ||
			typeof offlineResponder.respond !== "function"
		) {
			return false;
		}
		try {
			return Boolean(offlineResponder.handles(call));
		} catch {
			return false;
		}
	}

	function responderHasCopy() {
		if (!offlineResponder) return false;
		if (typeof offlineResponder.hasCopy !== "function") return true;
		try {
			return Boolean(offlineResponder.hasCopy());
		} catch {
			return false;
		}
	}

	function recordHealth(kind) {
		if (!health || typeof health.record !== "function") return;
		if (!RECORDABLE_HEALTH_KINDS.has(kind)) return;
		health.record(kind);
	}

	function callOriginal(forwarded) {
		const hasIsOnline = typeof frappe.is_online === "function";
		const originalIsOnline = frappe.is_online;
		if (hasIsOnline) {
			// Suppress the native per-call "Connection Lost" toast while active.
			frappe.is_online = () => true;
		}
		try {
			return originalCall.call(frappe, forwarded);
		} finally {
			if (hasIsOnline) frappe.is_online = originalIsOnline;
		}
	}

	function holdServerCall() {
		const req = frappe?.request;
		if (!req || typeof req.ajax_count !== "number") return () => {};
		req.ajax_count += 1;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			req.ajax_count = Math.max(0, req.ajax_count - 1);
			if (req.ajax_count === 0) {
				const callbacks = req.waiting_for_ajax || [];
				req.waiting_for_ajax = [];
				for (const callback of callbacks) {
					try {
						callback();
					} catch {
						// A waiting callback must not break settlement.
					}
				}
			}
		};
	}

	function executeCall(callArgs) {
		const { forwarded, method, docMethod, args, opts, callback, error, always } =
			normalizeCall(callArgs);
		const responderCall = { method, docMethod, args, opts };
		const retryable = isAllowListed(allow, method, docMethod);
		const timeoutMs = timeoutClassFor(method, docMethod, allow, timeoutConfig);
		// Hold the server-call counter across retry gaps too, so
		// frappe.after_server_call() cannot resolve between attempts.
		const releaseServerCall = holdServerCall();

		let callDone = false;
		let cancelled = false;
		let retriesUsed = 0;
		let activeXhr = null;
		let activeTimer = null;
		let retryTimer = null;

		let resolveFinal;
		let rejectFinal;
		const finalPromise = new Promise((resolve, reject) => {
			resolveFinal = resolve;
			rejectFinal = reject;
		});
		// Callback-style callers never observe finalPromise; mark rejections handled.
		finalPromise.catch(() => {});

		const settleSuccess = (data, responseText, { record = true, sync = false } = {}) => {
			if (callDone) return;
			callDone = true;
			if (record) recordHealth("success");
			if (
				sync &&
				(data?.docs || data?.docinfo) &&
				typeof frappe.model?.sync === "function"
			) {
				try {
					frappe.model.sync(data);
				} catch (err) {
					console.error(err);
				}
			}
			invokeSafely(callback, [data, responseText]);
			invokeSafely(always, [data]);
			releaseServerCall();
			resolveFinal(data);
		};

		const settleFailure = (failure) => {
			if (callDone) return;
			callDone = true;
			invokeSafely(error, [failure]);
			invokeSafely(always, [failure]);
			releaseServerCall();
			rejectFinal(failure);
		};

		const onAttemptFailure = (failure) => {
			if (callDone || cancelled) return;
			const kind = classifyFailure(failure);
			recordHealth(kind);
			if (retryable && kind === "connectivity" && retriesUsed < MAX_RETRIES) {
				const index = retriesUsed;
				retriesUsed += 1;
				retryTimer = setTimeout(() => {
					retryTimer = null;
					startAttempt();
				}, retryDelay(index));
				return;
			}
			if (
				kind === "connectivity" &&
				ITEM_METHODS.has(method) &&
				handledByResponder(responderCall) &&
				responderHasCopy()
			) {
				localRespond(true);
				return;
			}
			settleFailure(failure);
		};

		const startAttempt = () => {
			if (callDone || cancelled) return;
			let attemptDone = false;

			const finishAttemptFailure = (failure) => {
				if (attemptDone || cancelled) return;
				attemptDone = true;
				if (activeTimer) {
					clearTimeout(activeTimer);
					activeTimer = null;
				}
				activeXhr = null;
				onAttemptFailure(failure);
			};

			let rawXhr;
			try {
				rawXhr = callOriginal(forwarded);
			} catch (err) {
				finishAttemptFailure({
					status: 0,
					responseText: err?.message ?? String(err),
					exc_type: undefined,
					timedOut: false,
				});
				return;
			}

			if (!rawXhr) {
				finishAttemptFailure({ status: 0, responseText: "", timedOut: false });
				return;
			}

			activeXhr = rawXhr;
			activeTimer = setTimeout(() => {
				if (attemptDone || cancelled) return;
				attemptDone = true;
				activeTimer = null;
				activeXhr = null;
				if (typeof rawXhr.abort === "function") {
					try {
						rawXhr.abort();
					} catch {
						// The attempt is already treated as timed out.
					}
				}
				onAttemptFailure({ status: 0, responseText: "", timedOut: true });
			}, timeoutMs);

			const onSuccess = (data) => {
				if (attemptDone || cancelled) return;
				attemptDone = true;
				if (activeTimer) {
					clearTimeout(activeTimer);
					activeTimer = null;
				}
				activeXhr = null;
				const responseText =
					typeof rawXhr.responseText === "string" ? rawXhr.responseText : "";
				settleSuccess(data, responseText);
			};

			const onFail = (...failArgs) => {
				if (attemptDone || cancelled) return;
				finishAttemptFailure(normalizeFailure(failArgs));
			};

			if (typeof rawXhr.done === "function" && typeof rawXhr.fail === "function") {
				rawXhr.done((data) => onSuccess(data));
				rawXhr.fail((...failArgs) => onFail(...failArgs));
			} else if (typeof rawXhr.then === "function") {
				rawXhr.then(
					(data) => onSuccess(data),
					(err) => onFail(err)
				);
			} else {
				finishAttemptFailure({ status: 0, responseText: "", timedOut: false });
			}
		};

		const abortCall = () => {
			if (callDone || cancelled) return;
			cancelled = true;
			if (activeTimer) {
				clearTimeout(activeTimer);
				activeTimer = null;
			}
			if (retryTimer) {
				clearTimeout(retryTimer);
				retryTimer = null;
			}
			const xhr = activeXhr;
			activeXhr = null;
			if (xhr && typeof xhr.abort === "function") {
				try {
					xhr.abort();
				} catch {
					// Caller-initiated abort still settles the wrapper.
				}
			}
			settleFailure({ status: 0, responseText: "", timedOut: false, aborted: true });
		};

		const withDeferredHelpers = (promise) => {
			promise.done = (fn) => {
				promise.then(
					(value) => {
						if (typeof fn === "function") fn(value);
					},
					() => {}
				);
				return promise;
			};
			promise.fail = (fn) => {
				promise.then(
					() => {},
					(failure) => {
						if (typeof fn === "function") fn(failure);
					}
				);
				return promise;
			};
			promise.always = (fn) => {
				promise.then(
					(value) => {
						if (typeof fn === "function") fn(value);
					},
					(failure) => {
						if (typeof fn === "function") fn(failure);
					}
				);
				return promise;
			};
			return promise;
		};

		const facade = {
			then(onFulfilled, onRejected) {
				return withDeferredHelpers(finalPromise.then(onFulfilled, onRejected));
			},
			catch(onRejected) {
				return withDeferredHelpers(finalPromise.catch(onRejected));
			},
			finally(onFinally) {
				return withDeferredHelpers(finalPromise.finally(onFinally));
			},
			done(fn) {
				finalPromise.then(
					(value) => {
						if (typeof fn === "function") fn(value);
					},
					() => {}
				);
				return facade;
			},
			fail(fn) {
				finalPromise.then(
					() => {},
					(failure) => {
						if (typeof fn === "function") fn(failure);
					}
				);
				return facade;
			},
			always(fn) {
				finalPromise.then(
					(value) => {
						if (typeof fn === "function") fn(value);
					},
					(failure) => {
						if (typeof fn === "function") fn(failure);
					}
				);
				return facade;
			},
			abort() {
				abortCall();
				return facade;
			},
			promise() {
				return facade;
			},
		};

		const localRespond = (provisional) => {
			Promise.resolve()
				.then(() => offlineResponder.respond(responderCall))
				.then((result) => {
					if (callDone || cancelled) return;
					let data;
					if (responderCall.method === "run_doc_method") {
						data = result;
						if (
							provisional &&
							data &&
							typeof data === "object" &&
							!Array.isArray(data)
						) {
							data = { ...data, provisional: true };
						}
					} else {
						let message = result;
						if (
							provisional &&
							message &&
							typeof message === "object" &&
							!Array.isArray(message)
						) {
							message = { ...message, provisional: true };
						}
						data = { message };
					}
					settleSuccess(data, JSON.stringify(data ?? {}), {
						record: false,
						sync: true,
					});
				})
				.catch((err) => {
					if (callDone || cancelled) return;
					const excType = err?.exc_type || "ValidationError";
					const message = err?.message || String(err);
					settleFailure({
						status: 417,
						exc_type: excType,
						message,
						responseText: JSON.stringify({
							exc_type: excType,
							exception: message,
							message,
						}),
					});
				});
		};

		if (health?.state === "offline") {
			if (handledByResponder(responderCall)) {
				localRespond(false);
				return facade;
			}
			const message = `This action needs internet — ${method} is not available offline.`;
			settleFailure({
				status: 0,
				exc_type: "OfflineUnsupported",
				message,
				responseText: JSON.stringify({ exc_type: "OfflineUnsupported", message }),
			});
			return facade;
		}

		startAttempt();
		return facade;
	}

	function wrappedCall(...callArgs) {
		const active = typeof isActive === "function" ? isActive() : true;
		if (!active) {
			return originalCall.apply(frappe, callArgs);
		}
		return executeCall(callArgs);
	}

	frappe.call = wrappedCall;

	return function uninstall() {
		if (frappe.call === wrappedCall) {
			frappe.call = originalCall;
		}
	};
}
