import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const read = (relative) => readFileSync(new URL(relative, import.meta.url), "utf8");

describe("Firefox lockdown policy pack", () => {
	it("policies.json has the exact policy values", () => {
		const policies = JSON.parse(read("../../ops/firefox-lockdown/policies.json")).policies;
		expect(policies.DisablePrivateBrowsing).toBe(true);
		expect(policies.DisableDeveloperTools).toBe(true);
		expect(policies.BlockAboutConfig).toBe(true);
		expect(policies.BlockAboutProfiles).toBe(true);
		expect(policies.BlockAboutAddons).toBe(true);
		expect(policies.DisableProfileRefresh).toBe(true);
		expect(policies.DisableForgetButton).toBe(true);
		expect(policies.DisableSafeMode).toBe(true);
		expect(policies.ExtensionSettings).toEqual({
			"*": { installation_mode: "blocked" },
		});

		const sanitize = policies.SanitizeOnShutdown;
		expect(sanitize).toBeTruthy();
		expect(sanitize.Locked).toBe(true);
		for (const key of [
			"Cache",
			"Cookies",
			"Downloads",
			"FormData",
			"History",
			"Sessions",
			"SiteData",
			"OfflineApps",
		]) {
			expect(sanitize[key]).toBe(false);
		}
	});

	it("rollout docs mention policies.json, --kiosk and persist()", () => {
		for (const file of [
			"../../ops/firefox-lockdown/README.md",
			"../../docs/ops/firefox-lockdown.md",
		]) {
			const text = read(file);
			expect(text).toContain("policies.json");
			expect(text).toContain("--kiosk");
			expect(text).toContain("persist()");
		}
	});

	it("README and docs index point to the rollout guide", () => {
		expect(read("../../README.md")).toContain("docs/ops/firefox-lockdown.md");
		expect(read("../../docs/README.md")).toContain("ops/firefox-lockdown.md");
	});
});
