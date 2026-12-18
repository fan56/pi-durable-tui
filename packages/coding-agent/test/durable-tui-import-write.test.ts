import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
	type AssistantMessage,
	createModels,
	type Message,
	type SystemMessage,
	type ToolCall,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import {
	type Conversation,
	createRegistry,
	type EntryRecord,
	Harness,
	MemoryStorage,
} from "@earendil-works/pi-durable";
import { afterEach, describe, expect, test } from "vitest";
import type {
	ImportCompactionPlan,
	ImportEntry,
	ImportEntryEdit,
	ImportPlan,
	SkipReason,
} from "../src/experimental/durable-tui/session-import-types.ts";
import {
	collectImportIssues,
	ImportVerificationError,
	verifyImport,
	writeImportPlan,
} from "../src/experimental/durable-tui/session-import-write.ts";

const openHarnesses: Harness[] = [];

afterEach(async () => {
	for (const harness of openHarnesses.splice(0)) await harness.close(BACKGROUND_CONTEXT);
});

async function openRoot(): Promise<{ readonly harness: Harness; readonly root: Conversation }> {
	const harness = await Harness.open(
		new MemoryStorage(),
		{ models: createModels(), registry: createRegistry() },
		BACKGROUND_CONTEXT,
	);
	openHarnesses.push(harness);
	const root = await harness.root(BACKGROUND_CONTEXT);
	return { harness, root };
}

async function rawEntries(root: Conversation): Promise<EntryRecord[]> {
	const page = await root.entries({}, 1000, undefined, BACKGROUND_CONTEXT);
	return [...page.items].reverse();
}

function emptySkipped(): Record<SkipReason, number> {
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

function makePlan(
	entries: ImportEntry[],
	options: { readonly keptCount?: number; readonly compaction?: ImportCompactionPlan } = {},
): ImportPlan {
	return {
		contentHash: "test-content-hash",
		source: { id: "source-session", cwd: "/tmp/project", createdAt: "2026-01-01T00:00:00.000Z" },
		entries,
		keptCount: options.keptCount ?? entries.length,
		...(options.compaction === undefined ? {} : { compaction: options.compaction }),
		skipped: emptySkipped(),
		empty: entries.length === 0 && options.compaction === undefined,
	};
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function system(text = ""): SystemMessage {
	return { role: "system", content: text, timestamp: 4 };
}

function assistant(
	text: string,
	options: { readonly calls?: readonly string[]; readonly stopReason?: AssistantMessage["stopReason"] } = {},
): AssistantMessage {
	const calls: ToolCall[] = (options.calls ?? []).map((id) => ({
		type: "toolCall",
		id,
		name: `tool-${id}`,
		arguments: {},
	}));
	return {
		role: "assistant",
		content: [{ type: "text", text }, ...calls],
		api: "faux",
		provider: "faux",
		model: "faux",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options.stopReason ?? (calls.length > 0 ? "toolUse" : "stop"),
		timestamp: 2,
	};
}

function toolResult(toolCallId: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: `tool-${toolCallId}`,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 3,
	};
}

function textOf(message: Message | undefined): string {
	if (message === undefined || message.role === "system") return "";
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((content) => content.type === "text")
		.map((content) => content.text)
		.join("");
}

describe("durable-tui import writer", () => {
	test("writes entries in plan order with kinds, models, and data", async () => {
		const { harness, root } = await openRoot();
		const entries: ImportEntry[] = [
			{ kind: "pi.user", model: [user("hello")] },
			{ kind: "pi.assistant", model: [assistant("hi")] },
			{ kind: "pi.system", model: [system()] },
			{
				kind: "tui.custom-message",
				model: [user("custom text")],
				data: { customType: "note", display: true },
			},
			{ kind: "tui.custom-entry", data: { customType: "state", data: { count: 1 } } },
			{ kind: "pi.user", model: [user("bye")] },
		];
		const plan = makePlan(entries);
		const result = await writeImportPlan(root, plan, BACKGROUND_CONTEXT);

		expect(result.entryIds).toHaveLength(entries.length);
		expect(result.compactionId).toBeUndefined();
		const view = await root.context(BACKGROUND_CONTEXT);
		expect(view.entries.map((entry) => entry.kind)).toEqual(entries.map((entry) => entry.kind));
		expect(view.entries.map((entry) => entry.id)).toEqual(result.entryIds);
		for (let index = 0; index < entries.length; index++) {
			expect(view.entries[index]!.model).toEqual(entries[index]!.model);
			expect(view.entries[index]!.data).toEqual(entries[index]!.data);
			expect(view.entries[index]!.head).toBeUndefined();
			expect(view.entries[index]!.byTaskId).toBeUndefined();
		}
		await verifyImport(root, plan, BACKGROUND_CONTEXT);
		expect(view.messages.map(textOf)).toContain("hello");
		expect(view.messages.map(textOf)).toContain("hi");
		expect(view.messages.map(textOf)).toContain("custom text");
		expect(view.messages.map(textOf)).toContain("bye");
		expect(view.messages.some((message) => message.role === "system")).toBe(true);

		const inspection = await harness.inspect(BACKGROUND_CONTEXT);
		expect(inspection.tasks).toEqual([]);
		expect(inspection.submissions).toEqual([]);
		expect(inspection.scheduling).toBe("paused");
	});

	test("resolves the compaction head from firstKeptIndex", async () => {
		const { root } = await openRoot();
		const entries: ImportEntry[] = [
			{ kind: "pi.user", model: [user("u1")] },
			{ kind: "pi.assistant", model: [assistant("a1")] },
			{ kind: "pi.user", model: [user("u2")] },
			{ kind: "pi.assistant", model: [assistant("a2")] },
		];
		const plan = makePlan(entries, {
			keptCount: 3,
			compaction: { summary: "the summary", timestamp: 500, firstKeptIndex: 1 },
		});
		const result = await writeImportPlan(root, plan, BACKGROUND_CONTEXT);

		expect(result.compactionId).toBeDefined();
		expect(result.compactionHead).toBe(result.entryIds[1]);
		const raw = await rawEntries(root);
		expect(raw).toHaveLength(5);
		const marker = raw[4]!;
		expect(marker.kind).toBe("pi.compaction");
		expect(marker.head).toBe(result.entryIds[1]);
		expect(marker.data).toEqual({ reason: "manual" });
		expect(textOf(marker.model?.[0])).toContain("the summary");
		expect(textOf(marker.model?.[0])).toContain("<summary>");

		const view = await root.context(BACKGROUND_CONTEXT);
		expect(view.entries.map((entry) => entry.kind)).toEqual([
			"pi.compaction",
			"pi.assistant",
			"pi.user",
			"pi.assistant",
		]);
		expect(view.entries[0]!.id).toBe(result.compactionId);
		expect(view.head?.id).toBe(result.compactionId);
		expect(view.messages.map(textOf)).toEqual([expect.stringContaining("the summary"), "a1", "u2", "a2"]);
		await verifyImport(root, plan, BACKGROUND_CONTEXT);
	});

	test("projects the retained segment when firstKeptIndex anchors the compaction head", async () => {
		const { root } = await openRoot();
		const entries: ImportEntry[] = [
			{ kind: "pi.user", model: [user("kept question")] },
			{ kind: "pi.assistant", model: [assistant("kept answer")] },
			{ kind: "pi.user", model: [user("after question")] },
		];
		const plan = makePlan(entries, {
			keptCount: 2,
			compaction: { summary: "kept summary", timestamp: 500, firstKeptIndex: 0 },
		});
		const result = await writeImportPlan(root, plan, BACKGROUND_CONTEXT);

		expect(result.compactionHead).toBe(result.entryIds[0]);
		const raw = await rawEntries(root);
		expect(raw[3]!.head).toBe(result.entryIds[0]);
		const view = await root.context(BACKGROUND_CONTEXT);
		expect(view.entries.map((entry) => entry.kind)).toEqual(["pi.compaction", "pi.user", "pi.assistant", "pi.user"]);
		expect(view.messages.map(textOf)).toEqual([
			expect.stringContaining("kept summary"),
			"kept question",
			"kept answer",
			"after question",
		]);
		await verifyImport(root, plan, BACKGROUND_CONTEXT);
	});

	test("leaves only the summary and post-compaction segment when the retained segment wrote nothing", async () => {
		const { root } = await openRoot();
		const entries: ImportEntry[] = [{ kind: "pi.user", model: [user("after question")] }];
		const plan = makePlan(entries, {
			keptCount: 0,
			compaction: { summary: "dropped summary", timestamp: 500 },
		});
		const result = await writeImportPlan(root, plan, BACKGROUND_CONTEXT);

		expect(result.compactionHead).toBe(result.entryIds[0]);
		const view = await root.context(BACKGROUND_CONTEXT);
		expect(view.entries.map((entry) => entry.kind)).toEqual(["pi.compaction", "pi.user"]);
		expect(view.messages.map(textOf)).toEqual([expect.stringContaining("dropped summary"), "after question"]);
		await verifyImport(root, plan, BACKGROUND_CONTEXT);
	});

	test("resolves the compaction head to the first post-compaction entry", async () => {
		const { root } = await openRoot();
		const entries: ImportEntry[] = [
			{ kind: "pi.user", model: [user("u1")] },
			{ kind: "pi.assistant", model: [assistant("a1")] },
			{ kind: "pi.user", model: [user("u2")] },
			{ kind: "pi.assistant", model: [assistant("a2")] },
		];
		const plan = makePlan(entries, {
			keptCount: 2,
			compaction: { summary: "sum", timestamp: 500 },
		});
		const result = await writeImportPlan(root, plan, BACKGROUND_CONTEXT);

		expect(result.compactionHead).toBe(result.entryIds[2]);
		const raw = await rawEntries(root);
		expect(raw[4]!.head).toBe(result.entryIds[2]);
		const view = await root.context(BACKGROUND_CONTEXT);
		expect(view.entries.map((entry) => entry.kind)).toEqual(["pi.compaction", "pi.user", "pi.assistant"]);
		expect(view.messages.map(textOf)).toEqual([expect.stringContaining("sum"), "u2", "a2"]);
		await verifyImport(root, plan, BACKGROUND_CONTEXT);
	});

	test("resolves the compaction head to self when no entry remains", async () => {
		const { root } = await openRoot();
		const entries: ImportEntry[] = [
			{ kind: "pi.user", model: [user("u1")] },
			{ kind: "pi.assistant", model: [assistant("a1")] },
		];
		const plan = makePlan(entries, {
			keptCount: 2,
			compaction: { summary: "sum", timestamp: 500 },
		});
		const result = await writeImportPlan(root, plan, BACKGROUND_CONTEXT);

		expect(result.compactionHead).toBe("self");
		const raw = await rawEntries(root);
		expect(raw[2]!.kind).toBe("pi.compaction");
		expect(raw[2]!.head).toBe(result.compactionId);
		const view = await root.context(BACKGROUND_CONTEXT);
		expect(view.entries.map((entry) => entry.kind)).toEqual(["pi.compaction"]);
		expect(view.head?.head).toBe(view.head?.id);
		expect(view.messages.map(textOf)).toEqual([expect.stringContaining("sum")]);
		await verifyImport(root, plan, BACKGROUND_CONTEXT);
	});

	test("resolves entry edits to written entry ids and projects them", async () => {
		const { root } = await openRoot();
		const replacement: ImportEntryEdit = {
			action: "replace",
			targetIndex: 1,
			messages: [user("replaced answer")],
		};
		const entries: ImportEntry[] = [
			{ kind: "pi.user", model: [user("original")] },
			{ kind: "pi.assistant", model: [assistant("answer")] },
			{ kind: "pi.system", model: [system()], edits: [{ action: "omit", targetIndex: 0 }] },
			{ kind: "pi.system", model: [system("replacement")], edits: [replacement] },
			{ kind: "pi.user", model: [user("tail")] },
		];
		const plan = makePlan(entries);
		const result = await writeImportPlan(root, plan, BACKGROUND_CONTEXT);

		const raw = await rawEntries(root);
		expect(raw[2]!.edits).toEqual([{ action: "omit", target: result.entryIds[0] }]);
		expect(raw[3]!.edits).toEqual([
			{ action: "replace", target: result.entryIds[1], messages: [user("replaced answer")] },
		]);
		const view = await root.context(BACKGROUND_CONTEXT);
		const userTexts = view.messages.filter((message) => message.role === "user").map(textOf);
		expect(userTexts).not.toContain("original");
		expect(userTexts).toContain("replaced answer");
		expect(view.messages.some((message) => message.role === "assistant")).toBe(false);
		expect(view.messages.map(textOf)).toContain("tail");
		await verifyImport(root, plan, BACKGROUND_CONTEXT);
	});

	test("rejects edits that do not target an earlier written entry and stores nothing", async () => {
		const { root } = await openRoot();
		const plan = makePlan([
			{ kind: "pi.user", model: [user("first")] },
			{ kind: "pi.user", model: [user("second")], edits: [{ action: "omit", targetIndex: 1 }] },
		]);
		await expect(writeImportPlan(root, plan, BACKGROUND_CONTEXT)).rejects.toThrow(RangeError);
		expect(await rawEntries(root)).toEqual([]);
		expect((await root.context(BACKGROUND_CONTEXT)).entries).toEqual([]);
	});

	test("pairs tool calls with planned results or a synthesized missing_result", async () => {
		const { root } = await openRoot();
		const diagnostics = [{ severity: "warn" as const, message: "diag kept" }];
		const entries: ImportEntry[] = [
			{ kind: "pi.user", model: [user("q")] },
			{ kind: "pi.assistant", model: [assistant("calling", { calls: ["call-1", "call-2", "call-3"] })] },
			{
				kind: "pi.tool-result",
				model: [toolResult("call-1", "result one")],
				data: { diagnostics },
			},
			{
				kind: "pi.tool-result",
				model: [toolResult("call-3", "result three")],
				data: { diagnostics: [] },
			},
			{ kind: "pi.assistant", model: [assistant("calling missing", { calls: ["call-missing"] })] },
			{
				kind: "pi.tool-result",
				model: [toolResult("orphan-call", "orphan")],
				data: { diagnostics: [{ severity: "info" as const, message: "orphan diag" }] },
			},
			{ kind: "pi.user", model: [user("next")] },
		];
		const plan = makePlan(entries);
		await writeImportPlan(root, plan, BACKGROUND_CONTEXT);

		const raw = await rawEntries(root);
		expect(raw[2]!.data).toEqual({ diagnostics });
		expect(raw[3]!.data).toEqual({ diagnostics: [] });
		expect(raw[5]!.data).toEqual({ diagnostics: [{ severity: "info", message: "orphan diag" }] });

		const view = await root.context(BACKGROUND_CONTEXT);
		const messages = view.messages;
		expect(messages).toHaveLength(8);
		expect(messages[0]!.role).toBe("user");
		expect(messages[1]!.role).toBe("assistant");
		expect(messages[2]!.role).toBe("toolResult");
		expect((messages[2] as ToolResultMessage).toolCallId).toBe("call-1");
		expect(messages[2]).toEqual(toolResult("call-1", "result one"));
		expect(messages[3]!.role).toBe("toolResult");
		expect((messages[3] as ToolResultMessage).toolCallId).toBe("call-2");
		expect((messages[3] as ToolResultMessage).isError).toBe(true);
		expect((messages[3] as ToolResultMessage).details).toEqual({ reason: "missing_result" });
		expect(messages[4]!.role).toBe("toolResult");
		expect((messages[4] as ToolResultMessage).toolCallId).toBe("call-3");
		expect(messages[4]).toEqual(toolResult("call-3", "result three"));
		expect(messages[5]!.role).toBe("assistant");
		expect(messages[6]!.role).toBe("toolResult");
		expect((messages[6] as ToolResultMessage).toolCallId).toBe("call-missing");
		expect((messages[6] as ToolResultMessage).details).toEqual({ reason: "missing_result" });
		expect(messages[7]!.role).toBe("user");
		expect(textOf(messages[7])).toBe("next");
		expect(messages.some((message) => message.role === "toolResult" && message.toolCallId === "orphan-call")).toBe(
			false,
		);
		await verifyImport(root, plan, BACKGROUND_CONTEXT);
	});

	test("excludes aborted, error, and deferred assistant messages from context messages", async () => {
		const { root } = await openRoot();
		const entries: ImportEntry[] = [
			{ kind: "pi.user", model: [user("q")] },
			{ kind: "pi.assistant", model: [assistant("aborted answer", { stopReason: "aborted" })] },
			{ kind: "pi.assistant", model: [assistant("error answer", { stopReason: "error" })] },
			{ kind: "pi.assistant", model: [assistant("deferred answer", { stopReason: "deferred" })] },
			{ kind: "pi.assistant", model: [assistant("ok answer", { stopReason: "stop" })] },
		];
		const plan = makePlan(entries);
		await writeImportPlan(root, plan, BACKGROUND_CONTEXT);

		const view = await root.context(BACKGROUND_CONTEXT);
		expect(view.entries).toHaveLength(5);
		expect(view.messages.map(textOf)).toEqual(["q", "ok answer"]);
		expect(view.messages.some((message) => message.role === "assistant" && message.stopReason === "aborted")).toBe(
			false,
		);
		await verifyImport(root, plan, BACKGROUND_CONTEXT);
	});

	test("leaves zero entries when a write throws inside the commit", async () => {
		const { harness, root } = await openRoot();
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		const plan = makePlan([
			{ kind: "pi.user", model: [user("before failure")] },
			{
				kind: "tui.custom-entry",
				data: { customType: "broken", data: cyclic as unknown as JsonValue },
			},
		]);
		await expect(writeImportPlan(root, plan, BACKGROUND_CONTEXT)).rejects.toThrow(TypeError);
		expect(await rawEntries(root)).toEqual([]);
		const view = await root.context(BACKGROUND_CONTEXT);
		expect(view.entries).toEqual([]);
		expect(view.messages).toEqual([]);
		const inspection = await harness.inspect(BACKGROUND_CONTEXT);
		expect(inspection.tasks).toEqual([]);
		expect(inspection.submissions).toEqual([]);
	});

	test("writes a reset entry with a self head and verifies it", async () => {
		const { root } = await openRoot();
		const entries: ImportEntry[] = [
			{ kind: "pi.reset", model: [user("handoff")] },
			{ kind: "pi.user", model: [user("after")] },
		];
		const plan = makePlan(entries);
		const result = await writeImportPlan(root, plan, BACKGROUND_CONTEXT);

		const raw = await rawEntries(root);
		expect(raw[0]!.kind).toBe("pi.reset");
		expect(raw[0]!.head).toBe(result.entryIds[0]);
		const view = await root.context(BACKGROUND_CONTEXT);
		expect(view.head?.id).toBe(result.entryIds[0]);
		expect(view.entries.map((entry) => entry.kind)).toEqual(["pi.reset", "pi.user"]);
		expect(view.messages.map(textOf)).toEqual(["handoff", "after"]);
		await verifyImport(root, plan, BACKGROUND_CONTEXT);
	});

	test("treats an empty plan as a no-op", async () => {
		const { harness, root } = await openRoot();
		const plan = makePlan([]);
		expect(plan.empty).toBe(true);
		const result = await writeImportPlan(root, plan, BACKGROUND_CONTEXT);
		expect(result).toEqual({ entryIds: [] });
		expect(await rawEntries(root)).toEqual([]);
		await verifyImport(root, plan, BACKGROUND_CONTEXT);
		expect((await harness.inspect(BACKGROUND_CONTEXT)).tasks).toEqual([]);
	});

	test("verifyImport throws structured differences with entry and head issues", async () => {
		const { root } = await openRoot();
		const entries: ImportEntry[] = [
			{ kind: "pi.user", model: [user("u1")] },
			{ kind: "pi.user", model: [user("u2")] },
		];
		const compaction: ImportCompactionPlan = { summary: "sum", timestamp: 500, firstKeptIndex: 0 };
		const plan = makePlan(entries, { keptCount: 2, compaction });
		await writeImportPlan(root, plan, BACKGROUND_CONTEXT);

		const tamperedPlan: ImportPlan = {
			...plan,
			entries: [
				{ kind: "pi.assistant", model: [assistant("u1")] },
				{ kind: "pi.user", model: [user("u2")] },
			],
		};
		let caught: unknown;
		try {
			await verifyImport(root, tamperedPlan, BACKGROUND_CONTEXT);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(ImportVerificationError);
		const issues = (caught as ImportVerificationError).issues;
		expect(issues).toContainEqual({
			kind: "entry-kind",
			index: 1,
			expected: "pi.assistant",
			actual: "pi.user",
		});

		// A head pointing at the wrong kept entry is reported as a structured head-target issue.
		const view = await root.context(BACKGROUND_CONTEXT);
		const wrongTarget = view.entries[2]!.id;
		const tamperedMarker = { ...view.entries[0]!, head: wrongTarget };
		const tamperedView = { ...view, head: tamperedMarker, entries: [tamperedMarker, ...view.entries.slice(1)] };
		const headIssues = collectImportIssues(tamperedView, plan);
		expect(headIssues).toContainEqual({
			kind: "head-target",
			expected: String(view.entries[1]!.id),
			actual: wrongTarget,
		});
	});
});
