import { describe, expect, it, vi } from "vitest";

import {
	copyStampMatches,
	loadTillCopy,
	refreshTillCopy,
} from "../../pos_outbox/public/js/pos_outbox/till_copy.js";

const STAMP = {
	app_build: "0.0.1",
	pos_asset_hash: "/assets/erpnext/dist/js/point-of-sale.bundle.ABC.js",
	outbox_asset_hash: "/assets/pos_outbox/dist/js/pos_outbox.bundle.XYZ.js",
};

const CONFIG = {
	build: "0.0.1",
	till_copy_stamp: STAMP,
	offline_time_limit_hours: 4,
};

function makeCopy(overrides = {}) {
	const { stamp, ...rest } = overrides;
	return {
		schema: 1,
		captured_at: "2026-12-26T10:00:00.000Z",
		stamp: { ...STAMP, ...(stamp || {}) },
		pos_profile: "Main POS",
		profile: { company: "_Test Company" },
		items: [],
		...rest,
	};
}

function makeOutbox(initial = null) {
	let stored = initial;
	const entries = [{ uuid: "entry-1", status: "pending" }];
	return {
		entries,
		getTillCopy: vi.fn(async () => stored),
		saveTillCopy: vi.fn(async (copy) => {
			stored = copy;
		}),
		clearTillCopy: vi.fn(async () => {
			stored = null;
		}),
		clearEntries: vi.fn(),
		commitSale: vi.fn(),
		getStored: () => stored,
	};
}

describe("till_copy", () => {
	describe("copyStampMatches", () => {
		it("is true only when all three stamp fields match", () => {
			expect(copyStampMatches(makeCopy(), STAMP)).toBe(true);
		});

		it("is false when app_build differs", () => {
			expect(copyStampMatches(makeCopy({ stamp: { app_build: "0.0.2" } }), STAMP)).toBe(
				false
			);
			expect(copyStampMatches(makeCopy(), { ...STAMP, app_build: "0.0.2" })).toBe(false);
		});

		it("is false when pos_asset_hash differs", () => {
			expect(
				copyStampMatches(makeCopy({ stamp: { pos_asset_hash: "/assets/old.js" } }), STAMP)
			).toBe(false);
			expect(
				copyStampMatches(makeCopy(), { ...STAMP, pos_asset_hash: "/assets/new.js" })
			).toBe(false);
		});

		it("is false when outbox_asset_hash differs", () => {
			expect(
				copyStampMatches(
					makeCopy({ stamp: { outbox_asset_hash: "/assets/old.js" } }),
					STAMP
				)
			).toBe(false);
			expect(
				copyStampMatches(makeCopy(), { ...STAMP, outbox_asset_hash: "/assets/new.js" })
			).toBe(false);
		});

		it("is true when matching empty-string hash components are both empty", () => {
			const emptyHashes = {
				app_build: "0.0.1",
				pos_asset_hash: "",
				outbox_asset_hash: "",
			};
			const copy = makeCopy({ stamp: emptyHashes });

			expect(copyStampMatches(copy, emptyHashes)).toBe(true);
			expect(copyStampMatches(copy, { ...emptyHashes, app_build: "" })).toBe(false);
		});

		it("is false when empty and non-empty hash values differ", () => {
			expect(copyStampMatches(makeCopy({ stamp: { pos_asset_hash: "" } }), STAMP)).toBe(
				false
			);
			expect(copyStampMatches(makeCopy(), { ...STAMP, outbox_asset_hash: "" })).toBe(false);
		});

		it("is false for missing or non-string stamp fields", () => {
			expect(copyStampMatches(null, STAMP)).toBe(false);
			expect(copyStampMatches({}, STAMP)).toBe(false);
			expect(copyStampMatches({ stamp: { ...STAMP } }, null)).toBe(false);
			expect(
				copyStampMatches({ stamp: { app_build: "0.0.1" } }, { app_build: "0.0.1" })
			).toBe(false);
			expect(copyStampMatches(makeCopy({ stamp: { app_build: "" } }), STAMP)).toBe(false);
			expect(
				copyStampMatches(makeCopy({ stamp: { pos_asset_hash: undefined } }), STAMP)
			).toBe(false);
			expect(copyStampMatches(makeCopy({ stamp: { outbox_asset_hash: 1 } }), STAMP)).toBe(
				false
			);
			expect(
				copyStampMatches(makeCopy({ stamp: { app_build: 1 } }), {
					...STAMP,
					app_build: "1",
				})
			).toBe(false);
			expect(copyStampMatches(makeCopy(), { ...STAMP, app_build: "" })).toBe(false);
		});
	});

	describe("loadTillCopy", () => {
		it("returns a stored copy whose stamp matches", async () => {
			const copy = makeCopy();
			const outbox = makeOutbox(copy);

			const loaded = await loadTillCopy({ outbox, config: CONFIG });

			expect(loaded).toEqual(copy);
			expect(outbox.getTillCopy).toHaveBeenCalledTimes(1);
			expect(outbox.clearTillCopy).not.toHaveBeenCalled();
			expect(outbox.clearEntries).not.toHaveBeenCalled();
			expect(outbox.entries).toEqual([{ uuid: "entry-1", status: "pending" }]);
		});

		it("returns null when no copy is stored", async () => {
			const outbox = makeOutbox(null);

			expect(await loadTillCopy({ outbox, config: CONFIG })).toBeNull();
			expect(outbox.clearTillCopy).not.toHaveBeenCalled();
		});

		it("clears a corrupted non-object stored value", async () => {
			const outbox = makeOutbox("corrupted");

			expect(await loadTillCopy({ outbox, config: CONFIG })).toBeNull();
			expect(outbox.clearTillCopy).toHaveBeenCalledTimes(1);
			expect(outbox.getStored()).toBeNull();
		});

		it("accepts matching empty-string fallback hashes when no till_copy_stamp is provided", async () => {
			const copy = makeCopy({
				stamp: { app_build: "0.0.1", pos_asset_hash: "", outbox_asset_hash: "" },
			});
			const outbox = makeOutbox(copy);

			const loaded = await loadTillCopy({ outbox, config: { build: "0.0.1" } });

			expect(loaded).toEqual(copy);
			expect(outbox.clearTillCopy).not.toHaveBeenCalled();
		});

		it("clears a copy with non-empty hashes when the fallback hashes are empty", async () => {
			const copy = makeCopy({
				stamp: {
					app_build: "0.0.1",
					pos_asset_hash: "/assets/old.js",
					outbox_asset_hash: "",
				},
			});
			const outbox = makeOutbox(copy);

			const loaded = await loadTillCopy({ outbox, config: { build: "0.0.1" } });

			expect(loaded).toBeNull();
			expect(outbox.clearTillCopy).toHaveBeenCalledTimes(1);
		});

		it("clears a stamp-mismatched copy and leaves outbox entries untouched", async () => {
			const stale = makeCopy({ stamp: { pos_asset_hash: "/assets/old.js" } });
			const entries = [{ uuid: "entry-1", status: "pending" }];
			const outbox = makeOutbox(stale);
			outbox.entries = entries;

			const loaded = await loadTillCopy({ outbox, config: CONFIG });

			expect(loaded).toBeNull();
			expect(outbox.clearTillCopy).toHaveBeenCalledTimes(1);
			expect(outbox.getStored()).toBeNull();
			expect(outbox.entries).toBe(entries);
			expect(outbox.entries).toEqual([{ uuid: "entry-1", status: "pending" }]);
			expect(outbox.clearEntries).not.toHaveBeenCalled();
			expect(outbox.commitSale).not.toHaveBeenCalled();
			expect(outbox.getTillCopy).toHaveBeenCalledTimes(1);
		});

		it("uses config.build as app_build when no till_copy_stamp is provided", async () => {
			const copy = makeCopy({
				stamp: { app_build: "0.0.2", pos_asset_hash: "", outbox_asset_hash: "" },
			});
			const outbox = makeOutbox(copy);

			const loaded = await loadTillCopy({ outbox, config: { build: "0.0.1" } });

			expect(loaded).toBeNull();
			expect(outbox.clearTillCopy).toHaveBeenCalledTimes(1);
		});
	});

	describe("refreshTillCopy", () => {
		it("fetches and saves when no copy exists", async () => {
			const outbox = makeOutbox(null);
			const fetched = makeCopy({ captured_at: "2026-12-26T10:05:00.000Z" });
			const rpc = vi.fn(async () => fetched);
			const now = () => Date.parse("2026-12-26T10:10:00.000Z");

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
				now,
			});

			expect(rpc).toHaveBeenCalledTimes(1);
			expect(rpc).toHaveBeenCalledWith("pos_outbox.api.till_copy.get_till_copy", {
				pos_profile: "Main POS",
			});
			expect(outbox.saveTillCopy).toHaveBeenCalledWith(fetched);
			expect(result).toBe(fetched);
			expect(outbox.clearTillCopy).not.toHaveBeenCalled();
		});

		it("saves a fetched copy with matching empty-string hashes", async () => {
			const config = { build: "0.0.1" };
			const fetched = makeCopy({
				stamp: { app_build: "0.0.1", pos_asset_hash: "", outbox_asset_hash: "" },
			});
			const outbox = makeOutbox(null);
			const rpc = vi.fn(async () => fetched);

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config,
				profile: "Main POS",
			});

			expect(result).toBe(fetched);
			expect(outbox.saveTillCopy).toHaveBeenCalledWith(fetched);
			expect(outbox.clearTillCopy).not.toHaveBeenCalled();
		});

		it("does not fetch when the valid stored copy is fresh", async () => {
			const stored = makeCopy({ captured_at: "2026-12-26T09:50:00.000Z" });
			const outbox = makeOutbox(stored);
			const rpc = vi.fn(async () => makeCopy());
			const now = () => Date.parse("2026-12-26T10:00:00.000Z");

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
				freshMs: 30 * 60 * 1000,
				now,
			});

			expect(result).toBe(stored);
			expect(rpc).not.toHaveBeenCalled();
			expect(outbox.saveTillCopy).not.toHaveBeenCalled();
			expect(outbox.clearTillCopy).not.toHaveBeenCalled();
		});

		it("fetches when the stored copy is stale", async () => {
			const stale = makeCopy({ captured_at: "2026-12-26T09:00:00.000Z" });
			const fresh = makeCopy({ captured_at: "2026-12-26T10:00:00.000Z" });
			const outbox = makeOutbox(stale);
			const rpc = vi.fn(async () => fresh);
			const now = () => Date.parse("2026-12-26T10:00:00.000Z");

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
				freshMs: 30 * 60 * 1000,
				now,
			});

			expect(rpc).toHaveBeenCalledTimes(1);
			expect(outbox.saveTillCopy).toHaveBeenCalledWith(fresh);
			expect(result).toBe(fresh);
		});

		it("treats an unparseable captured_at as stale and fetches", async () => {
			const bad = makeCopy({ captured_at: "not-a-date" });
			const fresh = makeCopy();
			const outbox = makeOutbox(bad);
			const rpc = vi.fn(async () => fresh);

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
			});

			expect(rpc).toHaveBeenCalledTimes(1);
			expect(result).toBe(fresh);
			expect(outbox.saveTillCopy).toHaveBeenCalledWith(fresh);
		});

		it("keeps the old valid copy when the fetch fails", async () => {
			const stale = makeCopy({ captured_at: "2026-12-26T09:00:00.000Z" });
			const outbox = makeOutbox(stale);
			const rpc = vi.fn(async () => {
				throw new Error("offline");
			});
			const now = () => Date.parse("2026-12-26T10:00:00.000Z");

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
				now,
			});

			expect(result).toBe(stale);
			expect(outbox.saveTillCopy).not.toHaveBeenCalled();
			expect(outbox.clearTillCopy).not.toHaveBeenCalled();
		});

		it("returns null when the fetch fails and there is no old copy", async () => {
			const outbox = makeOutbox(null);
			const rpc = vi.fn(async () => {
				throw new Error("offline");
			});

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
			});

			expect(result).toBeNull();
			expect(outbox.saveTillCopy).not.toHaveBeenCalled();
		});

		it("rejects a fetched copy with a mismatched stamp without saving it", async () => {
			const outbox = makeOutbox(null);
			const bad = makeCopy({ stamp: { outbox_asset_hash: "/assets/other.js" } });
			const rpc = vi.fn(async () => bad);

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
			});

			expect(result).toBeNull();
			expect(outbox.saveTillCopy).not.toHaveBeenCalled();
			expect(outbox.getStored()).toBeNull();
		});

		it("keeps the old valid copy when the fetched copy stamp mismatches", async () => {
			const stale = makeCopy({ captured_at: "2026-12-26T09:00:00.000Z" });
			const outbox = makeOutbox(stale);
			const bad = makeCopy({ stamp: { app_build: "0.0.2" } });
			const rpc = vi.fn(async () => bad);
			const now = () => Date.parse("2026-12-26T10:00:00.000Z");

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
				now,
			});

			expect(result).toBe(stale);
			expect(outbox.saveTillCopy).not.toHaveBeenCalled();
		});

		it("clears a mismatched stored copy before fetching and returns null when fetch fails", async () => {
			const mismatch = makeCopy({ stamp: { app_build: "0.0.0" } });
			const outbox = makeOutbox(mismatch);
			const rpc = vi.fn(async () => {
				throw new Error("offline");
			});

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
			});

			expect(result).toBeNull();
			expect(outbox.clearTillCopy).toHaveBeenCalledTimes(1);
			expect(outbox.getStored()).toBeNull();
			expect(outbox.saveTillCopy).not.toHaveBeenCalled();
		});

		it("treats a future captured_at as stale and fetches", async () => {
			const future = makeCopy({ captured_at: "2026-12-26T10:10:00.000Z" });
			const fresh = makeCopy({ captured_at: "2026-12-26T10:00:00.000Z" });
			const outbox = makeOutbox(future);
			const rpc = vi.fn(async () => fresh);
			const now = () => Date.parse("2026-12-26T10:00:00.000Z");

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
				now,
			});

			expect(rpc).toHaveBeenCalledTimes(1);
			expect(result).toBe(fresh);
			expect(outbox.saveTillCopy).toHaveBeenCalledWith(fresh);
		});

		it("treats a copy at exactly the age limit as stale and fetches", async () => {
			const boundary = makeCopy({ captured_at: "2026-12-26T09:30:00.000Z" });
			const fresh = makeCopy({ captured_at: "2026-12-26T10:00:00.000Z" });
			const outbox = makeOutbox(boundary);
			const rpc = vi.fn(async () => fresh);
			const now = () => Date.parse("2026-12-26T10:00:00.000Z");

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
				freshMs: 30 * 60 * 1000,
				now,
			});

			expect(rpc).toHaveBeenCalledTimes(1);
			expect(result).toBe(fresh);
		});

		it("does not treat a fresh copy for another profile as reusable", async () => {
			const other = makeCopy({ pos_profile: "Other POS" });
			const fetched = makeCopy({ pos_profile: "Main POS" });
			const outbox = makeOutbox(other);
			const rpc = vi.fn(async () => fetched);
			const now = () => Date.parse("2026-12-26T10:00:00.000Z");

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
				now,
			});

			expect(rpc).toHaveBeenCalledTimes(1);
			expect(result).toBe(fetched);
			expect(outbox.saveTillCopy).toHaveBeenCalledWith(fetched);
		});

		it("returns null instead of another profile's copy when fetch fails", async () => {
			const other = makeCopy({ pos_profile: "Other POS" });
			const outbox = makeOutbox(other);
			const rpc = vi.fn(async () => {
				throw new Error("offline");
			});

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
			});

			expect(result).toBeNull();
		});

		it("rejects a fetched copy for another profile without saving it", async () => {
			const outbox = makeOutbox(null);
			const wrong = makeCopy({ pos_profile: "Other POS" });
			const rpc = vi.fn(async () => wrong);

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
			});

			expect(result).toBeNull();
			expect(outbox.saveTillCopy).not.toHaveBeenCalled();
		});

		it("returns the old valid copy when saving the fetched copy fails", async () => {
			const stale = makeCopy({ captured_at: "2026-12-26T09:00:00.000Z" });
			const fresh = makeCopy({ captured_at: "2026-12-26T10:00:00.000Z" });
			const outbox = makeOutbox(stale);
			outbox.saveTillCopy = vi.fn(async () => {
				throw new Error("quota");
			});
			const rpc = vi.fn(async () => fresh);
			const now = () => Date.parse("2026-12-26T10:00:00.000Z");

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
				now,
			});

			expect(result).toBe(stale);
		});

		it("returns null when saving the fetched copy fails and no old copy exists", async () => {
			const outbox = makeOutbox(null);
			outbox.saveTillCopy = vi.fn(async () => {
				throw new Error("quota");
			});
			const rpc = vi.fn(async () => makeCopy());

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
			});

			expect(result).toBeNull();
		});

		it("keeps the old valid copy when the rpc resolves null", async () => {
			const stale = makeCopy({ captured_at: "2026-12-26T09:00:00.000Z" });
			const outbox = makeOutbox(stale);
			const rpc = vi.fn(async () => null);
			const now = () => Date.parse("2026-12-26T10:00:00.000Z");

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
				now,
			});

			expect(result).toBe(stale);
			expect(outbox.saveTillCopy).not.toHaveBeenCalled();
		});

		it("returns null when the rpc resolves null and no old copy exists", async () => {
			const outbox = makeOutbox(null);
			const rpc = vi.fn(async () => null);

			const result = await refreshTillCopy({
				outbox,
				rpc,
				config: CONFIG,
				profile: "Main POS",
			});

			expect(result).toBeNull();
			expect(outbox.saveTillCopy).not.toHaveBeenCalled();
		});
	});
});
