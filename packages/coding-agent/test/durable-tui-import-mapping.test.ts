import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	AssistantMessage,
	ImageContent,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@earendil-works/pi-ai";
import { describe, expect, test } from "vitest";
import type { BashExecutionMessage, CustomMessage } from "../src/core/messages.ts";
import {
	BRANCH_SUMMARY_PREFIX,
	BRANCH_SUMMARY_SUFFIX,
	bashExecutionToText,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
} from "../src/core/messages.ts";
import type {
	ContextEditEntry,
	ModelChangeEntry,
	SessionEntry,
	SessionMessageEntry,
	ThinkingLevelChangeEntry,
} from "../src/core/session-manager.ts";
import {
	applyContextEdits,
	extractName,
	extractSeedAgent,
	extractTitle,
	mapSessionEntry,
	type SourcedImportDraft,
} from "../src/experimental/durable-tui/session-import-mapping.ts";

const TIMESTAMP = "2026-10-08T00:00:00.000Z";
const TS_MS = new Date(TIMESTAMP).getTime();

function base(id: string): { id: string; parentId: string | null; timestamp: string } {
	return { id, parentId: null, timestamp: TIMESTAMP };
}

function messageEntry(id: string, message: AgentMessage): SessionMessageEntry {
	return { type: "message", ...base(id), message };
}

function usage(input = 10, output = 5): Usage {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function userMessage(content: UserMessage["content"], timestamp = TS_MS): UserMessage {
	return { role: "user", content, timestamp };
}

function assistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "openai-completions",
		provider: "anthropic",
		model: "claude-sonnet-4",
		usage: usage(),
		stopReason: "stop",
		timestamp: TS_MS + 1000,
		...overrides,
	};
}

function toolResultMessage(toolCallId = "tc1"): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "bash",
		content: [{ type: "text", text: "done" }],
		isError: false,
		timestamp: TS_MS + 2000,
	};
}

function systemMessage(content: SystemMessage["content"]): SystemMessage {
	return { role: "system", content, timestamp: TS_MS };
}

function bashMessage(overrides: Partial<BashExecutionMessage> = {}): BashExecutionMessage {
	return {
		role: "bashExecution",
		command: "echo hi",
		output: "hi\n",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: TS_MS + 500,
		...overrides,
	};
}

function customRoleMessage(): CustomMessage {
	return {
		role: "custom",
		customType: "ext.note",
		content: "note body",
		display: true,
		details: { count: 2 },
		timestamp: TS_MS + 700,
	};
}

function modelChange(id: string, provider: string, modelId: string): ModelChangeEntry {
	return { type: "model_change", ...base(id), provider, modelId };
}

function thinkingChange(id: string, thinkingLevel: string): ThinkingLevelChangeEntry {
	return { type: "thinking_level_change", ...base(id), thinkingLevel };
}

function sessionInfo(id: string, name?: string): SessionEntry {
	return { type: "session_info", ...base(id), ...(name === undefined ? {} : { name }) };
}

function contextEdit(id: string, targetId: string, replacement: ContextEditEntry["replacement"]): ContextEditEntry {
	return { type: "context_edit", ...base(id), targetId, replacement };
}

function compactionEntry(id: string, overrides: Record<string, unknown> = {}): SessionEntry {
	return {
		type: "compaction",
		...base(id),
		summary: "Key points.",
		firstKeptEntryId: "e1",
		tokensBefore: 1200,
		...overrides,
	} as SessionEntry;
}

function branchSummaryEntry(id: string, summary: string): SessionEntry {
	return { type: "branch_summary", ...base(id), fromId: "e0", summary };
}

describe("mapSessionEntry — message entries", () => {
	test("user message with image content maps to pi.user and preserves blocks", () => {
		const image: ImageContent = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
		const text: TextContent = { type: "text", text: "look at this" };
		const message = userMessage([text, image]);
		const result = mapSessionEntry(messageEntry("e1", message));
		expect("draft" in result).toBe(true);
		if (!("draft" in result)) return;
		expect(result.draft.kind).toBe("pi.user");
		expect(result.draft.model).toEqual([message]);
		expect(
			result.draft.model?.[0] && "content" in result.draft.model[0] ? result.draft.model[0].content : null,
		).toEqual([text, image]);
	});

	test("user message with string content keeps it and null content becomes []", () => {
		const stringResult = mapSessionEntry(messageEntry("e1", userMessage("plain prompt")));
		expect("draft" in stringResult && stringResult.draft.kind === "pi.user").toBe(true);
		if ("draft" in stringResult && stringResult.draft.kind === "pi.user") {
			expect(stringResult.draft.model[0]!.content).toBe("plain prompt");
		}
		const nullMessage = { role: "user", content: null, timestamp: TS_MS } as unknown as UserMessage;
		const nullResult = mapSessionEntry(messageEntry("e2", nullMessage));
		expect("draft" in nullResult && nullResult.draft.kind === "pi.user").toBe(true);
		if ("draft" in nullResult && nullResult.draft.kind === "pi.user") {
			expect(nullResult.draft.model[0]!.content).toEqual([]);
		}
	});

	test("assistant message keeps toolCalls, usage, provider/model and stopReason", () => {
		const message = assistantMessage({
			stopReason: "toolUse",
			content: [
				{ type: "text", text: "running" },
				{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls" } },
			],
			usage: usage(42, 7),
		});
		const result = mapSessionEntry(messageEntry("e1", message));
		expect("draft" in result).toBe(true);
		if (!("draft" in result) || result.draft.kind !== "pi.assistant") return;
		const draftMessage = result.draft.model[0]!;
		expect(draftMessage.content).toEqual(message.content);
		expect(draftMessage.usage).toEqual(usage(42, 7));
		expect(draftMessage.provider).toBe("anthropic");
		expect(draftMessage.model).toBe("claude-sonnet-4");
		expect(draftMessage.stopReason).toBe("toolUse");
	});

	test("aborted assistant keeps stopReason verbatim", () => {
		const message = assistantMessage({ stopReason: "aborted", errorMessage: "interrupted" });
		const result = mapSessionEntry(messageEntry("e1", message));
		expect("draft" in result && result.draft.kind === "pi.assistant").toBe(true);
		if ("draft" in result && result.draft.kind === "pi.assistant") {
			expect(result.draft.model[0]!.stopReason).toBe("aborted");
			expect(result.draft.model[0]!.errorMessage).toBe("interrupted");
		}
	});

	test("tool result maps to pi.tool-result with empty diagnostics", () => {
		const message = toolResultMessage("tc1");
		const result = mapSessionEntry(messageEntry("e1", message));
		expect("draft" in result).toBe(true);
		if (!("draft" in result) || result.draft.kind !== "pi.tool-result") return;
		expect(result.draft.model).toEqual([message]);
		expect(result.draft.data).toEqual({ diagnostics: [] });
	});

	test("orphan tool result is skipped when knownToolCallIds is supplied", () => {
		const orphan = mapSessionEntry(messageEntry("e1", toolResultMessage("missing")), {
			knownToolCallIds: new Set(["tc1"]),
		});
		expect(orphan).toEqual({ skip: "orphanToolResult" });
		const matched = mapSessionEntry(messageEntry("e2", toolResultMessage("tc1")), {
			knownToolCallIds: new Set(["tc1"]),
		});
		expect("draft" in matched && matched.draft.kind).toBe("pi.tool-result");
	});

	test("system message maps to pi.system and null content becomes empty string", () => {
		const message = systemMessage([{ type: "text", text: "rules" }]);
		const result = mapSessionEntry(messageEntry("e1", message));
		expect("draft" in result && result.draft.kind === "pi.system").toBe(true);
		if ("draft" in result && result.draft.kind === "pi.system") {
			expect(result.draft.model).toEqual([message]);
		}
		const nullMessage = { role: "system", content: null, timestamp: TS_MS } as unknown as SystemMessage;
		const nullResult = mapSessionEntry(messageEntry("e2", nullMessage));
		expect("draft" in nullResult && nullResult.draft.kind === "pi.system").toBe(true);
		if ("draft" in nullResult && nullResult.draft.kind === "pi.system") {
			expect(nullResult.draft.model[0]!.content).toBe("");
		}
	});

	test("system message in the kept segment skips as keptSystem", () => {
		const result = mapSessionEntry(messageEntry("e1", systemMessage("kept")), { kept: true });
		expect(result).toEqual({ skip: "keptSystem" });
	});

	test("bashExecution converts through bashExecutionToText and preserves timestamp", () => {
		const message = bashMessage({ output: "hello\n", command: "echo hello" });
		const result = mapSessionEntry(messageEntry("e1", message));
		expect("draft" in result && result.draft.kind === "pi.user").toBe(true);
		if ("draft" in result && result.draft.kind === "pi.user") {
			const draftMessage = result.draft.model[0]!;
			expect(draftMessage.content).toEqual([{ type: "text", text: bashExecutionToText(message) }]);
			expect(draftMessage.timestamp).toBe(message.timestamp);
		}
	});

	test("bashExecution with excludeFromContext skips as excludedBash", () => {
		const result = mapSessionEntry(messageEntry("e1", bashMessage({ excludeFromContext: true })));
		expect(result).toEqual({ skip: "excludedBash" });
	});

	test("message custom maps to tui.custom-message with convertToLlm user content", () => {
		const message = customRoleMessage();
		const result = mapSessionEntry(messageEntry("e1", message));
		expect("draft" in result && result.draft.kind === "tui.custom-message").toBe(true);
		if ("draft" in result && result.draft.kind === "tui.custom-message") {
			expect(result.draft.data).toEqual({ customType: "ext.note", display: true, details: { count: 2 } });
			expect(result.draft.model[0]).toEqual({
				role: "user",
				content: [{ type: "text", text: "note body" }],
				timestamp: message.timestamp,
			});
		}
	});

	test("unknown message role and malformed shapes skip as unknownKind", () => {
		const weird = { role: "mystery", timestamp: TS_MS } as unknown as AgentMessage;
		expect(mapSessionEntry(messageEntry("e1", weird))).toEqual({ skip: "unknownKind" });
		const missingId = {
			role: "toolResult",
			toolName: "bash",
			content: [],
			isError: false,
			timestamp: TS_MS,
		} as unknown as ToolResultMessage;
		expect(mapSessionEntry(messageEntry("e2", missingId))).toEqual({ skip: "unknownKind" });
	});
});

describe("mapSessionEntry — non-message entries", () => {
	test("branch_summary wraps the summary with the stock envelope", () => {
		const entry = branchSummaryEntry("e1", "Branch facts.");
		const result = mapSessionEntry(entry);
		expect("draft" in result && result.draft.kind === "pi.user").toBe(true);
		if ("draft" in result && result.draft.kind === "pi.user") {
			expect(result.draft.model[0]).toEqual({
				role: "user",
				content: [{ type: "text", text: `${BRANCH_SUMMARY_PREFIX}Branch facts.${BRANCH_SUMMARY_SUFFIX}` }],
				timestamp: TS_MS,
			});
		}
	});

	test("custom entry maps to tui.custom-entry", () => {
		const entry: SessionEntry = {
			type: "custom",
			...base("e1"),
			customType: "ext.todo",
			data: { count: 2 },
		};
		const result = mapSessionEntry(entry);
		expect("draft" in result && result.draft.kind === "tui.custom-entry").toBe(true);
		if ("draft" in result && result.draft.kind === "tui.custom-entry") {
			expect(result.draft.data).toEqual({ customType: "ext.todo", data: { count: 2 } });
		}
	});

	test("custom_message entry maps to tui.custom-message", () => {
		const entry: SessionEntry = {
			type: "custom_message",
			...base("e1"),
			customType: "ext.note",
			content: "visible note",
			display: true,
			details: { tag: "x" },
		};
		const result = mapSessionEntry(entry);
		expect("draft" in result && result.draft.kind === "tui.custom-message").toBe(true);
		if ("draft" in result && result.draft.kind === "tui.custom-message") {
			expect(result.draft.data).toEqual({ customType: "ext.note", display: true, details: { tag: "x" } });
			expect(result.draft.model[0]).toEqual({
				role: "user",
				content: [{ type: "text", text: "visible note" }],
				timestamp: TS_MS,
			});
		}
	});

	test("compaction maps to a wrapped pi.compaction draft and counts compactionDetails", () => {
		const result = mapSessionEntry(compactionEntry("e1"));
		expect("draft" in result && result.draft.kind === "pi.compaction").toBe(true);
		if (!("draft" in result) || result.draft.kind !== "pi.compaction") return;
		expect(result.draft.model[0]).toEqual({
			role: "user",
			content: [{ type: "text", text: `${COMPACTION_SUMMARY_PREFIX}Key points.${COMPACTION_SUMMARY_SUFFIX}` }],
			timestamp: TS_MS,
		});
		expect(result.draft.data).toEqual({ reason: "manual" });
		expect(result.draft.head).toBeUndefined();
		expect(result.skipped).toEqual(["compactionDetails"]);
	});

	test("each dropped compaction attribute counts one compactionDetails", () => {
		const result = mapSessionEntry(
			compactionEntry("e1", {
				details: { a: 1 },
				usage: usage(1, 1),
				fromHook: true,
				systemMessage: systemMessage("s"),
			}),
		);
		expect("draft" in result).toBe(true);
		if ("draft" in result) expect(result.skipped).toEqual(Array(5).fill("compactionDetails"));
	});

	test("compaction without extra details does not count compactionDetails", () => {
		const result = mapSessionEntry(
			compactionEntry("e1", { summary: "Bare.", tokensBefore: undefined, firstKeptEntryId: "e1" }),
		);
		expect("draft" in result && result.draft.kind === "pi.compaction").toBe(true);
		if ("draft" in result) expect(result.skipped).toBeUndefined();
	});

	test("older compaction in the kept segment skips as keptCompaction", () => {
		expect(mapSessionEntry(compactionEntry("e1"), { kept: true })).toEqual({ skip: "keptCompaction" });
	});

	test("label and usage entries skip with their reasons", () => {
		const label: SessionEntry = { type: "label", ...base("e1"), targetId: "e0", label: "bookmark" };
		const usageEntry: SessionEntry = {
			type: "usage",
			...base("e2"),
			kind: "cache_warm",
			provider: "anthropic",
			model: "claude-sonnet-4",
			usage: usage(),
		};
		expect(mapSessionEntry(label)).toEqual({ skip: "label" });
		expect(mapSessionEntry(usageEntry)).toEqual({ skip: "usage" });
	});

	test("model_change, thinking_level_change, session_info and context_edit are ignored", () => {
		expect(mapSessionEntry(modelChange("e1", "anthropic", "m1"))).toEqual({ ignored: true });
		expect(mapSessionEntry(thinkingChange("e2", "high"))).toEqual({ ignored: true });
		expect(mapSessionEntry(sessionInfo("e3", "My session"))).toEqual({ ignored: true });
		expect(mapSessionEntry(contextEdit("e4", "e1", null))).toEqual({ ignored: true });
	});

	test("unknown entry types skip as unknownKind", () => {
		const unknown = { ...base("e1"), type: "future_kind" } as unknown as SessionEntry;
		expect(mapSessionEntry(unknown)).toEqual({ skip: "unknownKind" });
	});
});

describe("applyContextEdits", () => {
	function draftItems(): {
		items: SourcedImportDraft[];
		userEntry: SessionMessageEntry;
		assistantEntry: SessionMessageEntry;
		toolEntry: SessionMessageEntry;
		systemEntry: SessionMessageEntry;
		branchEntry: SessionEntry;
		customEntry: SessionEntry;
	} {
		const userEntry = messageEntry("e1", userMessage("original user"));
		const assistantEntry = messageEntry("e2", assistantMessage());
		const toolEntry = messageEntry("e3", toolResultMessage("tc1"));
		const systemEntry = messageEntry("e4", systemMessage("system rules"));
		const branchEntry = branchSummaryEntry("e5", "branch body");
		const customEntry: SessionEntry = {
			type: "custom_message",
			...base("e6"),
			customType: "ext.note",
			content: "original custom",
			display: true,
		};
		const items: SourcedImportDraft[] = [];
		for (const entry of [userEntry, assistantEntry, toolEntry, systemEntry, branchEntry, customEntry]) {
			const result = mapSessionEntry(entry);
			if ("draft" in result) items.push({ sourceEntry: entry, draft: result.draft });
		}
		return { items, userEntry, assistantEntry, toolEntry, systemEntry, branchEntry, customEntry };
	}

	test("replaces user, assistant, toolResult and custom_message contents per stock rules", () => {
		const { items, userEntry, assistantEntry, toolEntry, systemEntry, branchEntry, customEntry } = draftItems();
		const edits: ContextEditEntry[] = [
			contextEdit("c1", "e1", { content: "edited user" }),
			contextEdit("c2", "e2", { content: "edited assistant" }),
			contextEdit("c3", "e3", { content: "edited result" }),
			contextEdit("c4", "e6", { content: [{ type: "text", text: "edited custom" }] }),
			contextEdit("c5", "e4", { content: "system should not change" }),
			contextEdit("c6", "e5", { content: "branch should not change" }),
		];
		const result = applyContextEdits(items, edits);
		expect(result.omitted).toBe(0);
		expect(result.drafts.map((item) => item.draft.kind)).toEqual([
			"pi.user",
			"pi.assistant",
			"pi.tool-result",
			"pi.system",
			"pi.user",
			"tui.custom-message",
		]);
		const byId = new Map(result.drafts.map((item) => [item.sourceEntry.id, item.draft]));
		const userDraft = byId.get("e1");
		expect(userDraft?.kind === "pi.user" ? userDraft.model[0]!.content : null).toBe("edited user");
		const assistantDraft = byId.get("e2");
		expect(assistantDraft?.kind === "pi.assistant" ? assistantDraft.model[0]!.content : null).toEqual([
			{ type: "text", text: "edited assistant" },
		]);
		const toolDraft = byId.get("e3");
		expect(toolDraft?.kind === "pi.tool-result" ? toolDraft.model[0]!.content : null).toEqual([
			{ type: "text", text: "edited result" },
		]);
		const customDraft = byId.get("e6");
		expect(customDraft?.kind === "tui.custom-message" ? customDraft.model[0]!.content : null).toEqual([
			{ type: "text", text: "edited custom" },
		]);
		const systemDraft = byId.get("e4");
		expect(systemDraft?.kind === "pi.system" ? systemDraft.model[0]!.content : null).toBe("system rules");
		const branchDraft = byId.get("e5");
		expect(branchDraft?.kind === "pi.user" ? branchDraft.model[0]!.content : null).toEqual([
			{ type: "text", text: `${BRANCH_SUMMARY_PREFIX}branch body${BRANCH_SUMMARY_SUFFIX}` },
		]);
		// Source entries are untouched.
		expect((userEntry.message as UserMessage).content).toBe("original user");
		expect((assistantEntry.message as AssistantMessage).content).toEqual([{ type: "text", text: "ok" }]);
		expect((toolEntry.message as ToolResultMessage).content).toEqual([{ type: "text", text: "done" }]);
		expect((systemEntry.message as SystemMessage).content).toBe("system rules");
		expect(branchEntry.type === "branch_summary" ? branchEntry.summary : null).toBe("branch body");
		expect(customEntry.type === "custom_message" ? customEntry.content : null).toBe("original custom");
	});

	test("null replacement omits the target draft and counts contextEditOmitted", () => {
		const { items } = draftItems();
		const result = applyContextEdits(items, [contextEdit("c1", "e3", null)]);
		expect(result.omitted).toBe(1);
		expect(result.drafts.map((item) => item.sourceEntry.id)).toEqual(["e1", "e2", "e4", "e5", "e6"]);
	});

	test("the last edit for the same target wins", () => {
		const { items } = draftItems();
		const result = applyContextEdits(items, [
			contextEdit("c1", "e1", { content: "first" }),
			contextEdit("c2", "e1", { content: "second" }),
		]);
		const userDraft = result.drafts.find((item) => item.sourceEntry.id === "e1")!.draft;
		expect(userDraft.kind === "pi.user" ? userDraft.model[0]!.content : null).toBe("second");
	});

	test("an edit whose target has no draft changes nothing and is not counted", () => {
		const { items } = draftItems();
		const result = applyContextEdits(items, [contextEdit("c1", "missing", null)]);
		expect(result.omitted).toBe(0);
		expect(result.drafts).toEqual(items);
	});
});

describe("extractSeedAgent", () => {
	test("returns undefined for an empty path", () => {
		expect(extractSeedAgent([])).toBeUndefined();
	});

	test("defaults thinkingLevel to off with no model", () => {
		expect(extractSeedAgent([messageEntry("e1", userMessage("hi"))])).toEqual({ thinkingLevel: "off" });
	});

	test("takes the last thinking_level_change and model_change", () => {
		const entries: SessionEntry[] = [
			thinkingChange("e1", "low"),
			modelChange("e2", "anthropic", "model-a"),
			thinkingChange("e3", "high"),
			modelChange("e4", "openai", "model-b"),
		];
		expect(extractSeedAgent(entries)).toEqual({
			model: { provider: "openai", modelId: "model-b" },
			thinkingLevel: "high",
		});
	});

	test("assistant messages supply the model and the later of model_change / assistant wins", () => {
		const assistantA = messageEntry("e1", assistantMessage({ provider: "p1", model: "m1" }));
		const modelChangeB = modelChange("e2", "p2", "m2");
		expect(extractSeedAgent([assistantA])).toEqual({
			model: { provider: "p1", modelId: "m1" },
			thinkingLevel: "off",
		});
		expect(extractSeedAgent([assistantA, modelChangeB])).toEqual({
			model: { provider: "p2", modelId: "m2" },
			thinkingLevel: "off",
		});
		const assistantC = messageEntry("e3", assistantMessage({ provider: "p3", model: "m3" }));
		expect(extractSeedAgent([assistantA, modelChangeB, assistantC])).toEqual({
			model: { provider: "p3", modelId: "m3" },
			thinkingLevel: "off",
		});
	});
});

describe("extractTitle", () => {
	test("takes the first user message with text, skipping images-only and non-user entries", () => {
		const entries: SessionEntry[] = [
			messageEntry("e1", assistantMessage({ content: [{ type: "text", text: "assistant first" }] })),
			messageEntry("e2", userMessage([{ type: "image", data: "x", mimeType: "image/png" }])),
			messageEntry(
				"e3",
				userMessage([
					{ type: "text", text: "first" },
					{ type: "text", text: "prompt" },
				]),
			),
			messageEntry("e4", userMessage("second prompt")),
		];
		expect(extractTitle(entries)).toBe("first prompt");
	});

	test("truncates to 120 chars and returns undefined without user text", () => {
		const long = "a".repeat(200);
		expect(extractTitle([messageEntry("e1", userMessage(long))])).toBe("a".repeat(120));
		expect(extractTitle([messageEntry("e2", userMessage("   "))])).toBeUndefined();
		expect(extractTitle([messageEntry("e3", assistantMessage())])).toBeUndefined();
	});
});

describe("extractName", () => {
	test("uses the last session_info and honors clears", () => {
		expect(extractName([messageEntry("e1", userMessage("hi"))])).toBeUndefined();
		expect(extractName([sessionInfo("e1", " first "), sessionInfo("e2", "second")])).toBe("second");
		expect(extractName([sessionInfo("e1", "first"), sessionInfo("e2")])).toBeUndefined();
		expect(extractName([sessionInfo("e1", "first"), sessionInfo("e2", "   ")])).toBeUndefined();
	});
});
