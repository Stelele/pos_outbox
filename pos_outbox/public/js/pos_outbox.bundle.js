/**
 * Entry bundle for pos_outbox.
 *
 * Loaded on desk boot via app_include_js. Traps erpnext.PointOfSale.Controller
 * assignment so hooks are installed once on the base prototype (chained with
 * other apps such as pos_expenses), then runs the outbox sender, heartbeat,
 * cart guard and status chip while the POS page is active.
 */

import { newId } from "./pos_outbox/uuid.js";
import { Health } from "./pos_outbox/health.js";
import { openOutbox } from "./pos_outbox/outbox_store.js";
import { Sender } from "./pos_outbox/sender.js";
import { installTransport, READ_ALLOW_LIST } from "./pos_outbox/transport.js";
import { MSG } from "./pos_outbox/messages.js";
import { installPosHooks } from "./pos_outbox/pos_hooks.js";
import { createCartGuard } from "./pos_outbox/cart_guard.js";
import { createChip } from "./pos_outbox/chip.js";
import { classifyFailure } from "./pos_outbox/classify.js";

const BUILD = "0.0.1";
const DEVICE_STORAGE_KEY = "pos_outbox.device_uuid";
const SENDER_TIMEOUT_MS = 4500;
const HEARTBEAT_TIMEOUT_MS = 10000;
const REGISTER_TIMEOUT_MS = 10000;
const HEARTBEAT_INTERVAL_MS = 30000;
const REQUIRED_METHODS = [
	"init_payments",
	"save_and_checkout",
	"close_pos",
	"make_new_invoice",
	"on_cart_update",
];
const FINAL_STATUSES = new Set(["accepted", "rejected", "held", "voided", "duplicate_payload"]);

function translate(text, args) {
	if (typeof globalThis.__ === "function") return globalThis.__(text, args);
	if (!args) return text;
	return args.reduce((out, value, index) => out.replace(`{${index}}`, String(value)), text);
}

function compareVersions(a, b) {
	const pa = String(a || "0")
		.split(".")
		.map((part) => parseInt(part, 10) || 0);
	const pb = String(b || "0")
		.split(".")
		.map((part) => parseInt(part, 10) || 0);
	const len = Math.max(pa.length, pb.length);
	for (let i = 0; i < len; i += 1) {
		const diff = (pa[i] || 0) - (pb[i] || 0);
		if (diff !== 0) return diff > 0 ? 1 : -1;
	}
	return 0;
}

function isPosRoute() {
	const path = globalThis.location?.pathname || "";
	if (path.includes("point-of-sale")) return true;
	try {
		if (typeof globalThis.frappe?.get_route_str === "function") {
			return globalThis.frappe.get_route_str() === "point-of-sale";
		}
	} catch {
		// Ignore router inspection failures.
	}
	return false;
}

function showBanner(message) {
	const text = translate(message);
	try {
		globalThis.frappe?.show_alert?.({ message: text, indicator: "red" }, 60);
	} catch {
		// Ignore UI failures.
	}
	if (globalThis.document?.body) {
		let banner = globalThis.document.getElementById("pos-outbox-banner");
		if (!banner) {
			banner = globalThis.document.createElement("div");
			banner.id = "pos-outbox-banner";
			banner.style.cssText =
				"position:fixed;top:0;left:0;right:0;z-index:3000;padding:8px 16px;" +
				"background:#b42318;color:#fff;font-weight:600;text-align:center";
			globalThis.document.body.appendChild(banner);
		}
		banner.textContent = text;
	}
}

function reportSelfCheckFailure(missing) {
	const message = "POS Outbox disabled: this ERPNext version is not supported";
	console.error("[pos_outbox]", message, missing);
	showBanner(message);
	try {
		globalThis.frappe?.call?.("pos_outbox.api.boot.report_self_check_failure", { missing });
	} catch {
		// Best-effort server log.
	}
}

async function fetchTillConfig() {
	let lastError = null;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		try {
			const response = await fetch("/api/method/pos_outbox.api.boot.get_till_config", {
				method: "GET",
				credentials: "same-origin",
				headers: { Accept: "application/json" },
			});
			if (!response.ok) throw new Error(`Till config HTTP ${response.status}`);
			const data = await response.json();
			if (!data?.message || typeof data.message !== "object") {
				throw new Error("Invalid till config response");
			}
			return data.message;
		} catch (error) {
			lastError = error;
			if (attempt < 2) {
				await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
			}
		}
	}
	throw lastError ?? new Error("Could not load POS Outbox configuration");
}

async function rpcFetch(method, args, timeoutMs = SENDER_TIMEOUT_MS) {
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	try {
		const headers = {
			"content-type": "application/json",
			Accept: "application/json",
		};
		const token = globalThis.frappe?.csrf_token;
		if (token) headers["X-Frappe-CSRF-Token"] = token;
		const response = await fetch(`/api/method/${method}`, {
			method: "POST",
			credentials: "same-origin",
			headers,
			body: JSON.stringify(args || {}),
			signal: controller.signal,
		});
		const text = await response.text();
		let body = text;
		try {
			body = text ? JSON.parse(text) : {};
		} catch {
			// Keep raw text for error classification.
		}
		return {
			status: response.status,
			body,
			retryAfter: response.headers.get("Retry-After"),
			timedOut: false,
		};
	} catch (error) {
		return {
			status: 0,
			body: error?.message || String(error),
			retryAfter: null,
			timedOut,
		};
	} finally {
		clearTimeout(timer);
	}
}

let memoryDeviceUuid = null;

function getDeviceUuid() {
	try {
		const stored = globalThis.localStorage?.getItem(DEVICE_STORAGE_KEY);
		if (stored) return stored;
		const value = newId();
		globalThis.localStorage?.setItem(DEVICE_STORAGE_KEY, value);
		return value;
	} catch {
		if (!memoryDeviceUuid) memoryDeviceUuid = newId();
		return memoryDeviceUuid;
	}
}

function initPosOutbox() {
	if (globalThis.__pos_outbox_bootstrapped) return;
	globalThis.__pos_outbox_bootstrapped = true;

	const configPromise = fetchTillConfig();
	const erpnext = (globalThis.erpnext = globalThis.erpnext || {});
	const POS = (erpnext.PointOfSale = erpnext.PointOfSale || {});

	let controllerValue = POS.Controller;
	let firstController = POS.Controller || null;
	let installStarted = false;
	let hooksInstalled = false;
	let dependencies = null;

	const configActive = configPromise
		.then((config) => {
			const mode = String(config?.outbox_mode || "Off");
			if (mode === "Off") return null;
			if (compareVersions(BUILD, config?.min_build || "0.0.0") < 0) {
				showBanner("POS Outbox disabled: this till's app build is below the server minimum.");
				return null;
			}
			return config;
		})
		.catch((error) => {
			console.error("[pos_outbox] could not load till config", error);
			showBanner(
				"POS Outbox is NOT protecting this till: could not load settings. Check the connection and refresh before selling.",
			);
			return null;
		});

	function acceptController(cls) {
		if (!cls || typeof cls !== "function") return;
		if (!firstController) firstController = cls;
		tryInstall();
	}

	Object.defineProperty(POS, "Controller", {
		configurable: true,
		enumerable: true,
		get() {
			return controllerValue;
		},
		set(cls) {
			controllerValue = cls;
			acceptController(cls);
		},
	});
	if (firstController) {
		controllerValue = firstController;
		acceptController(firstController);
	}

	function tryInstall() {
		if (hooksInstalled || installStarted || !firstController) return;
		installStarted = true;
		install()
			.catch((error) => {
				console.error("[pos_outbox] hook installation failed", error);
				showBanner(
					"POS Outbox is NOT protecting this till: startup failed. Refresh the page before selling.",
				);
				installStarted = false;
			});
	}

	async function buildDependencies(config) {
		const frappe = globalThis.frappe;
		const health = new Health();
		const runtime = { stopSelling: false, stopBlocked: false };
		let active = true;

		const outbox = await openOutbox();
		const transportUninstall = installTransport({
			frappe,
			health,
			isActive: () => active && isPosRoute(),
			readAllowList: READ_ALLOW_LIST,
			// Patchy links in the field peak above 3 s; 5 s keeps item adds from
			// thrashing retries while still moving the chip offline inside 20 s.
			timeouts: { item: 5000, read: 15000, default: 30000 },
		});
		void transportUninstall;
		const cartGuard = createCartGuard({ outbox });
		const resultCache = new Map();
		let persisted = false;
		let deviceRegistered = false;
		let registeredKey = null;
		let registrationPromise = null;
		let pendingRegistrationKey = null;
		let senderStarted = false;
		let heartbeatStarted = false;
		let heartbeatTimer = null;
		let authRetryTimer = null;
		let reloginPrompt = null;
		let reloginShown = false;
		let closedNotified = false;
		let lastWaiting = { count: 0, amount: 0, oldest: null, highest_seq_created: 0 };

		const post = async (method, args) => {
			const response = await rpcFetch(method, args, SENDER_TIMEOUT_MS);
			return {
				status: response.status,
				body: response.body,
				retryAfter: response.retryAfter,
			};
		};
		const sender = new Sender({
			outbox,
			post,
			health,
			lock: globalThis.navigator?.locks,
		});
		const chip = createChip({
			health,
			outbox,
			isVisible: () => isPosRoute(),
		});

		const state = {
			get health() {
				return health.state;
			},
			get status() {
				return health.state;
			},
			get outbox_mode() {
				return config?.outbox_mode || "Off";
			},
			get stop_selling() {
				return runtime.stopSelling;
			},
			get stop_blocked() {
				return runtime.stopBlocked;
			},
			get registered() {
				return deviceRegistered;
			},
			get waiting() {
				return lastWaiting;
			},
		};

		function hideReloginPrompt() {
			if (reloginPrompt) {
				try {
					reloginPrompt.hide?.();
				} catch {
					// Already closed.
				}
				reloginPrompt = null;
			}
			try {
				const app = frappe?.app;
				const expired = app?.session_expired_dialog;
				if (expired) {
					expired.onhide = null;
					expired.hide?.();
					app.session_expired_dialog = null;
				}
			} catch {
				// Native dialog already gone.
			}
			reloginShown = false;
		}

		function showReloginPrompt() {
			if (reloginShown) return;
			reloginShown = true;
			try {
				reloginPrompt = frappe?.msgprint?.({
					title: translate("Session Expired"),
					message: translate(
						"Your session has expired. Please log in again to keep sending waiting sales.",
					),
					indicator: "orange",
					primary_action: {
						label: translate("Log In"),
						action: () => {
							const target = encodeURIComponent(
								globalThis.location.pathname + globalThis.location.search,
							);
							globalThis.location.href = `/login?redirect-to=${target}`;
						},
					},
				});
			} catch {
				// Prompt is best effort; the sender keeps retrying.
			}
		}

		function handleAuthRequired() {
			health.record("auth");
			showReloginPrompt();
			if (authRetryTimer) return;
			authRetryTimer = setInterval(async () => {
				try {
					const waiting = await outbox.waiting();
					lastWaiting = waiting;
					if (!waiting.count) {
						clearInterval(authRetryTimer);
						authRetryTimer = null;
						return;
					}
					// Re-arm the sender after a re-login (background poll stops after auth).
					sender.authRequired = false;
					try {
						sender.stop();
						sender.start();
					} catch (error) {
						console.error("[pos_outbox] sender re-arm failed", error);
					}
				} catch {
					// Retry on the next tick.
				}
			}, 3000);
			if (authRetryTimer && typeof authRetryTimer.unref === "function") authRetryTimer.unref();
		}

		let recoverPromise = null;

		async function recoverDeviceCredentials() {
			if (recoverPromise) return recoverPromise;
			const controller = globalThis.cur_pos;
			const profile = controller?.pos_profile || controller?.frm?.doc?.pos_profile;
			const opening = controller?.pos_opening;
			if (!profile || !opening) return false;
			recoverPromise = (async () => {
				try {
					const response = await rpcFetch(
						"pos_outbox.api.device.register_device",
						{
							device_uuid: getDeviceUuid(),
							pos_profile: profile,
							user_agent: globalThis.navigator?.userAgent || "",
						},
						REGISTER_TIMEOUT_MS,
					);
					if (response.status === 200 && response.body?.message) {
						const registration = response.body.message;
						await outbox.setDevice({
							uuid: registration.device,
							code: registration.code,
							secret: registration.secret,
						});
						deviceRegistered = true;
						registeredKey = `${profile}|${opening}`;
						sender.authRequired = false;
						try {
							sender.stop();
							sender.start();
						} catch (error) {
							console.error("[pos_outbox] sender restart failed", error);
						}
						await chip.refresh();
						return true;
					}
				} catch (error) {
					console.error("[pos_outbox] device credential recovery failed", error);
				}
				return false;
			})().finally(() => {
				recoverPromise = null;
			});
			return recoverPromise;
		}

		sender.onResult((result) => {
			if (!result) return;
			if (result.status === "auth_required") {
				recoverDeviceCredentials().then((recovered) => {
					if (recovered) {
						hideReloginPrompt();
					} else {
						handleAuthRequired();
					}
				});
				return;
			}
			if (result.uuid) {
				resultCache.set(result.uuid, result);
				if (FINAL_STATUSES.has(result.status)) {
					if (authRetryTimer) {
						clearInterval(authRetryTimer);
						authRetryTimer = null;
					}
					hideReloginPrompt();
				}
			}
			chip.refresh();
		});

		function handleHeartbeatMessage(message) {
			if (message.stop_selling && !runtime.stopSelling) {
				runtime.stopSelling = true;
				const current = globalThis.cur_pos;
				const hasItems = (current?.frm?.doc?.items?.length || 0) > 0;
				runtime.stopBlocked = !hasItems;
				try {
					frappe?.show_alert?.(
						{
							message: translate(MSG.CLOSING_REQUESTED),
							indicator: "orange",
						},
						30,
					);
				} catch {
					// Ignore toast errors.
				}
			}
			if (Array.isArray(message.held_outcomes) && message.held_outcomes.length) {
				(async () => {
					for (const outcome of message.held_outcomes) {
						if (!outcome?.uuid) continue;
						try {
							await outbox.markResult(outcome.uuid, {
								status: outcome.status,
								invoice: outcome.invoice ?? null,
							});
						} catch (error) {
							console.error("[pos_outbox] held outcome markResult failed", error);
						}
					}
					await chip.refresh();
				})();
			}
			if (
				message.opening_status &&
				message.opening_status !== "Open" &&
				!closedNotified
			) {
				closedNotified = true;
				try {
					frappe?.msgprint?.({
						title: translate("POS Closed"),
						message: translate(
							"POS opening entry has been closed. Please refresh the page.",
						),
						indicator: "orange",
						primary_action: {
							label: translate("Refresh"),
							action: () => globalThis.location.reload(),
						},
					});
				} catch {
					// Ignore UI errors.
				}
			}
		}

		function scheduleHeartbeat(ms = HEARTBEAT_INTERVAL_MS) {
			if (!active) return;
			if (heartbeatTimer) clearTimeout(heartbeatTimer);
			heartbeatTimer = setTimeout(async () => {
				heartbeatTimer = null;
				await heartbeatTick();
			}, ms);
			if (heartbeatTimer && typeof heartbeatTimer.unref === "function") {
				heartbeatTimer.unref();
			}
		}

		async function heartbeatTick() {
			try {
				if (!deviceRegistered) {
					scheduleHeartbeat(5000);
					return;
				}
				const controller = globalThis.cur_pos;
				if (!controller?.pos_opening) {
					scheduleHeartbeat(HEARTBEAT_INTERVAL_MS);
					return;
				}
				const device = await outbox.getDevice();
				if (!device?.uuid || !device?.secret) {
					scheduleHeartbeat(HEARTBEAT_INTERVAL_MS);
					return;
				}
				const waiting = await outbox.waiting();
				lastWaiting = waiting;
				let storageEstimate = null;
				try {
					if (globalThis.navigator?.storage?.estimate) {
						storageEstimate = await Promise.race([
							globalThis.navigator.storage.estimate(),
							new Promise((resolve) => setTimeout(() => resolve(null), 1000)),
						]);
					}
				} catch {
					storageEstimate = null;
				}
				const response = await rpcFetch(
					"pos_outbox.api.device.heartbeat",
					{
						device: device.uuid,
						secret: device.secret,
						opening_entry: controller.pos_opening,
						waiting_count: waiting.count,
						waiting_amount: waiting.amount,
						highest_seq_created: waiting.highest_seq_created,
						oldest_waiting: waiting.oldest,
						build: BUILD,
						schema_version: 1,
						persisted: persisted ? 1 : 0,
						storage_estimate: storageEstimate,
					},
					HEARTBEAT_TIMEOUT_MS,
				);
				if (response.status === 200 && response.body?.message) {
					const message = response.body.message;
					if (message.secret) {
						try {
							await outbox.setDevice({ secret: message.secret });
						} catch (error) {
							console.error("[pos_outbox] could not store rotated secret", error);
						}
					}
					health.record("heartbeat_ok");
					handleHeartbeatMessage(message);
				} else {
					const bodyText =
						typeof response.body === "string"
							? response.body
							: JSON.stringify(response.body || {});
					const kind = classifyFailure({
						status: response.status,
						responseText: bodyText,
						timedOut: response.timedOut,
						exc_type: response.body?.exc_type,
					});
					if (kind === "auth") {
						const deviceAuth =
							response.body?.exc_type === "AuthenticationError" ||
							/Invalid device credentials/i.test(bodyText);
						if (deviceAuth) {
							const recovered = await recoverDeviceCredentials();
							if (!recovered) handleAuthRequired();
						} else {
							handleAuthRequired();
						}
					} else if (kind === "connectivity" || kind === "server_busy") {
						health.record(kind);
					}
				}
			} catch (error) {
				console.error("[pos_outbox] heartbeat failed", error);
				health.record("connectivity");
			} finally {
				if (active) {
					scheduleHeartbeat(
						health.state === "offline" ? 5000 : HEARTBEAT_INTERVAL_MS,
					);
				}
			}
		}

		health.onChange((state) => {
			if (state === "offline" && heartbeatStarted) scheduleHeartbeat(5000);
		});

		function startLoops() {
			if (!senderStarted) {
				senderStarted = true;
				sender.start();
			}
			if (!heartbeatStarted) {
				heartbeatStarted = true;
				heartbeatTick();
			}
		}

		async function ensureRegistered(controller) {
			const profile = controller?.pos_profile || controller?.frm?.doc?.pos_profile;
			const opening = controller?.pos_opening;
			if (!profile || !opening) throw new Error("POS session is not ready yet.");
			const key = `${profile}|${opening}`;
			if (deviceRegistered && registeredKey === key) return;
			if (registrationPromise && pendingRegistrationKey === key) return registrationPromise;

			pendingRegistrationKey = key;
			registrationPromise = (async () => {
				try {
				try {
					// Firefox may leave persist() pending on a permission prompt; never
					// block registration on it.
					if (globalThis.navigator?.storage?.persist) {
						globalThis.navigator.storage
							.persist()
							.then((value) => {
								persisted = Boolean(value);
							})
							.catch(() => {});
					}
				} catch {
					persisted = false;
				}
				const response = await rpcFetch(
						"pos_outbox.api.device.register_device",
						{
							device_uuid: getDeviceUuid(),
							pos_profile: profile,
							user_agent: globalThis.navigator?.userAgent || "",
						},
						REGISTER_TIMEOUT_MS,
					);
					if (response.status === 200 && response.body?.message) {
						const registration = response.body.message;
						await outbox.setDevice({
							uuid: registration.device,
							code: registration.code,
							secret: registration.secret,
						});
						deviceRegistered = true;
						registeredKey = key;
						startLoops();
						await chip.refresh();
						return registration;
					}
					const bodyText =
						typeof response.body === "string"
							? response.body
							: JSON.stringify(response.body || {});
					const kind = classifyFailure({
						status: response.status,
						responseText: bodyText,
						timedOut: response.timedOut,
						exc_type: response.body?.exc_type,
					});
					if (kind === "auth") {
						handleAuthRequired();
						throw new Error("auth_required");
					}
					if (kind === "connectivity" || kind === "server_busy") {
						health.record(kind);
					}
					throw new Error(
						response.body?.message || response.body?.exc_type || "Could not register till.",
					);
				} finally {
					registrationPromise = null;
					pendingRegistrationKey = null;
				}
			})();
			return registrationPromise;
		}

		function bootRegister() {
			if (!active) return;
			const controller = globalThis.cur_pos;
			if (controller?.pos_profile && controller?.pos_opening) {
				ensureRegistered(controller).catch(() => {
					setTimeout(bootRegister, 2000);
				});
				return;
			}
			setTimeout(bootRegister, 500);
		}
		setTimeout(bootRegister, 150);

		dependencies = {
			frappe,
			outbox,
			sender,
			health,
			cartGuard,
			chip,
			state: runtime,
			resultCache,
			ensureRegistered,
			ready: Promise.resolve(),
			get waiting() {
				return lastWaiting;
			},
			getState() {
				return state;
			},
			stop() {
				active = false;
				if (heartbeatTimer) clearTimeout(heartbeatTimer);
				if (authRetryTimer) clearInterval(authRetryTimer);
				sender.stop();
			},
		};
		dependencies.stateView = state;
		return dependencies;
	}

	async function install() {
		const config = await configActive;
		if (!config) {
			installStarted = false;
			return;
		}
		const proto = firstController?.prototype;
		const missing = REQUIRED_METHODS.filter((name) => typeof proto?.[name] !== "function");
		if (missing.length) {
			reportSelfCheckFailure(missing);
			installStarted = false;
			return;
		}
		if (!dependencies) {
			try {
				dependencies = await buildDependencies(config);
			} catch (error) {
				console.error("[pos_outbox] outbox could not start", error);
				showBanner(
					"POS Outbox is NOT protecting this till: the local outbox could not be opened. Refresh the page before selling.",
				);
				installStarted = false;
				return;
			}
		}
		const result = installPosHooks(proto, dependencies);
		if (!result?.installed) {
			installStarted = false;
			return;
		}
		hooksInstalled = true;
		const stateView =
			dependencies.stateView ||
			(dependencies.getState ? dependencies.getState() : {});
		console.info("[pos_outbox] hooks installed", BUILD);
		globalThis.__pos_outbox = { build: BUILD, state: stateView };
		const current = globalThis.cur_pos;
		if (current) {
			result.attachPayment?.(current);
			if (dependencies.cartGuard) {
				dependencies.cartGuard.restore(current).then((restored) => {
					if (restored) {
						try {
							current.frm?.refresh_fields?.();
							current.cart?.load_invoice?.();
						} catch {
							// Ignore late render failures.
						}
					}
				});
			}
		}
	}

	// Already assigned before this bundle ran (e.g. hot reload).
	if (firstController) {
		controllerValue = firstController;
		acceptController(firstController);
	}
}

initPosOutbox();
