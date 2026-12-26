/**
 * Outbox sender loop.
 *
 * Only the holder of the Web Lock "pos_outbox_sender" sends. Pending entries are
 * sent oldest-first in batches of at most 5 to pos_outbox.api.ingest.ingest.
 * Results are persisted (markResult) and emitted to onResult listeners; auth
 * failures stop the loop without touching entries or pushing Health offline.
 */

import { classifyFailure } from "./classify.js";

export const SENDER_LOCK = "pos_outbox_sender";
export const INGEST_METHOD = "pos_outbox.api.ingest.ingest";

const BATCH_LIMIT = 5;
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 60_000;
const DEFAULT_RETRY_AFTER_SECONDS = 5;
const POLL_MS = 5000;
const AUTH_EXC_TYPES = new Set(["AuthenticationError", "PermissionError", "CSRFTokenError"]);

function defaultSleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function responseText(body) {
	if (typeof body === "string") return body;
	if (body === null || body === undefined) return "";
	try {
		return JSON.stringify(body);
	} catch {
		return String(body);
	}
}

function parseBody(body) {
	if (typeof body !== "string") return body;
	try {
		return JSON.parse(body);
	} catch {
		return body;
	}
}

function extractResults(body) {
	if (Array.isArray(body?.results)) return body.results;
	if (Array.isArray(body?.message?.results)) return body.message.results;
	return null;
}

function wireEntry(entry) {
	return {
		uuid: entry.uuid,
		device: entry.device,
		seq: entry.seq,
		till_receipt_no: entry.till_receipt_no,
		user: entry.user,
		opening_entry: entry.opening_entry,
		pos_profile: entry.pos_profile,
		schema_version: entry.schema_version,
		payload_hash: entry.payload_hash,
		payload: entry.payload,
		mode: entry.mode,
		sale_time: entry.sale_time,
		kind: entry.kind,
		reprint_count: Number(entry.reprint_count) || 0,
	};
}

export class Sender {
	constructor({
		outbox,
		post,
		health,
		lock = globalThis.navigator?.locks,
		now = () => Date.now(),
		sleep = defaultSleep,
	} = {}) {
		this.outbox = outbox;
		this.post = post;
		this.health = health;
		this.lock = lock;
		this.now = now;
		this.sleep = sleep;
		this.authRequired = false;
		this._listeners = new Set();
		this._queue = Promise.resolve();
		this._started = false;
		this._running = false;
		this._timer = null;
		this._unsubscribe = null;
	}

	onResult(cb) {
		this._listeners.add(cb);
		return () => this._listeners.delete(cb);
	}

	_emit(result) {
		for (const listener of [...this._listeners]) {
			try {
				listener(result);
			} catch {
				// A UI listener must never break the sender loop.
			}
		}
	}

	start() {
		if (this._started) return;
		this._started = true;
		if (typeof this.health?.onChange === "function") {
			this._unsubscribe = this.health.onChange((state) => {
				if (this._started && state !== "offline") this._kick();
			});
		}
		this._kick();
	}

	stop() {
		this._started = false;
		if (this._timer) {
			clearTimeout(this._timer);
			this._timer = null;
		}
		if (this._unsubscribe) {
			this._unsubscribe();
			this._unsubscribe = null;
		}
	}

	_kick() {
		if (!this._started || this._running) return;
		this._running = true;
		this.flushNow()
			.catch(() => {})
			.finally(() => {
				this._running = false;
				if (this._started && !this.authRequired) this._schedule();
			});
	}

	_schedule() {
		if (!this._started || this._timer) return;
		this._timer = setTimeout(() => {
			this._timer = null;
			this._kick();
		}, POLL_MS);
		this._timer.unref?.();
	}

	flushNow(options = {}) {
		const run = () => this._withSenderLock(() => this._drain(options));
		const next = this._queue.then(run, run);
		this._queue = next.catch(() => {});
		return next;
	}

	async _withSenderLock(work) {
		const locks = this.lock;
		if (!locks || typeof locks.request !== "function") {
			await work();
			return;
		}
		await locks.request(SENDER_LOCK, { ifAvailable: true }, async (lock) => {
			if (!lock) return;
			await work();
		});
	}

	async _device() {
		if (typeof this.outbox.getDevice === "function") return this.outbox.getDevice();
		return null;
	}

	async _post(args) {
		try {
			const response = await this.post(INGEST_METHOD, args);
			return response ?? { status: 0, body: "", retryAfter: null };
		} catch (err) {
			return { status: 0, body: err?.message ?? String(err), retryAfter: null };
		}
	}

	_classify(status, body) {
		const excType = body && typeof body === "object" ? body.exc_type : undefined;
		if (excType && AUTH_EXC_TYPES.has(excType)) return "auth";
		return classifyFailure({ status, responseText: responseText(body), exc_type: excType });
	}

	_retryAfterSeconds(value) {
		if (value === null || value === undefined || value === "") {
			return DEFAULT_RETRY_AFTER_SECONDS;
		}
		const numeric = Number(value);
		return Number.isFinite(numeric) ? numeric : DEFAULT_RETRY_AFTER_SECONDS;
	}

	async _drain({ interactive = 0, uuid = null } = {}) {
		const interactiveFlag = interactive ? 1 : 0;
		let attempt = 0;
		let firstBatch = true;

		while (this.health.state !== "offline") {
			const device = await this._device();
			if (!device?.uuid || !device?.secret) break;

			let entries;
			if (uuid) {
				const target =
					typeof this.outbox.getEntry === "function"
						? await this.outbox.getEntry(uuid)
						: (await this.outbox.pending(Number.MAX_SAFE_INTEGER)).find(
								(entry) => entry.uuid === uuid
						  );
				entries = target?.status === "pending" ? [target] : [];
			} else {
				entries = await this.outbox.pending(BATCH_LIMIT);
			}
			if (!entries || entries.length === 0) break;

			const batchInteractive = uuid ? interactiveFlag : firstBatch ? interactiveFlag : 0;
			firstBatch = false;

			const response = await this._post({
				device: device.uuid,
				secret: device.secret,
				entries: entries.map(wireEntry),
				interactive: batchInteractive,
			});

			const status = Number(response?.status ?? 0);
			const body = parseBody(response?.body);

			if (status === 200) {
				const results = extractResults(body);
				if (results) {
					this.health.record("success");
					this.authRequired = false;
					attempt = 0;
					let sawTransient = false;
					for (const result of results) {
						if (!result?.uuid) continue;
						await this.outbox.markResult(result.uuid, result);
						this._emit(result);
						if (result.status === "retry" || result.status === "in_progress") {
							sawTransient = true;
						}
					}
					if (sawTransient || results.length < entries.length) {
						// Server stopped early on a transient error: leave the rest pending
						// for the next flush instead of spinning immediately.
						this.health.record("server_busy");
						break;
					}
					continue;
				}
			}

			const classification = this._classify(status, body);
			if (status === 429) {
				this.health.record("server_busy");
				const seconds = this._retryAfterSeconds(response?.retryAfter);
				await this.sleep(Math.max(0, seconds * 1000));
				continue;
			}
			if (classification === "auth") {
				this.health.record("auth");
				this.authRequired = true;
				this._emit({ status: "auth_required" });
				break;
			}
			if (classification === "connectivity" || classification === "server_busy") {
				this.health.record(classification);
				const cap = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** attempt);
				attempt += 1;
				const delay = Math.floor(Math.random() * cap);
				await this.sleep(delay);
				continue;
			}
			// Unexpected (validation/other): leave entries untouched and stop this flush.
			break;
		}
	}
}
