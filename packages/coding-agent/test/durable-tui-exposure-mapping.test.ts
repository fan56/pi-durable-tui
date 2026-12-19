import { describe, expect, test } from "vitest";
import type { ToolInfo, ToolNamespace } from "../src/core/extensions/types.ts";
import { mapToolExposure } from "../src/experimental/durable-tui/exposure-mapping.ts";

const AVAILABLE = { discoveryToolsAvailable: true };
const UNAVAILABLE = { discoveryToolsAvailable: false };

/** A minimal ToolInfo carrying just what the mapping reads. */
function info(exposure: ToolInfo["exposure"], namespace?: ToolNamespace): ToolInfo {
	return {
		name: "mcp__server__tool",
		description: "a tool",
		parameters: { type: "object" },
		exposure,
		...(namespace === undefined ? {} : { namespace }),
		sourceInfo: { path: "extensions/test.ts" },
	} as unknown as ToolInfo;
}

describe("mapToolExposure", () => {
	test("direct maps to the default callers with no extra registration fields", () => {
		const mapping = mapToolExposure(info("direct"), AVAILABLE);
		expect(mapping).toEqual({ kind: "precise", exposure: "direct", fields: {} });
	});

	test("model-only maps exactly to callers [model]", () => {
		const mapping = mapToolExposure(info("model-only"), AVAILABLE);
		expect(mapping).toEqual({ kind: "precise", exposure: "model-only", fields: { callers: ["model"] } });
		if (mapping.kind !== "precise") throw new Error("model-only must map precisely");
		expect(mapping.fields.callers).toEqual(["model"]);
		expect(mapping.fields.deferred).toBeUndefined();
		expect(mapping.fields.namespace).toBeUndefined();
	});

	test("codemode maps precisely to callers [tools], keeping the tool off the model face", () => {
		const mapping = mapToolExposure(info("codemode"), AVAILABLE);
		expect(mapping).toEqual({ kind: "precise", exposure: "codemode", fields: { callers: ["tools"] } });
		if (mapping.kind !== "precise") throw new Error("codemode must map precisely");
		expect(mapping.fields.callers).toEqual(["tools"]);
		expect(mapping.fields.deferred).toBeUndefined();
	});

	test("codemode carries a namespace mapped per D-5a when one is declared", () => {
		const mapping = mapToolExposure(
			info("codemode", {
				name: "mcp__docs",
				aliases: ["docs"],
				description: "Docs server",
				instructions: "Call add(a, b).",
			}),
			AVAILABLE,
		);
		if (mapping.kind !== "precise") throw new Error("codemode must map precisely");
		// aliases dropped, name/instructions verbatim, description kept.
		expect(mapping.fields.namespace).toEqual({
			name: "mcp__docs",
			description: "Docs server",
			instructions: "Call add(a, b).",
		});
		expect(mapping.fields.namespace && "aliases" in mapping.fields.namespace).toBe(false);
	});

	test("a namespace without a description maps to an empty durable description", () => {
		const mapping = mapToolExposure(info("codemode", { name: "mcp__docs" }), AVAILABLE);
		if (mapping.kind !== "precise") throw new Error("codemode must map precisely");
		expect(mapping.fields.namespace).toEqual({ name: "mcp__docs", description: "" });
		expect(mapping.fields.namespace && "instructions" in mapping.fields.namespace).toBe(false);
	});

	test("deferred maps precisely to deferred: true and carries the namespace", () => {
		const mapping = mapToolExposure(info("deferred", { name: "mcp__docs", description: "Docs server" }), AVAILABLE);
		expect(mapping).toEqual({
			kind: "precise",
			exposure: "deferred",
			fields: { deferred: true, namespace: { name: "mcp__docs", description: "Docs server" } },
		});
		if (mapping.kind !== "precise") throw new Error("deferred must map precisely");
		expect(mapping.fields.callers).toBeUndefined();
	});

	test("without the discovery tools codemode degrades to a direct mirror", () => {
		const mapping = mapToolExposure(info("codemode", { name: "mcp__docs", description: "Docs" }), UNAVAILABLE);
		expect(mapping).toEqual({ kind: "degraded", exposure: "codemode", fields: {} });
	});

	test("without the discovery tools deferred degrades to a direct mirror", () => {
		const mapping = mapToolExposure(info("deferred", { name: "mcp__docs", description: "Docs" }), UNAVAILABLE);
		expect(mapping).toEqual({ kind: "degraded", exposure: "deferred", fields: {} });
		if (mapping.kind !== "degraded") throw new Error("deferred must be marked degraded");
		// Degraded mirrors register like direct tools: no callers restriction,
		// no deferred flag, no namespace.
		expect(mapping.fields.callers).toBeUndefined();
		expect(mapping.fields.deferred).toBeUndefined();
		expect(mapping.fields.namespace).toBeUndefined();
	});

	test("hidden is excluded so it never enters the model-visible surface", () => {
		expect(mapToolExposure(info("hidden"), AVAILABLE)).toEqual({ kind: "excluded", exposure: "hidden" });
		expect(mapToolExposure(info("hidden"), UNAVAILABLE)).toEqual({ kind: "excluded", exposure: "hidden" });
	});
});
