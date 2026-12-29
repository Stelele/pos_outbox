import { describe, expect, it, vi } from "vitest";

import { createChip } from "../../pos_outbox/public/js/pos_outbox/chip.js";
import { MSG } from "../../pos_outbox/public/js/pos_outbox/messages.js";

function makeDoc() {
	const textEl = { textContent: "" };
	const el = {
		id: "",
		className: "",
		attrs: {},
		style: {},
		innerHTML: "",
		setAttribute(name, value) {
			this.attrs[name] = String(value);
		},
		querySelector() {
			return textEl;
		},
		appendChild() {},
		remove() {},
	};
	return {
		el,
		textEl,
		createElement: () => el,
		body: { appendChild() {} },
		documentElement: { appendChild() {} },
	};
}

function makeWin() {
	return { addEventListener: vi.fn(), removeEventListener: vi.fn() };
}

function makeChip({ state = "offline", waiting = 3, offlineSelling = true, sample } = {}) {
	const doc = makeDoc();
	const win = makeWin();
	const health = { state, onChange: vi.fn(() => () => {}) };
	const outbox = { waiting: vi.fn(async () => ({ count: waiting, amount: 0 })) };
	const chip = createChip({
		health,
		outbox,
		doc,
		win,
		intervalMs: 60_000,
		offlineSelling,
		getOfflineStatus: () => sample,
	});
	return { chip, doc, win, outbox, health };
}

describe("status chip offline states", () => {
	it("shows the keep-selling label with the waiting count when offline selling is available", async () => {
		const { chip, doc } = makeChip({
			offlineSelling: true,
			sample: { state: "ok", minutes_left: 120 },
		});
		await chip.refresh();
		expect(doc.textEl.textContent).toBe("No internet — keep selling. 3 sales waiting.");
		expect(doc.el.attrs["data-offline-state"]).toBe("keep-selling");
		expect(doc.el.attrs["data-waiting"]).toBe("3");
		expect(["#1f7a3d", "#b35c00"]).toContain(doc.el.style.background);
		chip.destroy();
	});

	it("shows the countdown and waiting suffix at or under 60 minutes", async () => {
		const { chip, doc } = makeChip({
			offlineSelling: true,
			sample: { state: "ok", minutes_left: 45 },
		});
		await chip.refresh();
		expect(doc.textEl.textContent).toContain("Offline — 45 min left. Keep selling.");
		expect(doc.textEl.textContent).toContain("3 waiting");
		expect(doc.el.attrs["data-offline-state"]).toBe("countdown");
		chip.destroy();
	});

	it("shows stop labels for reached, day_end and tampered", async () => {
		const cases = [
			["reached", MSG.OFFLINE_TOO_LONG],
			["day_end", MSG.OFFLINE_DAY_END],
			["tampered", MSG.OFFLINE_CLOCK_TAMPERED],
		];
		for (const [state, label] of cases) {
			const { chip, doc } = makeChip({
				offlineSelling: true,
				sample: { state, minutes_left: 0 },
			});
			await chip.refresh();
			expect(doc.textEl.textContent).toBe(label);
			expect(doc.el.attrs["data-offline-state"]).toBe(state);
			expect(doc.el.style.background).toBe("#b42318");
			chip.destroy();
		}
	});

	it("keeps the plain offline label when offline selling is unavailable", async () => {
		const { chip, doc } = makeChip({
			offlineSelling: false,
			sample: { state: "ok", minutes_left: 120 },
		});
		await chip.refresh();
		expect(doc.textEl.textContent).toBe("No internet · 3 waiting");
		chip.destroy();
	});
});
