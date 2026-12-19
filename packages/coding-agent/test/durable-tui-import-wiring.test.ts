import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { contentHashOf } from "../src/experimental/durable-tui/session-import-hash.ts";
import type { ImportPlan, SkipReason } from "../src/experimental/durable-tui/session-import-types.ts";
import {
	createForkPlanDeps,
	hashContent,
	planStockImport,
	stockPlanImportDeps,
} from "../src/experimental/durable-tui/session-import-wiring.ts";

const TS = "2026-01-02T03:04:05.000Z";
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "durable-import-wiring-"));
	tempDirs.push(dir);
	return dir;
}

function writeFixture(): string {
	const header = { type: "session", version: 3, id: "source-1", timestamp: TS, cwd: "/source/project" };
	const entries = [
		{ type: "model_change", id: "m1", parentId: null, timestamp: TS, provider: "prov", modelId: "model-a" },
		{
			type: "message",
			id: "u1",
			parentId: "m1",
			timestamp: TS,
			message: { role: "user", content: "first prompt", timestamp: 1 },
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: TS,
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "answer" },
					{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls" } },
				],
				api: "messages",
				provider: "prov",
				model: "model-b",
				usage: {
					input: 1,
					output: 2,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 3,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 2,
			},
		},
		{
			type: "message",
			id: "t1",
			parentId: "a1",
			timestamp: TS,
			message: {
				role: "toolResult",
				toolCallId: "tc1",
				content: [{ type: "text", text: "done" }],
				isError: false,
				timestamp: 3,
			},
		},
		{
			type: "message",
			id: "t2",
			parentId: "t1",
			timestamp: TS,
			message: {
				role: "toolResult",
				toolCallId: "missing",
				content: [{ type: "text", text: "orphan" }],
				isError: false,
				timestamp: 3,
			},
		},
		{
			type: "context_edit",
			id: "ce1",
			parentId: "t2",
			timestamp: TS,
			targetId: "u1",
			replacement: { content: "edited prompt" },
		},
		{
			type: "compaction",
			id: "c1",
			parentId: "ce1",
			timestamp: TS,
			summary: "summary text",
			firstKeptEntryId: "u1",
			tokensBefore: 50,
		},
		{
			type: "message",
			id: "u2",
			parentId: "c1",
			timestamp: TS,
			message: { role: "user", content: "after compaction", timestamp: 5 },
		},
		{
			type: "context_edit",
			id: "ce2",
			parentId: "u2",
			timestamp: TS,
			targetId: "u2",
			replacement: null,
		},
	];
	const path = join(tempDir(), "source.jsonl");
	writeFileSync(path, `${[header, ...entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8");
	return path;
}

function zeroSkipped(): Record<SkipReason, number> {
	return {
		offBranch: 0,
		preCompaction: 0,
		keptCompaction: 0,
		keptSystem: 0,
		compactionDetails: 0,
		excludedBash: 0,
		label: 0,
		usage: 0,
		orphanToolResult: 0,
		contextEditOmitted: 0,
		unknownKind: 0,
	};
}

describe("durable-tui import wiring", () => {
	test("plans a stock JSONL session end to end with edits and compaction", () => {
		const path = writeFixture();
		const plan = planStockImport({ kind: "file", path });

		expect(plan.source).toEqual({ id: "source-1", cwd: "/source/project", createdAt: TS });
		expect(plan.title).toBe("first prompt");
		expect(plan.name).toBeUndefined();
		expect(plan.entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant", "pi.tool-result"]);
		expect(plan.keptCount).toBe(3);
		expect(plan.empty).toBe(false);

		const firstUser = plan.entries[0];
		expect(firstUser?.kind).toBe("pi.user");
		expect(firstUser?.model?.[0]?.content).toBe("edited prompt");

		const assistant = plan.entries[1];
		expect(assistant?.kind).toBe("pi.assistant");
		expect(assistant?.model?.[0]?.content).toEqual([
			{ type: "text", text: "answer" },
			{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls" } },
		]);

		const toolResult = plan.entries[2];
		expect(toolResult?.kind).toBe("pi.tool-result");
		expect(toolResult?.data).toEqual({ diagnostics: [] });

		expect(plan.compaction).toEqual({ summary: "summary text", timestamp: Date.parse(TS), firstKeptIndex: 0 });
		expect(plan.seedAgent).toEqual({ model: { provider: "prov", modelId: "model-b" }, thinkingLevel: "off" });
		expect(plan.skipped).toEqual({
			...zeroSkipped(),
			preCompaction: 1,
			compactionDetails: 1,
			orphanToolResult: 1,
			contextEditOmitted: 1,
		});
		expect(plan.contentHash).not.toBe("");
		expect(hashContent(plan)).toBe(contentHashOf(plan));
	});

	test("stockPlanImportDeps exposes the bound mapping and extractors", () => {
		expect(typeof stockPlanImportDeps.mapEntry).toBe("function");
		expect(typeof stockPlanImportDeps.extractName).toBe("function");
		expect(typeof stockPlanImportDeps.extractTitle).toBe("function");
		expect(typeof stockPlanImportDeps.extractSeedAgent).toBe("function");
		expect(hashContent).toBe(contentHashOf);
	});

	test("createForkPlanDeps binds the parent source, title and content hash", () => {
		const source = { id: "parent-id", cwd: "/parent", createdAt: TS };
		const deps = createForkPlanDeps(source, "Parent title");
		expect(deps.source).toEqual(source);
		expect(deps.title).toBe("Parent title");
		expect(deps.hashContent).toBe(contentHashOf);

		const plan: ImportPlan = {
			contentHash: "",
			source,
			entries: [],
			keptCount: 0,
			skipped: zeroSkipped(),
			empty: true,
		};
		expect(deps.hashContent(plan)).toBe(contentHashOf(plan));
	});
});
