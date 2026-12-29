import { describe, expect, it } from "vitest";

import {
	CLOCK_TOLERANCE_MS,
	OfflineClock,
} from "../../pos_outbox/public/js/pos_outbox/offline_clock.js";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

function ackArgs(overrides = {}) {
	return {
		server_time: "2026-12-26T10:00:00.000Z",
		limit_hours: 4,
		day_end: "2026-12-26T22:00:00.000Z",
		nowMs: 1_000_000,
		monotonicMs: 5_000,
		...overrides,
	};
}

function anchoredClock(overrides = {}) {
	const clock = new OfflineClock();
	const args = ackArgs(overrides);
	clock.applyAck(args);
	return { clock, args };
}

describe("OfflineClock", () => {
	it("exports a 5 minute clock tolerance", () => {
		expect(CLOCK_TOLERANCE_MS).toBe(5 * MINUTE_MS);
	});

	it("applyAck then sample at +10 min is ok with minutes_left = limit*60 - 10", () => {
		const { clock, args } = anchoredClock({ limit_hours: 4 });

		const sample = clock.sample({
			nowMs: args.nowMs + 10 * MINUTE_MS,
			monotonicMs: args.monotonicMs + 10 * MINUTE_MS,
		});

		expect(sample.state).toBe("ok");
		expect(sample.elapsed_ms).toBe(10 * MINUTE_MS);
		expect(sample.minutes_left).toBe(4 * 60 - 10);
		expect(sample.remaining_ms).toBe((4 * 60 - 10) * MINUTE_MS);
	});

	it("counts wall-clock time when the laptop sleeps (monotonic frozen, wall +2h)", () => {
		const { clock, args } = anchoredClock({ limit_hours: 4 });

		const sample = clock.sample({
			nowMs: args.nowMs + 2 * HOUR_MS,
			monotonicMs: args.monotonicMs,
		});

		expect(sample.state).toBe("ok");
		expect(sample.elapsed_ms).toBe(2 * HOUR_MS);
		expect(sample.minutes_left).toBe(120);
	});

	it("sleep does not stretch a 2 h limit (wall +2h reaches the limit)", () => {
		const { clock, args } = anchoredClock({ limit_hours: 2 });

		const sample = clock.sample({
			nowMs: args.nowMs + 2 * HOUR_MS,
			monotonicMs: args.monotonicMs,
		});

		expect(sample.state).toBe("reached");
		expect(sample.elapsed_ms).toBe(2 * HOUR_MS);
		expect(sample.minutes_left).toBe(0);
	});

	it("forward wall clock jumps count towards elapsed", () => {
		const { clock, args } = anchoredClock({ limit_hours: 4 });

		const sample = clock.sample({
			nowMs: args.nowMs + 2 * HOUR_MS,
			monotonicMs: args.monotonicMs + 10 * MINUTE_MS,
		});

		expect(sample.state).toBe("ok");
		expect(sample.elapsed_ms).toBe(2 * HOUR_MS);
		expect(sample.minutes_left).toBe(120);
	});

	it("uses monotonic elapsed when the wall clock does not advance", () => {
		const { clock, args } = anchoredClock({ limit_hours: 4 });

		const sample = clock.sample({
			nowMs: args.nowMs,
			monotonicMs: args.monotonicMs + 30 * MINUTE_MS,
		});

		expect(sample.state).toBe("ok");
		expect(sample.elapsed_ms).toBe(30 * MINUTE_MS);
		expect(sample.minutes_left).toBe(210);
	});

	it("detects a wall clock moved back 10 min as tampered and queues a tamper event", () => {
		const { clock, args } = anchoredClock();

		const ok = clock.sample({
			nowMs: args.nowMs + MINUTE_MS,
			monotonicMs: args.monotonicMs + MINUTE_MS,
		});
		expect(ok.state).toBe("ok");
		expect(clock.takeTamperEvent()).toBe(false);

		const tampered = clock.sample({
			nowMs: args.nowMs + MINUTE_MS - 10 * MINUTE_MS,
			monotonicMs: args.monotonicMs + 2 * MINUTE_MS,
		});

		expect(tampered.state).toBe("tampered");
		expect(clock.takeTamperEvent()).toBe(true);
		expect(clock.serialize().tampered).toBe(true);
		expect(clock.serialize().tamper_reported).toBe(false);
	});

	it("does not flag a wall clock moved back within the tolerance", () => {
		const { clock, args } = anchoredClock();

		const sample = clock.sample({
			nowMs: args.nowMs + MINUTE_MS - 4 * MINUTE_MS,
			monotonicMs: args.monotonicMs + MINUTE_MS,
		});

		expect(sample.state).toBe("ok");
		expect(clock.takeTamperEvent()).toBe(false);
	});

	it("noteClock returns false only when the clock is set back beyond tolerance", () => {
		const { clock, args } = anchoredClock();

		expect(
			clock.noteClock({ nowMs: args.nowMs + 1000, monotonicMs: args.monotonicMs + 1000 })
		).toBe(true);
		expect(
			clock.noteClock({
				nowMs: args.nowMs + 1000 - 10 * MINUTE_MS,
				monotonicMs: args.monotonicMs + 2000,
			})
		).toBe(false);
		expect(clock.serialize().tampered).toBe(true);
	});

	it("tamper survives serialize/restore and clears only on the next applyAck", () => {
		const { clock, args } = anchoredClock();
		clock.sample({
			nowMs: args.nowMs + MINUTE_MS,
			monotonicMs: args.monotonicMs + MINUTE_MS,
		});
		clock.sample({
			nowMs: args.nowMs + MINUTE_MS - 10 * MINUTE_MS,
			monotonicMs: args.monotonicMs + 2 * MINUTE_MS,
		});
		expect(clock.takeTamperEvent()).toBe(true);

		const restored = new OfflineClock();
		restored.restore(clock.serialize());
		expect(restored.serialize().tampered).toBe(true);
		expect(restored.serialize().tamper_reported).toBe(false);
		expect(restored.takeTamperEvent()).toBe(true);

		const stillTampered = restored.sample({
			nowMs: args.nowMs + 30 * MINUTE_MS,
			monotonicMs: args.monotonicMs + 30 * MINUTE_MS,
		});
		expect(stillTampered.state).toBe("tampered");

		restored.applyAck({
			server_time: "2026-12-26T10:30:00.000Z",
			limit_hours: 4,
			day_end: "2026-12-26T22:00:00.000Z",
			nowMs: args.nowMs + 30 * MINUTE_MS,
			monotonicMs: args.monotonicMs + 30 * MINUTE_MS,
		});
		expect(restored.serialize().tampered).toBe(false);
		expect(restored.serialize().tamper_reported).toBe(false);
		expect(restored.takeTamperEvent()).toBe(false);
		expect(
			restored.sample({
				nowMs: args.nowMs + 31 * MINUTE_MS,
				monotonicMs: args.monotonicMs + 31 * MINUTE_MS,
			}).state
		).toBe("ok");
	});

	it("markTamperReported keeps takeTamperEvent true until a successful ack, then stops resending", () => {
		const { clock, args } = anchoredClock();
		clock.sample({
			nowMs: args.nowMs - 10 * MINUTE_MS,
			monotonicMs: args.monotonicMs + 1,
		});
		expect(clock.takeTamperEvent()).toBe(true);
		// Building the heartbeat must not lose the event if the request fails.
		expect(clock.takeTamperEvent()).toBe(true);
		expect(clock.serialize().tamper_reported).toBe(false);

		clock.markTamperReported();
		expect(clock.serialize().tamper_reported).toBe(true);
		expect(clock.takeTamperEvent()).toBe(false);
		expect(clock.sample({ nowMs: args.nowMs, monotonicMs: args.monotonicMs + 2 }).state).toBe(
			"tampered"
		);

		const restored = new OfflineClock();
		restored.restore(clock.serialize());
		expect(restored.takeTamperEvent()).toBe(false);
		expect(restored.serialize().tampered).toBe(true);

		// A successful ack clears the episode and a later tamper queues fresh.
		restored.applyAck({
			server_time: "2026-12-26T10:10:00.000Z",
			limit_hours: 4,
			day_end: "2026-12-26T22:00:00.000Z",
			nowMs: args.nowMs + 10 * MINUTE_MS,
			monotonicMs: args.monotonicMs + 10 * MINUTE_MS,
		});
		restored.sample({
			nowMs: args.nowMs + 11 * MINUTE_MS,
			monotonicMs: args.monotonicMs + 11 * MINUTE_MS,
		});
		restored.sample({
			nowMs: args.nowMs + MINUTE_MS,
			monotonicMs: args.monotonicMs + 12 * MINUTE_MS,
		});
		expect(restored.takeTamperEvent()).toBe(true);
	});

	it("queueTamperEvent re-queues an explicit tamper event", () => {
		const { clock, args } = anchoredClock();
		clock.sample({
			nowMs: args.nowMs - 10 * MINUTE_MS,
			monotonicMs: args.monotonicMs + 1,
		});
		clock.markTamperReported();
		expect(clock.takeTamperEvent()).toBe(false);

		clock.queueTamperEvent();

		expect(clock.takeTamperEvent()).toBe(true);
		expect(clock.serialize().tampered).toBe(true);
		expect(clock.serialize().tamper_reported).toBe(false);
	});

	it("restore from serialized state after reload keeps the same deadline", () => {
		const { clock, args } = anchoredClock({ limit_hours: 4 });
		const restored = new OfflineClock();
		restored.restore(clock.serialize());

		const beforeDeadline = restored.sample({
			nowMs: args.nowMs + 3 * HOUR_MS,
			monotonicMs: 1000,
		});
		expect(beforeDeadline.state).toBe("ok");
		expect(beforeDeadline.elapsed_ms).toBe(3 * HOUR_MS);
		expect(beforeDeadline.minutes_left).toBe(60);

		const atDeadline = restored.sample({
			nowMs: args.nowMs + 4 * HOUR_MS,
			monotonicMs: 2000,
		});
		expect(atDeadline.state).toBe("reached");
		expect(atDeadline.minutes_left).toBe(0);
	});

	it("stops at the day boundary before the time limit", () => {
		const { clock, args } = anchoredClock({
			limit_hours: 4,
			day_end: new Date(Date.parse("2026-12-26T10:00:00.000Z") + 2 * HOUR_MS).toISOString(),
		});

		const before = clock.sample({
			nowMs: args.nowMs + 2 * HOUR_MS - 1,
			monotonicMs: args.monotonicMs + 2 * HOUR_MS - 1,
		});
		expect(before.state).toBe("ok");

		const atBoundary = clock.sample({
			nowMs: args.nowMs + 2 * HOUR_MS,
			monotonicMs: args.monotonicMs + 2 * HOUR_MS,
		});
		expect(atBoundary.state).toBe("day_end");
	});

	it("day_end takes precedence over reached when both have passed", () => {
		const { clock, args } = anchoredClock({
			limit_hours: 1,
			day_end: new Date(
				Date.parse("2026-12-26T10:00:00.000Z") + 30 * MINUTE_MS
			).toISOString(),
		});
		const later = {
			nowMs: args.nowMs + 3 * HOUR_MS,
			monotonicMs: args.monotonicMs + 3 * HOUR_MS,
		};
		expect(clock.sample(later).state).toBe("day_end");
	});

	it("returns no_anchor before any ack and is safe on null or partial restore", () => {
		const clock = new OfflineClock();
		const sample = clock.sample({ nowMs: 5000, monotonicMs: 10 });
		expect(sample.state).toBe("no_anchor");
		expect(sample.sale_time).toBeNull();
		expect(clock.saleTime({ nowMs: 5000, monotonicMs: 10 })).toBeNull();

		const restored = new OfflineClock();
		restored.restore(null);
		expect(restored.sample().state).toBe("no_anchor");
		restored.restore({});
		expect(restored.sample().state).toBe("no_anchor");
		restored.restore({ tampered: true });
		expect(restored.serialize()).toMatchObject({
			anchor_server_iso: null,
			anchor_wall_ms: null,
			anchor_monotonic_ms: null,
			highest_seen_wall_ms: null,
			limit_hours: null,
			day_end_iso: null,
			tampered: true,
			tamper_reported: false,
		});
	});

	it("reports minutes_left thresholds at 60, 30 and 10 minutes", () => {
		const { clock, args } = anchoredClock({ limit_hours: 4 });
		const at = (minutesElapsed) =>
			clock.sample({
				nowMs: args.nowMs + minutesElapsed * MINUTE_MS,
				monotonicMs: args.monotonicMs + minutesElapsed * MINUTE_MS,
			});

		expect(at(4 * 60 - 60).minutes_left).toBe(60);
		expect(at(4 * 60 - 30).minutes_left).toBe(30);
		expect(at(4 * 60 - 10).minutes_left).toBe(10);
		expect(at(4 * 60 - 10).state).toBe("ok");
	});

	it("rounds minutes_left up", () => {
		const { clock, args } = anchoredClock({ limit_hours: 1 });
		const sample = clock.sample({
			nowMs: args.nowMs + 30 * 1000,
			monotonicMs: args.monotonicMs + 30 * 1000,
		});
		expect(sample.remaining_ms).toBe(59 * MINUTE_MS + 30 * 1000);
		expect(sample.minutes_left).toBe(60);
	});

	it("reaches the limit exactly at limit_hours and not one millisecond before", () => {
		const { clock, args } = anchoredClock({ limit_hours: 2 });
		const oneBefore = clock.sample({
			nowMs: args.nowMs + 2 * HOUR_MS - 1,
			monotonicMs: args.monotonicMs + 2 * HOUR_MS - 1,
		});
		expect(oneBefore.state).toBe("ok");
		expect(oneBefore.minutes_left).toBe(1);

		const atLimit = clock.sample({
			nowMs: args.nowMs + 2 * HOUR_MS,
			monotonicMs: args.monotonicMs + 2 * HOUR_MS,
		});
		expect(atLimit.state).toBe("reached");
		expect(atLimit.minutes_left).toBe(0);
	});

	it("saleTime equals anchor server time plus elapsed", () => {
		const { clock, args } = anchoredClock({ limit_hours: 4 });
		const elapsed = 2 * HOUR_MS + 17 * MINUTE_MS;
		const sample = clock.sample({
			nowMs: args.nowMs + elapsed,
			monotonicMs: args.monotonicMs + elapsed,
		});

		const expected = new Date(Date.parse(args.server_time) + elapsed).toISOString();
		expect(sample.sale_time).toBe(expected);
		expect(
			clock.saleTime({
				nowMs: args.nowMs + elapsed,
				monotonicMs: args.monotonicMs + elapsed,
			})
		).toBe(expected);
	});

	it("canonicalizes a naive day_end at ack so a timezone change does not shift the deadline", () => {
		const originalTz = process.env.TZ;
		try {
			process.env.TZ = "Africa/Harare";
			const clock = new OfflineClock();
			const localStart = new Date(2026, 11, 26, 10, 0, 0, 0);
			const localDayEnd = new Date(2026, 11, 27, 0, 0, 0, 0);
			clock.applyAck({
				server_time: "2026-12-26 10:00:00",
				limit_hours: 100,
				day_end: "2026-12-27T00:00:00",
				nowMs: localStart.getTime(),
				monotonicMs: 1000,
			});
			expect(clock.serialize().day_end_iso).toBe(localDayEnd.toISOString());

			// Moving the device timezone west must not extend naive midnight by hours.
			process.env.TZ = "America/New_York";
			const beforeBoundary = clock.sample({
				nowMs: localDayEnd.getTime() - 1,
				monotonicMs: 1000 + (localDayEnd.getTime() - localStart.getTime()) - 1,
			});
			expect(beforeBoundary.state).toBe("ok");
			const atBoundary = clock.sample({
				nowMs: localDayEnd.getTime(),
				monotonicMs: 1000 + (localDayEnd.getTime() - localStart.getTime()),
			});
			expect(atBoundary.state).toBe("day_end");

			// Restoring on a machine with a different timezone keeps the absolute deadline.
			const restored = new OfflineClock();
			restored.restore(clock.serialize());
			expect(
				restored.sample({ nowMs: localDayEnd.getTime(), monotonicMs: 2000 }).state
			).toBe("day_end");
			expect(
				restored.sample({ nowMs: localDayEnd.getTime() - 1, monotonicMs: 3000 }).state
			).toBe("ok");
		} finally {
			if (originalTz === undefined) delete process.env.TZ;
			else process.env.TZ = originalTz;
		}
	});

	it("accepts a null or missing day_end without reporting day_end reached", () => {
		const clock = new OfflineClock();
		clock.applyAck({
			server_time: "2026-12-26T10:00:00.000Z",
			limit_hours: 1,
			day_end: null,
			nowMs: 1_000_000,
			monotonicMs: 5_000,
		});
		expect(clock.serialize().day_end_iso).toBeNull();
		expect(
			clock.sample({
				nowMs: 1_000_000 + 30 * MINUTE_MS,
				monotonicMs: 5_000 + 30 * MINUTE_MS,
			}).state
		).toBe("ok");
		expect(
			clock.sample({
				nowMs: 1_000_000 + HOUR_MS,
				monotonicMs: 5_000 + HOUR_MS,
			}).state
		).toBe("reached");

		const omitted = new OfflineClock();
		omitted.applyAck({
			server_time: "2026-12-26T10:00:00.000Z",
			limit_hours: 2,
			nowMs: 1_000_000,
			monotonicMs: 5_000,
		});
		expect(omitted.serialize().day_end_iso).toBeNull();
		expect(
			omitted.sample({
				nowMs: 1_000_000 + 30 * MINUTE_MS,
				monotonicMs: 5_000 + 30 * MINUTE_MS,
			}).state
		).toBe("ok");
	});

	it("parses Frappe datetime strings as local time and stores canonical ISO", () => {
		const clock = new OfflineClock();
		const localStart = new Date(2026, 11, 26, 10, 0, 0, 250);
		const localDayEnd = new Date(2026, 11, 27, 0, 0, 0, 0);
		clock.applyAck({
			server_time: "2026-12-26 10:00:00.250000",
			limit_hours: 4,
			day_end: localDayEnd.toISOString(),
			nowMs: 1_000_000,
			monotonicMs: 5_000,
		});

		expect(clock.serialize().anchor_server_iso).toBe(localStart.toISOString());
		expect(clock.serialize().day_end_iso).toBe(localDayEnd.toISOString());

		const sample = clock.sample({
			nowMs: 1_000_000 + 10 * MINUTE_MS,
			monotonicMs: 5_000 + 10 * MINUTE_MS,
		});
		expect(sample.sale_time).toBe(
			new Date(localStart.getTime() + 10 * MINUTE_MS).toISOString()
		);
	});
});
