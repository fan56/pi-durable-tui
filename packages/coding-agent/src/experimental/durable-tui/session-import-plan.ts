// durable-tui: plan an import of one stock pi JSONL session (ticket 016 §4.1).
// Pure and read-only: file sources are parsed in memory (no trailing-newline
// repair, no migration rewrite); manager sources use getters only.
//
// Active segment layout mirrors stock buildContextEntries
// (core/session-manager.ts:476-521):
//   retained segment (firstKeptEntryId .. before the last compaction, system
//   messages excluded at :506), then entries after the compaction. The last
//   compaction entry is carried separately in ImportPlan.compaction so the
//   writer can emit it last with a positional head reference.

import { readFileSync } from "node:fs";
import {
	type CompactionEntry,
	migrateSessionEntries,
	parseSessionEntries,
	type SessionEntry,
	type SessionHeader,
	type SessionManager,
} from "../../core/session-manager.ts";
import { contentHashOf } from "./session-import-hash.ts";
import type {
	ImportCompactionPlan,
	ImportEntry,
	ImportPlan,
	ImportSource,
	ImportSourceMeta,
	PlanImportFn,
	SeedAgentConfig,
	SkipReason,
} from "./session-import-types.ts";

/** Per-entry mapping context for the injected WP2a mapper. */
export interface MapEntryContext {
	/** Candidate entries in write order (retained segment, then after compaction). */
	readonly active: readonly SessionEntry[];
	/** Index of the mapped entry in `active`. */
	readonly index: number;
	/** True when the entry lies in the retained segment. */
	readonly inKeptSegment: boolean;
}

/**
 * Injected collaborators (WP2a owns the per-entry mapping rules and
 * name/title/seedAgent extraction). `mapEntry` returns a draft to append, a
 * skip reason to count, or undefined for an entry that is neither written nor
 * counted (model/thinking/session_info records, applied context edits).
 */
export interface PlanImportDeps {
	mapEntry(entry: SessionEntry, context: MapEntryContext): ImportEntry | SkipReason | undefined;
	extractName(path: readonly SessionEntry[]): string | undefined;
	extractTitle(path: readonly SessionEntry[]): string | undefined;
	extractSeedAgent(path: readonly SessionEntry[]): SeedAgentConfig | undefined;
}

interface LoadedSource {
	header: SessionHeader | null;
	entries: SessionEntry[];
	path: SessionEntry[];
}

const EMPTY_SOURCE: LoadedSource = { header: null, entries: [], path: [] };
const EMPTY_META: ImportSourceMeta = { id: "", cwd: "", createdAt: "" };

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

/** Mirror buildSessionPath with no explicit leaf: the last entry is the leaf. */
function buildPath(entries: readonly SessionEntry[]): SessionEntry[] {
	if (entries.length === 0) return [];
	const byId = new Map<string, SessionEntry>();
	for (const entry of entries) byId.set(entry.id, entry);
	const path: SessionEntry[] = [];
	let current: SessionEntry | undefined = entries[entries.length - 1];
	while (current !== undefined) {
		path.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	path.reverse();
	return path;
}

/**
 * Read a JSONL session without side effects. Uses the exported pure parser and
 * applies migrations in memory only; unlike loadEntriesFromFile() it never
 * appends a missing trailing newline and unlike SessionManager.open() it never
 * rewrites the migrated file.
 */
function readFileSource(filePath: string): LoadedSource {
	let content: string;
	try {
		content = readFileSync(filePath, "utf8");
	} catch {
		return EMPTY_SOURCE;
	}
	const parsed = parseSessionEntries(content);
	if (parsed.length === 0) return EMPTY_SOURCE;
	const first = parsed[0];
	if (first.type !== "session" || typeof (first as { id?: unknown }).id !== "string") return EMPTY_SOURCE;
	migrateSessionEntries(parsed);
	const header = parsed[0] as SessionHeader;
	const entries = parsed.filter((entry): entry is SessionEntry => entry.type !== "session");
	return { header, entries, path: buildPath(entries) };
}

function readManagerSource(manager: SessionManager): LoadedSource {
	const header = manager.getHeader();
	if (header === null) return EMPTY_SOURCE;
	return { header, entries: manager.getEntries(), path: manager.getBranch() };
}

function sourceMetaOf(header: SessionHeader): ImportSourceMeta {
	return {
		id: typeof header.id === "string" ? header.id : "",
		cwd: typeof header.cwd === "string" ? header.cwd : "",
		createdAt: typeof header.timestamp === "string" ? header.timestamp : "",
	};
}

function timestampMs(timestamp: string): number {
	const ms = Date.parse(timestamp);
	return Number.isNaN(ms) ? 0 : ms;
}

/** Each omitted compaction attribute is one unrepresentable detail. */
function countCompactionDetails(compaction: CompactionEntry, skipped: Record<SkipReason, number>): void {
	if (compaction.tokensBefore !== undefined) skipped.compactionDetails += 1;
	if (compaction.details !== undefined) skipped.compactionDetails += 1;
	if (compaction.usage !== undefined) skipped.compactionDetails += 1;
	if (compaction.fromHook !== undefined) skipped.compactionDetails += 1;
	if (compaction.systemMessage !== undefined) skipped.compactionDetails += 1;
}

function finishPlan(
	source: ImportSourceMeta,
	entries: ImportEntry[],
	keptCount: number,
	compaction: ImportCompactionPlan | undefined,
	skipped: Record<SkipReason, number>,
	extras: { name?: string; title?: string; seedAgent?: SeedAgentConfig } = {},
): ImportPlan {
	const plan: ImportPlan = {
		contentHash: "",
		source,
		...(extras.name !== undefined ? { name: extras.name } : {}),
		...(extras.title !== undefined ? { title: extras.title } : {}),
		entries,
		keptCount,
		...(compaction !== undefined ? { compaction } : {}),
		...(extras.seedAgent !== undefined ? { seedAgent: extras.seedAgent } : {}),
		skipped,
		empty: entries.length === 0 && compaction === undefined,
	};
	plan.contentHash = contentHashOf(plan);
	return plan;
}

/** Plan one stock session import. Pure and read-only. */
export function planImport(source: ImportSource, deps: PlanImportDeps): ImportPlan {
	const loaded = source.kind === "file" ? readFileSource(source.path) : readManagerSource(source.manager);
	if (loaded.header === null) {
		return finishPlan(EMPTY_META, [], 0, undefined, zeroSkipped());
	}

	const meta = sourceMetaOf(loaded.header);
	const skipped = zeroSkipped();
	const path = loaded.path;

	// Entries not on the active leaf path are off the branch.
	const onPath = new Set<SessionEntry>(path);
	for (const entry of loaded.entries) {
		if (!onPath.has(entry)) skipped.offBranch += 1;
	}

	let compactionIdx = -1;
	for (let i = path.length - 1; i >= 0; i--) {
		if (path[i].type === "compaction") {
			compactionIdx = i;
			break;
		}
	}

	const entries: ImportEntry[] = [];
	let keptCount = 0;
	let compaction: ImportCompactionPlan | undefined;

	const pushOutcome = (entry: SessionEntry, context: MapEntryContext): boolean => {
		const outcome = deps.mapEntry(entry, context);
		if (outcome === undefined) return false;
		if (typeof outcome === "string") {
			skipped[outcome] += 1;
			return false;
		}
		entries.push(outcome);
		return true;
	};

	if (compactionIdx === -1) {
		// No compaction: the active segment is the whole path.
		const active = [...path];
		for (let i = 0; i < active.length; i++) {
			pushOutcome(active[i], { active, index: i, inKeptSegment: false });
		}
		keptCount = entries.length;
	} else {
		const comp = path[compactionIdx] as CompactionEntry;
		let keptStart = -1;
		for (let i = 0; i < compactionIdx; i++) {
			if (path[i].id === comp.firstKeptEntryId) {
				keptStart = i;
				break;
			}
		}

		// Dangling firstKeptEntryId drops every pre-compaction entry, as stock does.
		const preEnd = keptStart >= 0 ? keptStart : compactionIdx;
		for (let i = 0; i < preEnd; i++) skipped.preCompaction += 1;

		const candidates: { entry: SessionEntry; inKeptSegment: boolean; isFirstKept: boolean }[] = [];
		if (keptStart >= 0) {
			for (let i = keptStart; i < compactionIdx; i++) {
				const entry = path[i];
				if (entry.type === "compaction") {
					skipped.keptCompaction += 1;
					continue;
				}
				if (entry.type === "message" && entry.message.role === "system") {
					skipped.keptSystem += 1;
					continue;
				}
				candidates.push({ entry, inKeptSegment: true, isFirstKept: i === keptStart });
			}
		}
		for (let i = compactionIdx + 1; i < path.length; i++) {
			candidates.push({ entry: path[i], inKeptSegment: false, isFirstKept: false });
		}

		const active = candidates.map((candidate) => candidate.entry);
		let firstKeptIndex: number | undefined;
		for (let i = 0; i < candidates.length; i++) {
			const candidate = candidates[i];
			const wrote = pushOutcome(candidate.entry, {
				active,
				index: i,
				inKeptSegment: candidate.inKeptSegment,
			});
			if (wrote && candidate.inKeptSegment) keptCount += 1;
			if (wrote && candidate.isFirstKept) firstKeptIndex = entries.length - 1;
		}

		const compactionPlan: ImportCompactionPlan = {
			summary: comp.summary,
			timestamp: timestampMs(comp.timestamp),
		};
		if (firstKeptIndex !== undefined) compactionPlan.firstKeptIndex = firstKeptIndex;
		compaction = compactionPlan;
		countCompactionDetails(comp, skipped);
	}

	const extras: { name?: string; title?: string; seedAgent?: SeedAgentConfig } = {};
	if (path.length > 0) {
		const name = deps.extractName(path);
		if (name !== undefined) extras.name = name;
		const title = deps.extractTitle(path);
		if (title !== undefined) extras.title = title;
		const seedAgent = deps.extractSeedAgent(path);
		if (seedAgent !== undefined) extras.seedAgent = seedAgent;
	}

	return finishPlan(meta, entries, keptCount, compaction, skipped, extras);
}

/** Build the contract `PlanImportFn` with the injected WP2a collaborators. */
export function planImportWith(deps: PlanImportDeps): PlanImportFn {
	return (source) => planImport(source, deps);
}
