import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, SystemMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, test } from "vitest";
import {
	type CompactionEntry,
	type ContextEditEntry,
	type CustomEntry,
	type FileEntry,
	type LabelEntry,
	type ModelChangeEntry,
	type SessionEntry,
	type SessionHeader,
	type SessionInfoEntry,
	SessionManager,
	type SessionMessageEntry,
	type ThinkingLevelChangeEntry,
	type UsageEntry,
} from "../src/core/session-manager.ts";
import { canonicalJson, contentHashOf } from "../src/experimental/durable-tui/session-import-hash.ts";
import {
	type MapEntryContext,
	type PlanImportDeps,
	planImport,
	planImportWith,
} from "../src/experimental/durable-tui/session-import-plan.ts";
import type {
	ImportEntry,
	ImportPlan,
	SeedAgentConfig,
	SkipReason,
} from "../src/experimental/durable-tui/session-import-types.ts";

const TS = "2026-01-02T03:04:05.000Z";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "durable-import-plan-"));
	tempDirs.push(dir);
	return dir;
}

function header(overrides: Partial<SessionHeader> = {}): SessionHeader {
	return {
		type: "session",
		version: 3,
		id: "source-1",
		timestamp: TS,
		cwd: "/source/project",
		...overrides,
	};
}

function userMessage(text: string, timestamp = 1): UserMessage {
	return { role: "user", content: text, timestamp };
}

function assistantMessage(text: string, timestamp = 2): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "messages",
		provider: "fake",
		model: "fake-model",
		usage: {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

function systemMessage(text: string, timestamp = 3): SystemMessage {
	return { role: "system", content: text, timestamp };
}

function messageEntry(id: string, parentId: string | null, message: AgentMessage): SessionMessageEntry {
	return { type: "message", id, parentId, timestamp: TS, message };
}

function compactionEntry(
	id: string,
	parentId: string | null,
	firstKeptEntryId: string,
	overrides: Partial<CompactionEntry> = {},
): CompactionEntry {
	return {
		type: "compaction",
		id,
		parentId,
		timestamp: TS,
		summary: "summary text",
		firstKeptEntryId,
		tokensBefore: 100,
		...overrides,
	};
}

function modelChangeEntry(id: string, parentId: string | null): ModelChangeEntry {
	return {
		type: "model_change",
		id,
		parentId,
		timestamp: TS,
		provider: "old-provider",
		modelId: "old-model",
	};
}

function thinkingEntry(id: string, parentId: string | null, thinkingLevel: string): ThinkingLevelChangeEntry {
	return { type: "thinking_level_change", id, parentId, timestamp: TS, thinkingLevel };
}

function sessionInfoEntry(id: string, parentId: string | null, name: string | undefined): SessionInfoEntry {
	return { type: "session_info", id, parentId, timestamp: TS, ...(name !== undefined ? { name } : {}) };
}

function labelEntry(id: string, parentId: string | null, targetId: string): LabelEntry {
	return { type: "label", id, parentId, timestamp: TS, targetId, label: "bookmark" };
}

function usageEntry(id: string, parentId: string | null): UsageEntry {
	return {
		type: "usage",
		id,
		parentId,
		timestamp: TS,
		kind: "cache_warm",
		provider: "fake",
		model: "fake-model",
		usage: {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function customEntry(id: string, parentId: string | null, customType: string, data: unknown): CustomEntry {
	return { type: "custom", id, parentId, timestamp: TS, customType, data };
}

function contextEditEntry(id: string, parentId: string | null, targetId: string): ContextEditEntry {
	return {
		type: "context_edit",
		id,
		parentId,
		timestamp: TS,
		targetId,
		replacement: { content: "edited" },
	};
}

function writeSession(
	dir: string,
	name: string,
	entries: FileEntry[],
	options: { lineEnd?: string; trailing?: boolean } = {},
): string {
	const lineEnd = options.lineEnd ?? "\n";
	const trailing = options.trailing ?? true;
	const content = entries.map((entry) => JSON.stringify(entry)).join(lineEnd) + (trailing ? lineEnd : "");
	const path = join(dir, name);
	writeFileSync(path, content, "utf8");
	return path;
}

function userText(message: UserMessage): string | undefined {
	if (typeof message.content === "string") return message.content;
	for (const block of message.content) {
		if (block.type === "text") return block.text;
	}
	return undefined;
}

function fakeMapEntry(entry: SessionEntry, _context: MapEntryContext): ImportEntry | SkipReason | undefined {
	switch (entry.type) {
		case "message": {
			const message = entry.message;
			if (message.role === "user") return { kind: "pi.user", model: [message] };
			if (message.role === "assistant") return { kind: "pi.assistant", model: [message] };
			if (message.role === "toolResult") {
				return { kind: "pi.tool-result", model: [message], data: { diagnostics: [] } };
			}
			if (message.role === "system") return { kind: "pi.system", model: [message] };
			// Migrated v2 hookMessage becomes role "custom"; treat as a user draft for hash tests.
			const content = (message as { content?: unknown }).content;
			const text = typeof content === "string" ? content : "migrated";
			return { kind: "pi.user", model: [userMessage(text, 7)] };
		}
		case "label":
			return "label";
		case "usage":
			return "usage";
		case "context_edit":
			return "contextEditOmitted";
		case "model_change":
		case "thinking_level_change":
		case "session_info":
			return undefined;
		case "custom":
			return { kind: "tui.custom-entry", data: { customType: entry.customType } };
		case "custom_message":
			return {
				kind: "tui.custom-message",
				model: [userMessage(typeof entry.content === "string" ? entry.content : "custom", 9)],
				data: { customType: entry.customType, display: entry.display },
			};
		case "branch_summary":
			return { kind: "pi.user", model: [userMessage(entry.summary, 8)] };
		default:
			return "unknownKind";
	}
}

function fakeExtractName(path: readonly SessionEntry[]): string | undefined {
	for (let i = path.length - 1; i >= 0; i--) {
		const entry = path[i];
		if (entry.type === "session_info") {
			const name = entry.name?.trim();
			if (name) return name;
		}
	}
	return undefined;
}

function fakeExtractTitle(path: readonly SessionEntry[]): string | undefined {
	for (const entry of path) {
		if (entry.type === "message" && entry.message.role === "user") {
			const text = userText(entry.message);
			if (text) return text.slice(0, 120);
		}
	}
	return undefined;
}

function fakeExtractSeedAgent(path: readonly SessionEntry[]): SeedAgentConfig {
	let thinkingLevel = "off";
	let model: SeedAgentConfig["model"];
	for (const entry of path) {
		if (entry.type === "thinking_level_change") {
			thinkingLevel = entry.thinkingLevel;
		} else if (entry.type === "model_change") {
			model = { provider: entry.provider, modelId: entry.modelId };
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			model = { provider: entry.message.provider, modelId: entry.message.model };
		}
	}
	return { thinkingLevel, ...(model !== undefined ? { model } : {}) };
}

const deps: PlanImportDeps = {
	mapEntry: fakeMapEntry,
	extractName: fakeExtractName,
	extractTitle: fakeExtractTitle,
	extractSeedAgent: fakeExtractSeedAgent,
};

function skippedWith(overrides: Partial<Record<SkipReason, number>>): Record<SkipReason, number> {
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
		...overrides,
	};
}

function planFile(path: string): ImportPlan {
	return planImport({ kind: "file", path }, deps);
}

describe("durable-tui import plan", () => {
	test("plans an uncompressed session with drafts, metadata and skip counts", () => {
		const dir = tempDir();
		const entries: FileEntry[] = [
			header(),
			modelChangeEntry("mc1", null),
			messageEntry("u1", "mc1", userMessage("first prompt")),
			messageEntry("a1", "u1", assistantMessage("reply")),
			sessionInfoEntry("si1", "a1", "Older name"),
			thinkingEntry("th1", "si1", "high"),
			labelEntry("lb1", "th1", "u1"),
			usageEntry("us1", "lb1"),
			contextEditEntry("ce1", "us1", "u1"),
			sessionInfoEntry("si2", "ce1", "Final name"),
			customEntry("cu1", "si2", "my-ext", { count: 2 }),
			messageEntry("u2", "cu1", userMessage("second prompt")),
			messageEntry("t1", "u2", {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "read",
				content: [{ type: "text", text: "file body" }],
				isError: false,
				timestamp: 4,
			} satisfies ToolResultMessage),
		];
		const path = writeSession(dir, "session.jsonl", entries);

		const plan = planFile(path);

		expect(plan.source).toEqual({ id: "source-1", cwd: "/source/project", createdAt: TS });
		expect(plan.entries.map((entry) => entry.kind)).toEqual([
			"pi.user",
			"pi.assistant",
			"tui.custom-entry",
			"pi.user",
			"pi.tool-result",
		]);
		expect(plan.keptCount).toBe(5);
		expect(plan.compaction).toBeUndefined();
		expect(plan.name).toBe("Final name");
		expect(plan.title).toBe("first prompt");
		expect(plan.seedAgent).toEqual({
			thinkingLevel: "high",
			model: { provider: "fake", modelId: "fake-model" },
		});
		expect(plan.skipped).toEqual(skippedWith({ label: 1, usage: 1, contextEditOmitted: 1 }));
		expect(plan.empty).toBe(false);
		expect(plan.contentHash).toMatch(/^[0-9a-f]{64}$/);
		expect(plan.contentHash).toBe(contentHashOf(plan));
	});

	test("plans a compacted session with retained, trailing and separate compaction segments", () => {
		const dir = tempDir();
		const entries: FileEntry[] = [
			header(),
			messageEntry("u0", null, userMessage("pre-compaction prompt")),
			messageEntry("u1", "u0", userMessage("kept prompt")),
			messageEntry("a1", "u1", assistantMessage("kept reply")),
			messageEntry("s1", "a1", systemMessage("kept system")),
			compactionEntry("oc1", "s1", "u1", { summary: "old summary" }),
			messageEntry("ob1", "u1", userMessage("off branch prompt")),
			compactionEntry("c2", "oc1", "u1", {
				summary: "latest summary",
				details: { artifact: "x" },
				tokensBefore: 250,
			}),
			messageEntry("u3", "c2", userMessage("after prompt")),
		];
		const path = writeSession(dir, "compacted.jsonl", entries);

		const plan = planFile(path);

		expect(plan.entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant", "pi.user"]);
		const first = plan.entries[0];
		const last = plan.entries[2];
		expect(first.kind).toBe("pi.user");
		expect(last.kind).toBe("pi.user");
		if (first.kind === "pi.user" && last.kind === "pi.user") {
			expect(userText(first.model[0])).toBe("kept prompt");
			expect(userText(last.model[0])).toBe("after prompt");
		}
		expect(plan.keptCount).toBe(2);
		expect(plan.compaction).toEqual({
			summary: "latest summary",
			timestamp: Date.parse(TS),
			firstKeptIndex: 0,
		});
		expect(plan.entries.some((entry) => (entry.kind as string) === "pi.compaction")).toBe(false);
		expect(plan.title).toBe("pre-compaction prompt");
		expect(plan.skipped).toEqual(
			skippedWith({
				offBranch: 1,
				preCompaction: 1,
				keptCompaction: 1,
				keptSystem: 1,
				compactionDetails: 2,
			}),
		);
		expect(plan.empty).toBe(false);
	});

	test("anchors firstKeptIndex at the first written kept entry when firstKeptEntryId is a skipped system message", () => {
		const dir = tempDir();
		const entries: FileEntry[] = [
			header(),
			messageEntry("u0", null, userMessage("pre-compaction prompt")),
			messageEntry("s1", "u0", systemMessage("kept system")),
			messageEntry("u1", "s1", userMessage("kept prompt")),
			messageEntry("a1", "u1", assistantMessage("kept reply")),
			compactionEntry("c1", "a1", "s1", { summary: "system anchored" }),
			messageEntry("u2", "c1", userMessage("after prompt")),
		];
		const path = writeSession(dir, "system-anchor.jsonl", entries);

		const plan = planFile(path);

		expect(plan.entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant", "pi.user"]);
		expect(plan.keptCount).toBe(2);
		expect(plan.compaction).toEqual({
			summary: "system anchored",
			timestamp: Date.parse(TS),
			firstKeptIndex: 0,
		});
		expect(plan.skipped).toEqual(skippedWith({ preCompaction: 1, keptSystem: 1, compactionDetails: 1 }));
		expect(plan.contentHash).toBe(contentHashOf(plan));
		const unanchored: ImportPlan = {
			...plan,
			compaction: { summary: "system anchored", timestamp: Date.parse(TS) },
		};
		expect(plan.contentHash).not.toBe(contentHashOf(unanchored));
	});

	test("omits firstKeptIndex when every entry in the retained segment is dropped", () => {
		const dir = tempDir();
		const entries: FileEntry[] = [
			header(),
			messageEntry("u0", null, userMessage("pre-compaction prompt")),
			messageEntry("s0", "u0", systemMessage("only kept system")),
			compactionEntry("c1", "s0", "s0", { summary: "all kept dropped" }),
			messageEntry("u2", "c1", userMessage("after prompt")),
		];
		const path = writeSession(dir, "all-kept-dropped.jsonl", entries);

		const plan = planFile(path);

		expect(plan.entries.map((entry) => entry.kind)).toEqual(["pi.user"]);
		const first = plan.entries[0];
		if (first?.kind === "pi.user") expect(userText(first.model[0])).toBe("after prompt");
		expect(plan.keptCount).toBe(0);
		expect(plan.compaction).toEqual({ summary: "all kept dropped", timestamp: Date.parse(TS) });
		expect(plan.compaction?.firstKeptIndex).toBeUndefined();
		expect(plan.skipped).toEqual(skippedWith({ preCompaction: 1, keptSystem: 1, compactionDetails: 1 }));
		expect(plan.contentHash).toBe(contentHashOf(plan));
	});

	test("handles a dangling firstKeptEntryId by dropping every pre-compaction entry", () => {
		const dir = tempDir();
		const entries: FileEntry[] = [
			header(),
			messageEntry("u0", null, userMessage("one")),
			messageEntry("s0", "u0", systemMessage("pre system")),
			messageEntry("a0", "s0", assistantMessage("two")),
			compactionEntry("c1", "a0", "missing-id", { summary: "dangling" }),
			messageEntry("u2", "c1", userMessage("three")),
		];
		const path = writeSession(dir, "dangling.jsonl", entries);

		const plan = planFile(path);

		expect(plan.entries.map((entry) => entry.kind)).toEqual(["pi.user"]);
		expect(plan.keptCount).toBe(0);
		expect(plan.compaction).toEqual({ summary: "dangling", timestamp: Date.parse(TS) });
		expect(plan.compaction?.firstKeptIndex).toBeUndefined();
		expect(plan.skipped).toEqual(skippedWith({ preCompaction: 3, compactionDetails: 1 }));
		expect(plan.empty).toBe(false);
	});

	test("keeps only the compaction when retained and trailing segments are empty", () => {
		const dir = tempDir();
		const entries: FileEntry[] = [
			header(),
			compactionEntry("c1", null, "missing-id", { summary: "only compaction", tokensBefore: 10 }),
		];
		const path = writeSession(dir, "only-compaction.jsonl", entries);

		const plan = planFile(path);

		expect(plan.entries).toEqual([]);
		expect(plan.keptCount).toBe(0);
		expect(plan.compaction).toEqual({ summary: "only compaction", timestamp: Date.parse(TS) });
		expect(plan.skipped).toEqual(skippedWith({ compactionDetails: 1 }));
		expect(plan.empty).toBe(false);
	});

	test("treats a header-only session as an empty plan", () => {
		const dir = tempDir();
		const path = writeSession(dir, "header-only.jsonl", [header()]);

		const plan = planFile(path);

		expect(plan.entries).toEqual([]);
		expect(plan.keptCount).toBe(0);
		expect(plan.compaction).toBeUndefined();
		expect(plan.name).toBeUndefined();
		expect(plan.title).toBeUndefined();
		expect(plan.seedAgent).toBeUndefined();
		expect(plan.skipped).toEqual(skippedWith({}));
		expect(plan.empty).toBe(true);
		expect(plan.contentHash).toMatch(/^[0-9a-f]{64}$/);
	});

	test("treats missing or invalid headers as empty plans", () => {
		const dir = tempDir();
		const emptyPath = join(dir, "empty.jsonl");
		writeFileSync(emptyPath, "", "utf8");
		const invalidPath = join(dir, "invalid.jsonl");
		writeFileSync(invalidPath, `${JSON.stringify({ type: "not-session", id: "x" })}\n`, "utf8");

		expect(planFile(emptyPath).empty).toBe(true);
		expect(planFile(invalidPath).empty).toBe(true);
		expect(planFile(join(dir, "missing.jsonl")).empty).toBe(true);
	});

	test("hashes equal content across newline differences, migrations and discarded branches", () => {
		const dir = tempDir();
		const baseEntries: FileEntry[] = [
			header(),
			messageEntry("u1", null, userMessage("hello")),
			messageEntry("a1", "u1", assistantMessage("world")),
		];
		const lf = writeSession(dir, "lf.jsonl", baseEntries, { trailing: true });
		const crlfNoTrailing = writeSession(dir, "crlf.jsonl", baseEntries, {
			lineEnd: "\r\n",
			trailing: false,
		});
		expect(planFile(lf).contentHash).toBe(planFile(crlfNoTrailing).contentHash);
		expect(planFile(lf).contentHash).toBe(planFile(writeSession(dir, "lf2.jsonl", baseEntries)).contentHash);

		// v2 hookMessage migrates to v3 custom in memory; the v3 file is the same content.
		const v2Entries = [
			header({ version: 2 }),
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: TS,
				message: { role: "hookMessage", content: "migrated text", timestamp: 11 },
			},
		] as unknown as FileEntry[];
		const v3Entries = [
			header({ version: 3 }),
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: TS,
				message: { role: "custom", content: "migrated text", timestamp: 11 },
			},
		] as unknown as FileEntry[];
		const v2Path = writeSession(dir, "v2.jsonl", v2Entries);
		const v3Path = writeSession(dir, "v3.jsonl", v3Entries);
		expect(planFile(v2Path).contentHash).toBe(planFile(v3Path).contentHash);
		expect(planFile(v2Path).entries).toEqual(planFile(v3Path).entries);

		// An extra off-branch sibling not on the leaf path changes only the skip count.
		const branched: FileEntry[] = [
			header(),
			messageEntry("u1", null, userMessage("hello")),
			messageEntry("ob1", "u1", userMessage("discarded branch")),
			messageEntry("a1", "u1", assistantMessage("world")),
		];
		const branchPath = writeSession(dir, "branch.jsonl", branched);
		const branchPlan = planFile(branchPath);
		expect(branchPlan.skipped.offBranch).toBe(1);
		expect(branchPlan.contentHash).toBe(planFile(lf).contentHash);
		expect(branchPlan.entries).toEqual(planFile(lf).entries);

		// Changing the active segment changes the hash.
		const changed: FileEntry[] = [
			header(),
			messageEntry("u1", null, userMessage("hello changed")),
			messageEntry("a1", "u1", assistantMessage("world")),
		];
		expect(planFile(writeSession(dir, "changed.jsonl", changed)).contentHash).not.toBe(planFile(lf).contentHash);
	});

	test("reads file sources without writing bytes back", () => {
		const dir = tempDir();
		const v2Entries = [
			header({ version: 2 }),
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: TS,
				message: { role: "hookMessage", content: "no trailing newline", timestamp: 12 },
			},
		] as unknown as FileEntry[];
		const path = writeSession(dir, "readonly.jsonl", v2Entries, { trailing: false });
		const before = readFileSync(path);

		const plan = planFile(path);

		expect(plan.entries.map((entry) => entry.kind)).toEqual(["pi.user"]);
		expect(readFileSync(path).equals(before)).toBe(true);
		expect(readFileSync(path, "utf8").endsWith("\n")).toBe(false);
		expect(readFileSync(path, "utf8")).toContain('"version":2');
	});

	test("plans a manager source through its getters only and matches the file plan", () => {
		const dir = tempDir();
		const entries: FileEntry[] = [
			header(),
			messageEntry("u1", null, userMessage("manager prompt")),
			messageEntry("a1", "u1", assistantMessage("manager reply")),
		];
		const path = writeSession(dir, "manager.jsonl", entries);
		const before = readFileSync(path);
		const manager: SessionManager = SessionManager.open(path);
		const plan = planImport({ kind: "manager", manager }, deps);

		expect(readFileSync(path).equals(before)).toBe(true);
		expect(plan.contentHash).toBe(planFile(path).contentHash);
		expect(plan.entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant"]);
	});

	test("supports planImportWith as the contract PlanImportFn and canonicalJson sorts keys", () => {
		const dir = tempDir();
		const path = writeSession(dir, "with.jsonl", [header(), messageEntry("u1", null, userMessage("via factory"))]);
		const planFn = planImportWith(deps);
		const plan = planFn({ kind: "file", path });

		expect(plan.entries.map((entry) => entry.kind)).toEqual(["pi.user"]);
		expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } })).toBe(
			'{"a":{"d":[2,{"y":2,"z":1}]},"b":1}',
		);
	});
});
