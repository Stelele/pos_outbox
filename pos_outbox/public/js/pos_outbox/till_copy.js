/**
 * Pure till-copy stamp checks and refresh/cache logic.
 *
 * The till copy is stamped with the app build and POS bundle asset paths. A copy
 * whose stamp does not match the running config is discarded (the outbox entries
 * are never touched). `rpc` must obey `rpc(method, args) -> Promise<message>`:
 * it resolves with the whitelisted method's message object and rejects on error.
 */

const STAMP_KEYS = ["app_build", "pos_asset_hash", "outbox_asset_hash"];

function expectedStamp(config) {
	const configured = config?.till_copy_stamp;
	if (configured && typeof configured === "object") {
		return {
			app_build:
				typeof configured.app_build === "string" && configured.app_build
					? configured.app_build
					: typeof config?.build === "string"
						? config.build
						: "",
			pos_asset_hash:
				typeof configured.pos_asset_hash === "string" ? configured.pos_asset_hash : "",
			outbox_asset_hash:
				typeof configured.outbox_asset_hash === "string" ? configured.outbox_asset_hash : "",
		};
	}
	return {
		app_build: typeof config?.build === "string" ? config.build : "",
		pos_asset_hash: "",
		outbox_asset_hash: "",
	};
}

export function copyStampMatches(copy, stamp) {
	const actual = copy?.stamp;
	if (!actual || typeof actual !== "object" || !stamp || typeof stamp !== "object") {
		return false;
	}
	for (const key of STAMP_KEYS) {
		const expected = stamp[key];
		const got = actual[key];
		if (typeof expected !== "string" || typeof got !== "string") return false;
		if (got !== expected) return false;
	}
	return true;
}

async function clearStoredCopy(outbox) {
	try {
		if (typeof outbox.clearTillCopy === "function") await outbox.clearTillCopy();
	} catch (err) {
		// A failed delete still leaves the mismatched copy unusable.
	}
}

export async function loadTillCopy({ outbox, config } = {}) {
	if (!outbox || typeof outbox.getTillCopy !== "function") return null;
	let copy = null;
	try {
		copy = await outbox.getTillCopy();
	} catch (err) {
		return null;
	}
	if (copy === null || copy === undefined) return null;
	if (typeof copy !== "object" || Array.isArray(copy)) {
		await clearStoredCopy(outbox);
		return null;
	}
	if (copyStampMatches(copy, expectedStamp(config))) return copy;
	await clearStoredCopy(outbox);
	return null;
}

export async function refreshTillCopy({
	outbox,
	rpc,
	config,
	profile,
	freshMs = 30 * 60 * 1000,
	now = () => Date.now(),
} = {}) {
	const existing = await loadTillCopy({ outbox, config });
	if (existing) {
		const capturedMs = Date.parse(existing.captured_at);
		if (Number.isFinite(capturedMs) && now() - capturedMs < freshMs) {
			return existing;
		}
	}
	const expected = expectedStamp(config);
	if (typeof rpc !== "function") return existing ?? null;
	let fetched = null;
	try {
		fetched = await rpc("pos_outbox.api.till_copy.get_till_copy", { pos_profile: profile });
	} catch (err) {
		return existing ?? null;
	}
	if (!fetched || typeof fetched !== "object" || !copyStampMatches(fetched, expected)) {
		return existing ?? null;
	}
	try {
		await outbox.saveTillCopy(fetched);
	} catch (err) {
		return existing ?? null;
	}
	return fetched;
}
