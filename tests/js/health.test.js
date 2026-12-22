import { describe, expect, it } from "vitest";

import { Health } from "../../pos_outbox/public/js/pos_outbox/health.js";

function createHealth() {
	let time = 0;
	const health = new Health({ now: () => time });
	return {
		health,
		advance(ms) {
			time += ms;
		},
	};
}

describe("Health", () => {
	it("starts online", () => {
		const { health } = createHealth();
		expect(health.state).toBe("online");
	});

	it("stays online after two connectivity failures, offline on the third", () => {
		const { health } = createHealth();

		health.record("connectivity");
		health.record("connectivity");
		expect(health.state).toBe("online");

		health.record("connectivity");
		expect(health.state).toBe("offline");
	});

	it("goes offline after 20 s without a success when a failure occurs", () => {
		const { health, advance } = createHealth();

		health.record("success");
		advance(21_000);
		health.record("connectivity");

		expect(health.state).toBe("offline");
	});

	it("never changes state on auth failures", () => {
		const { health, advance } = createHealth();

		for (let i = 0; i < 10; i += 1) {
			health.record("auth");
		}
		expect(health.state).toBe("online");

		health.record("server_busy");
		expect(health.state).toBe("slow");
		for (let i = 0; i < 10; i += 1) {
			health.record("auth");
		}
		expect(health.state).toBe("slow");

		health.record("connectivity");
		health.record("connectivity");
		health.record("connectivity");
		expect(health.state).toBe("offline");
		for (let i = 0; i < 10; i += 1) {
			health.record("auth");
		}
		expect(health.state).toBe("offline");
		advance(60_000);
		expect(health.state).toBe("offline");
	});

	it("returns from offline to online only after two consecutive heartbeat_ok", () => {
		const { health } = createHealth();

		health.record("connectivity");
		health.record("connectivity");
		health.record("connectivity");
		expect(health.state).toBe("offline");

		health.record("heartbeat_ok");
		expect(health.state).toBe("offline");

		health.record("heartbeat_ok");
		expect(health.state).toBe("online");
	});

	it("goes slow on server_busy and recovers after two heartbeat_ok", () => {
		const { health } = createHealth();

		health.record("server_busy");
		expect(health.state).toBe("slow");

		health.record("heartbeat_ok");
		expect(health.state).toBe("slow");

		health.record("heartbeat_ok");
		expect(health.state).toBe("online");
	});

	it("notifies onChange on state transitions only", () => {
		const { health } = createHealth();
		const seen = [];
		health.onChange((state) => seen.push(state));

		health.record("success");
		health.record("server_busy");
		health.record("connectivity");
		health.record("connectivity");
		health.record("connectivity");

		expect(seen).toEqual(["slow", "offline"]);
	});
});
