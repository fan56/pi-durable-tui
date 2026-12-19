// durable-tui: contract types for ticket 016 (/resume import, /import, /fork).
// Types only: no runtime values. Every WP implements against these shapes.
//
// Plan shape (ticket 016 §4.0-§4.2):
//   ImportSource -> planImport -> ImportPlan -> writeImportPlan/verifyImport
//   parent active entries -> planFork -> ForkPlan (an ImportPlan slice + parent)
//   PendingSwitch token and DurableTuiForkHost travel through globalThis.__durableTui.

import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, Message, SystemMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type {
	CompactionReason,
	Conversation,
	EntryId,
	EntryRecord,
	ModelRef,
	ToolDiagnostic,
} from "@earendil-works/pi-durable";
import type { AgentSession } from "../../core/agent-session.ts";
import type { CreateAgentSessionRuntimeFactory } from "../../core/agent-session-runtime.ts";
import type { SessionStartEvent } from "../../core/extensions/types.ts";
import type { SessionEntry, SessionManager } from "../../core/session-manager.ts";
import type { DurableTuiSession, DurableTuiSessionOptions } from "./durable-agent-session.ts";
import type { MapEntryContext } from "./session-import-plan.ts";
import type { TuiSessionSummary } from "./session-meta.ts";

/** Import input: a JSONL path for pre-flight, or the opened factory manager. */
export type ImportSource = { kind: "file"; path: string } | { kind: "manager"; manager: SessionManager };

/** Why one source entry or field was not imported (counted in ImportPlan.skipped). */
export type SkipReason =
	| "offBranch"
	| "preCompaction"
	| "keptCompaction"
	| "keptSystem"
	| "compactionDetails"
	| "excludedBash"
	| "label"
	| "usage"
	| "orphanToolResult"
	| "contextEditOmitted"
	| "unknownKind";

/** Positional head reference, resolved to a durable EntryId at write time. */
export type ImportEntryHead = number | "self";

/** Context edit rewritten from durable ContextEdit targets to entry indices. */
export type ImportEntryEdit =
	| { action: "omit"; targetIndex: number; messages?: never }
	| { action: "replace"; targetIndex: number; messages: readonly Message[] };

interface ImportEntryBase {
	/** Fork only: edits of earlier entries, rewritten to `ImportPlan.entries` indices. */
	edits?: readonly ImportEntryEdit[];
}

export interface ImportUserEntry extends ImportEntryBase {
	kind: "pi.user";
	model: [UserMessage];
	data?: never;
}

export interface ImportAssistantEntry extends ImportEntryBase {
	kind: "pi.assistant";
	model: [AssistantMessage];
	data?: never;
}

export interface ImportToolResultEntry extends ImportEntryBase {
	kind: "pi.tool-result";
	model: [ToolResultMessage];
	data: { diagnostics: ToolDiagnostic[] };
}

export interface ImportSystemEntry extends ImportEntryBase {
	kind: "pi.system";
	model: [SystemMessage];
	data?: never;
}

export interface ImportCompactionEntry extends ImportEntryBase {
	kind: "pi.compaction";
	model: [UserMessage];
	data: { reason: CompactionReason };
	head?: ImportEntryHead;
}

export interface ImportResetEntry extends ImportEntryBase {
	kind: "pi.reset";
	model?: [UserMessage];
	data?: never;
	head?: "self";
}

export interface ImportCustomMessageEntry extends ImportEntryBase {
	kind: "tui.custom-message";
	model: [UserMessage];
	data: { customType: string; display: boolean; details?: JsonValue };
}

export interface ImportCustomEntry extends ImportEntryBase {
	kind: "tui.custom-entry";
	model?: never;
	data: { customType: string; data?: JsonValue };
}

/** One draft entry to write; id and head are resolved by the writer. */
export type ImportEntry =
	| ImportUserEntry
	| ImportAssistantEntry
	| ImportToolResultEntry
	| ImportSystemEntry
	| ImportCompactionEntry
	| ImportResetEntry
	| ImportCustomMessageEntry
	| ImportCustomEntry;

/** Source header fields carried by an import plan. */
export interface ImportSourceMeta {
	id: string;
	cwd: string;
	createdAt: string;
}

/** Last compaction marker of the active segment, written after entries. */
export interface ImportCompactionPlan {
	summary: string;
	timestamp: number;
	firstKeptIndex?: number;
}

/** Initial model and thinking level seeded into a new session. */
export interface SeedAgentConfig {
	model?: ModelRef;
	/** Ticket 016 spells this string; durable configure takes ModelThinkingLevel. */
	thinkingLevel?: string;
}

export interface ImportPlan {
	/**
	 * Canonical content hash, the idempotency key (§4.1.4, §6.3).
	 * sha256(canonicalJson({ sessionId, seedAgent, entries, keptCount, compaction }))
	 * where sessionId is source.id; canonicalJson sorts object keys and emits no
	 * whitespace; compaction.head is firstKeptIndex, never an entry id.
	 * Published rule: never change this definition.
	 */
	contentHash: string;
	source: ImportSourceMeta;
	/** Last session_info name on the path. */
	name?: string;
	/** First text user message on the path, truncated to 120 chars. */
	title?: string;
	/** Write order: retained segment first, then entries after compaction. */
	entries: ImportEntry[];
	/** Number of entries in `entries` that belong to the retained segment. */
	keptCount: number;
	/** Last compaction on the path; absent when the active segment has none. */
	compaction?: ImportCompactionPlan;
	seedAgent?: SeedAgentConfig;
	skipped: Record<SkipReason, number>;
	/** `entries` empty and no `compaction` (§4.1.1). derived: not spelled out in ticket 016. */
	empty: boolean;
}

/** Where a fork was cut from its parent (stored in the new sidecar). */
export interface ForkParent {
	id: string;
	entryId: string;
	position: ForkPosition;
}

export type ForkPosition = "before" | "at";

/**
 * Fork plan: the parent active-view slice as an ImportPlan plus the parent ref.
 * derived: not spelled out in ticket 016; planFork fills source/name/title from
 * the parent and skipped with zero counts.
 */
export interface ForkPlan extends ImportPlan {
	parent: ForkParent;
}

/** Sidecar `importedFrom` record (ticket 016 §4.1.3, §4.1.4). */
export interface ImportedFromRecord {
	/** Source JSONL session id. derived: not spelled out in ticket 016. */
	sourceId: string;
	/** Source cwd; the durable session itself belongs to the effective cwd. */
	sourceCwd: string;
	/** Source creation timestamp. derived: not spelled out in ticket 016. */
	sourceCreatedAt: string;
	contentHash: string;
	skipped: Record<SkipReason, number>;
}

/** One-shot switch token shared between handlers and the runtime factory (§4.0.1). */
export type PendingSwitch =
	| { kind: "resume"; targetPath: string; sourcePath?: string }
	| {
			kind: "reuse";
			targetPath: string;
			locationId: string;
			/** Effective cwd whose durable sessions root holds the imported session. */
			cwd: string;
			/** Imported session directory; locationId is its basename. */
			directory: string;
			sourcePath?: string;
	  }
	| {
			kind: "import";
			targetPath: string;
			/** Resolved target path frozen when the copy is registered. */
			resolvedTargetPath: string;
			destinationExistedBefore: boolean;
	  }
	| { kind: "fork"; plan: ForkPlan; seedAgent?: SeedAgentConfig };

/**
 * Outcome of the /tree fork-and-switch approximation (§4.3). `switched` is
 * decided by the location id actually installed after the fork: the runtime
 * factory's fail-soft rollback restores the previous location, so a soft
 * failure reports `switched: false, rolledBack: true` instead of a throw.
 */
export interface TreeForkSwitchResult {
	switched: boolean;
	/** The fork failed after teardown and the previous session was restored. */
	rolledBack?: boolean;
	/** Prefill text for the editor (upstream /tree behavior for user messages). */
	editorText?: string;
}

/** Dependencies main.ts injects for /tree's fork-and-switch (§4.3). */
export interface TreeForkSwitchDeps {
	/**
	 * Upstream runtime fork. Reusing /fork's flow means the one-shot fork token
	 * is registered by the `session_before_fork` guard and consumed by the
	 * runtime factory on `reason: "fork"` — the same path as /fork (§4.0.1).
	 */
	fork?(entryId: string, position: ForkPosition): Promise<{ cancelled: boolean; selectedText?: string }>;
}

/** Fork host mounted on the seam (§4.0.2). */
export interface DurableTuiForkHost {
	/** Build a fork plan before teardown; throws on any failure. */
	planFork(entryId: string, position: ForkPosition): Promise<ForkPlan>;
	/** Current session directory id, recorded as the fork's parent id. */
	readonly currentLocationId: string;
	/**
	 * /tree approximation: resolve the fork position from the durable entry
	 * kind — user messages fork before themselves (upstream moves the leaf to
	 * the parent and prefills the editor), every other entry becomes the cut.
	 */
	treePositionFor?(entryId: string): Promise<ForkPosition>;
	/** /tree approximation phase 2: fork at the entry and switch (§4.3). */
	forkAndSwitch?(entryId: string, position: ForkPosition): Promise<TreeForkSwitchResult>;
}

/** Token store on the seam, backed by session-import-seam.ts (WP6a). */
export interface PendingSwitchStore {
	set(token: PendingSwitch): void;
	take(): PendingSwitch | undefined;
	clear(): void;
}

/**
 * The durable run flags the in-flight gates read (durable-agent-session's
 * `DurableFacadeRunState`, narrowed to the fields a gate needs — structural, so
 * the live object satisfies it without an import cycle).
 */
export interface DurableTuiRunState {
	/** A durable prompt run is in flight (auto-compaction runs inside it). */
	running: boolean;
	/** A durable manual /compact is in flight. */
	compacting: boolean;
}

/** Live session tracked across switches for carrier resolution and fallback (§4.0). */
export interface DurableTuiCurrentSession {
	locationId: string;
	cwd: string;
	session: AgentSession;
	close(): Promise<void>;
	/** Live facade active entries in `root.context(context).entries` order (WP7a). */
	activeEntries(): Promise<EntryRecord[]>;
	/** Resolve an in-memory session entry id back to its durable entry id (fork selector). */
	durableEntryIdFor(sessionEntryId: string): EntryId | undefined;
	/** Live facade current agent config for fork seedAgent (WP7a). */
	agentConfig(): Promise<SeedAgentConfig>;
	/**
	 * Live durable run state. Deliberately durable-only: the proxy session's
	 * isCompacting merges upstream state, and upstream navigateTree flags its
	 * own branch summary as "compacting" before session_before_tree fires, so
	 * reading the proxy there cancels every /tree (session-guard).
	 */
	runState(): DurableTuiRunState;
}

/** The existing `globalThis.__durableTui` seam, extended (main.ts / extensions-manager.ts). */
export interface DurableTuiSeam {
	session: { addExtensionPaths(paths: string[]): void };
	/** Settings identity keys applied at boot / through /extensions (tracking only). */
	appliedExtensionPaths: Set<string>;
	/** Load sources appended at runtime by /extensions; replayed into new facades. */
	runtimeExtensionSources?: string[];
	/** One-shot switch token (§4.0, §4.0.1). */
	pendingSwitch?: PendingSwitchStore;
	/** Fork host (§4.0.2). */
	forkHost?: DurableTuiForkHost;
	/** Current live session (§4.0). */
	current?: DurableTuiCurrentSession;
}

/** New facade options (WP4a). */
export interface DurableTuiSessionImportOptions {
	/** Written after configure(seedAgent), before the snapshot and transcript rebuild. */
	importPlan?: ImportPlan;
	/** Initial agent config for a new session; overrides CLI/settings defaults. */
	seedAgent?: SeedAgentConfig;
	/** Passed through to createAgentSessionFromServices (§4.0). */
	sessionStartEvent?: SessionStartEvent;
	/** Initial sidecar fields written when the session is created (§4.2.5). */
	sidecar?: DurableTuiSessionSidecarSeed;
}

/** Initial `session.json` fields supplied at creation (§4.2.5). */
export interface DurableTuiSessionSidecarSeed {
	title?: string;
	name?: string;
	importedFrom?: ImportedFromRecord;
	parent?: ForkParent;
}

/** Facade options including the ticket 016 additions. */
export type DurableTuiSessionFacadeOptions = DurableTuiSessionOptions & DurableTuiSessionImportOptions;

/** Facade return additions: WP4a (cwd, conversationId) and WP7a (fork introspection). */
export interface DurableTuiSessionFacadeAdditions {
	/** Effective cwd of the opened session (may differ from the boot cwd). */
	cwd: string;
	/** Active conversation id; always 1 under B1. */
	conversationId: number;
	/** Current active entries in `root.context(context).entries` order (WP7a). */
	activeEntries(): Promise<EntryRecord[]>;
	/** Resolve an in-memory session entry id back to its durable entry id (fork selector). */
	durableEntryIdFor(sessionEntryId: string): EntryId | undefined;
	/** Current agent config for fork seedAgent (WP7a). */
	agentConfig(): Promise<SeedAgentConfig>;
	/** Live durable run state (see DurableTuiRunState). */
	runState(): DurableTuiRunState;
}

/** Facade return including the ticket 016 additions. */
export type DurableTuiSessionFacade = DurableTuiSession & DurableTuiSessionFacadeAdditions;

/** `createDurableTuiSession` contract (WP4a). */
export type CreateDurableTuiSessionFn = (options: DurableTuiSessionFacadeOptions) => Promise<DurableTuiSessionFacade>;

// --- pure function signatures ------------------------------------------------

/** `planImport(source)` — pure, read-only (WP2b). */
export type PlanImportFn = (source: ImportSource) => ImportPlan;

/** Planner collaborators injected into `planImport` (WP2a). */
export interface PlanImportDeps {
	mapEntry(entry: SessionEntry, context: MapEntryContext): ImportEntry | SkipReason | undefined;
	extractName(path: readonly SessionEntry[]): string | undefined;
	extractTitle(path: readonly SessionEntry[]): string | undefined;
	extractSeedAgent(path: readonly SessionEntry[]): SeedAgentConfig | undefined;
}

/** New ids assigned by one import write, in plan order (WP3). */
export interface ImportWriteResult {
	/** One new durable entry id per `plan.entries` index. */
	readonly entryIds: readonly EntryId[];
	/** New id of the trailing compaction marker, when the plan has one. */
	readonly compactionId?: EntryId;
	/** Resolved head target of the compaction marker. */
	readonly compactionHead?: EntryId | "self";
}

/** Single commit; all-or-nothing (WP3). */
export type WriteImportPlanFn = (
	conversation: Conversation,
	plan: ImportPlan,
	context: Context,
) => Promise<ImportWriteResult>;

/** Throws on mismatch; the facade failure path cleans up (WP3). */
export type VerifyImportFn = (conversation: Conversation, plan: ImportPlan, context: Context) => Promise<void>;

/** Slice the parent active view by index and rewrite head/edits (WP3b). */
export type PlanForkFn = (viewEntries: readonly EntryRecord[], cutEntryId: string, position: ForkPosition) => ForkPlan;

/** Scan the per-cwd root sidecars for an importedFrom.contentHash match (WP5). */
export type FindImportedByHashFn = (root: string, contentHash: string) => Promise<TuiSessionSummary | undefined>;

export type RemoveImportCopyReason =
	| "empty-path"
	| "destination-existed"
	| "outside-session-dir"
	| "source-file"
	| "remove-failed";

/** Outcome of one /import copy cleanup attempt (§4.1.6, WP6a). */
export interface RemoveImportCopyResult {
	removed: boolean;
	reason?: RemoveImportCopyReason;
	path?: string;
	error?: string;
}

export interface RemoveImportCopyOptions {
	/** Cwd whose stock default session directory must contain the copy. */
	cwd?: string;
	/** User source file; cleanup is skipped when it resolves to `targetPath`. */
	sourcePath?: string;
}

/** Delete an /import copy under the three guards (§4.1.6, WP6a). */
export type RemoveImportCopyFn = (
	targetPath: string | undefined,
	destinationExistedBefore: boolean,
	options?: RemoveImportCopyOptions,
) => Promise<RemoveImportCopyResult>;

/** Fork planner inputs and structured result (WP3b). */
export type { ForkPlanDeps, ForkPlanResult } from "./session-fork-plan.ts";
/** Per-entry mapping outcome (WP2a): draft, counted skip, or ignored state record. */
export type { MapEntryResult } from "./session-import-mapping.ts";
/** Planner context type of `PlanImportDeps` (WP2b). */
export type { MapEntryContext } from "./session-import-plan.ts";

/**
 * Switch-host factory dependencies (WP6b). derived: not spelled out in ticket 016;
 * WP6b only names the two injected collaborators.
 */
export interface CreateRuntimeFactoryDeps {
	createDurableTuiSession: CreateDurableTuiSessionFn;
	removeImportCopy: RemoveImportCopyFn;
}

/** `createRuntimeFactory(deps)` returns the upstream runtime factory (WP6b). */
export type CreateRuntimeFactoryFn = (deps: CreateRuntimeFactoryDeps) => CreateAgentSessionRuntimeFactory;
