const OFFLINE_AFTER_FAILURES = 3;
const OFFLINE_AFTER_MS = 20_000;
const RECOVERY_HEARTBEATS = 2;

export class Health {
	constructor({ now = () => Date.now() } = {}) {
		this._now = now;
		this._state = "online";
		this._lastSuccess = now();
		this._connectivityFailures = 0;
		this._hasFailure = false;
		this._heartbeatStreak = 0;
		this._listeners = new Set();
	}

	get state() {
		return this._state;
	}

	onChange(cb) {
		this._listeners.add(cb);
		return () => this._listeners.delete(cb);
	}

	_setState(next) {
		if (next === this._state) return;
		const previous = this._state;
		this._state = next;
		for (const listener of [...this._listeners]) listener(next, previous);
	}

	_failure(kind) {
		this._hasFailure = true;
		this._heartbeatStreak = 0;
		if (kind === "connectivity") {
			this._connectivityFailures += 1;
		} else {
			this._connectivityFailures = 0;
		}

		const elapsed = this._now() - this._lastSuccess;
		if (
			this._connectivityFailures >= OFFLINE_AFTER_FAILURES ||
			(this._hasFailure && elapsed >= OFFLINE_AFTER_MS)
		) {
			this._setState("offline");
			return;
		}

		if (kind === "server_busy" && this._state !== "offline") {
			this._setState("slow");
		}
	}

	record(kind) {
		switch (kind) {
			case "success":
				this._lastSuccess = this._now();
				this._connectivityFailures = 0;
				this._hasFailure = false;
				this._heartbeatStreak = 0;
				break;
			case "connectivity":
			case "server_busy":
				this._failure(kind);
				break;
			case "heartbeat_ok":
				this._lastSuccess = this._now();
				this._connectivityFailures = 0;
				this._hasFailure = false;
				this._heartbeatStreak += 1;
				if (this._heartbeatStreak >= RECOVERY_HEARTBEATS) {
					this._setState("online");
				}
				break;
			case "auth":
				// 401/403/417 mean the session expired, not that the network is down.
				break;
			default:
				throw new Error(`Health.record: unknown kind ${kind}`);
		}
	}
}
