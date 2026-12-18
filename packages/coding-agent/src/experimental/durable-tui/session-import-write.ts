// durable-tui: import plan writer and post-write verifier (wayfinder ticket 016 §4.1.1, WP3).
// The writer owns no directory or lock: it writes the whole plan in one commit on
// an already open Conversation, then verifyImport checks the durable projection.

import { isDeepStrictEqual } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import type { Message, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import type {
	ContextEdit,
	ContextView,
	Conversation,
	EntryDraft,
	EntryId,
	EntryRecord,
} from "@earendil-works/pi-durable";
import { COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX } from "../../core/messages.ts";
import type { ImportCompactionPlan, ImportEntry, ImportEntryEdit, ImportPlan } from "./session-import-types.ts";

/** New ids assigned by one write, in plan order. */
export interface ImportWriteResult {
	/** One new durable entry id per `plan.entries` index. */
	readonly entryIds: readonly EntryId[];
	/** New id of the trailing compaction marker, when the plan has one. */
	readonly compactionId?: EntryId;
	/** Resolved head target of the compaction marker. */
	readonly compactionHead?: EntryId | "self";
}

/** One structured mismatch found by `verifyImport`. */
export type ImportVerifyIssue =
	| { readonly kind: "entry-count"; readonly expected: number; readonly actual: number }
	| { readonly kind: "entry-kind"; readonly index: number; readonly expected: string; readonly actual: string }
	| { readonly kind: "head-missing"; readonly expected: string }
	| { readonly kind: "head-unexpected"; readonly actual: EntryId }
	| { readonly kind: "head-marker"; readonly expected: EntryId; readonly actual: EntryId | undefined }
	| { readonly kind: "head-target"; readonly expected: string; readonly actual: EntryId | undefined }
	| { readonly kind: "edit-count"; readonly entryIndex: number; readonly expected: number; readonly actual: number }
	| {
			readonly kind: "edit";
			readonly entryIndex: number;
			readonly editIndex: number;
			readonly expected: unknown;
			readonly actual: unknown;
	  }
	| { readonly kind: "excluded-assistant"; readonly entryIndex: number; readonly stopReason: string }
	| {
			readonly kind: "tool-pairing";
			readonly messageIndex: number;
			readonly toolCallId: string;
			readonly expected: string;
			readonly actual: string | undefined;
	  }
	| { readonly kind: "orphan-tool-result"; readonly messageIndex: number; readonly toolCallId: string };

/** Thrown by `verifyImport` with every mismatch of the projection. */
export class ImportVerificationError extends Error {
	readonly issues: readonly ImportVerifyIssue[];

	constructor(issues: readonly ImportVerifyIssue[]) {
		super(`Import verification failed with ${issues.length} issue(s): ${issues.map(describeIssue).join("; ")}`);
		this.name = "ImportVerificationError";
		this.issues = issues;
	}
}

const EXCLUDED_STOP_REASONS: ReadonlySet<string> = new Set(["aborted", "error", "deferred"]);

/**
 * Write the plan into one commit: entries first in order, then the optional
 * compaction marker whose head points to the first kept entry. A throw from any
 * append rejects the commit and stores nothing.
 */
export async function writeImportPlan(
	conversation: Conversation,
	plan: ImportPlan,
	context: Context,
): Promise<ImportWriteResult> {
	if (plan.entries.length === 0 && plan.compaction === undefined) return { entryIds: [] };
	validatePlan(plan);
	const compaction = plan.compaction;
	return conversation.commit(async (tx) => {
		const entryIds: EntryId[] = [];
		for (let index = 0; index < plan.entries.length; index++) {
			const draft = buildEntryDraft(plan.entries[index]!, index, entryIds);
			const record = await tx.appendEntry(conversation.id, draft);
			entryIds.push(record.id);
		}
		if (compaction === undefined) return { entryIds };
		const head = resolveCompactionHead(compaction, plan.keptCount, entryIds);
		const draft: EntryDraft = {
			kind: "pi.compaction",
			head,
			model: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: `${COMPACTION_SUMMARY_PREFIX}${compaction.summary}${COMPACTION_SUMMARY_SUFFIX}`,
						},
					],
					timestamp: compaction.timestamp,
				},
			],
			data: { reason: "manual" },
		};
		const record = await tx.appendEntry(conversation.id, draft);
		return { entryIds, compactionId: record.id, compactionHead: head };
	}, context);
}

/** Verify the durable projection of the imported conversation against the plan. */
export async function verifyImport(conversation: Conversation, plan: ImportPlan, context: Context): Promise<void> {
	const view = await conversation.context(context);
	const issues = collectImportIssues(view, plan);
	if (issues.length > 0) throw new ImportVerificationError(issues);
}

/** Collect every structured mismatch between the durable projection and the plan. */
export function collectImportIssues(view: ContextView, plan: ImportPlan): ImportVerifyIssue[] {
	const issues: ImportVerifyIssue[] = [];
	const compaction = plan.compaction;
	const start = compaction === undefined ? 0 : visibleStart(plan);
	const visibleIndices: number[] = [];
	if (start !== null) {
		for (let index = Math.max(0, start); index < plan.entries.length; index++) visibleIndices.push(index);
	}
	const expectedKinds = [
		...(compaction === undefined ? [] : ["pi.compaction"]),
		...visibleIndices.map((index) => plan.entries[index]!.kind),
	];
	if (view.entries.length !== expectedKinds.length) {
		issues.push({ kind: "entry-count", expected: expectedKinds.length, actual: view.entries.length });
	}
	const compared = Math.min(view.entries.length, expectedKinds.length);
	for (let index = 0; index < compared; index++) {
		const actual = view.entries[index]!.kind;
		const expected = expectedKinds[index]!;
		if (actual !== expected) issues.push({ kind: "entry-kind", index, expected, actual });
	}

	const offset = compaction === undefined ? 0 : 1;
	const idByPlanIndex = new Map<number, EntryId>();
	for (let position = 0; position < visibleIndices.length; position++) {
		const entry = view.entries[offset + position];
		if (entry !== undefined) idByPlanIndex.set(visibleIndices[position]!, entry.id);
	}

	checkHead(issues, view, plan, start, idByPlanIndex);
	for (let position = 0; position < visibleIndices.length; position++) {
		const planIndex = visibleIndices[position]!;
		const actual = view.entries[offset + position];
		if (actual !== undefined) checkEdits(issues, planIndex, plan.entries[planIndex]!, actual, idByPlanIndex);
	}
	checkMessages(issues, view, plan, visibleIndices, idByPlanIndex);
	return issues;
}

/** First visible plan entry: `firstKeptIndex`, else the post-compaction segment, else `null` (`"self"`). */
function visibleStart(plan: ImportPlan): number | null {
	const firstKeptIndex = plan.compaction?.firstKeptIndex;
	if (firstKeptIndex !== undefined) return firstKeptIndex;
	return plan.keptCount < plan.entries.length ? plan.keptCount : null;
}

function validatePlan(plan: ImportPlan): void {
	if (!Number.isInteger(plan.keptCount) || plan.keptCount < 0 || plan.keptCount > plan.entries.length) {
		throw new RangeError(`Import plan keptCount ${plan.keptCount} is outside entries [0, ${plan.entries.length}]`);
	}
	const firstKeptIndex = plan.compaction?.firstKeptIndex;
	if (
		firstKeptIndex !== undefined &&
		(!Number.isInteger(firstKeptIndex) || firstKeptIndex < 0 || firstKeptIndex >= plan.entries.length)
	) {
		throw new RangeError(
			`Import plan firstKeptIndex ${firstKeptIndex} is outside entries [0, ${plan.entries.length})`,
		);
	}
}

function resolveCompactionHead(
	compaction: ImportCompactionPlan,
	keptCount: number,
	entryIds: readonly EntryId[],
): EntryId | "self" {
	if (compaction.firstKeptIndex !== undefined) {
		const id = entryIds[compaction.firstKeptIndex];
		if (id === undefined) {
			throw new RangeError(`Import plan firstKeptIndex ${compaction.firstKeptIndex} has no written entry`);
		}
		return id;
	}
	return entryIds[keptCount] ?? "self";
}

function buildEntryDraft(entry: ImportEntry, entryIndex: number, entryIds: readonly EntryId[]): EntryDraft {
	const edits = resolveEdits(entry, entryIndex, entryIds);
	const head = resolveEntryHead(entry, entryIndex, entryIds);
	return {
		kind: entry.kind,
		...(entry.model === undefined ? {} : { model: entry.model }),
		...(entry.data === undefined ? {} : { data: entry.data }),
		...(head === undefined ? {} : { head }),
		...(edits === undefined ? {} : { edits }),
	};
}

function resolveEdits(entry: ImportEntry, entryIndex: number, entryIds: readonly EntryId[]): ContextEdit[] | undefined {
	const edits = entry.edits;
	if (edits === undefined || edits.length === 0) return undefined;
	return edits.map((edit) => {
		const target = requireWrittenId(edit.targetIndex, entryIndex, entryIds, "edit target");
		return edit.action === "omit"
			? { action: "omit", target }
			: { action: "replace", target, messages: edit.messages };
	});
}

function resolveEntryHead(
	entry: ImportEntry,
	entryIndex: number,
	entryIds: readonly EntryId[],
): EntryId | "self" | undefined {
	if (entry.kind === "pi.reset") return entry.head ?? "self";
	if (entry.kind === "pi.compaction") {
		if (entry.head === undefined) {
			throw new TypeError(`Import entry ${entryIndex}: pi.compaction requires a head`);
		}
		if (entry.head === "self") return "self";
		return requireWrittenId(entry.head, entryIndex, entryIds, "compaction head");
	}
	return undefined;
}

function requireWrittenId(index: number, entryIndex: number, entryIds: readonly EntryId[], field: string): EntryId {
	if (!Number.isInteger(index) || index < 0 || index >= entryIndex) {
		throw new RangeError(`Import entry ${entryIndex}: ${field} index ${index} is not an earlier written entry`);
	}
	const id = entryIds[index];
	if (id === undefined) {
		throw new RangeError(`Import entry ${entryIndex}: ${field} index ${index} is not an earlier written entry`);
	}
	return id;
}

function checkHead(
	issues: ImportVerifyIssue[],
	view: ContextView,
	plan: ImportPlan,
	start: number | null,
	idByPlanIndex: ReadonlyMap<number, EntryId>,
): void {
	const compaction = plan.compaction;
	if (compaction === undefined) {
		const resetMarker = plan.entries[0]?.kind === "pi.reset";
		if (!resetMarker) {
			if (view.head !== undefined) issues.push({ kind: "head-unexpected", actual: view.head.id });
			return;
		}
		const marker = view.entries[0];
		if (marker === undefined) {
			issues.push({ kind: "head-missing", expected: "pi.reset" });
			return;
		}
		if (view.head?.id !== marker.id) {
			issues.push({ kind: "head-marker", expected: marker.id, actual: view.head?.id });
		}
		if (marker.head !== marker.id) {
			issues.push({ kind: "head-target", expected: String(marker.id), actual: marker.head });
		}
		return;
	}
	const marker = view.entries[0];
	if (marker === undefined) {
		issues.push({ kind: "head-missing", expected: "pi.compaction" });
		return;
	}
	if (view.head?.id !== marker.id) {
		issues.push({ kind: "head-marker", expected: marker.id, actual: view.head?.id });
	}
	if (start === null) {
		if (marker.head !== marker.id) {
			issues.push({ kind: "head-target", expected: String(marker.id), actual: marker.head });
		}
		return;
	}
	const targetId = idByPlanIndex.get(start);
	if (targetId === undefined || marker.head !== targetId) {
		issues.push({
			kind: "head-target",
			expected: targetId === undefined ? `entry[${start}].id` : String(targetId),
			actual: marker.head,
		});
	}
}

function checkEdits(
	issues: ImportVerifyIssue[],
	planIndex: number,
	planned: ImportEntry,
	actual: EntryRecord,
	idByPlanIndex: ReadonlyMap<number, EntryId>,
): void {
	const expectedEdits = planned.edits ?? [];
	const actualEdits = actual.edits ?? [];
	if (expectedEdits.length !== actualEdits.length) {
		issues.push({
			kind: "edit-count",
			entryIndex: planIndex,
			expected: expectedEdits.length,
			actual: actualEdits.length,
		});
	}
	const count = Math.min(expectedEdits.length, actualEdits.length);
	for (let editIndex = 0; editIndex < count; editIndex++) {
		const expectedEdit = expectedEdits[editIndex]!;
		const actualEdit = actualEdits[editIndex]!;
		const expectedTarget = idByPlanIndex.get(expectedEdit.targetIndex);
		const expected =
			expectedEdit.action === "omit"
				? { action: "omit", target: expectedTarget }
				: { action: "replace", target: expectedTarget, messages: expectedEdit.messages };
		const matchesTarget = expectedTarget !== undefined && actualEdit.target === expectedTarget;
		const matchesAction = actualEdit.action === expectedEdit.action;
		const matchesMessages =
			expectedEdit.action === "replace" &&
			actualEdit.action === "replace" &&
			isDeepStrictEqual(actualEdit.messages, expectedEdit.messages);
		const matches = matchesAction && matchesTarget && (expectedEdit.action === "omit" || matchesMessages);
		if (!matches) issues.push({ kind: "edit", entryIndex: planIndex, editIndex, expected, actual: actualEdit });
	}
}

function checkMessages(
	issues: ImportVerifyIssue[],
	view: ContextView,
	plan: ImportPlan,
	visibleIndices: readonly number[],
	idByPlanIndex: ReadonlyMap<number, EntryId>,
): void {
	// Last edit wins per target, matching the durable projection.
	const editByPlanIndex = new Map<number, ImportEntryEdit>();
	for (const planIndex of visibleIndices) {
		for (const edit of plan.entries[planIndex]!.edits ?? []) {
			if (idByPlanIndex.has(edit.targetIndex)) editByPlanIndex.set(edit.targetIndex, edit);
		}
	}
	const plannedResults = new Map<string, { readonly message: ToolResultMessage; readonly edited: boolean }>();
	for (const planIndex of visibleIndices) {
		const planned = plan.entries[planIndex]!;
		const edit = editByPlanIndex.get(planIndex);
		const messages = effectiveMessages(planned, edit);
		for (const message of messages) {
			if (message.role !== "assistant" || !EXCLUDED_STOP_REASONS.has(message.stopReason)) continue;
			const leaked = view.messages.some(
				(actual) => actual.role === "assistant" && isDeepStrictEqual(actual, message),
			);
			if (leaked) {
				issues.push({ kind: "excluded-assistant", entryIndex: planIndex, stopReason: message.stopReason });
			}
		}
		if (planned.kind !== "pi.tool-result") continue;
		for (const message of messages) {
			if (message.role !== "toolResult") continue;
			plannedResults.set(message.toolCallId, { message, edited: edit?.action === "replace" });
		}
	}

	const messages = view.messages;
	const referencedCalls = new Set<string>();
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.role === "toolResult") {
			issues.push({ kind: "orphan-tool-result", messageIndex: index, toolCallId: message.toolCallId });
			continue;
		}
		if (message.role !== "assistant") continue;
		const calls = message.content.filter((content): content is ToolCall => content.type === "toolCall");
		if (calls.length === 0) continue;
		for (let callIndex = 0; callIndex < calls.length; callIndex++) {
			const call = calls[callIndex]!;
			referencedCalls.add(call.id);
			const actual = messages[index + 1 + callIndex];
			if (actual === undefined || actual.role !== "toolResult" || actual.toolCallId !== call.id) {
				issues.push({
					kind: "tool-pairing",
					messageIndex: index,
					toolCallId: call.id,
					expected: `toolResult(${call.id})`,
					actual: actual === undefined ? undefined : messageLabel(actual),
				});
				continue;
			}
			const planned = plannedResults.get(call.id);
			if (planned === undefined) {
				if (!isMissingResult(actual)) {
					issues.push({
						kind: "tool-pairing",
						messageIndex: index,
						toolCallId: call.id,
						expected: "missing_result",
						actual: messageLabel(actual),
					});
				}
			} else if (!planned.edited && !isDeepStrictEqual(actual, planned.message)) {
				issues.push({
					kind: "tool-pairing",
					messageIndex: index,
					toolCallId: call.id,
					expected: messageLabel(planned.message),
					actual: messageLabel(actual),
				});
			}
		}
		index += calls.length;
	}

	// Unmatched planned results must be dropped by the durable projection.
	for (const [toolCallId, planned] of plannedResults) {
		if (referencedCalls.has(toolCallId) || planned.edited) continue;
		const leakedIndex = messages.findIndex(
			(message) => message.role === "toolResult" && isDeepStrictEqual(message, planned.message),
		);
		if (leakedIndex !== -1) {
			issues.push({ kind: "orphan-tool-result", messageIndex: leakedIndex, toolCallId });
		}
	}
}

function effectiveMessages(planned: ImportEntry, edit: ImportEntryEdit | undefined): readonly Message[] {
	if (edit?.action === "omit") return [];
	if (edit?.action === "replace") return edit.messages;
	return planned.model ?? [];
}

function isMissingResult(message: ToolResultMessage): boolean {
	if (message.isError !== true) return false;
	const details: unknown = message.details;
	if (details === null || typeof details !== "object" || Array.isArray(details)) return false;
	return (details as { readonly reason?: unknown }).reason === "missing_result";
}

function messageLabel(message: Message): string {
	switch (message.role) {
		case "assistant":
			return `assistant(${message.stopReason})`;
		case "toolResult":
			return `toolResult(${message.toolCallId}${message.isError ? ", error" : ""})`;
		case "user":
			return "user";
		case "system":
			return "system";
	}
}

function describeIssue(issue: ImportVerifyIssue): string {
	switch (issue.kind) {
		case "entry-count":
			return `expected ${issue.expected} entries, got ${issue.actual}`;
		case "entry-kind":
			return `entry ${issue.index}: expected ${issue.expected}, got ${issue.actual}`;
		case "head-missing":
			return `expected head marker ${issue.expected}, got none`;
		case "head-unexpected":
			return `unexpected head marker ${issue.actual}`;
		case "head-marker":
			return `head marker: expected ${issue.expected}, got ${issue.actual ?? "none"}`;
		case "head-target":
			return `head target: expected ${issue.expected}, got ${issue.actual ?? "none"}`;
		case "edit-count":
			return `entry ${issue.entryIndex}: expected ${issue.expected} edits, got ${issue.actual}`;
		case "edit":
			return `entry ${issue.entryIndex} edit ${issue.editIndex}: expected ${JSON.stringify(issue.expected)}, got ${JSON.stringify(issue.actual)}`;
		case "excluded-assistant":
			return `entry ${issue.entryIndex}: excluded assistant (${issue.stopReason}) leaked into messages`;
		case "tool-pairing":
			return `message ${issue.messageIndex} call ${issue.toolCallId}: expected ${issue.expected}, got ${issue.actual ?? "none"}`;
		case "orphan-tool-result":
			return `message ${issue.messageIndex}: orphan tool result ${issue.toolCallId}`;
	}
}
