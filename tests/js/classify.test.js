import { describe, expect, it } from "vitest";

import { classifyFailure } from "../../pos_outbox/public/js/pos_outbox/classify.js";

describe("classifyFailure", () => {
	it.each([
		[{ timedOut: true }, "connectivity"],
		[{ status: 0 }, "connectivity"],
		[{ status: 502 }, "connectivity"],
		[{ status: 503 }, "connectivity"],
		[{ status: 504 }, "connectivity"],
		[
			{ status: 500, responseText: "<html>This site is currently being updated</html>" },
			"connectivity",
		],
		[{ status: 500, responseText: "SessionStopped" }, "connectivity"],
		[{ status: 401 }, "auth"],
		[{ status: 403 }, "auth"],
		[{ status: 417 }, "auth"],
		[{ status: 417, exc_type: "CSRFTokenError" }, "auth"],
		[
			{
				status: 500,
				responseText: "MySQLdb.OperationalError: (1040, 'Too many connections')",
			},
			"server_busy",
		],
		[{ status: 500, responseText: "error 1040" }, "server_busy"],
		[{ status: 429 }, "server_busy"],
		[{ exc_type: "ValidationError" }, "validation"],
		[{ status: 400, exc_type: "ValidationError" }, "validation"],
		[{ status: 200, exc_type: "ValidationError" }, "validation"],
		[{ status: 404, exc_type: "DoesNotExistError" }, "validation"],
		[{ status: 500, responseText: "Uncaught Exception" }, "other"],
		[{}, "other"],
	])("%o → %s", (input, expected) => {
		expect(classifyFailure(input)).toBe(expected);
	});
});
