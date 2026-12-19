import { describe, expect, test } from "vitest";
import { mapToolExposure } from "../src/experimental/durable-tui/exposure-mapping.ts";

describe("mapToolExposure", () => {
	test("direct maps to the default callers with no extra registration fields", () => {
		const mapping = mapToolExposure("direct");
		expect(mapping).toEqual({ kind: "precise", exposure: "direct", fields: {} });
	});

	test("model-only maps exactly to callers [model]", () => {
		const mapping = mapToolExposure("model-only");
		expect(mapping).toEqual({ kind: "precise", exposure: "model-only", fields: { callers: ["model"] } });
		if (mapping.kind !== "precise") throw new Error("model-only must map precisely");
		expect(mapping.fields.callers).toEqual(["model"]);
		expect(mapping.fields.deferred).toBeUndefined();
	});

	test("codemode degrades to a direct mirror and is marked degraded", () => {
		const mapping = mapToolExposure("codemode");
		expect(mapping).toEqual({ kind: "degraded", exposure: "codemode", fields: {} });
	});

	test("deferred degrades to a direct mirror and is marked degraded", () => {
		const mapping = mapToolExposure("deferred");
		expect(mapping).toEqual({ kind: "degraded", exposure: "deferred", fields: {} });
		if (mapping.kind !== "degraded") throw new Error("deferred must be marked degraded");
		// Degraded mirrors register like direct tools: no callers restriction.
		expect(mapping.fields.callers).toBeUndefined();
		expect(mapping.fields.deferred).toBeUndefined();
	});

	test("hidden is excluded so it never enters the model-visible surface", () => {
		const mapping = mapToolExposure("hidden");
		expect(mapping).toEqual({ kind: "excluded", exposure: "hidden" });
	});
});
