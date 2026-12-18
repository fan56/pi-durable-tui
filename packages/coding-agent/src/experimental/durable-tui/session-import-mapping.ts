// durable-tui: stock session entry -> durable import draft mapping (wayfinder
// ticket 016, WP2a). Pure functions: no IO, no mutation of source entries.
//
// Mapping table (ticket 016 §4.1.3):
//   message · user            -> pi.user (content/timestamp verbatim; null -> [])
//   message · assistant       -> pi.assistant (stopReason/toolCalls/usage verbatim)
//   message · toolResult      -> pi.tool-result (diagnostics: []; orphan -> skip)
//   message · system          -> pi.system (content null -> ""; kept segment -> keptSystem)
//   message · bashExecution   -> pi.user replying `bashExecutionToText` (excludeFromContext -> excludedBash)
//   message · custom          -> tui.custom-message (user-message content per convertToLlm)
//   branch_summary            -> pi.user with the stock branch-summary envelope
//   custom                    -> tui.custom-entry
//   custom_message            -> tui.custom-message
//   compaction                -> pi.compaction (envelope; head left to the planner/writer)
//   model_change / thinking_level_change / session_info / context_edit
//                             -> ignored (seedAgent / name extraction; edits pre-applied)
//   label / usage             -> skip (label / usage)
//   unknown shape/type        -> skip (unknownKind)
//
// `compaction` conventions: the latest compaction on the path maps to a
// `pi.compaction` draft without `head`; the planner extracts plan.compaction
// from it and the writer resolves `head` (§4.1.2). An older compaction in the
// retained segment is mapped with `ctx.kept = true` and skips as `keptCompaction`.

import type { JsonValue } from "@earendil-works/chord/json";
import { isJsonValue } from "@earendil-works/chord/json";
import type {
	AssistantMessage,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import {
	type BashExecutionMessage,
	BRANCH_SUMMARY_PREFIX,
	BRANCH_SUMMARY_SUFFIX,
	bashExecutionToText,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
} from "../../core/messages.ts";
import type {
	BranchSummaryEntry,
	CompactionEntry,
	ContextEditableContent,
	ContextEditEntry,
	SessionEntry,
	SessionMessageEntry,
} from "../../core/session-manager.ts";
import { cloneValue } from "./event-adapter.ts";
import type {
	ImportAssistantEntry,
	ImportCompactionEntry,
	ImportCustomEntry,
	ImportCustomMessageEntry,
	ImportEntry,
	ImportSystemEntry,
	ImportToolResultEntry,
	ImportUserEntry,
	SeedAgentConfig,
	SkipReason,
} from "./session-import-types.ts";

/** Context for mapping one entry; supplied by the planner per segment. */
export interface MapEntryContext {
	/** True for entries in the retained segment before the latest compaction. */
	readonly kept?: boolean;
	/**
	 * Tool call ids offered by assistant messages in the active segment. When
	 * supplied, tool results whose `toolCallId` is absent skip as orphanToolResult.
	 */
	readonly knownToolCallIds?: ReadonlySet<string>;
}

/** One mapped draft plus any secondary skip counts accrued while mapping it. */
export interface MappedEntry {
	draft: ImportEntry;
	/** Additional skips (e.g. compactionDetails); absent when none accrued. */
	skipped?: readonly SkipReason[];
}

/** An entry dropped for a counted reason from `SkipReason`. */
export interface SkippedEntry {
	skip: SkipReason;
}

/** A state-only entry that produces no draft and is not counted as skipped. */
export interface IgnoredEntry {
	ignored: true;
}

export type MapEntryResult = MappedEntry | SkippedEntry | IgnoredEntry;

/** A mapped draft bound to the source entry it came from (context-edit targets). */
export interface SourcedImportDraft {
	readonly sourceEntry: SessionEntry;
	readonly draft: ImportEntry;
}

export interface ApplyContextEditsResult {
	/** Drafts in original order, edited or omitted per the latest edit per target. */
	readonly drafts: SourcedImportDraft[];
	/** Targets dropped by a `replacement: null` edit (counts as contextEditOmitted). */
	readonly omitted: number;
}

/** Map one stock session entry to a durable import draft, or a skip/ignore outcome. */
export function mapSessionEntry(entry: SessionEntry, ctx: MapEntryContext = {}): MapEntryResult {
	switch (entry.type) {
		case "message":
			return mapMessageEntry(entry, ctx);
		case "branch_summary":
			return mapBranchSummaryEntry(entry);
		case "custom":
			return mapCustomEntry(entry);
		case "custom_message":
			return mapCustomMessageEntry(entry);
		case "compaction":
			return mapCompactionEntry(entry, ctx);
		case "label":
			return { skip: "label" };
		case "usage":
			return { skip: "usage" };
		case "model_change":
		case "thinking_level_change":
		case "session_info":
		case "context_edit":
			// Carried by extractSeedAgent / extractName, or applied by applyContextEdits.
			return { ignored: true };
		default:
			return { skip: "unknownKind" };
	}
}

function mapMessageEntry(entry: SessionMessageEntry, ctx: MapEntryContext): MapEntryResult {
	const raw: unknown = entry.message;
	if (!isRecord(raw) || typeof raw.role !== "string") return { skip: "unknownKind" };
	switch (raw.role) {
		case "user": {
			const content = userContent(raw.content);
			if (content === undefined) return { skip: "unknownKind" };
			const message: UserMessage = { ...(raw as unknown as UserMessage), content };
			const draft: ImportUserEntry = { kind: "pi.user", model: [message] };
			return { draft };
		}
		case "assistant": {
			const content = assistantContent(raw.content);
			if (content === undefined) return { skip: "unknownKind" };
			const message: AssistantMessage = { ...(raw as unknown as AssistantMessage), content };
			const draft: ImportAssistantEntry = { kind: "pi.assistant", model: [message] };
			return { draft };
		}
		case "toolResult": {
			if (typeof raw.toolCallId !== "string") return { skip: "unknownKind" };
			if (ctx.knownToolCallIds !== undefined && !ctx.knownToolCallIds.has(raw.toolCallId)) {
				return { skip: "orphanToolResult" };
			}
			const content = toolResultContent(raw.content);
			if (content === undefined) return { skip: "unknownKind" };
			const message: ToolResultMessage = { ...(raw as unknown as ToolResultMessage), content };
			const draft: ImportToolResultEntry = {
				kind: "pi.tool-result",
				model: [message],
				data: { diagnostics: [] },
			};
			return { draft };
		}
		case "system": {
			if (ctx.kept === true) return { skip: "keptSystem" };
			const content = systemContent(raw.content);
			if (content === undefined) return { skip: "unknownKind" };
			const message: SystemMessage = { ...(raw as unknown as SystemMessage), content };
			const draft: ImportSystemEntry = { kind: "pi.system", model: [message] };
			return { draft };
		}
		case "bashExecution": {
			if (typeof raw.command !== "string") return { skip: "unknownKind" };
			if (raw.excludeFromContext === true) return { skip: "excludedBash" };
			const message = raw as unknown as BashExecutionMessage;
			const text = bashExecutionToText(message);
			const draft: ImportUserEntry = {
				kind: "pi.user",
				model: [
					{
						role: "user",
						content: [{ type: "text", text }],
						timestamp: messageTimestamp(message.timestamp, entry),
					},
				],
			};
			return { draft };
		}
		case "custom": {
			if (typeof raw.customType !== "string") return { skip: "unknownKind" };
			const content = customRoleContent(raw.content);
			if (content === undefined) return { skip: "unknownKind" };
			const timestamp = messageTimestamp(raw.timestamp, entry);
			const display = raw.display === true;
			const details = raw.details;
			const draft: ImportCustomMessageEntry = {
				kind: "tui.custom-message",
				model: [{ role: "user", content, timestamp }],
				data: {
					customType: raw.customType,
					display,
					...(details === undefined ? {} : { details: toJsonValue(details) }),
				},
			};
			return { draft };
		}
		default:
			return { skip: "unknownKind" };
	}
}

function mapBranchSummaryEntry(entry: BranchSummaryEntry): MapEntryResult {
	if (typeof entry.summary !== "string" || entry.summary.length === 0) return { skip: "unknownKind" };
	const text = BRANCH_SUMMARY_PREFIX + entry.summary + BRANCH_SUMMARY_SUFFIX;
	const draft: ImportUserEntry = {
		kind: "pi.user",
		model: [
			{
				role: "user",
				content: [{ type: "text", text }],
				timestamp: entryTimestamp(entry),
			},
		],
	};
	return { draft };
}

function mapCustomEntry(entry: Extract<SessionEntry, { type: "custom" }>): MapEntryResult {
	if (typeof entry.customType !== "string") return { skip: "unknownKind" };
	const draft: ImportCustomEntry = {
		kind: "tui.custom-entry",
		data: {
			customType: entry.customType,
			...(entry.data === undefined ? {} : { data: toJsonValue(entry.data) }),
		},
	};
	return { draft };
}

function mapCustomMessageEntry(entry: Extract<SessionEntry, { type: "custom_message" }>): MapEntryResult {
	if (typeof entry.customType !== "string") return { skip: "unknownKind" };
	const content = customEntryContent(entry.content);
	if (content === undefined) return { skip: "unknownKind" };
	const draft: ImportCustomMessageEntry = {
		kind: "tui.custom-message",
		model: [{ role: "user", content, timestamp: entryTimestamp(entry) }],
		data: {
			customType: entry.customType,
			display: entry.display === true,
			...(entry.details === undefined ? {} : { details: toJsonValue(entry.details) }),
		},
	};
	return { draft };
}

function mapCompactionEntry(entry: CompactionEntry, ctx: MapEntryContext): MapEntryResult {
	if (ctx.kept === true) return { skip: "keptCompaction" };
	if (typeof entry.summary !== "string") return { skip: "unknownKind" };
	const text = COMPACTION_SUMMARY_PREFIX + entry.summary + COMPACTION_SUMMARY_SUFFIX;
	const draft: ImportCompactionEntry = {
		kind: "pi.compaction",
		model: [
			{
				role: "user",
				content: [{ type: "text", text }],
				timestamp: entryTimestamp(entry),
			},
		],
		data: { reason: "manual" },
	};
	const skipped: SkipReason[] = [];
	if (entry.tokensBefore !== undefined) skipped.push("compactionDetails");
	if (entry.details !== undefined) skipped.push("compactionDetails");
	if (entry.usage !== undefined) skipped.push("compactionDetails");
	if (entry.fromHook !== undefined) skipped.push("compactionDetails");
	if (entry.systemMessage !== undefined) skipped.push("compactionDetails");
	return skipped.length === 0 ? { draft } : { draft, skipped };
}

/**
 * Pre-apply `context_edit` entries to the drafts that will be written, following
 * the stock `projectContextEntry` rules (core/session-manager.ts:522-543).
 * Source entries are never mutated. The latest edit per target wins. A null
 * replacement drops the target draft and counts one `omitted`.
 */
export function applyContextEdits(
	drafts: readonly SourcedImportDraft[],
	entries: readonly SessionEntry[],
): ApplyContextEditsResult {
	const latest = new Map<string, ContextEditEntry>();
	for (const entry of entries) {
		if (entry.type === "context_edit") latest.set(entry.targetId, entry);
	}
	const result: SourcedImportDraft[] = [];
	let omitted = 0;
	for (const item of drafts) {
		const edit = latest.get(item.sourceEntry.id);
		if (edit === undefined) {
			result.push(item);
			continue;
		}
		if (edit.replacement === null) {
			omitted++;
			continue;
		}
		const role = editableRoleOf(item.sourceEntry);
		if (role === undefined) {
			result.push(item);
			continue;
		}
		const draft = replaceDraftContent(item.draft, role, edit.replacement.content);
		result.push(draft === item.draft ? item : { sourceEntry: item.sourceEntry, draft });
	}
	return { drafts: result, omitted };
}

type EditableRole = "user" | "assistant" | "toolResult" | "custom";

function editableRoleOf(entry: SessionEntry): EditableRole | undefined {
	if (entry.type === "custom_message") return "custom";
	if (entry.type !== "message") return undefined;
	const raw: unknown = entry.message;
	if (!isRecord(raw)) return undefined;
	switch (raw.role) {
		case "user":
			return "user";
		case "assistant":
			return "assistant";
		case "toolResult":
			return "toolResult";
		case "custom":
			return "custom";
		default:
			return undefined;
	}
}

function replaceDraftContent(draft: ImportEntry, role: EditableRole, content: ContextEditableContent): ImportEntry {
	if (role === "user" && draft.kind === "pi.user") {
		const message = draft.model[0]!;
		return { ...draft, model: [{ ...message, content: content as UserMessage["content"] }] };
	}
	if (role === "assistant" && draft.kind === "pi.assistant") {
		const message = draft.model[0]!;
		const next = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
		return { ...draft, model: [{ ...message, content: next as AssistantMessage["content"] }] };
	}
	if (role === "toolResult" && draft.kind === "pi.tool-result") {
		const message = draft.model[0]!;
		const next = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
		return { ...draft, model: [{ ...message, content: next as ToolResultMessage["content"] }] };
	}
	if (role === "custom" && draft.kind === "tui.custom-message") {
		const message = draft.model[0]!;
		return { ...draft, model: [{ ...message, content: content as UserMessage["content"] }] };
	}
	return draft;
}

/**
 * Extract the seed agent from a session path, following stock
 * `getSessionContextSettings` (core/session-manager.ts:418-433): thinking level
 * is the last `thinking_level_change` or `"off"`; model is the later of the last
 * `model_change` and the last assistant message's provider + model. Returns
 * undefined only for an empty path.
 */
export function extractSeedAgent(entries: readonly SessionEntry[]): SeedAgentConfig | undefined {
	if (entries.length === 0) return undefined;
	let thinkingLevel = "off";
	let model: ModelRef | undefined;
	for (const entry of entries) {
		if (entry.type === "thinking_level_change") {
			if (typeof entry.thinkingLevel === "string") thinkingLevel = entry.thinkingLevel;
		} else if (entry.type === "model_change") {
			if (typeof entry.provider === "string" && typeof entry.modelId === "string") {
				model = { provider: entry.provider, modelId: entry.modelId };
			}
		} else if (entry.type === "message") {
			const raw: unknown = entry.message;
			if (!isRecord(raw) || raw.role !== "assistant") continue;
			if (typeof raw.provider === "string" && typeof raw.model === "string") {
				model = { provider: raw.provider, modelId: raw.model };
			}
		}
	}
	return model === undefined ? { thinkingLevel } : { model, thinkingLevel };
}

/** First text user message on the session path, truncated to 120 chars. */
export function extractTitle(entries: readonly SessionEntry[]): string | undefined {
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const raw: unknown = entry.message;
		if (!isRecord(raw) || raw.role !== "user") continue;
		const text = textOfContent(raw.content);
		if (text === undefined || text.trim().length === 0) continue;
		return text.slice(0, 120);
	}
	return undefined;
}

/** Last `session_info` name on the path (later entries, including clears, win). */
export function extractName(entries: readonly SessionEntry[]): string | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "session_info") continue;
		const name = typeof entry.name === "string" ? entry.name.trim() : "";
		return name.length === 0 ? undefined : name;
	}
	return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function userContent(content: unknown): UserMessage["content"] | undefined {
	if (content === null || content === undefined) return [];
	if (typeof content === "string" || Array.isArray(content)) return cloneValue(content as UserMessage["content"]);
	return undefined;
}

function assistantContent(content: unknown): AssistantMessage["content"] | undefined {
	if (content === null || content === undefined) return [];
	if (Array.isArray(content)) return cloneValue(content as AssistantMessage["content"]);
	return undefined;
}

function toolResultContent(content: unknown): ToolResultMessage["content"] | undefined {
	if (content === null || content === undefined) return [];
	if (Array.isArray(content)) return cloneValue(content as ToolResultMessage["content"]);
	return undefined;
}

function systemContent(content: unknown): SystemMessage["content"] | undefined {
	if (content === null || content === undefined) return "";
	if (typeof content === "string" || Array.isArray(content)) return cloneValue(content as SystemMessage["content"]);
	return undefined;
}

/** Stock convertToLlm rule for role custom: string content becomes a text block. */
function customRoleContent(content: unknown): UserMessage["content"] | undefined {
	if (content === null || content === undefined) return [];
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (Array.isArray(content)) return cloneValue(content as UserMessage["content"]);
	return undefined;
}

/** custom_message entry content: stock createCustomMessage keeps string or blocks; convertToLlm wraps strings. */
function customEntryContent(content: unknown): UserMessage["content"] | undefined {
	if (content === null || content === undefined) return [];
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (Array.isArray(content)) return cloneValue(content as UserMessage["content"]);
	return undefined;
}

function textOfContent(content: unknown): string | undefined {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	for (const block of content) {
		if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
		parts.push(block.text as TextContent["text"]);
	}
	return parts.join(" ");
}

function messageTimestamp(value: unknown, entry: SessionEntry): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	return entryTimestamp(entry);
}

function entryTimestamp(entry: { timestamp?: unknown }): number {
	const raw = entry.timestamp;
	if (typeof raw === "number" && Number.isFinite(raw)) return raw;
	if (typeof raw === "string") {
		const parsed = new Date(raw).getTime();
		if (Number.isFinite(parsed)) return parsed;
	}
	return 0;
}

function toJsonValue(value: unknown): JsonValue {
	if (isJsonValue(value)) return value;
	try {
		const serialized = JSON.stringify(value);
		if (serialized === undefined) return null;
		const parsed: unknown = JSON.parse(serialized);
		return isJsonValue(parsed) ? parsed : null;
	} catch {
		return String(value);
	}
}
