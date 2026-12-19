/**
 * Fixed status chip for the POS header and the refresh guard while sales wait.
 */

import { MSG } from "./messages.js";

function translate(text, args) {
	if (typeof globalThis.__ === "function") return globalThis.__(text, args);
	if (!args) return text;
	return args.reduce((out, value, index) => out.replace(`{${index}}`, String(value)), text);
}

const LABELS = {
	online: "Online",
	slow: "Slow internet — keep selling",
	offline: "No internet",
};

const COLORS = {
	online: "#1f7a3d",
	slow: "#b35c00",
	offline: "#b42318",
};

export function createChip({
	health,
	outbox,
	doc = globalThis.document,
	win = globalThis.window,
	intervalMs = 1000,
	isVisible = () => true,
} = {}) {
	const el = doc.createElement("div");
	el.id = "pos-outbox-chip";
	el.className = "pos-outbox-chip";
	el.setAttribute("role", "status");
	el.setAttribute("data-state", health?.state || "online");
	el.innerHTML = '<span class="pos-outbox-chip-text"></span>';
	el.style.cssText = [
		"position: fixed",
		"top: 62px",
		"right: 16px",
		"z-index: 2100",
		"padding: 5px 11px",
		"border-radius: 14px",
		"font-size: 12px",
		"font-weight: 600",
		"line-height: 18px",
		"color: #ffffff",
		"box-shadow: 0 2px 8px rgba(0,0,0,0.18)",
		"pointer-events: none",
		"white-space: nowrap",
	].join(";");
	(doc.body || doc.documentElement).appendChild(el);

	const textEl = el.querySelector(".pos-outbox-chip-text");
	let waitingCount = 0;
	let destroyed = false;

	function render() {
		const state = health?.state || "online";
		const base = translate(LABELS[state] || LABELS.online);
		const suffix = waitingCount > 0 ? ` · ${waitingCount} waiting` : "";
		textEl.textContent = `${base}${suffix}`;
		el.setAttribute("data-state", state);
		el.setAttribute("data-waiting", String(waitingCount));
		el.style.background = COLORS[state] || COLORS.online;
		el.style.display = isVisible() ? "block" : "none";
	}

	async function refresh() {
		if (destroyed) return;
		try {
			if (outbox && typeof outbox.waiting === "function") {
				const waiting = await outbox.waiting();
				waitingCount = Number(waiting?.count) || 0;
			}
		} catch {
			// Keep the last known count if IndexedDB is unavailable.
		}
		render();
	}

	function onBeforeUnload(event) {
		if (waitingCount <= 0) return undefined;
		const message = translate(MSG.DO_NOT_REFRESH, [waitingCount]);
		event.preventDefault();
		event.returnValue = message;
		return message;
	}

	const unsubscribeHealth =
		typeof health?.onChange === "function"
			? health.onChange(() => {
					render();
			  })
			: null;

	const timer = setInterval(() => {
		refresh();
	}, intervalMs);
	if (timer && typeof timer.unref === "function") timer.unref();

	win?.addEventListener?.("beforeunload", onBeforeUnload);
	win?.addEventListener?.("online", render);
	win?.addEventListener?.("offline", render);

	render();
	refresh();

	return {
		element: el,
		refresh,
		destroy() {
			destroyed = true;
			clearInterval(timer);
			unsubscribeHealth?.();
			win?.removeEventListener?.("beforeunload", onBeforeUnload);
			win?.removeEventListener?.("online", render);
			win?.removeEventListener?.("offline", render);
			el.remove();
		},
	};
}
