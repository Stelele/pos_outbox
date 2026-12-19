import { describe, expect, it } from "vitest";

import { payloadHash } from "../../pos_outbox/public/js/pos_outbox/canonical.js";

// Hard-coded hex from the Python `payload_hash` (Task 3, tests/test_device.py).
const PAYLOAD_HASH_FIXTURE =
	"67329794277157d4420ba86e139830ec4e88708e9bb6b06819176719fb2fa5d0";

describe("payloadHash", () => {
	it("matches the Python payload_hash hex for the fixture", async () => {
		expect(await payloadHash({ a: 1, b: [{ x: 1.5, y: "z" }] })).toBe(PAYLOAD_HASH_FIXTURE);
	});

	it("is independent of key order and number spelling", async () => {
		const canonical = await payloadHash({ a: 1, b: [{ x: 1.5, y: "z" }] });
		const reordered = await payloadHash({ b: [{ y: "z", x: 1.50 }], a: 1 });

		expect(reordered).toBe(canonical);
		expect(reordered).toBe(PAYLOAD_HASH_FIXTURE);
	});

	it("matches Python for booleans, nulls, unicode and numeric edge cases", async () => {
		const payload = {
			flag: true,
			none: null,
			name: "Café — ü",
			nums: [0, -2.5, 100, 0.125],
			nested: { z: 1, a: 2 },
		};

		expect(await payloadHash(payload)).toBe(
			"4e32149fdc916fdcfaeab3807b72a8c0400a69283f48ed9e2f62fa51c53a6295",
		);
	});
});
