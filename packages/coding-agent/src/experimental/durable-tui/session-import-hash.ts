// durable-tui: canonical content hash for import plans (ticket 016 §4.1.4).
// Idempotency keys the visible imported content, not source file bytes:
// line-ending repairs, in-memory migrations, and discarded branches do not
// change the hash; the active segment does.

import { createHash } from "node:crypto";
import type { ImportEntry, ImportPlan } from "./session-import-types.ts";

/** Deterministic JSON: sorted object keys, no whitespace, JSON.stringify scalars. */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") {
		return JSON.stringify(value) ?? "null";
	}
	if (Array.isArray(value)) {
		return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
	}
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record)
		.filter((key) => record[key] !== undefined)
		.sort();
	const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
	return `{${parts.join(",")}}`;
}

function hashEntry(entry: ImportEntry): { kind: string; model?: unknown; data?: unknown } {
	return { kind: entry.kind, model: entry.model, data: entry.data };
}

/**
 * sha256(canonicalJson({ sessionId, seedAgent, entries, keptCount, compaction })).
 * `sessionId` is `plan.source.id`; entries contribute only kind/model/data;
 * `compaction.firstKeptIndex` is the positional head reference, never an entry id.
 */
export function contentHashOf(plan: ImportPlan): string {
	const input = {
		sessionId: plan.source.id,
		seedAgent: plan.seedAgent,
		entries: plan.entries.map(hashEntry),
		keptCount: plan.keptCount,
		compaction: plan.compaction,
	};
	return createHash("sha256").update(canonicalJson(input)).digest("hex");
}
