/**
 * Pure offline clock: time limit, day boundary and clock-tamper detection.
 *
 * The clock anchors on the last successful heartbeat ack (server time plus the
 * local wall and monotonic instants). Elapsed time is the largest of the wall
 * and monotonic deltas, so laptop sleep cannot stretch the limit and a forward
 * wall-clock jump counts. A wall clock set backwards beyond CLOCK_TOLERANCE_MS
 * marks the clock tampered and queues one clock_tamper event until a new server
 * ack re-anchors the till.
 */

export const CLOCK_TOLERANCE_MS = 5 * 60 * 1000;

const LOCAL_DATETIME =
	/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/;

function finiteNumber(value) {
	if (value === null || value === undefined || value === "") return null;
	const number = typeof value === "number" ? value : Number(value);
	return Number.isFinite(number) ? number : null;
}

/**
 * Parse an ISO-8601 or Frappe `YYYY-MM-DD HH:MM:SS[.ffffff]` timestamp to epoch ms.
 * Timezone-less strings are interpreted as local time.
 */
function parseTimestamp(value) {
	if (value === null || value === undefined || value === "") return null;
	if (value instanceof Date) {
		const ms = value.getTime();
		return Number.isNaN(ms) ? null : ms;
	}
	if (typeof value === "number") return Number.isFinite(value) ? value : null;

	const text = String(value).trim();
	if (!text) return null;

	const match = LOCAL_DATETIME.exec(text);
	if (match) {
		const [, year, month, day, hour, minute, second, fraction] = match;
		const millis = fraction ? Number(fraction.slice(0, 3).padEnd(3, "0")) : 0;
		const date = new Date(
			Number(year),
			Number(month) - 1,
			Number(day),
			Number(hour),
			Number(minute),
			Number(second),
			millis
		);
		return Number.isNaN(date.getTime()) ? null : date.getTime();
	}

	const parsed = Date.parse(text);
	return Number.isNaN(parsed) ? null : parsed;
}

export class OfflineClock {
	constructor({ now = () => Date.now(), monotonic = () => performance.now() } = {}) {
		this.now = now;
		this.monotonic = monotonic;
		this._reset();
	}

	_reset() {
		this._anchorServerIso = null;
		this._anchorServerMs = null;
		this._anchorWallMs = null;
		this._anchorMonotonicMs = null;
		this._highestSeenWallMs = null;
		this._limitHours = null;
		this._dayEndIso = null;
		this._tampered = false;
		this._tamperReported = false;
	}

	_hasAnchor() {
		return (
			this._anchorServerMs !== null &&
			this._anchorWallMs !== null &&
			this._anchorMonotonicMs !== null &&
			this._limitHours !== null &&
			this._limitHours > 0
		);
	}

	serialize() {
		return {
			anchor_server_iso: this._anchorServerIso,
			anchor_wall_ms: this._anchorWallMs,
			anchor_monotonic_ms: this._anchorMonotonicMs,
			highest_seen_wall_ms: this._highestSeenWallMs,
			limit_hours: this._limitHours,
			day_end_iso: this._dayEndIso,
			tampered: this._tampered,
			tamper_reported: this._tamperReported,
		};
	}

	restore(state) {
		if (!state || typeof state !== "object") {
			this._reset();
			return;
		}
		this._anchorServerIso =
			typeof state.anchor_server_iso === "string" && state.anchor_server_iso
				? state.anchor_server_iso
				: null;
		this._anchorServerMs = parseTimestamp(this._anchorServerIso);
		this._anchorWallMs = finiteNumber(state.anchor_wall_ms);
		this._anchorMonotonicMs = finiteNumber(state.anchor_monotonic_ms);
		this._highestSeenWallMs = finiteNumber(state.highest_seen_wall_ms);
		this._limitHours = finiteNumber(state.limit_hours);
		this._dayEndIso =
			typeof state.day_end_iso === "string" && state.day_end_iso ? state.day_end_iso : null;
		this._tampered = Boolean(state.tampered);
		this._tamperReported = Boolean(state.tamper_reported);
	}

	applyAck({
		server_time,
		limit_hours,
		day_end,
		nowMs = this.now(),
		monotonicMs = this.monotonic(),
	} = {}) {
		const serverMs = parseTimestamp(server_time);
		const limit = finiteNumber(limit_hours);
		const wallMs = finiteNumber(nowMs);
		const monotonic = finiteNumber(monotonicMs);
		if (serverMs === null || limit === null || wallMs === null || monotonic === null) {
			// Without a usable server anchor, offline selling must stay unavailable.
			this._reset();
			return;
		}

		this._anchorServerIso = new Date(serverMs).toISOString();
		this._anchorServerMs = serverMs;
		this._anchorWallMs = wallMs;
		this._anchorMonotonicMs = monotonic;
		this._highestSeenWallMs = wallMs;
		this._limitHours = limit;
		const dayEndMs = parseTimestamp(day_end);
		this._dayEndIso = dayEndMs === null ? null : new Date(dayEndMs).toISOString();
		this._tampered = false;
		this._tamperReported = false;
	}

	noteClock({ nowMs = this.now(), monotonicMs = this.monotonic() } = {}) {
		void monotonicMs;
		const wallMs = finiteNumber(nowMs);
		if (wallMs === null) return true;

		if (this._highestSeenWallMs === null || wallMs > this._highestSeenWallMs) {
			this._highestSeenWallMs = wallMs;
		}
		if (wallMs < this._highestSeenWallMs - CLOCK_TOLERANCE_MS) {
			if (!this._tampered) {
				this._tampered = true;
				this._tamperReported = false;
			}
			return false;
		}
		return true;
	}

	sample({ nowMs = this.now(), monotonicMs = this.monotonic() } = {}) {
		const clockOk = this.noteClock({ nowMs, monotonicMs });

		if (!this._hasAnchor()) {
			return {
				state: "no_anchor",
				elapsed_ms: 0,
				remaining_ms: 0,
				minutes_left: 0,
				sale_time: null,
			};
		}

		const wallMs = finiteNumber(nowMs);
		const monotonic = finiteNumber(monotonicMs);
		const elapsed = Math.max(
			0,
			wallMs === null ? 0 : wallMs - this._anchorWallMs,
			monotonic === null ? 0 : monotonic - this._anchorMonotonicMs
		);
		const limitMs = this._limitHours * 3600 * 1000;
		const remainingMs = Math.max(0, limitMs - elapsed);
		const minutesLeft = Math.ceil(remainingMs / 60000);
		const saleTimeMs = this._anchorServerMs + elapsed;
		const saleTime = new Date(saleTimeMs).toISOString();
		const dayEndMs = parseTimestamp(this._dayEndIso);
		const dayEndReached = dayEndMs !== null && saleTimeMs >= dayEndMs;

		let state;
		if (this._tampered || !clockOk) state = "tampered";
		else if (dayEndReached) state = "day_end";
		else if (elapsed >= limitMs) state = "reached";
		else state = "ok";

		return {
			state,
			elapsed_ms: elapsed,
			remaining_ms: remainingMs,
			minutes_left: minutesLeft,
			sale_time: saleTime,
		};
	}

	saleTime({ nowMs = this.now(), monotonicMs = this.monotonic() } = {}) {
		return this.sample({ nowMs, monotonicMs }).sale_time;
	}

	queueTamperEvent() {
		this._tampered = true;
		this._tamperReported = false;
	}

	takeTamperEvent() {
		return Boolean(this._tampered && !this._tamperReported);
	}

	markTamperReported() {
		if (this._tampered) this._tamperReported = true;
	}
}
