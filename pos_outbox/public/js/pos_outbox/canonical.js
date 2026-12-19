/**
 * Canonical JSON and payload hashing shared with the Python ingest.
 *
 * Mirrors pos_outbox/ingest/canonical.py byte-for-byte: numbers (not booleans) are
 * turned into strings via toFixed(9) with trailing zeros and a trailing dot stripped,
 * keys are sorted by Unicode code point, and the JSON has no spaces. The UTF-8 bytes
 * are hashed with SHA-256 through crypto.subtle (browser and Node 20+).
 */

function formatNumber(value) {
	if (Object.is(value, -0)) return "-0";
	return value.toFixed(9).replace(/0+$/, "").replace(/\.$/, "");
}

function compareCodePoints(a, b) {
	const left = Array.from(a);
	const right = Array.from(b);
	const length = Math.min(left.length, right.length);
	for (let i = 0; i < length; i += 1) {
		const diff = left[i].codePointAt(0) - right[i].codePointAt(0);
		if (diff !== 0) return diff;
	}
	return left.length - right.length;
}

function canonicalJson(value) {
	if (value === null) return "null";

	const type = typeof value;
	if (type === "boolean") return value ? "true" : "false";
	if (type === "number") {
		if (!Number.isFinite(value)) {
			throw new TypeError("payloadHash: non-finite numbers are not supported");
		}
		return JSON.stringify(formatNumber(value));
	}
	if (type === "string") return JSON.stringify(value);
	if (Array.isArray(value)) {
		return `[${value.map(canonicalJson).join(",")}]`;
	}
	if (type === "object") {
		const keys = Object.keys(value)
			.filter((key) => value[key] !== undefined)
			.sort(compareCodePoints);
		const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
		return `{${entries.join(",")}}`;
	}
	throw new TypeError(`payloadHash: unsupported value type ${type}`);
}

function toHex(buffer) {
	let hex = "";
	for (const byte of new Uint8Array(buffer)) {
		hex += byte.toString(16).padStart(2, "0");
	}
	return hex;
}

export async function payloadHash(obj) {
	const encoded = new TextEncoder().encode(canonicalJson(obj));
	const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
	return toHex(digest);
}
