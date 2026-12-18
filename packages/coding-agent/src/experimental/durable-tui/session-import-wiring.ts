// durable-tui: bind the real entry mapping and extraction helpers into the
// import planner (ticket 016 §4.1, WP6b).

import type { SessionEntry } from "../../core/session-manager.ts";
import { contentHashOf } from "./session-import-hash.ts";
import {
	applyContextEdits,
	extractName,
	extractSeedAgent,
	extractTitle,
	mapSessionEntry,
} from "./session-import-mapping.ts";
import { type MapEntryContext, planImportWith } from "./session-import-plan.ts";
import type {
	ForkPlanDeps,
	ImportEntry,
	ImportSourceMeta,
	PlanImportDeps,
	PlanImportFn,
	SkipReason,
} from "./session-import-types.ts";

const toolCallIdsByActive = new WeakMap<readonly SessionEntry[], ReadonlySet<string>>();

/** Collect assistant tool call ids from the active segment for orphan detection. */
function collectToolCallIds(active: readonly SessionEntry[]): ReadonlySet<string> {
	const cached = toolCallIdsByActive.get(active);
	if (cached !== undefined) return cached;
	const ids = new Set<string>();
	for (const entry of active) {
		if (entry.type !== "message") continue;
		const message: unknown = entry.message;
		if (!isRecord(message) || message.role !== "assistant") continue;
		const content = message.content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (isRecord(block) && block.type === "toolCall" && typeof block.id === "string") ids.add(block.id);
		}
	}
	toolCallIdsByActive.set(active, ids);
	return ids;
}

/**
 * Adapt the three-state mapper to the planner's `ImportEntry | SkipReason |
 * undefined` contract and pre-apply context edits against the active segment.
 * A target dropped by a null edit maps to `contextEditOmitted`.
 */
function mapEntryWithEdits(entry: SessionEntry, context: MapEntryContext): ImportEntry | SkipReason | undefined {
	const mapped = mapSessionEntry(entry, {
		kept: context.inKeptSegment,
		knownToolCallIds: collectToolCallIds(context.active),
	});
	if ("ignored" in mapped) return undefined;
	if ("skip" in mapped) return mapped.skip;
	const edited = applyContextEdits([{ sourceEntry: entry, draft: mapped.draft }], context.active);
	if (edited.drafts.length === 0) return "contextEditOmitted";
	return edited.drafts[0]!.draft;
}

/** Planner collaborators bound to the real WP2a helpers. */
export const stockPlanImportDeps: PlanImportDeps = {
	mapEntry: mapEntryWithEdits,
	extractName,
	extractTitle,
	extractSeedAgent,
};

/** Contract import planner with the stock mapping bound in. */
export const planStockImport: PlanImportFn = planImportWith(stockPlanImportDeps);

/** Canonical content hash shared with the fork planner. */
export const hashContent = contentHashOf;

/** Build fork-planner deps for one parent session. */
export function createForkPlanDeps(source: ImportSourceMeta, title?: string): ForkPlanDeps {
	return {
		source,
		...(title === undefined ? {} : { title }),
		hashContent,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
