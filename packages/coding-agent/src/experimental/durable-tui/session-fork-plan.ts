// durable-tui: slice a parent's active entries into a fork plan (ticket 016
// §4.2.3, WP3b).
//
// The cut is by array index in the active view, never by numeric entry id:
// the active view puts the head marker first and the earlier retained entries
// after it, while the rebuilt transcript links each entry to the previous one
// in array order. Positional references inside the slice are rewritten:
//   pi.compaction.head (EntryId) -> ImportCompactionPlan.firstKeptIndex
//   edits[].target (EntryId)     -> ImportEntryEdit.targetIndex (dropped when
//                                   the target is outside the slice)
// The compaction marker travels only in `plan.compaction`; every other entry
// kind keeps its position in `plan.entries` (a reset keeps `head: "self"`).

import type { Message } from "@earendil-works/pi-ai";
import type { ContextEdit, EntryRecord, ToolDiagnostic } from "@earendil-works/pi-durable";
import type {
	ForkPlan,
	ForkPosition,
	ImportCompactionPlan,
	ImportCustomEntry,
	ImportCustomMessageEntry,
	ImportEntry,
	ImportEntryEdit,
	ImportPlan,
	ImportResetEntry,
	ImportSourceMeta,
	PlanForkFn,
	SkipReason,
} from "./session-import-types.ts";
import { unwrapCompactionSummary } from "./transcript-rebuild.ts";

/** Parent-derived inputs for a fork plan. */
export interface ForkPlanDeps {
	/** Parent session metadata; `id` is the parent location id and `cwd` its working directory. */
	readonly source: ImportSourceMeta;
	/** Parent session title, inherited by the fork (ticket 016 §4.2.2). */
	readonly title?: string;
	/**
	 * Canonical content hash shared with the import planner (WP2b), e.g.
	 * `contentHashOf`. Injected so this module does not depend on that file; the
	 * published rule stays in one place.
	 */
	readonly hashContent: (plan: ImportPlan) => string;
}

export type ForkPlanErrorCode = "entryNotFound" | "beforeNotUserMessage";

export interface ForkPlanError {
	readonly code: ForkPlanErrorCode;
	readonly message: string;
}

/** Structured fork planning outcome; no bare throws for expected refusals. */
export type ForkPlanResult =
	| { readonly ok: true; readonly plan: ForkPlan }
	| { readonly ok: false; readonly error: ForkPlanError };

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

function isRecord(value: unknown): value is { readonly [key: string]: unknown } {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToolDiagnostic(value: unknown): value is ToolDiagnostic {
	if (!isRecord(value)) return false;
	const severity = value.severity;
	return (
		(severity === "info" || severity === "warn" || severity === "error") &&
		typeof value.message === "string" &&
		(value.code === undefined || typeof value.code === "string")
	);
}

function collectDiagnostics(data: unknown): ToolDiagnostic[] {
	if (!isRecord(data)) return [];
	const raw: unknown = data.diagnostics;
	if (!Array.isArray(raw)) return [];
	const diagnostics: ToolDiagnostic[] = [];
	for (const item of raw as readonly unknown[]) {
		if (isToolDiagnostic(item)) diagnostics.push(item);
	}
	return diagnostics;
}

function textOfContent(content: Message["content"]): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n");
}

/** Unwrapped summary and timestamp of a durable compaction marker. */
function compactionPlanOf(entry: EntryRecord): { readonly summary: string; readonly timestamp: number } {
	const message = entry.model?.[0];
	if (message === undefined || message.role !== "user") return { summary: "", timestamp: 0 };
	return { summary: unwrapCompactionSummary(textOfContent(message.content)), timestamp: message.timestamp };
}

interface MappedEntry {
	readonly original: EntryRecord;
	readonly entry: ImportEntry;
}

type MapOutcome =
	| { readonly ok: true; readonly mapped: MappedEntry }
	| { readonly ok: false; readonly reason: SkipReason };

function unknown(): MapOutcome {
	return { ok: false, reason: "unknownKind" };
}

function mapEntry(entry: EntryRecord): MapOutcome {
	const message = entry.model?.[0];
	switch (entry.kind) {
		case "pi.user": {
			if (message === undefined || message.role !== "user") return unknown();
			return { ok: true, mapped: { original: entry, entry: { kind: "pi.user", model: [message] } } };
		}
		case "pi.assistant": {
			if (message === undefined || message.role !== "assistant") return unknown();
			return { ok: true, mapped: { original: entry, entry: { kind: "pi.assistant", model: [message] } } };
		}
		case "pi.system": {
			if (message === undefined || message.role !== "system") return unknown();
			return { ok: true, mapped: { original: entry, entry: { kind: "pi.system", model: [message] } } };
		}
		case "pi.tool-result": {
			if (message === undefined || message.role !== "toolResult") return unknown();
			const mapped: ImportEntry = {
				kind: "pi.tool-result",
				model: [message],
				data: { diagnostics: collectDiagnostics(entry.data) },
			};
			return { ok: true, mapped: { original: entry, entry: mapped } };
		}
		case "pi.reset": {
			if (message !== undefined && message.role !== "user") return unknown();
			const mapped: ImportResetEntry = {
				kind: "pi.reset",
				head: "self",
				...(message === undefined ? {} : { model: [message] }),
			};
			return { ok: true, mapped: { original: entry, entry: mapped } };
		}
		case "pi.compaction": {
			// Only the slice's leading compaction marker is planned; a compaction
			// inside the retained segment is dropped and counted.
			return { ok: false, reason: "keptCompaction" };
		}
		case "tui.custom-message": {
			if (message === undefined || message.role !== "user") return unknown();
			const data = entry.data;
			if (!isRecord(data) || typeof data.customType !== "string") return unknown();
			const details = data.details;
			const mapped: ImportCustomMessageEntry = {
				kind: "tui.custom-message",
				model: [message],
				data: {
					customType: data.customType,
					display: data.display === true,
					...(details === undefined ? {} : { details }),
				},
			};
			return { ok: true, mapped: { original: entry, entry: mapped } };
		}
		case "tui.custom-entry": {
			const data = entry.data;
			if (!isRecord(data) || typeof data.customType !== "string") return unknown();
			const payload = data.data;
			const mapped: ImportCustomEntry = {
				kind: "tui.custom-entry",
				data: { customType: data.customType, ...(payload === undefined ? {} : { data: payload }) },
			};
			return { ok: true, mapped: { original: entry, entry: mapped } };
		}
		default:
			return unknown();
	}
}

function rewriteEdits(
	edits: readonly ContextEdit[],
	indexById: ReadonlyMap<number, number>,
	skipped: Record<SkipReason, number>,
): ImportEntryEdit[] {
	const rewritten: ImportEntryEdit[] = [];
	for (const edit of edits) {
		const targetIndex = indexById.get(edit.target);
		if (targetIndex === undefined) {
			skipped.contextEditOmitted++;
			continue;
		}
		if (edit.action === "omit") {
			rewritten.push({ action: "omit", targetIndex });
			continue;
		}
		const messages: readonly Message[] = edit.messages;
		rewritten.push({ action: "replace", targetIndex, messages: [...messages] });
	}
	return rewritten;
}

interface BuiltPlan {
	readonly entries: ImportEntry[];
	readonly keptCount: number;
	readonly compaction?: ImportCompactionPlan;
	readonly skipped: Record<SkipReason, number>;
}

function buildSlice(slice: readonly EntryRecord[]): BuiltPlan {
	const skipped = emptySkipped();
	const marker = slice[0];
	const isCompaction = marker?.kind === "pi.compaction";
	const body = isCompaction ? slice.slice(1) : slice;

	const mappedList: MappedEntry[] = [];
	for (const original of body) {
		const outcome = mapEntry(original);
		if (!outcome.ok) {
			skipped[outcome.reason]++;
			continue;
		}
		mappedList.push(outcome.mapped);
	}

	const indexById = new Map<number, number>();
	for (const [index, item] of mappedList.entries()) indexById.set(item.original.id, index);
	for (const item of mappedList) {
		const edits = item.original.edits;
		if (edits === undefined || edits.length === 0) continue;
		const rewritten = rewriteEdits(edits, indexById, skipped);
		if (rewritten.length > 0) item.entry.edits = rewritten;
	}

	const entries = mappedList.map((item) => item.entry);
	// Without a compaction marker the whole active slice is kept, matching the
	// import planner's convention; with one, only entries before the marker are.
	let keptCount = entries.length;
	let compaction: ImportCompactionPlan | undefined;
	if (marker !== undefined && isCompaction) {
		keptCount = mappedList.filter((item) => item.original.id < marker.id).length;
		const kept = compactionPlanOf(marker);
		// Anchor at the first mapped entry of the retained segment; a marker head
		// that mapEntry dropped must not push the anchor past the retained segment.
		const found = mappedList.findIndex((item) => item.original.id < marker.id);
		const firstKeptIndex = found === -1 ? undefined : found;
		compaction = {
			summary: kept.summary,
			timestamp: kept.timestamp,
			...(firstKeptIndex === undefined ? {} : { firstKeptIndex }),
		};
	}
	return {
		entries,
		keptCount,
		...(compaction === undefined ? {} : { compaction }),
		skipped,
	};
}

function fail(code: ForkPlanErrorCode, message: string): ForkPlanResult {
	return { ok: false, error: { code, message } };
}

/**
 * Slice `viewEntries` (the parent's active entries in view order) at
 * `cutEntryId` and translate the slice into a `ForkPlan`.
 *
 * - `"at"` keeps entries `0..index`; `"before"` requires a `pi.user` cut entry
 *   and keeps entries `0..index-1`.
 * - An empty slice is a valid empty plan (`empty: true`), matching `/new` plus
 *   the `parent` record, not a throw.
 */
export function planFork(
	viewEntries: readonly EntryRecord[],
	cutEntryId: string,
	position: ForkPosition,
	deps: ForkPlanDeps,
): ForkPlanResult {
	const cutIndex = viewEntries.findIndex((entry) => String(entry.id) === cutEntryId);
	const cutEntry = cutIndex === -1 ? undefined : viewEntries[cutIndex];
	if (cutEntry === undefined) {
		return fail("entryNotFound", `Entry ${cutEntryId} is not in the active view`);
	}
	if (position === "before" && cutEntry.kind !== "pi.user") {
		return fail(
			"beforeNotUserMessage",
			`Cannot fork before entry ${cutEntryId}: kind ${cutEntry.kind} is not pi.user`,
		);
	}
	const slice = viewEntries.slice(0, position === "at" ? cutIndex + 1 : cutIndex);
	const built = buildSlice(slice);
	const source: ImportSourceMeta = {
		id: deps.source.id,
		cwd: deps.source.cwd,
		createdAt: deps.source.createdAt,
	};
	const provisional: ImportPlan = {
		contentHash: "",
		source,
		...(deps.title === undefined ? {} : { title: deps.title }),
		entries: built.entries,
		keptCount: built.keptCount,
		...(built.compaction === undefined ? {} : { compaction: built.compaction }),
		skipped: built.skipped,
		empty: built.entries.length === 0 && built.compaction === undefined,
	};
	const plan: ForkPlan = {
		...provisional,
		contentHash: deps.hashContent(provisional),
		parent: { id: source.id, entryId: cutEntryId, position },
	};
	return { ok: true, plan };
}

/** Bind deps into the contract's throwing `PlanForkFn` for the fork host. */
export function createPlanFork(deps: ForkPlanDeps): PlanForkFn {
	return (viewEntries, cutEntryId, position) => {
		const result = planFork(viewEntries, cutEntryId, position, deps);
		if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
		return result.plan;
	};
}
