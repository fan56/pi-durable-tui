// durable-tui (wayfinder tickets 006 route B + 009): the production facade that
// runs the STABLE interactive-mode TUI on the durable Harness. A real
// AgentSession (in-memory SessionManager, real services, engine never runs) is
// driven externally: turn-surface calls (prompt/steer/followUp/abort/compact/
// model mutation) reroute to the durable root Conversation, and durable
// conversation-view snapshots (`Conversation.watch()`, durable 1.5) flow
// through the session's own pipeline via the headless contract
// (headless-session.ts), so persistence, extension dispatch, and the
// AgentSessionEvent fan-out all run production code.
//
// Host-surface gaps closed here (ticket 009 resolution 6):
//   1. transcript rebuild from durable entries (transcript-rebuild.ts)
//   2. real CompactionResult (summary + entry placement)
//   3. session identity/naming/listing (session-meta.ts sidecars)
//   4. queue-by-text: pendingMessageCount/getSteeringMessages/clearQueue
//   5. agent_settled / queue_update / thinking_level_changed /
//      session_info_changed events
//   6. tool-loadout visibility backed by the durable registry

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { isJsonValue, type JsonValue } from "@earendil-works/chord/json";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, ImageContent, Message, Model, ModelThinkingLevel, TextContent } from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type {
	Conversation,
	ConversationView,
	EntryId,
	EntryRecord,
	InputEntry,
	JsonObject,
	LiveState,
	ModelRef,
	Submission,
	SubmissionDraft,
	ToolExecutionResult,
	ToolRegistration,
	UserInput,
} from "@earendil-works/pi-durable";
import { AgentDoc, ConversationBusy, Harness } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import { getAgentDir } from "../../config.ts";
import type {
	AgentSession,
	ModelCycleResult,
	ModelMutationOptions,
	PromptOptions,
	QueuedInputDisposition,
} from "../../core/agent-session.ts";
import type { AgentSessionServices } from "../../core/agent-session-services.ts";
import { createAgentSessionFromServices, createAgentSessionServices } from "../../core/agent-session-services.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "../../core/auth-guidance.ts";
import type { CompactionResult } from "../../core/compaction/compaction.ts";
import { prepareCompaction } from "../../core/compaction/compaction.ts";
import type { ExtensionRunner } from "../../core/extensions/runner.ts";
import type {
	AgentActivityOutcome,
	BoundaryContextPreview,
	ExtensionError,
	InputSource,
	SessionBoundaryDraft,
	ToolCallEvent,
	ToolCallEventResult,
	ToolDefinition,
	ToolInfo,
	ToolResultEvent,
	ToolResultEventResult,
} from "../../core/extensions/types.ts";
import { type CustomMessage, convertToLlm } from "../../core/messages.ts";
import { type CompactionEntry, type FileEntry, type SessionEntry, SessionManager } from "../../core/session-manager.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo } from "../../core/source-info.ts";
import { builtInExtensions } from "../../extensions/index.ts";
import { sleep } from "../../utils/sleep.ts";
import { createBridgePromptExtension } from "./bridge-prompt.ts";
import {
	CODEMODE_REACHES_TOOLS,
	createDiscoveryTools,
	DISCOVERY_TOOL_EXPOSURE,
	TOOL_SEARCH_REACHES_TOOLS,
} from "./discovery-tools.ts";
import type { DurableRuntimeSeam } from "./durable-runtime-seam.ts";
import { DurableEventAdapter } from "./event-adapter.ts";
import { BUILTIN_MCP_PATH, shouldLoadBuiltInMcpViaCliPath } from "./extension-picker.ts";
import {
	configureHarnessHttp,
	createCodingRegistry,
	createHarnessSettings,
	ExecutionEnvs,
	findInitialAgentModel,
} from "./harness-setup.ts";
import { bindHeadlessInternals, type HeadlessSessionContract } from "./headless-session.ts";
import {
	createPendingNamespaceHolder,
	createPendingNamespaceSync,
	type PendingNamespaceHolder,
} from "./pending-namespaces.ts";
import type { SystemPromptSources } from "./prompt.ts";
import {
	type BeforeAgentStartMessage,
	type BeforeAgentStartOutcome,
	expandPromptTemplate,
	expandSkillCommand,
	type PromptTrigger,
	runBeforeAgentStart,
} from "./prompt-parity.ts";
import type {
	DurableTuiSessionFacade,
	DurableTuiSessionFacadeOptions,
	SeedAgentConfig,
} from "./session-import-types.ts";
import { verifyImport, writeImportPlan } from "./session-import-write.ts";
import { discardCreatedLocation, selectTuiSession, selectTuiSessionById } from "./session-location.ts";
import { readMeta, setCurrentTuiSessionId, updateMeta, writeInitialMeta } from "./session-meta.ts";
import { Subagent } from "./subagent.ts";
import {
	createSystemPromptOverrideExtension,
	createSystemPromptOverrideHolder,
	type SystemPromptOverrideToken,
} from "./system-prompt-override.ts";
import { createStableToolBridge } from "./tool-bridge.ts";
import { rebuildTranscript } from "./transcript-rebuild.ts";

/** Consecutive agent_before_settle continuations allowed before the facade stops the chain. */
export const MAX_CONSECUTIVE_CONTINUATIONS = 5;

/** Upper bound for waiting on the watch chain to apply a run's terminal view. */
const RUN_SETTLE_TIMEOUT_MS = 5000;

/** Upper bound for waiting on another prompt's idle preparation before giving up and queueing. */
const IDLE_PREPARATION_TIMEOUT_MS = 30_000;

/** Marks calls made from inside a claimed idle preparation chain (before_agent_start handlers). */
const idlePreparationContext = new AsyncLocalStorage<boolean>();

/** Non-empty text for the busy-continuation followUp fallback (an empty input would surface as an empty user message). */
const CONTINUATION_FOLLOW_UP_TEXT = "Continue.";

/** Internal data key carrying the unique echo token for a prewritten visible custom message. */
const ECHO_TOKEN_FIELD = "echoToken";

/** Pending visible echoes expire so failed or unseen durable writes never leak forever. */
const VISIBLE_ECHO_TTL_MS = 60_000;
const MAX_PENDING_VISIBLE_ECHOES = 64;

/** Path-only session identity inside a durable session directory (the /sessions carrier convention). */
const SESSION_CARRIER_NAME = "carrier.jsonl";

/**
 * The stored `pi.agent` tools filter, read straight from the doc. The resolved
 * agent only reports the names that survived the filter, so a removal of a
 * tool that is not registered right now (MCP tools register at
 * `session_start`, after boot) is visible here and nowhere else. Detached from
 * the transaction's draft with a JSON round trip, as plain `AgentState.tools`.
 */
async function readStoredToolsFilter(
	root: Conversation,
	context: Context,
): Promise<string[] | { remove: string[] } | undefined> {
	return root.commit(async (tx) => {
		const state = await tx.doc(AgentDoc, root.id);
		const filter = state.tools;
		if (filter === undefined) return undefined;
		return JSON.parse(JSON.stringify(filter)) as string[] | { remove: string[] };
	}, context);
}

/**
 * The one built-in extension the durable facade wires, matching upstream's
 * `extensionFactories` pass (upstream main.ts). The other built-ins
 * (`codemode`, `tool-search`, `llama.cpp`) register tools the durable tool
 * bridge does not surface, so a model would see half-usable tools: they stay
 * unwired until they are bridged. A settings `-builtin:mcp` entry still
 * disables it wherever upstream discovery runs.
 */
const durableBuiltInExtensionFactories = builtInExtensions.filter((extension) => extension.name === "mcp");

export interface DurableTuiSessionOptions {
	/** Working directory for the agent and session lookup. */
	cwd: string;
	/** Attach the newest existing session for cwd instead of creating one. */
	continueSession?: boolean;
	/** Attach one specific session by its directory id (overrides continueSession). */
	sessionId?: string;
	/** Explicit provider/model override (mirrors stable --provider/--model). */
	model?: { provider?: string; model: string };
	/** Skip loading user/project extensions entirely (stable --no-extensions). */
	noExtensions?: boolean;
	/**
	 * Filtered boot submode only (default mode plus a non-empty disabled list, set
	 * by main()): the built-in MCP extension rides a CLI path, so its presence is
	 * decided here per session — this session's cwd and the *current* settings,
	 * like upstream discovery re-reading on every resource-loader rebuild (P2-4).
	 * User --no-extensions keeps upstream semantics and never sets this.
	 */
	builtinMcpCliPathGate?: boolean;
	/** Extra extension paths to load (stable -e), on top of the defaults. */
	extraExtensions?: string[];
	/** CLI --system-prompt: replaces the discovered SYSTEM.md for this session (upstream loader option). */
	systemPrompt?: string;
	/** CLI --append-system-prompt: appended paragraphs on top of the discovered APPEND_SYSTEM.md files. */
	appendSystemPrompt?: string[];
}

export interface DurableTuiSession {
	session: AgentSession;
	services: AgentSessionServices;
	/** From createAgentSessionFromServices; the runtime factory must return it. */
	extensionsResult: unknown;
	modelFallbackMessage: string | undefined;
	/** Durable directory id (`selectTuiSession*` location id) — resume with --session. */
	locationId: string;
	/** A factory that throws: in-process runtime session replacement is unsupported. */
	throwingRuntimeFactory: () => Promise<never>;
	close(): Promise<void>;
	/** Delete this facade's directory when this facade created it (WP4b). */
	discardCreated?(): Promise<void>;
	/** Delete a created directory while the lock is held, then close (WP4b). */
	discardAndClose?(): Promise<void>;
}

/** One queued input plus the submission handle that can withdraw it and its queue mirror linkage. */
export interface QueuedInput {
	text: string;
	submission: Submission | undefined;
	behavior?: "steer" | "followUp";
	mirrored?: boolean;
}

export async function createDurableTuiSession(
	options: DurableTuiSessionFacadeOptions,
): Promise<DurableTuiSessionFacade> {
	const context = BACKGROUND_CONTEXT;
	const location =
		options.sessionId === undefined
			? await selectTuiSession(options.cwd, options.continueSession === true)
			: await selectTuiSessionById(options.cwd, options.sessionId);
	let closed = false;
	let closePromise: Promise<void> | undefined;
	let target: AgentSession | undefined;
	let harnessClose: (() => Promise<void>) | undefined;
	let envsCleanup: (() => Promise<void>) | undefined;
	try {
		// Filtered boot submode (P2-4): decide the builtin:mcp CLI path HERE, per
		// session — this location's cwd and the settings as they are right now.
		// Upstream discovery re-reads settings on every resource-loader rebuild,
		// so a boot-time answer (the old main() gate) froze the boot cwd's
		// settings for every later switch to another project.
		const loadBuiltinMcpViaCliPath =
			options.builtinMcpCliPathGate === true && (await shouldLoadBuiltInMcpViaCliPath(location.cwd, getAgentDir()));
		// Pending-namespace sync (ticket 020 A-WP5b): the holder sits between the
		// inline factory (built here, constructed by the loader inside the
		// services below) and the tool bridge (created further down). The bridge
		// is not available yet, so the holder's change hook goes through an
		// indirection that is bound right after the bridge exists.
		let onPendingNamespacesChanged: (() => void) | undefined;
		const pendingNamespaceHolder: PendingNamespaceHolder = createPendingNamespaceHolder({
			onChange: () => onPendingNamespacesChanged?.(),
		});
		const pendingNamespaceFactory = createPendingNamespaceSync(pendingNamespaceHolder);
		// The TUI-facing half: real services (settings, models, extensions,
		// themes) and a real AgentSession whose in-process agent never runs.
		// The built-in MCP extension rides on extensionFactories like upstream
		// (main.ts), so a configured mcp.json works without an explicit -e: the
		// resource loader turns the factory into `builtin:mcp`, which package
		// resolution enables unless settings exclude it (-builtin:mcp) and
		// --no-extensions skips entirely (upstream resource-loader semantics).
		// Under the filtered boot submode (builtinMcpCliPathGate) it additionally
		// rides a CLI path — those bypass the settings gate, so the gate above
		// already applied this cwd's settings; reload re-decides (see below).
		// The fork's own pending-sync factory rides the same pass (non-builtin:
		// `<inline:...>`, loaded unconditionally, also under --no-extensions).
		const cliExtensionPaths = [
			...(loadBuiltinMcpViaCliPath ? [BUILTIN_MCP_PATH] : []),
			...(options.extraExtensions ?? []),
		];
		const services = await createAgentSessionServices({
			cwd: location.cwd,
			resourceLoaderOptions: {
				...(options.noExtensions ? { noExtensions: true } : {}),
				...(cliExtensionPaths.length === 0 ? {} : { additionalExtensionPaths: cliExtensionPaths }),
				extensionFactories: [...durableBuiltInExtensionFactories, pendingNamespaceFactory],
				// CLI --system-prompt / --append-system-prompt, the same loader options
				// upstream main.ts passes; the loader's getSystemPrompt() /
				// getAppendSystemPrompt() report them, so the A-WP2c sources see them.
				...(options.systemPrompt === undefined ? {} : { systemPrompt: options.systemPrompt }),
				...(options.appendSystemPrompt === undefined || options.appendSystemPrompt.length === 0
					? {}
					: { appendSystemPrompt: options.appendSystemPrompt }),
			},
		});

		// The engine half: the durable Harness with pi's coding tools and prompt.
		const envs = new ExecutionEnvs(location.cwd);
		envsCleanup = () => envs.cleanup(context);
		configureHarnessHttp(services.settingsManager);
		// One sources object for every prompt consumer (ticket 020 A-WP2c):
		// `pi-prompt` and the bridge-prompt extension must render from the same
		// inputs, so this exact object goes to both. Getters read per render:
		// SYSTEM.md / APPEND_SYSTEM.md live in the resource loader (upstream
		// `_rebuildSystemPrompt()` joins the APPEND paragraphs with "\n\n"),
		// and the model follows /model switches because it is read off the
		// stable session at render time (`target` is set further down).
		const systemPromptSources: SystemPromptSources = {
			getSystemPrompt: () => services.resourceLoader.getSystemPrompt(),
			getAppendSystemPrompt: () => {
				const paragraphs = services.resourceLoader.getAppendSystemPrompt();
				return paragraphs.length > 0 ? paragraphs.join("\n\n") : undefined;
			},
			getModel: () => {
				const model = target?.model;
				return model === undefined ? undefined : { id: model.id, name: model.name, provider: model.provider };
			},
		};
		const registry = createCodingRegistry(services.settingsManager, location.cwd, {
			contextEventsRunner: () => target?.extensionRunner,
			systemPromptSources,
		});
		registry.install(Subagent);
		// Ticket 020 A-WP3/A-WP4: the durable discovery tools. Installed after
		// `createCodingRegistry` — i.e. after `pi-context-events`, which
		// createCodingRegistry installs — per the ticket's lane-D line. Neither
		// extension declares event hooks (tools + a declarative section only), so
		// the relative hook order to `pi-context-events` carries no behavior; the
		// position only keeps the base installs first. Like upstream
		// (`defaultActive: false` in extensions/codemode and extensions/tool-search),
		// they are registered unconditionally but default OFF in the provision set
		// (the boot configure below); the built-in MCP extension's
		// `ensureDiscoveryActive` activates them when MCP tools need them.
		const discoveryTools = createDiscoveryTools();
		registry.install(discoveryTools.codemode);
		registry.install(discoveryTools.toolSearch);
		/**
		 * The durable discovery registrations by tool name, refreshed with the
		 * registry. Identity-matched to the extensions installed above, and to
		 * the two model tools only (the codemode extension's internal
		 * `pi.codemode.models.*` tools are script surfaces, not discovery
		 * tools), so a third-party extension taking the same names (upstream
		 * `replaceable` semantics) never gets the fork's metadata. The
		 * `reachesTools` values must match the upstream tool definitions
		 * verbatim (ticket 020 G4/U-9): writing them wrong makes the MCP
		 * extension over- or under-wait servers.
		 */
		const discoveryRegistrations = new Map<
			string,
			{ tool: ToolRegistration; reachesTools: () => "all" | readonly string[] }
		>();
		const refreshDiscoveryRegistrations = (): void => {
			discoveryRegistrations.clear();
			for (const pair of registry.snapshot().tools()) {
				if (pair.extension === discoveryTools.codemode && pair.tool.name === CODEMODE_TOOL_NAME) {
					discoveryRegistrations.set(CODEMODE_TOOL_NAME, {
						tool: pair.tool,
						reachesTools: CODEMODE_REACHES_TOOLS,
					});
				} else if (pair.extension === discoveryTools.toolSearch && pair.tool.name === TOOL_SEARCH_TOOL_NAME) {
					discoveryRegistrations.set(TOOL_SEARCH_TOOL_NAME, {
						tool: pair.tool,
						reachesTools: TOOL_SEARCH_REACHES_TOOLS,
					});
				}
			}
		};
		refreshDiscoveryRegistrations();
		const harness: Harness = await Harness.open(
			await openNodeSqliteStorage(location.database),
			{
				models: services.modelRuntime,
				registry,
				settings: createHarnessSettings(services.settingsManager),
				env: envs.env,
				onReport: (error) => console.error("[durable-tui] harness:", error),
			},
			context,
		);
		harnessClose = () => harness.close(context);
		const root: Conversation = await harness.root(context, {
			agent: {
				cwd: location.cwd,
			},
		});

		// Initial model: the conversation's own pi.agent doc wins on resume
		// (model choices survive restarts), else seedAgent (ticket 016 §4.1.5),
		// else CLI --provider/--model, else settings defaults.
		const initial =
			options.model === undefined
				? await findInitialAgentModel(services.settingsManager, services.modelRuntime)
				: await findInitialAgentModel(services.settingsManager, services.modelRuntime, options.model);
		const seedAgent = resolveSeedAgent(options.seedAgent, services);
		if (location.created) {
			// A fresh conversation needs its pi.agent model seeded; a resumed
			// one keeps what it had (configure would clobber the user's pick).
			const configureModel = seedAgent.model ?? initial.model;
			const configureThinkingLevel = seedAgent.thinkingLevel ?? initial.thinkingLevel;
			await root.configure(
				{
					...(configureModel === undefined ? {} : { model: configureModel }),
					...(configureThinkingLevel === undefined ? {} : { thinkingLevel: configureThinkingLevel }),
				},
				context,
			);
		}
		// Import plan order (ticket 016 §4.0): configure(seedAgent) -> write ->
		// verify -> snapshot -> rebuild, all before harness.resume().
		if (options.importPlan !== undefined) {
			await writeImportPlan(root, options.importPlan, context);
			await verifyImport(root, options.importPlan, context);
		}
		const resolvedAgent = await root.agent(context);
		const modelRef: ModelRef | undefined = resolvedAgent.model ?? initial.model;
		const model =
			modelRef === undefined ? undefined : services.modelRuntime.getModel(modelRef.provider, modelRef.modelId);
		const thinkingLevel = (resolvedAgent.thinkingLevel ?? initial.thinkingLevel) as ThinkingLevel | undefined;

		// Transcript rebuild: on resume the in-memory SessionManager starts from
		// the durable active entries so the TUI renders history and stats/usage
		// read the real transcript. The same creation-time snapshot is the event
		// adapter's baseline: anything committed after it is new, even when the
		// first watch frame lands after the caller's first prompt.
		const snapshotEntries = (await root.context(context)).entries;
		const durableIdToSessionId = new Map<string, string>();
		const sessionIdToDurableId = new Map<string, EntryId>();
		// Durable entry ids are numeric; keep both directions so the TUI fork
		// selector's in-memory session entry ids resolve back to durable ids.
		const registerEntryIdPair = (durableId: string, sessionId: string): void => {
			durableIdToSessionId.set(durableId, sessionId);
			sessionIdToDurableId.set(sessionId, Number(durableId) as EntryId);
		};
		// A new directory with an import plan rebuilds too: the rebuild is what
		// puts the imported entries into the in-memory transcript.
		const rebuilt =
			location.created && options.importPlan === undefined
				? undefined
				: rebuildTranscript(String(root.id), location.cwd, snapshotEntries);
		let baselineThroughEntryId: string | undefined;
		for (const entry of snapshotEntries) {
			const id = String(entry.id);
			const numeric = Number(id);
			if (!Number.isFinite(numeric)) continue;
			if (baselineThroughEntryId === undefined || numeric > Number(baselineThroughEntryId)) {
				baselineThroughEntryId = id;
			}
		}
		// One identity everywhere: the durable session directory id is the
		// stable session id (matches the session.json sidecar and the
		// PI_DURABLE_SESSION_ID env extensions read), and the carrier path names
		// the session file without ever writing JSONL (the manager stays
		// in-memory; SQLite owns the transcript).
		const sessionManager: SessionManager =
			rebuilt === undefined
				? SessionManager.inMemory(location.cwd, { id: location.id })
				: SessionManager.inMemory(location.cwd, {}, withRebuiltSessionId(rebuilt.fileEntries, location.id));
		attachSessionFileIdentity(sessionManager, join(location.directory, SESSION_CARRIER_NAME));
		if (rebuilt !== undefined) {
			for (const [durableId, sessionId] of rebuilt.idMap) registerEntryIdPair(durableId, sessionId);
		}

		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			model,
			thinkingLevel,
			...(options.sessionStartEvent === undefined ? {} : { sessionStartEvent: options.sessionStartEvent }),
		});
		target = created.session;
		const session = target;
		// Bridged tools' promptSnippet / promptGuidelines reach the system prompt
		// (ticket 020 A-WP2b). The STABLE session goes in, not the proxy: the
		// proxy's getToolDefinition override returns durable ToolRegistrations
		// without those fields, so a proxy here would silently strip every
		// bridged snippet. settings / fallbackCwd / sources are the exact objects
		// createCodingRegistry gave createPiPrompt, so the wrapped `tools` and
		// `rules` sections render from the same inputs as the unwrapped ones.
		registry.install(
			createBridgePromptExtension({
				session,
				settings: services.settingsManager,
				fallbackCwd: location.cwd,
				sources: systemPromptSources,
			}),
		);
		// The `before_agent_start` `systemPrompt` override reaches model requests (ticket 020
		// B-WP2b): the facade sets the override text at the run's start and clears it at the
		// run's settle, and this extension projects every request onto that text at the
		// `pi.generation` `beforeRequest` hook (same mechanism as upstream, in memory only).
		// The install must stay AFTER createCodingRegistry: `beforeRequest` handlers run in
		// install order, so the projection has to come after `pi-context-events` — upstream
		// also projects after the `context` processors (ticket 020 §4.2 rule 4).
		const systemPromptOverride = createSystemPromptOverrideHolder();
		registry.install(
			createSystemPromptOverrideExtension(
				() => systemPromptOverride.get(),
				(error) => session.extensionRunner.emitError(error),
			),
		);
		const internals: HeadlessSessionContract = bindHeadlessInternals(target);
		setCurrentTuiSessionId(location.id);
		await writeInitialMeta(location, location.created ? options.sidecar : undefined);
		// The title latch must be durable, not per-facade-instance: switching
		// back to an old session and prompting must not overwrite its title.
		let titleRecorded = (await readMeta(location.directory))?.title !== undefined;
		const recordTitle = (text: string): void => {
			if (titleRecorded) return;
			titleRecorded = true;
			void updateMeta(location.directory, { title: text.slice(0, 120) });
		};

		// Facade state shared by the overrides and the event ingest path.
		const runState: DurableFacadeRunState = {
			running: false,
			compacting: false,
			abortRequested: false,
			runStarts: 0,
		};
		// Override token bookkeeping (ticket 020 §4.2 rules 1-3). The token is a fresh object
		// per installed override: the holder's `clear` only takes effect for the matching
		// token, so an old run's late settle can never drop a newer run's override. Only the
		// idle-preparation gate installs overrides, so at most one is live and this single
		// token mirrors the holder's single entry.
		let systemPromptOverrideToken: SystemPromptOverrideToken | undefined;
		/**
		 * Rule 1: after `runBeforeAgentStart` returns and before any of its messages are written,
		 * key the run's override. Returns the token that keys this installation so the
		 * preparation can later clear exactly it (rule 3's queued-turn and pre-start-failure
		 * paths); `undefined` when no override was installed.
		 */
		const applySystemPromptOverride = (
			outcome: BeforeAgentStartOutcome | undefined,
		): SystemPromptOverrideToken | undefined => {
			if (outcome?.systemPrompt === undefined) return undefined;
			const token: SystemPromptOverrideToken = {};
			systemPromptOverrideToken = token;
			systemPromptOverride.set(token, outcome.systemPrompt);
			return token;
		};
		/**
		 * Clear the override keyed to `token`; `undefined` clears nothing. Preparation-scoped
		 * cleanup (the input turned into a queued follow-up, pre-start failure) passes the token
		 * its own apply returned — never a default — so a queued input can never drop the LIVE
		 * run's override (ticket 020 §4.2 rule 3: only the preparation's own override is
		 * discarded; the live run keeps its until its own settle, rule 2).
		 */
		const discardSystemPromptOverride = (token: SystemPromptOverrideToken | undefined): void => {
			if (token === undefined) return;
			if (systemPromptOverrideToken === token) systemPromptOverrideToken = undefined;
			systemPromptOverride.clear(token);
		};
		/** Run-end cleanup (the latest run's settle, abort): clear whichever override is live now. */
		const discardLiveSystemPromptOverride = (): void => {
			discardSystemPromptOverride(systemPromptOverrideToken);
		};
		const pendingQueuedInputs: QueuedInput[] = [];
		/** Visible custom messages already written to the session; their durable echo must not replay. */
		const pendingVisibleEchoes: PendingVisibleEcho[] = [];
		const prunePendingVisibleEchoes = (now: number): void => {
			for (let index = pendingVisibleEchoes.length - 1; index >= 0; index--) {
				const pending = pendingVisibleEchoes[index];
				if (pending !== undefined && pending.expiresAt <= now) pendingVisibleEchoes.splice(index, 1);
			}
		};
		/** Register a durable echo token before its write is admitted; bounding the table prevents leaks. */
		const registerVisibleEcho = (token: string): void => {
			const now = Date.now();
			prunePendingVisibleEchoes(now);
			while (pendingVisibleEchoes.length >= MAX_PENDING_VISIBLE_ECHOES) pendingVisibleEchoes.shift();
			pendingVisibleEchoes.push({ token, expiresAt: now + VISIBLE_ECHO_TTL_MS });
		};
		const cancelVisibleEcho = (token: string): void => {
			const index = pendingVisibleEchoes.findIndex((pending) => pending.token === token);
			if (index !== -1) pendingVisibleEchoes.splice(index, 1);
		};
		const beginVisibleEcho = (): string => {
			const token = randomUUID();
			registerVisibleEcho(token);
			return token;
		};
		const takePendingVisibleEcho = (token: string): boolean => {
			prunePendingVisibleEchoes(Date.now());
			const index = pendingVisibleEchoes.findIndex((pending) => pending.token === token);
			if (index === -1) return false;
			pendingVisibleEchoes.splice(index, 1);
			return true;
		};
		const recordVisibleCustomMessage = (message: VisibleCustomMessage): void => {
			sessionManager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
			const eventMessage: CustomMessage = {
				role: "custom",
				customType: message.customType,
				content: message.content,
				display: message.display,
				...(message.details === undefined ? {} : { details: message.details }),
				timestamp: message.timestamp,
			};
			internals.emitSessionEvent({ type: "message_start", message: eventMessage });
			internals.emitSessionEvent({ type: "message_end", message: eventMessage });
		};
		let seam!: DurableFacadeSeam;
		const expandInputText = (text: string, expand: boolean): string => {
			if (!expand) return text;
			const skills =
				typeof services.resourceLoader.getSkills === "function" ? services.resourceLoader.getSkills().skills : [];
			let expanded = expandSkillCommand(skills, text, (extensionPath, error) => {
				session.extensionRunner.emitError({ extensionPath, event: "skill_expansion", error });
			});
			expanded = expandPromptTemplate(session.promptTemplates ?? [], expanded);
			return expanded;
		};
		const runBeforeStart = async (
			trigger: PromptTrigger,
			prompt: string,
			images: ImageContent[] | undefined,
		): Promise<{ messages: BeforeAgentStartMessage[]; systemPrompt?: string } | undefined> => {
			const runner = session.extensionRunner as Partial<ExtensionRunner>;
			if (typeof runner.emitBeforeAgentStart !== "function") return undefined;
			const systemPromptOptions =
				typeof runner.createCommandContext === "function"
					? session.extensionRunner.createCommandContext().getSystemPromptOptions()
					: { cwd: location.cwd };
			const outcome = await runBeforeAgentStart(session.extensionRunner, {
				trigger,
				prompt,
				...(images === undefined ? {} : { images }),
				systemPromptOptions,
			});
			return {
				messages: outcome.messages,
				...(outcome.systemPrompt === undefined ? {} : { systemPrompt: outcome.systemPrompt }),
			};
		};
		// Write before_agent_start messages ahead of the user input; a busy
		// conversation queues the write, and inbox boundaries place writes
		// before user items.
		const writeBeforeStartMessages = async (messages: readonly BeforeAgentStartMessage[]): Promise<number> => {
			let written = 0;
			for (const message of messages) {
				const display = message.display === true;
				const timestamp = Date.now();
				const echoToken = display ? beginVisibleEcho() : undefined;
				const data: JsonObject = {
					customType: message.customType,
					display,
					...(message.details === undefined ? {} : { details: toJsonValue(message.details) }),
					...(echoToken === undefined ? {} : { [ECHO_TOKEN_FIELD]: echoToken }),
				};
				try {
					await root.submit(
						{
							type: "write",
							entry: {
								kind: "tui.custom-message",
								data,
								model: [{ role: "user", content: message.content ?? [], timestamp }],
							},
						},
						context,
					);
				} catch (error) {
					if (echoToken !== undefined) cancelVisibleEcho(echoToken);
					if (written > 0) {
						session.extensionRunner.emitError({
							extensionPath: "<durable-tui>",
							event: "before_agent_start",
							error: `before_agent_start failed after writing ${written} message(s); the injected context remains orphaned: ${errorMessageOf(error)}`,
						});
					}
					throw error;
				}
				written++;
				if (display) {
					recordVisibleCustomMessage({
						customType: message.customType,
						content: message.content ?? [],
						display: true,
						...(message.details === undefined ? {} : { details: message.details }),
						timestamp,
					});
				}
			}
			return written;
		};
		const runInputHandlers = async (
			text: string,
			images: ImageContent[] | undefined,
			source: InputSource,
			streamingBehavior?: "steer" | "followUp",
		): Promise<{ text: string; images: ImageContent[] | undefined } | undefined> => {
			const runner = session.extensionRunner as Partial<ExtensionRunner>;
			if (typeof runner.hasHandlers !== "function" || typeof runner.emitInput !== "function") {
				return internals.runInputHandlers(text, source, streamingBehavior);
			}
			if (!runner.hasHandlers("input")) return { text, images };
			const result = await runner.emitInput(text, images, source, streamingBehavior);
			if (result.action === "handled") return undefined;
			if (result.action === "transform") return { text: result.text, images: result.images ?? images };
			return { text, images };
		};
		/** Mirror AgentSession's model/auth preflight so prompt() throws before a doomed durable run starts. */
		const assertModelAndAuth = async (): Promise<void> => {
			const model = session.model;
			if (model === undefined) throw new Error(formatNoModelSelectedMessage());
			const runtime = services.modelRuntime as {
				hasConfiguredAuth?: (providerId: string) => boolean;
				checkAuth?: (providerId: string) => Promise<unknown>;
				isUsingOAuth?: (providerId: string) => boolean;
			};
			const hasConfiguredAuth =
				runtime.hasConfiguredAuth?.(model.provider) === true ||
				(runtime.checkAuth !== undefined && (await runtime.checkAuth(model.provider)) !== undefined);
			if (hasConfiguredAuth) return;
			if (runtime.isUsingOAuth?.(model.provider) === true) {
				throw new Error(
					`Authentication failed for "${model.provider}". ` +
						`Credentials may have expired or network is unavailable. ` +
						`Run '/login ${model.provider}' to re-authenticate.`,
				);
			}
			throw new Error(formatNoApiKeyFoundMessage(model.provider));
		};
		// One idle prompt at a time prepares before_agent_start; a concurrent
		// prompt waits for that preparation (bounded), then queues behind the
		// started run. Nested calls from the same preparation chain (extension
		// handlers) skip the gate and queue directly instead of deadlocking.
		let idlePreparation: Promise<void> | undefined;
		/** Count of claimed preparations that submitted their input (settled or not). */
		let preparationSubmissions = 0;
		type IdlePreparationClaim = {
			claimed: boolean;
			waited: boolean;
			nested: boolean;
			queued: boolean;
			release: () => void;
		};
		const waitForIdlePreparation = async (pending: Promise<void>): Promise<boolean> => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				return await Promise.race([
					pending.then(() => false),
					new Promise<boolean>((resolve) => {
						timer = setTimeout(() => resolve(true), IDLE_PREPARATION_TIMEOUT_MS);
					}),
				]);
			} finally {
				if (timer !== undefined) clearTimeout(timer);
			}
		};
		const acquireIdlePreparation = async (): Promise<IdlePreparationClaim> => {
			let waited = false;
			const submissionsBefore = preparationSubmissions;
			while (idlePreparation !== undefined) {
				if (idlePreparationContext.getStore() === true) {
					return { claimed: false, waited, nested: true, queued: false, release: () => undefined };
				}
				waited = true;
				const timedOut = await waitForIdlePreparation(idlePreparation);
				if (timedOut) {
					session.extensionRunner.emitError({
						extensionPath: "<durable-tui>",
						event: "before_agent_start",
						error: `timed out waiting for idle preparation after ${IDLE_PREPARATION_TIMEOUT_MS}ms`,
					});
					return { claimed: false, waited, nested: true, queued: false, release: () => undefined };
				}
			}
			const queuedBehindSubmit = waited && preparationSubmissions > submissionsBefore;
			if (runState.running || queuedBehindSubmit) {
				return {
					claimed: false,
					waited,
					nested: false,
					queued: queuedBehindSubmit,
					release: () => undefined,
				};
			}
			let resolve!: () => void;
			const own = new Promise<void>((done) => {
				resolve = done;
			});
			idlePreparation = own;
			let released = false;
			const release = (): void => {
				if (released) return;
				released = true;
				if (idlePreparation === own) idlePreparation = undefined;
				resolve();
			};
			return { claimed: true, waited, nested: false, queued: false, release };
		};
		const submitInputChecked = async (promise: Promise<void>, writtenInjection: number): Promise<void> => {
			try {
				await promise;
			} catch (error) {
				if (writtenInjection > 0) {
					session.extensionRunner.emitError({
						extensionPath: "<durable-tui>",
						event: "before_agent_start",
						error: `input submission failed after before_agent_start wrote ${writtenInjection} message(s); the injected context remains orphaned: ${errorMessageOf(error)}`,
					});
				}
				throw error;
			}
		};
		/**
		 * Submit input and resolve at admission, like the stable steer()/
		 * followUp(): the started run settles in the background, and a late
		 * settlement failure surfaces through the extension runner (the same
		 * contract as busy-queued inputs). Admission errors reject to the caller.
		 */
		const submitInputUntilAdmitted = async (input: {
			text: string;
			images?: readonly ImageContent[];
			whenBusy: "steer" | "followUp";
		}): Promise<void> => {
			let admitted = false;
			let rejectAdmission!: (error: unknown) => void;
			const admissionRejection = new Promise<never>((_resolve, reject) => {
				rejectAdmission = reject;
			});
			let resolveAdmission!: () => void;
			const admittedPromise = new Promise<void>((resolve) => {
				resolveAdmission = () => {
					admitted = true;
					resolve();
				};
			});
			const submitPromise = seam.submitInput(input, resolveAdmission);
			void submitPromise.catch((error) => {
				if (admitted) {
					session.extensionRunner.emitError({
						extensionPath: "<durable-tui>",
						event: "input",
						error: errorMessageOf(error),
					});
				} else {
					rejectAdmission(error);
				}
			});
			await Promise.race([admittedPromise, admissionRejection]);
		};
		const promptOverride = async (text: string, promptOptions?: PromptOptions): Promise<void> => {
			const expandPromptTemplates = promptOptions?.expandPromptTemplates ?? true;
			const preflightResult = promptOptions?.preflightResult;
			// Extension commands ("/name args") execute immediately, exactly
			// like the base prompt path (e.g. /mcp from the MCP manager).
			if (text.startsWith("/") && expandPromptTemplates) {
				const handled = await internals.tryExecuteExtensionCommand(text);
				if (handled) {
					preflightResult?.("handled");
					return;
				}
			}
			if (runState.compacting) {
				throw new Error(
					"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
				);
			}
			// Host-synthesized input events (ticket 009 resolution 5): run
			// extension input handlers exactly like the base prompt path.
			const handled = await runInputHandlers(
				text,
				promptOptions?.images,
				promptOptions?.source ?? "interactive",
				runState.running ? promptOptions?.streamingBehavior : undefined,
			);
			if (handled === undefined) {
				preflightResult?.("handled");
				return;
			}
			const expandedText = expandInputText(handled.text, expandPromptTemplates);
			const images = handled.images ?? promptOptions?.images;
			const queueNested = async (): Promise<void> => {
				await seam.queueNestedInput({
					text: expandedText,
					...(images === undefined ? {} : { images }),
					whenBusy: promptOptions?.streamingBehavior ?? "steer",
				});
			};
			if (idlePreparationContext.getStore() === true) {
				await queueNested();
				preflightResult?.("queued");
				return;
			}
			const prep = await acquireIdlePreparation();
			if (prep.nested) {
				await queueNested();
				preflightResult?.("queued");
				return;
			}
			let writtenInjection = 0;
			let submitPromise: Promise<void> = Promise.resolve();
			let queuedDisposition = false;
			// This preparation's own override token (rule 1). The queued-turn and
			// pre-start-failure cleanups below clear exactly this token and never a
			// default: a preparation that installed nothing (claimed === false) must not
			// drop the live run's override (ticket 020 §4.2 rule 3).
			let ownOverrideToken: SystemPromptOverrideToken | undefined;
			const prepareAndSubmit = async (): Promise<void> => {
				try {
					if (prep.claimed) {
						// A prompt sent while a run streams is queued without requiring a model and auth.
						await assertModelAndAuth();
						const outcome = await runBeforeStart("prompt", expandedText, images);
						// Ticket 020 §4.2 rule 1: install before the messages are written; rule 3
						// discards it again below when this input turns out to be queued.
						ownOverrideToken = applySystemPromptOverride(outcome);
						if (outcome !== undefined && outcome.messages.length > 0) {
							writtenInjection = await writeBeforeStartMessages(outcome.messages);
						}
					}
				} catch (error) {
					prep.release();
					throw error;
				}
				// A concurrent submission may start a run while before_agent_start is
				// awaited: queue this input instead of throwing, without emitting
				// before_agent_start again.
				const raced = prep.claimed && runState.running;
				const queuedByRace = raced || prep.queued || (prep.waited && runState.running);
				queuedDisposition = queuedByRace || runState.running || prep.queued;
				// Rule 3: the input rides a live run instead of starting its own, so it must
				// not leave this preparation's own override behind. The live run's override
				// (keyed to a different token) stays until that run's own settle (rule 2).
				if (queuedDisposition) discardSystemPromptOverride(ownOverrideToken);
				try {
					submitPromise = seam.submitInput(
						{
							text: expandedText,
							...(images === undefined ? {} : { images }),
							whenBusy: queuedByRace
								? (promptOptions?.streamingBehavior ?? "steer")
								: promptOptions?.streamingBehavior,
						},
						// Upstream fires the preflight hook while starting the run
						// (agent-session _startRun's onStarted), not at run end; the
						// seam fires at admission. A rejected admission never fires it.
						() => preflightResult?.(queuedDisposition ? "queued" : "started"),
					);
					if (prep.claimed) preparationSubmissions++;
				} finally {
					prep.release();
				}
			};
			try {
				await (prep.claimed ? idlePreparationContext.run(true, prepareAndSubmit) : prepareAndSubmit());
				await submitInputChecked(submitPromise, writtenInjection);
			} catch (error) {
				// Pre-start failure (write failure, rejected admission, run that never
				// started): drop this preparation's own override only; a later run's
				// override is keyed to a different token and stays untouched.
				discardSystemPromptOverride(ownOverrideToken);
				throw error;
			}
		};
		// The run's terminal conversation view is applied by the watch chain,
		// which can trail the submission settlement. Wait for it with a bound.
		const waitForRunSettled = async (runStartsBefore: number, settledRun: boolean): Promise<void> => {
			if (!settledRun && runState.runStarts === runStartsBefore) return;
			const deadline = Date.now() + RUN_SETTLE_TIMEOUT_MS;
			while (runState.running && Date.now() < deadline) {
				await new Promise<void>((resolve) => setTimeout(resolve, 10));
			}
		};
		seam = createRuntimeSeam({
			root,
			context,
			extensionRunner: session.extensionRunner,
			prompt: promptOverride,
			runState,
			// Read the session's mirror arrays on every access: clearQueue()
			// replaces them instead of mutating them in place.
			get steeringMessages(): string[] {
				return internals.steeringMessages;
			},
			get followUpMessages(): string[] {
				return internals.followUpMessages;
			},
			emitQueueUpdate: () => internals.emitQueueUpdate(),
			recordTitle,
			pendingQueuedInputs,
			recordVisibleCustomMessage,
			beginVisibleEcho,
			cancelVisibleEcho,
			reportError: (message, error) => console.error(`[durable-tui] ${message}:`, error),
			waitForRunSettled,
		});
		if (!internals.bindRuntimeSeam(seam)) {
			console.error("[durable-tui] could not bind the runtime seam (upstream runner shape changed?)");
		}

		// v0.2 tool bridge: mirror every ACTIVE bridged stable tool (the
		// built-in MCP extension's tools are the target case) into the durable
		// registry, and forward durable tool calls as stable tool_call events.
		const toolBridge = createStableToolBridge({
			session,
			registry,
			cwd: location.cwd,
			// The discovery extensions are installed unconditionally above, so the
			// bridge maps codemode/deferred exposures precisely (A-WP5a) instead
			// of degrading them to direct mirrors.
			discoveryToolsAvailable: true,
			// Still-pending MCP namespaces (A-WP5b): the bridge reads the holder's
			// snapshot on every sync, and a snapshot change re-syncs it — that is
			// what clears `pending` when a server's tools arrive or its connection
			// fails mid-run.
			pendingNamespaces: () => pendingNamespaceHolder.current(),
			hooks: {
				emitToolCall: seam.emitToolCall.bind(seam),
				emitToolResult: seam.emitToolResult.bind(seam),
			},
		});
		onPendingNamespacesChanged = () => toolBridge.sync();
		internals.onToolRegistryRefresh(() => toolBridge.sync());
		/** Re-sync the mirror; the active-set key gates redundant reinstalls. */
		let lastSyncedActiveKey = "";
		const reconcileToolBridge = (): void => {
			const key = session.getActiveToolNames().join("\n");
			if (key === lastSyncedActiveKey) return;
			lastSyncedActiveKey = key;
			toolBridge.sync();
		};

		// Manual compaction: the compact() override materializes the result
		// itself; the ingest path must not double-append.
		let manualCompaction = false;
		let manualCompactionEntry: EntryRecord | undefined;
		// Tool-loadout cache for the sync tool surface (ticket 009 gap 6).
		const toolRegistrations = new Map<string, ToolRegistration>();
		let activeToolNames: string[] = [];
		const refreshToolCache = (tools: readonly ToolRegistration[]) => {
			toolRegistrations.clear();
			for (const tool of tools) toolRegistrations.set(tool.name, tool);
			activeToolNames = [...toolRegistrations.keys()];
		};
		// Script-callable surface cache (ticket 020 A-WP1b): mirrors durable's
		// `agent.callable`, i.e. what `executeTool()` resolves among. Model-only
		// tools (`callers: ["model"]`) stay off it. `undefined` until the first
		// durable agent state resolves; getCallableToolNames reports an empty
		// surface then, never the model-visible active list.
		let callableToolNames: string[] | undefined;
		const refreshCallableCache = (callable: readonly ToolRegistration[] | undefined) => {
			// Durable's Agent type always carries `callable`; the guard keeps a
			// non-conforming harness from wiping the cache wholesale.
			if (!Array.isArray(callable)) return;
			callableToolNames = callable.map((tool) => tool.name);
		};
		refreshToolCache(resolvedAgent.tools);
		refreshCallableCache(resolvedAgent.callable);
		const refreshToolCacheFromRegistry = async () => {
			try {
				const agent = await root.agent(context);
				refreshToolCache(agent.tools);
				refreshCallableCache(agent.callable);
			} catch (error) {
				console.error("[durable-tui] tool cache refresh failed:", error);
			}
		};
		registry.subscribe(() => {
			refreshDiscoveryRegistrations();
			void refreshToolCacheFromRegistry();
		});
		// Initial sync AFTER subscribing: the install publication must reach
		// the visibility cache, or mirrored tools stay invisible until the
		// next registry change (oldfox review #7).
		reconcileToolBridge();
		void refreshToolCacheFromRegistry();
		// Ticket 020 N-7/A4: the discovery tools default OFF in the provision
		// set, like upstream registers them (`defaultActive: false`). Durable
		// persists the agent doc instead, so the default is written here once
		// per boot. `AgentChange.tools` replaces the stored filter as a whole,
		// so the write is never reconstructed from the current registry
		// snapshot: MCP tools and session_start-only tools are not registered
		// yet at boot, and a reconstruction would wipe the stored removals for
		// their names on every restart (P1-2) — the merge below keeps the
		// stored removals verbatim, unregistered ones included. The discovery
		// defaults only apply to a fresh filter (`location.created` or none
		// stored yet); an existing `{ remove }` filter keeps its names and a
		// discovery tool is only appended when the filter does not remove it
		// and the resolved agent does not have it active, so a manually
		// activated codemode / tool_search survives the restart. An array-form
		// filter selects an exact loadout — rewriting it would change its
		// meaning, so it is left alone. A doc write of an equal value records
		// no change, and the MCP extension's `ensureDiscoveryActive` re-derives
		// codemode activation from the config at every session_start.
		try {
			const bootAgent = await root.agent(context);
			// A created conversation cannot have a stored filter yet (creation
			// passes only `cwd`), so the doc read is skipped for it.
			const stored = location.created ? undefined : await readStoredToolsFilter(root, context);
			// An explicit array-form loadout selects exactly its names: neither
			// the defaults nor a merge applies, and rewriting it as `{ remove }`
			// would change its meaning (tools registered later would join
			// automatically) — it is left untouched.
			if (stored === undefined || !Array.isArray(stored)) {
				const removals = new Map<string, ToolRegistration>();
				if (stored === undefined || location.created) {
					const enabledNames = new Set<string>([
						...bootAgent.tools.map((tool) => tool.name),
						...(Array.isArray(bootAgent.callable) ? bootAgent.callable.map((tool) => tool.name) : []),
					]);
					// `{ remove }` carries the tool registrations themselves (durable
					// extracts the names), so they come off the snapshot. Like
					// setActiveToolsByName, script-only tools (`callers: ["tools"]`) are
					// never removal candidates: they are outside every model-visible
					// active set, and dropping them would break the scripts that call
					// them.
					const snapshotTools = registry
						.snapshot()
						.tools()
						.map((pair) => pair.tool);
					for (const tool of snapshotTools) {
						if (enabledNames.has(tool.name)) continue;
						if (tool.callers !== undefined && !tool.callers.includes("model")) continue;
						// Deferred tools are never in the resolved agent's model face
						// (durable keeps them off until tool_search loads them), so the
						// reconstruction would write every boot — exclude them like
						// setActiveToolsByName does (P1-1: the cross-restart half).
						if (tool.deferred === true) continue;
						removals.set(tool.name, tool);
					}
					for (const name of [CODEMODE_TOOL_NAME, TOOL_SEARCH_TOOL_NAME]) {
						const tool = discoveryRegistrations.get(name)?.tool;
						if (tool !== undefined) removals.set(name, tool);
					}
				} else {
					// Existing `{ remove }` filter: merge by name, never rebuild from
					// the snapshot — names that are not registered right now would be
					// unrecoverable from the resolved agent and lost on every boot.
					const registrations = new Map(
						registry
							.snapshot()
							.tools()
							.map((pair) => [pair.tool.name, pair.tool]),
					);
					for (const name of stored.remove) {
						// Durable extracts the names only, so a still-unregistered
						// stored removal carries a name-only stand-in here.
						removals.set(name, registrations.get(name) ?? ({ name } as ToolRegistration));
					}
					const activeNames = new Set(bootAgent.tools.map((tool) => tool.name));
					for (const [name, discovery] of discoveryRegistrations) {
						if (stored.remove.includes(name) || activeNames.has(name)) continue;
						removals.set(name, discovery.tool);
					}
				}
				await root.configure({ tools: { remove: [...removals.values()] } }, context);
				await refreshToolCacheFromRegistry();
				// The active set changed; the mirror's key gate re-syncs it.
				reconcileToolBridge();
			}
		} catch (error) {
			console.error("[durable-tui] discovery tool default-off configure failed:", error);
		}

		const adapter = new DurableEventAdapter(
			snapshotEntries.map((entry) => String(entry.id)),
			baselineThroughEntryId,
		);
		let chain: Promise<void> = Promise.resolve();
		const watch = await root.watch(context);
		// Headless events bypass the in-process agent that normally updates agent.state before emitting.
		const refreshSessionContext = (): void => {
			if (typeof session.refreshContext === "function") session.refreshContext();
		};

		/** Materialize a durable compaction entry into the session transcript. */
		const materializeCompaction = (
			entry: EntryRecord,
			tokensBefore: number,
		): { result: CompactionResult; sessionEntryId: string } => {
			const message = entry.model?.[0];
			const wrapped = message !== undefined && message.role === "user" ? contentText(message) : "";
			const summaryStart = wrapped.indexOf("<summary>");
			const summaryEnd = wrapped.lastIndexOf("</summary>");
			const summary =
				summaryStart !== -1 && summaryEnd > summaryStart
					? wrapped.slice(summaryStart + "<summary>".length, summaryEnd).trim()
					: wrapped.trim();
			const firstKept = entry.head === undefined ? null : (durableIdToSessionId.get(String(entry.head)) ?? null);
			const sessionEntryId = sessionManager.appendCompaction(summary, firstKept, tokensBefore);
			registerEntryIdPair(String(entry.id), sessionEntryId);
			return {
				result: { summary, firstKeptEntryId: firstKept ?? "", tokensBefore },
				sessionEntryId,
			};
		};

		// Session-layer progress the AgentEvent translation does not carry:
		// retry backoff, compaction rounds, and agent-doc changes, read from the
		// view's documents (durable 1.5 removed the event stream that carried
		// auto_retry_* / compaction_start / agent_changed).
		let prevRetry: { attempt: number } | undefined;
		let prevAgentDoc: JsonObject | undefined;
		const seenCompactions = new Set<string>();
		const syncSessionProgress = (view: ConversationView, live: LiveState | undefined): void => {
			const retrySettings = services.settingsManager.getRetrySettings();
			const retry = live?.generation?.retry;
			if (retry !== undefined && prevRetry === undefined) {
				const attempt = live?.generation?.attempt ?? 1;
				prevRetry = { attempt };
				internals.emitSessionEvent({
					type: "auto_retry_start",
					attempt,
					maxAttempts: retrySettings.maxRetries,
					delayMs: Math.max(0, retry.at - Date.now()),
					errorMessage: retry.error,
				});
			} else if (retry === undefined && prevRetry !== undefined) {
				internals.emitSessionEvent({
					type: "auto_retry_end",
					success: true,
					attempt: prevRetry.attempt,
				});
				prevRetry = undefined;
			}
			for (const status of live?.compactions ?? []) {
				const taskId = String(status.taskId);
				if (seenCompactions.has(taskId)) continue;
				seenCompactions.add(taskId);
				if (!manualCompaction) {
					internals.emitSessionEvent({ type: "compaction_start", reason: status.trigger });
				}
			}
			const agentDoc = view.docs["pi.agent"];
			if (agentDoc !== prevAgentDoc) {
				prevAgentDoc = agentDoc;
				// Keep the tool cache honest when the selection changes.
				void refreshToolCacheFromRegistry();
			}
		};

		const pendingQueuedTexts = (): string[] => [...internals.steeringMessages, ...internals.followUpMessages];
		/** Remove one mirrored text entry from the session's live queue display. */
		const removeMirrorEntry = (behavior: "steer" | "followUp", text: string): void => {
			const mirror = behavior === "followUp" ? internals.followUpMessages : internals.steeringMessages;
			const index = mirror.indexOf(text);
			if (index === -1) return;
			mirror.splice(index, 1);
			internals.emitQueueUpdate();
		};

		const reportBoundaryError = (message: string): void => {
			session.extensionRunner.emitError({
				extensionPath: "<boundary>",
				event: "agent_before_settle",
				error: message,
			});
		};

		/** Append boundary drafts; visible custom messages are materialized once in memory. */
		const appendBoundaryEntries = async (drafts: readonly SessionBoundaryDraft[]): Promise<void> => {
			for (const draft of drafts) {
				if (draft.type === "custom") {
					const entryId = sessionManager.appendCustomEntry(draft.customType, draft.data);
					const entry = sessionManager.getEntry(entryId);
					if (entry !== undefined) internals.emitSessionEvent({ type: "entry_appended", entry });
					await seam.persistCustomEntry({ customType: draft.customType, data: draft.data });
				} else if (draft.type === "custom_message") {
					const timestamp = Date.now();
					let echoToken: string | undefined;
					if (draft.display) {
						echoToken = beginVisibleEcho();
					} else {
						const entryId = sessionManager.appendCustomMessageEntry(
							draft.customType,
							draft.content,
							draft.display,
							draft.details,
						);
						const entry = sessionManager.getEntry(entryId);
						if (entry !== undefined) internals.emitSessionEvent({ type: "entry_appended", entry });
					}
					try {
						await root.submit(
							{
								type: "write",
								entry: {
									kind: "tui.custom-message",
									data: {
										customType: draft.customType,
										display: draft.display,
										...(draft.details === undefined ? {} : { details: toJsonValue(draft.details) }),
										...(echoToken === undefined ? {} : { [ECHO_TOKEN_FIELD]: echoToken }),
									},
									model: [{ role: "user", content: draft.content, timestamp }],
								},
							},
							context,
						);
					} catch (error) {
						if (echoToken !== undefined) cancelVisibleEcho(echoToken);
						throw error;
					}
					if (draft.display) {
						// Prewrite the visible message only after the durable write
						// succeeds; the TUI renders it from the message_start pair.
						recordVisibleCustomMessage({
							customType: draft.customType,
							content: draft.content,
							display: true,
							...(draft.details === undefined ? {} : { details: draft.details }),
							timestamp,
						});
					}
				} else {
					throw new Error(`durable-tui: unsupported agent_before_settle draft type "${draft.type}"`);
				}
			}
		};

		const buildBoundaryContext = (drafts: readonly SessionBoundaryDraft[]): BoundaryContextPreview => {
			const now = Date.now();
			const contextEntries: BoundaryContextPreview["contextEntries"] = [];
			let baseMessages: AgentMessage[] = [];
			if (typeof sessionManager.buildSessionProjection === "function") {
				const projection = sessionManager.buildSessionProjection();
				contextEntries.push(...projection.entries);
				baseMessages = projection.messages;
			} else if (typeof sessionManager.getBranch === "function") {
				baseMessages = branchToContextMessages(sessionManager.getBranch());
			}
			const draftMessages: AgentMessage[] = [];
			drafts.forEach((draft, index) => {
				const timestamp = new Date(now).toISOString();
				if (draft.type === "custom_message") {
					const sourceEntry: SessionEntry = {
						type: "custom_message",
						id: `boundary-draft-${index}`,
						parentId: null,
						timestamp,
						customType: draft.customType,
						content: draft.content,
						display: draft.display,
						...(draft.details === undefined ? {} : { details: draft.details }),
					};
					const message: CustomMessage = {
						role: "custom",
						customType: draft.customType,
						content: draft.content,
						display: draft.display,
						...(draft.details === undefined ? {} : { details: draft.details }),
						timestamp: now,
					};
					contextEntries.push({ sourceEntry, messages: [message] });
					draftMessages.push(message);
				} else if (draft.type === "custom") {
					const sourceEntry: SessionEntry = {
						type: "custom",
						id: `boundary-draft-${index}`,
						parentId: null,
						timestamp,
						customType: draft.customType,
						...(draft.data === undefined ? {} : { data: draft.data }),
					};
					contextEntries.push({ sourceEntry, messages: [] });
				}
			});
			const contextMessages: AgentMessage[] = [...baseMessages, ...draftMessages];
			const pendingTexts = pendingQueuedTexts();
			const pendingMessages: AgentMessage[] = pendingTexts.map((text) => ({
				role: "user",
				content: [{ type: "text", text }],
				timestamp: now,
			}));
			const llmMessages: Message[] = convertToLlm(contextMessages);
			const finalRole = llmMessages[llmMessages.length - 1]?.role;
			const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
			return {
				contextEntries,
				contextMessages,
				llmMessages,
				pendingMessages,
				canContinue: (hasNonSystemContext && finalRole !== "assistant") || pendingTexts.length > 0,
			};
		};

		const runBeforeSettleBoundary = async (
			outcome: AgentActivityOutcome,
			continuationLimitReached: boolean,
		): Promise<boolean> => {
			const runner = session.extensionRunner as Partial<ExtensionRunner>;
			if (typeof runner.hasHandlers !== "function" || !runner.hasHandlers("agent_before_settle")) {
				return false;
			}
			if (typeof runner.emitBoundary !== "function") {
				return false;
			}
			const result = await runner.emitBoundary({ type: "agent_before_settle", outcome }, (entries) =>
				buildBoundaryContext(entries),
			);
			const entries = result.entries ?? [];
			const requestedContinue = result.continue === true;
			const pendingInputs = pendingQueuedTexts().length > 0;
			const shouldContinue = requestedContinue || pendingInputs;
			// Reject at the limit before drafts are persisted or shown: nobody
			// would answer them once the continuation chain stops.
			if (shouldContinue && continuationLimitReached) {
				reportBoundaryError(`agent_before_settle continuation limit reached (${MAX_CONSECUTIVE_CONTINUATIONS})`);
				return false;
			}
			await appendBoundaryEntries(entries);
			if (shouldContinue && !buildBoundaryContext([]).canContinue) {
				if (requestedContinue) {
					reportBoundaryError("agent_before_settle requested continuation without runnable model context");
				}
				return false;
			}
			return shouldContinue;
		};

		const queueContinuationFollowUp = async (): Promise<Submission> => {
			return root.submit(
				{
					type: "input",
					content: CONTINUATION_FOLLOW_UP_TEXT,
					whenBusy: "followUp",
					entry: {
						kind: "tui.custom-message",
						data: { customType: "durable-tui:continue", display: false },
					},
				},
				context,
			);
		};

		const continueRunAfterBoundary = async (): Promise<Submission | undefined> => {
			try {
				return await root.submit({ type: "continue" }, context);
			} catch (error) {
				if (!isConversationBusyError(error)) {
					reportBoundaryError(`agent_before_settle continuation failed: ${errorMessageOf(error)}`);
					return undefined;
				}
			}
			// A run still holds the conversation: queue a follow-up to continue after it.
			try {
				return await queueContinuationFollowUp();
			} catch (error) {
				reportBoundaryError(`agent_before_settle continuation followUp failed: ${errorMessageOf(error)}`);
				return undefined;
			}
		};

		const outcomeFromAgentEnd = (messages: readonly unknown[] | undefined): AgentActivityOutcome => {
			if (runState.abortRequested) return "aborted";
			let stopReason: string | undefined;
			for (let index = (messages?.length ?? 0) - 1; index >= 0; index--) {
				const message = messages?.[index] as { role?: string; stopReason?: string } | undefined;
				if (message?.role === "assistant") {
					stopReason = message.stopReason;
					break;
				}
			}
			if (stopReason === "aborted") return "aborted";
			if (stopReason === "error") return "error";
			return "completed";
		};

		let consecutiveContinuations = 0;
		let continuationPending = false;
		let pendingContinuationSubmission: Submission | undefined;
		/** Whether the latest view still carries a live durable run. */
		let viewHasLiveRun = false;

		/**
		 * Settle the current run. `clearOverride` decides which override this settle may drop:
		 * the watch chain settles the latest run and clears whichever override is live (the
		 * default), while a stale continuation settle clears only the token captured when the
		 * continuation started — so an old chain's late settle can never drop a newer run's
		 * override, and a chain that never had an override clears nothing
		 * (ticket 020 §4.2 rule 2).
		 */
		const settleRun = async (clearOverride: () => void = discardLiveSystemPromptOverride): Promise<void> => {
			// Synchronous, before any await: a new run's preparation can only start once
			// `running` is false below, and by then this settle's clear has already run.
			clearOverride();
			runState.running = false;
			consecutiveContinuations = 0;
			continuationPending = false;
			const aborted = runState.abortRequested;
			await internals.emitExtensionEvent({ type: "agent_settled", aborted });
			internals.emitSessionEvent({ type: "agent_settled", aborted });
			runState.abortRequested = false;
		};

		// Continuation state follows the submission's settle: a busy fallback
		// followUp may be consumed without a new agent_start, and a continue
		// that ends `nothing_to_answer` may never surface a terminal view.
		const trackContinuationSubmission = (submission: Submission): void => {
			pendingContinuationSubmission = submission;
			// The continuation belongs to the run that requested it: pin the live override
			// token now, so this settle clears exactly that run's override even when the
			// settle is processed late, after a newer run already installed its own. When no
			// override is live (nothing was installed, or the chain had none), the pin is
			// undefined and this settle clears nothing — it must not fall back to whatever
			// override is live by then (ticket 020 §4.2 rule 2).
			const continuationOverrideToken = systemPromptOverrideToken;
			void Promise.resolve()
				.then(() => submission.wait(context))
				.then(
					async (settled) => {
						const record = settled as { status?: unknown; reason?: unknown };
						const wasCurrent = pendingContinuationSubmission === submission;
						if (wasCurrent) {
							pendingContinuationSubmission = undefined;
							if (record.status === "done" || record.status === "unanswered") continuationPending = false;
						}
						if (!wasCurrent || record.status !== "unanswered") return;
						if (runState.running && !viewHasLiveRun) {
							const reason = typeof record.reason === "string" ? record.reason : "unknown";
							if (reason !== "aborted") {
								reportBoundaryError(`agent_before_settle continuation ended unanswered: ${reason}`);
							}
							await settleRun(() => discardSystemPromptOverride(continuationOverrideToken));
						}
					},
					(error) => {
						if (pendingContinuationSubmission === submission) {
							pendingContinuationSubmission = undefined;
							reportBoundaryError(
								`agent_before_settle continuation settlement failed: ${errorMessageOf(error)}`,
							);
						}
					},
				)
				.catch((error) => console.error("[durable-tui] continuation settlement handling failed:", error));
		};

		watch.start(async (call) => {
			if (call.kind !== "value") return;
			const view = call.value;
			// Views must be handled strictly in order; ingest awaits extension
			// listeners, so a shared promise chain keeps them sequential.
			const run = chain.then(async () => {
				if (closed) return;
				const step = adapter.translate(view);
				let events = step.events;
				const live = (view.docs["pi.live"] ?? undefined) as LiveState | undefined;
				viewHasLiveRun = live?.run !== undefined;
				// A visible custom message already materialized in memory must not
				// replay through the adapter when its durable entry arrives. Each
				// prewritten message carries a unique echo token in its durable data,
				// so only that exact entry is suppressed.
				const displayCustomEntries: EntryRecord[] = [];
				const suppressedDurableEntries = new Set<string>();
				const suppressedPairIndexes = new Set<number>();
				for (const entry of step.appendedEntries) {
					if (entry.kind !== "tui.custom-message") continue;
					if (customMessageDisplay(entry) !== true) continue;
					displayCustomEntries.push(entry);
				}
				displayCustomEntries.forEach((entry, index) => {
					const token = customMessageEchoToken(entry);
					if (token === undefined || !takePendingVisibleEcho(token)) return;
					suppressedDurableEntries.add(String(entry.id));
					suppressedPairIndexes.add(index);
				});
				if (suppressedPairIndexes.size > 0) {
					const customStartIndexes: number[] = [];
					for (let index = 0; index < events.length; index++) {
						const event = events[index];
						if (event?.type !== "message_start") continue;
						const message = event.message as { role?: unknown };
						if (message.role === "custom") customStartIndexes.push(index);
					}
					// The adapter emits one custom message_start/message_end pair per
					// display:true durable entry, in appended order, while announced.
					if (customStartIndexes.length === displayCustomEntries.length) {
						const removed = new Set<number>();
						for (const pairIndex of suppressedPairIndexes) {
							const startIndex = customStartIndexes[pairIndex];
							if (startIndex === undefined) continue;
							const message = (events[startIndex] as { message?: unknown }).message;
							removed.add(startIndex);
							for (let index = startIndex + 1; index < events.length; index++) {
								const candidate = events[index];
								if (
									candidate?.type === "message_end" &&
									(candidate as { message?: unknown }).message === message
								) {
									removed.add(index);
									break;
								}
							}
						}
						if (removed.size > 0) events = events.filter((_, index) => !removed.has(index));
					}
				}
				// A placed queued input joins the live run's inputs; drop its pending
				// record so clearQueue only withdraws inputs still in the inbox.
				const placedIds = new Set((live?.run?.inputs ?? []).map((id) => String(id)));
				if (placedIds.size > 0) {
					for (let index = pendingQueuedInputs.length - 1; index >= 0; index--) {
						const queued = pendingQueuedInputs[index];
						if (queued?.submission !== undefined && placedIds.has(String(queued.submission.id))) {
							pendingQueuedInputs.splice(index, 1);
							if (queued.mirrored === true && queued.behavior !== undefined) {
								removeMirrorEntry(queued.behavior, queued.text);
							}
						}
					}
				}
				if (events.some((event) => event.type === "agent_start")) {
					runState.running = true;
					runState.runStarts++;
					if (continuationPending) continuationPending = false;
					else consecutiveContinuations = 0;
					// Cheap reconciliation: a silently-drifted stable tool set
					// (e.g. setActiveTools without a registry refresh) would
					// otherwise freeze the mirror (oldfox review #4).
					reconcileToolBridge();
				}
				// Structural entries the AgentEvent translation does not carry.
				for (const entry of step.appendedEntries) {
					if (entry.kind === "pi.compaction") {
						if (manualCompaction) {
							manualCompactionEntry = entry;
						} else {
							// Auto/background compaction during a run: mirror the
							// summary into the transcript and deliver the result.
							const { result } = materializeCompaction(entry, 0);
							const reason =
								(entry.data as { reason?: "manual" | "threshold" | "overflow" } | undefined)?.reason ??
								"threshold";
							internals.emitSessionEvent({
								type: "compaction_end",
								reason,
								result,
								aborted: false,
								willRetry: false,
							});
						}
					}
				}
				// The adapter emits deep copies of durable records, so match each
				// message_end to the next appended entry by content and order
				// instead of object identity.
				let durableEntryCursor = 0;
				const takeDurableEntry = (message: unknown): EntryRecord | undefined => {
					for (let index = durableEntryCursor; index < step.appendedEntries.length; index++) {
						const candidate = step.appendedEntries[index];
						if (candidate === undefined || suppressedDurableEntries.has(String(candidate.id))) continue;
						if (durableEntryMatchesMessage(candidate, message)) {
							durableEntryCursor = index + 1;
							return candidate;
						}
					}
					return undefined;
				};
				for (const event of events) {
					await internals.ingestAgentEvent(event);
					if (event.type === "message_end") {
						// Keep durable entry ids resolvable to session entry ids
						// (compaction heads reference them).
						const durable = takeDurableEntry(event.message);
						if (durable !== undefined) {
							const sessionId = internals.sessionEntryIdOf(event.message);
							if (sessionId !== undefined) {
								registerEntryIdPair(String(durable.id), sessionId);
							}
						}
						refreshSessionContext();
					}
				}
				let agentEndMessages: readonly unknown[] | undefined;
				let hasAgentEnd = false;
				for (const event of events) {
					if (event.type === "agent_end") {
						hasAgentEnd = true;
						agentEndMessages = event.messages;
						break;
					}
				}
				if (hasAgentEnd) {
					let shouldContinue = false;
					// Abort-triggered ends skip the settle boundary, like the base session.
					if (!runState.abortRequested) {
						try {
							shouldContinue = await runBeforeSettleBoundary(
								outcomeFromAgentEnd(agentEndMessages),
								consecutiveContinuations >= MAX_CONSECUTIVE_CONTINUATIONS,
							);
						} catch (error) {
							console.error("[durable-tui] agent_before_settle failed:", error);
						}
						if (shouldContinue && !runState.abortRequested) {
							const submission = await continueRunAfterBoundary();
							if (submission === undefined) {
								shouldContinue = false;
							} else {
								consecutiveContinuations++;
								continuationPending = true;
								trackContinuationSubmission(submission);
							}
						} else {
							shouldContinue = false;
						}
					}
					if (shouldContinue) {
						runState.running = true;
					} else {
						// agent_end with no live run in the view must not leave a
						// stale running flag behind.
						if (!viewHasLiveRun) runState.running = false;
						await settleRun();
					}
				}
				syncSessionProgress(view, live);
			});
			chain = run.catch((error) => console.error("[durable-tui] event ingestion failed:", error));
		});

		/** Queueing a registered extension command is an error, as in base. */
		const rejectQueuedExtensionCommand = async (text: string): Promise<void> => {
			if (!text.startsWith("/")) return;
			const spaceIndex = text.indexOf(" ");
			const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
			if (session.extensionRunner.getCommand(commandName) !== undefined) {
				throw new Error(`Cannot queue extension command /${commandName} while the agent is working`);
			}
		};

		const overrides: Record<string, unknown> = {
			prompt: promptOverride,
			steer: async (
				text: string,
				images?: ImageContent[],
				options?: { source?: InputSource },
			): Promise<QueuedInputDisposition> => {
				await rejectQueuedExtensionCommand(text);
				const handled = await runInputHandlers(
					text,
					images,
					options?.source ?? "interactive",
					runState.running ? "steer" : undefined,
				);
				if (handled === undefined) return "handled";
				const expandedText = expandInputText(handled.text, true);
				const forwardedImages = handled.images ?? images;
				const queueNested = async (): Promise<QueuedInputDisposition> => {
					await seam.queueNestedInput({
						text: expandedText,
						...(forwardedImages === undefined ? {} : { images: forwardedImages }),
						whenBusy: "steer",
					});
					return "queued";
				};
				if (idlePreparationContext.getStore() === true) return queueNested();
				if (runState.running) {
					// Busy queueing never waits on the idle preparation gate.
					const submitPromise = seam.submitInput({
						text: expandedText,
						...(forwardedImages === undefined ? {} : { images: forwardedImages }),
						whenBusy: "steer",
					});
					await submitInputChecked(submitPromise, 0);
					return "queued";
				}
				const prep = await acquireIdlePreparation();
				if (prep.nested || prep.queued) return queueNested();
				let writtenInjection = 0;
				let admission: Promise<void> | undefined;
				let submitPromise: Promise<void> = Promise.resolve();
				// This preparation's own override token (rule 1); the race and pre-start
				// failure cleanups clear exactly it and never a default, so they cannot drop
				// the live run's override (ticket 020 §4.2 rule 3).
				let ownOverrideToken: SystemPromptOverrideToken | undefined;
				const prepareAndSubmit = async (): Promise<void> => {
					try {
						if (prep.claimed) {
							// Mirror prompt(): a claimed idle steer starts a run, so the
							// model/auth preflight must reject here — at admission — instead
							// of admitting the input and failing after the caller saw
							// success. Busy queueing never waits on this gate.
							await assertModelAndAuth();
							const outcome = await runBeforeStart("steer", expandedText, forwardedImages);
							// Ticket 020 §4.2 rule 1: install before the messages are written.
							ownOverrideToken = applySystemPromptOverride(outcome);
							if (outcome !== undefined && outcome.messages.length > 0) {
								writtenInjection = await writeBeforeStartMessages(outcome.messages);
							}
						}
					} catch (error) {
						prep.release();
						throw error;
					}
					const input = {
						text: expandedText,
						...(forwardedImages === undefined ? {} : { images: forwardedImages }),
						whenBusy: "steer" as const,
					};
					if (runState.running) {
						// Raced into a live run: the busy path resolves at admission. Rule 3:
						// drop this preparation's OWN override, the input rides the live run.
						discardSystemPromptOverride(ownOverrideToken);
						try {
							submitPromise = seam.submitInput(input);
							if (prep.claimed) preparationSubmissions++;
						} finally {
							prep.release();
						}
						return;
					}
					// True idle start: resolve at admission like the stable steer();
					// the started run settles in the background.
					admission = submitInputUntilAdmitted(input);
					preparationSubmissions++;
					prep.release();
				};
				try {
					await (prep.claimed ? idlePreparationContext.run(true, prepareAndSubmit) : prepareAndSubmit());
					if (admission !== undefined) {
						await admission;
						return "queued";
					}
					await submitInputChecked(submitPromise, writtenInjection);
				} catch (error) {
					// Pre-start failure: drop this preparation's own override.
					discardSystemPromptOverride(ownOverrideToken);
					throw error;
				}
				return "queued";
			},
			followUp: async (
				text: string,
				images?: ImageContent[],
				options?: { source?: InputSource },
			): Promise<QueuedInputDisposition> => {
				await rejectQueuedExtensionCommand(text);
				const handled = await runInputHandlers(
					text,
					images,
					options?.source ?? "interactive",
					runState.running ? "followUp" : undefined,
				);
				if (handled === undefined) return "handled";
				const expandedText = expandInputText(handled.text, true);
				const forwardedImages = handled.images ?? images;
				const queueNested = async (): Promise<QueuedInputDisposition> => {
					await seam.queueNestedInput({
						text: expandedText,
						...(forwardedImages === undefined ? {} : { images: forwardedImages }),
						whenBusy: "followUp",
					});
					return "queued";
				};
				if (idlePreparationContext.getStore() === true) return queueNested();
				if (runState.running) {
					// Busy queueing never waits on the idle preparation gate.
					const submitPromise = seam.submitInput({
						text: expandedText,
						...(forwardedImages === undefined ? {} : { images: forwardedImages }),
						whenBusy: "followUp",
					});
					await submitInputChecked(submitPromise, 0);
					return "queued";
				}
				const prep = await acquireIdlePreparation();
				if (prep.nested || prep.queued) return queueNested();
				let writtenInjection = 0;
				let admission: Promise<void> | undefined;
				let submitPromise: Promise<void> = Promise.resolve();
				// This preparation's own override token (rule 1); the race and pre-start
				// failure cleanups clear exactly it and never a default, so they cannot drop
				// the live run's override (ticket 020 §4.2 rule 3).
				let ownOverrideToken: SystemPromptOverrideToken | undefined;
				const prepareAndSubmit = async (): Promise<void> => {
					try {
						if (prep.claimed) {
							// Mirror prompt(): a claimed idle followUp starts a run, so the
							// model/auth preflight must reject here — at admission — instead
							// of admitting the input and failing after the caller saw
							// success. Busy queueing never waits on this gate.
							await assertModelAndAuth();
							const outcome = await runBeforeStart("followUp", expandedText, forwardedImages);
							// Ticket 020 §4.2 rule 1: install before the messages are written.
							ownOverrideToken = applySystemPromptOverride(outcome);
							if (outcome !== undefined && outcome.messages.length > 0) {
								writtenInjection = await writeBeforeStartMessages(outcome.messages);
							}
						}
					} catch (error) {
						prep.release();
						throw error;
					}
					const input = {
						text: expandedText,
						...(forwardedImages === undefined ? {} : { images: forwardedImages }),
						whenBusy: "followUp" as const,
					};
					if (runState.running) {
						// Raced into a live run: the busy path resolves at admission. Rule 3:
						// drop this preparation's OWN override, the input rides the live run.
						discardSystemPromptOverride(ownOverrideToken);
						try {
							submitPromise = seam.submitInput(input);
							if (prep.claimed) preparationSubmissions++;
						} finally {
							prep.release();
						}
						return;
					}
					// True idle start: resolve at admission like the stable
					// followUp(); the started run settles in the background.
					admission = submitInputUntilAdmitted(input);
					preparationSubmissions++;
					prep.release();
				};
				try {
					await (prep.claimed ? idlePreparationContext.run(true, prepareAndSubmit) : prepareAndSubmit());
					if (admission !== undefined) {
						await admission;
						return "queued";
					}
					await submitInputChecked(submitPromise, writtenInjection);
				} catch (error) {
					// Pre-start failure: drop this preparation's own override.
					discardSystemPromptOverride(ownOverrideToken);
					throw error;
				}
				return "queued";
			},
			abort: async (): Promise<void> => {
				if (!runState.running && !runState.compacting) return;
				runState.abortRequested = true;
				// Ticket 020 §4.2 rule 2: abort is one of the run's ends. Clearing here also
				// covers an abort that lands before the run starts (the submission settles
				// without any agent_end, so the settle path would never fire). A later
				// settle's clear is a no-op against an already-dropped token.
				discardLiveSystemPromptOverride();
				await root.abort(context);
			},
			abortCompaction: (): void => {
				// root.abort stops a conversation's work, manual compaction
				// included (R1 §3.1 #6: no compaction-only API upstream yet).
				void root.abort(context);
			},
			compact: async (customInstructions?: string): Promise<CompactionResult> => {
				if (runState.running) await (overrides.abort as () => Promise<void>)();
				runState.compacting = true;
				manualCompaction = true;
				manualCompactionEntry = undefined;
				// Mirror the base ordering: compaction_start fires before any
				// guard, and every failure surfaces as a compaction_end event —
				// the TUI's /compact handler swallows thrown errors by design.
				internals.emitSessionEvent({ type: "compaction_start", reason: "manual" });
				try {
					const modelNow = session.model;
					if (modelNow === undefined) throw new Error("No model selected");
					const settings = services.settingsManager.getCompactionSettings(modelNow);
					const pathEntries = sessionManager.getBranch();
					const preparation = prepareCompaction(pathEntries, settings);
					if (!preparation) {
						const lastEntry = pathEntries[pathEntries.length - 1];
						if (lastEntry?.type === "compaction") throw new Error("Already compacted");
						throw new Error("Nothing to compact (session too small)");
					}
					const tokensBefore = session.getContextUsage()?.tokens ?? 0;
					const taskId = await root.compact(customInstructions, context);
					const receipt = await harness.waitForTask(taskId, context);
					const outcome = receipt.state.outcome;
					if (outcome.status === "aborted") throw new Error("Compaction cancelled");
					if (outcome.status !== "completed") {
						throw new Error(`durable-tui: compaction ${outcome.status}`);
					}
					// The summary entry arrives through the ingest stream (write
					// submission placement); fall back to a newest-first scan.
					let entry: EntryRecord | undefined = manualCompactionEntry;
					for (let attempt = 0; entry === undefined && attempt < 20; attempt++) {
						await sleep(100);
						entry = manualCompactionEntry;
					}
					if (entry === undefined) {
						const page = await root.entries({ order: "descending" }, 16, undefined, context);
						entry = page.items.find((candidate) => candidate.kind === "pi.compaction");
					}
					if (entry === undefined) throw new Error("durable-tui: compaction summary entry not found");
					const { result, sessionEntryId } = materializeCompaction(entry, tokensBefore);
					const stored = sessionManager.getEntry(sessionEntryId);
					const compactionEntry: CompactionEntry =
						stored?.type === "compaction"
							? stored
							: {
									type: "compaction",
									id: sessionEntryId,
									parentId: null,
									timestamp: new Date().toISOString(),
									summary: result.summary,
									firstKeptEntryId: result.firstKeptEntryId,
									tokensBefore: result.tokensBefore,
								};
					await internals.emitExtensionEvent({
						type: "session_compact",
						compactionEntry,
						fromExtension: false,
						reason: "manual",
						willRetry: false,
					});
					internals.emitSessionEvent({
						type: "compaction_end",
						reason: "manual",
						result,
						aborted: false,
						willRetry: false,
					});
					return result;
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					const aborted = message === "Compaction cancelled";
					const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
					internals.emitSessionEvent({
						type: "compaction_end",
						reason: "manual",
						result: undefined,
						aborted,
						willRetry: false,
						errorMessage: message,
					});
					await internals.emitExtensionEvent({
						type: "session_compact_failed",
						reason: "manual",
						...(errorMessage === undefined ? {} : { errorMessage }),
						aborted,
						willRetry: false,
						fromExtension: false,
					});
					throw error;
				} finally {
					runState.compacting = false;
					manualCompaction = false;
					manualCompactionEntry = undefined;
				}
			},
			setModel: async (model: Model<never>, mutationOptions?: ModelMutationOptions): Promise<void> => {
				await session.setModel(model, mutationOptions);
				const thinking = (session.thinkingLevel ?? "off") as ModelThinkingLevel;
				const ref: ModelRef = { provider: model.provider, modelId: model.id };
				await root.configure({ model: ref, thinkingLevel: clampThinkingLevel(model, thinking) }, context);
			},
			setThinkingLevel: (level: ThinkingLevel, mutationOptions?: ModelMutationOptions): void => {
				session.setThinkingLevel(level, mutationOptions);
				void root.configure({ thinkingLevel: level as ModelThinkingLevel }, context).catch(() => {});
			},
			cycleThinkingLevel: (mutationOptions?: ModelMutationOptions): ThinkingLevel | undefined => {
				const level = session.cycleThinkingLevel(mutationOptions);
				if (level !== undefined) {
					void root.configure({ thinkingLevel: level as ModelThinkingLevel }, context).catch(() => {});
				}
				return level;
			},
			cycleModel: async (
				direction?: "forward" | "backward",
				mutationOptions?: ModelMutationOptions,
			): Promise<ModelCycleResult | undefined> => {
				const result = await session.cycleModel(direction, mutationOptions);
				if (result !== undefined && result.model !== undefined) {
					const ref: ModelRef = { provider: result.model.provider, modelId: result.model.id };
					await root.configure(
						{
							model: ref,
							thinkingLevel: clampThinkingLevel(
								result.model,
								(session.thinkingLevel ?? "off") as ModelThinkingLevel,
							),
						},
						context,
					);
				}
				return result;
			},
			setSessionName: (name: string): void => {
				session.setSessionName(name);
				void updateMeta(location.directory, { name });
			},
			clearQueue: (): { steering: string[]; followUp: string[] } => {
				// Withdraw the durable inbox copies before clearing the mirror.
				for (const queued of pendingQueuedInputs.splice(0)) {
					void queued.submission?.abort(context).catch(() => {});
				}
				return session.clearQueue();
			},
			getActiveToolNames: (): string[] => [...activeToolNames],
			getCallableToolNames: (): string[] => {
				// Not resolved yet: report nothing rather than the active list, so
				// model-only tools are never resolvable through this surface.
				return callableToolNames === undefined ? [] : [...callableToolNames];
			},
			getAllTools: (): ToolInfo[] => {
				const stableInfos = new Map<string, ToolInfo>();
				for (const info of session.getAllTools()) stableInfos.set(info.name, info);
				const discoveryInfo = (
					tool: ToolRegistration,
					reachesTools: () => "all" | readonly string[],
				): ToolInfo => ({
					name: tool.name,
					description: tool.description,
					parameters: tool.parameters as ToolInfo["parameters"],
					exposure: DISCOVERY_TOOL_EXPOSURE,
					reachesTools,
					sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${tool.name}`, { source: "builtin" }),
				});
				const infos: ToolInfo[] = [...toolRegistrations.values()].map((tool) => {
					// The durable discovery tools keep their fork-synthesized metadata
					// whether active or not: the MCP extension's `ensureDiscoveryActive`
					// activates by `name` + truthy `reachesTools` on this surface.
					const discovery = discoveryRegistrations.get(tool.name);
					if (discovery !== undefined && discovery.tool === tool) {
						return discoveryInfo(tool, discovery.reachesTools);
					}
					const original = stableInfos.get(tool.name);
					// A stable tool that is not this name's builtin path is a
					// bridged extension tool: keep the original definition metadata.
					const bridged =
						original !== undefined && original.sourceInfo.path !== `${BUILTIN_PATH_PREFIX}${tool.name}`;
					if (bridged) {
						return {
							name: tool.name,
							description: tool.description,
							parameters: tool.parameters as ToolInfo["parameters"],
							...(original.outputSchema === undefined ? {} : { outputSchema: original.outputSchema }),
							...(original.promptGuidelines === undefined
								? {}
								: { promptGuidelines: [...original.promptGuidelines] }),
							exposure: original.exposure,
							...(original.namespace === undefined ? {} : { namespace: original.namespace }),
							...(original.annotations === undefined ? {} : { annotations: { ...original.annotations } }),
							...(original.reachesTools === undefined ? {} : { reachesTools: original.reachesTools }),
							sourceInfo: original.sourceInfo,
						};
					}
					return {
						name: tool.name,
						description: tool.description,
						parameters: tool.parameters as ToolInfo["parameters"],
						exposure: "direct",
						sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${tool.name}`, { source: "builtin" }),
					};
				});
				// Inactive discovery tools stay on the configured surface (upstream
				// `pi.getAllTools()` reports configured tools, active or not), so
				// `ensureDiscoveryActive` can see and activate them before any MCP
				// server connects. The active-cache entries above always win: a
				// name they hold is either the discovery tool itself or, via the
				// bridge's occupancy check, a third-party tool of the same name.
				for (const [name, discovery] of discoveryRegistrations) {
					if (toolRegistrations.has(name)) continue;
					infos.push(discoveryInfo(discovery.tool, discovery.reachesTools));
				}
				// The precise exposure mapping (ticket 020 A-WP5a) keeps codemode
				// (`callers: ["tools"]`) and deferred (`deferred: true` until
				// tool_search loads them) bridged tools off the model face, but
				// `pi.getAllTools()` reports configured tools, active or not:
				// re-attach their stable metadata, or the MCP extension's
				// `before_agent_start` would re-list codemode-covered servers in its
				// own section (its `listed` set reads this surface) and a mirrored
				// codemode tool call would skip the seam's server-wait (its
				// `reachesTools` lookup reads this surface too).
				for (const [name, original] of stableInfos) {
					if (toolRegistrations.has(name) || !toolBridge.mirroredToolNames.has(name)) continue;
					infos.push({
						name: original.name,
						description: original.description,
						parameters: original.parameters as ToolInfo["parameters"],
						...(original.outputSchema === undefined ? {} : { outputSchema: original.outputSchema }),
						...(original.promptGuidelines === undefined
							? {}
							: { promptGuidelines: [...original.promptGuidelines] }),
						exposure: original.exposure,
						...(original.namespace === undefined ? {} : { namespace: original.namespace }),
						...(original.annotations === undefined ? {} : { annotations: { ...original.annotations } }),
						...(original.reachesTools === undefined ? {} : { reachesTools: original.reachesTools }),
						sourceInfo: original.sourceInfo,
					});
				}
				return infos;
			},
			getToolDefinition: (name: string): ToolDefinition | undefined =>
				toolRegistrations.get(name) as unknown as ToolDefinition | undefined,
			setActiveToolsByName: (names: readonly string[]): void => {
				// The caller's list may be stale: a peer extension registering tools
				// in the same session_start reads `getActiveTools()` before those
				// tools reach this cache, and treating them as "not in names" would
				// write them into `{ remove }`. Capture the observed set first,
				// refresh the durable state, then compute removals against both.
				const observed = [...activeToolNames];
				void (async () => {
					let freshNames: ReadonlySet<string> | undefined;
					try {
						const agent = await root.agent(context);
						refreshToolCache(agent.tools);
						refreshCallableCache(agent.callable);
						freshNames = new Set(agent.tools.map((tool) => tool.name));
					} catch (error) {
						console.error("[durable-tui] setActiveToolsByName state refresh failed:", error);
					}
					const all = registry
						.snapshot()
						.tools()
						.map((pair) => pair.tool);
					// Script-only tools (`callers: ["tools"]`, e.g. codemode's internal
					// `pi.codemode.models.*`) are never part of the model-visible active
					// set; dropping them from the registry would silently break the
					// scripts that call them, so they stay enabled. Deferred tools are
					// not loaded yet — they are not in `names` and not in the model
					// face either, and removing them would hide them from tool_search
					// and codemode scripts with no way to self-heal (P1-1). Names may
					// repeat across extensions; one removal per name.
					const removals = new Map<string, ToolRegistration>();
					for (const tool of all) {
						if (names.includes(tool.name)) continue;
						if (tool.callers !== undefined && !tool.callers.includes("model")) continue;
						if (tool.deferred === true) continue;
						// A tool the fresh state has enabled but the observed set did
						// not carry was registered after the caller's snapshot: the
						// caller never saw it, so "not in names" is no removal intent
						// (P2-1). A tool absent from the fresh state is a stored
						// removal that must persist through the wholesale replace.
						if (freshNames?.has(tool.name) === true && !observed.includes(tool.name)) continue;
						if (!removals.has(tool.name)) removals.set(tool.name, tool);
					}
					// The stored `{ remove }` filter is replaced as a whole, so an
					// empty removal list re-enables tools removed earlier.
					await root.configure({ tools: { remove: [...removals.values()] } }, context);
					refreshToolCacheFromRegistry();
					// Active-set changes bypass _refreshToolRegistry; keep the
					// mirror honest (oldfox review C2).
					reconcileToolBridge();
				})().catch((error) => console.error("[durable-tui] setActiveToolsByName failed:", error));
			},
			waitForIdle: async (): Promise<void> => {
				while (runState.running || runState.compacting) await sleep(100);
			},
			// /extensions append-only loading: /reload re-resolves this exact array
			// (the loader has no public mutator and no remove channel), so
			// pushing here is the only way a running boot can gain packages.
			addExtensionPaths: (paths: string[]): void => {
				const loader = services.resourceLoader as unknown as { additionalExtensionPaths?: string[] };
				if (!Array.isArray(loader.additionalExtensionPaths)) {
					throw new Error(
						"durable-tui: resource loader no longer exposes additionalExtensionPaths (upstream change?)",
					);
				}
				loader.additionalExtensionPaths.push(...paths);
			},
			// Filtered boot submode (P2-4): /reload re-resolves
			// additionalExtensionPaths but a CLI path's presence would stay frozen
			// at facade creation, while upstream discovery re-reads settings on
			// every reload. Resync the builtin:mcp CLI path from the *current*
			// settings before handing the reload to the raw session.
			...(options.builtinMcpCliPathGate === true
				? {
						reload: async (reloadOptions?: Parameters<AgentSession["reload"]>[0]): Promise<unknown> => {
							const loader = services.resourceLoader as unknown as {
								additionalExtensionPaths?: string[];
							};
							if (Array.isArray(loader.additionalExtensionPaths)) {
								const enabled = await shouldLoadBuiltInMcpViaCliPath(location.cwd, getAgentDir());
								const withoutBuiltin = loader.additionalExtensionPaths.filter(
									(path) => path !== BUILTIN_MCP_PATH,
								);
								loader.additionalExtensionPaths.length = 0;
								if (enabled) loader.additionalExtensionPaths.push(BUILTIN_MCP_PATH);
								loader.additionalExtensionPaths.push(...withoutBuiltin);
							}
							return session.reload(reloadOptions);
						},
					}
				: {}),
			dispose: (): void => {
				session.dispose();
				void closeDurable().catch((error) => console.error("[durable-tui] close failed:", error));
				// The quit path exits right after dispose() without awaiting
				// close(), so drop the lock synchronously before the process ends.
				location.releaseSync?.();
			},
		};
		const proxy = new Proxy(session, {
			get: (t, prop) => {
				if (prop === "isStreaming") return runState.running;
				if (prop === "isIdle") return !runState.running && !runState.compacting && t.isIdle;
				if (prop === "isCompacting") return runState.compacting || t.isCompacting;
				if (prop in overrides) return overrides[prop as string];
				const value = Reflect.get(t, prop, t);
				return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(t) : value;
			},
		}) as unknown as AgentSession;

		// The runner was bound to the raw session before the facade overrides
		// existed; route its tool surface through the proxy so extensions see it.
		const extensionRuntime = (
			session.extensionRunner as unknown as {
				runtime?: {
					getAllTools?: () => ToolInfo[];
					getActiveTools?: () => string[];
					setActiveTools?: (toolNames: string[]) => void;
				};
			}
		).runtime;
		if (
			extensionRuntime !== undefined &&
			typeof extensionRuntime.getAllTools === "function" &&
			typeof extensionRuntime.getActiveTools === "function" &&
			typeof extensionRuntime.setActiveTools === "function"
		) {
			extensionRuntime.getAllTools = () => proxy.getAllTools();
			extensionRuntime.getActiveTools = () => proxy.getActiveToolNames();
			extensionRuntime.setActiveTools = (toolNames) => proxy.setActiveToolsByName(toolNames);
		}

		function closeDurable(discard = false): Promise<void> {
			if (closePromise !== undefined) return closePromise;
			closed = true;
			closePromise = (async () => {
				const steps: [string, () => unknown][] = [
					["watch.stop", () => watch.stop()],
					["harness.close", () => harness.close(context)],
					["envs.cleanup", () => envs.cleanup(context)],
				];
				for (const [label, step] of steps) {
					try {
						await step();
					} catch (error) {
						console.error(`[durable-tui] close step ${label} failed:`, error);
					}
				}
				if (discard && location.created) {
					// Remove the directory while the lock still excludes other
					// processes, so no concurrent `-c` can attach to it.
					try {
						await discardCreatedLocation(location);
					} catch (error) {
						console.error("[durable-tui] discarding created session failed:", error);
					}
				}
				// Only a failed lock release leaves the directory unusable for
				// another process, so only that failure rejects close().
				await location.release();
			})();
			return closePromise;
		}

		// Recovered work from an interrupted turn continues now.
		harness.resume();
		const throwingRuntimeFactory = async (): Promise<never> => {
			throw new Error("durable-tui: in-process runtime session replacement is not supported");
		};
		return {
			session: proxy,
			services,
			extensionsResult: created.extensionsResult,
			modelFallbackMessage: initial.fallbackMessage,
			locationId: location.id,
			cwd: location.cwd,
			conversationId: Number(root.id),
			activeEntries: async (): Promise<EntryRecord[]> => [...(await root.context(context)).entries],
			durableEntryIdFor: (sessionEntryId: string): EntryId | undefined => sessionIdToDurableId.get(sessionEntryId),
			runState: (): DurableFacadeRunState => runState,
			agentConfig: async (): Promise<SeedAgentConfig> => {
				const agent = await root.agent(context);
				const thinkingLevel = agent.thinkingLevel as string | undefined;
				return {
					...(agent.model === undefined ? {} : { model: agent.model }),
					...(thinkingLevel === undefined ? {} : { thinkingLevel }),
				};
			},
			throwingRuntimeFactory,
			close: () => closeDurable(),
			discardCreated: async (): Promise<void> => {
				await discardCreatedLocation(location);
			},
			discardAndClose: (): Promise<void> => closeDurable(true),
		};
	} catch (error) {
		// Best-effort teardown: a later step may have failed after the harness opened.
		if (!closed) {
			closed = true;
			const teardownSteps: [string, (() => unknown) | undefined][] = [
				["session dispose", target === undefined ? undefined : () => target?.dispose()],
				["envs cleanup", envsCleanup],
				["harness close", harnessClose],
				// Remove a created directory while the lock still excludes other
				// processes, so no concurrent `-c` can attach to a deleted directory.
				["discard created session", location.created ? () => discardCreatedLocation(location) : undefined],
				["location release", () => location.release()],
			];
			for (const [label, step] of teardownSteps) {
				if (step === undefined) continue;
				try {
					await step();
				} catch (teardownError) {
					console.error(`[durable-tui] ${label} failed during create failure teardown:`, teardownError);
				}
			}
		} else if (closePromise !== undefined) {
			await closePromise.catch((closeError) => console.error("[durable-tui] close failed:", closeError));
			if (location.created) {
				try {
					await discardCreatedLocation(location);
				} catch (discardError) {
					console.error("[durable-tui] discarding created session failed:", discardError);
				}
			}
		}
		throw error;
	}
}

/** Mutable facade state shared by the runtime seam and the session overrides. */
export interface DurableFacadeRunState {
	running: boolean;
	compacting: boolean;
	abortRequested: boolean;
	runStarts: number;
}

/** The extension-runner surface the seam dispatches; structural so tests can fake it. */
type SeamExtensionRunner = {
	emitToolCall(event: ToolCallEvent): Promise<ToolCallEventResult | undefined>;
	emitToolResult(event: ToolResultEvent): Promise<ToolResultEventResult | undefined>;
	emitError(error: ExtensionError): void;
};

export interface DurableRuntimeSeamDeps {
	root: Pick<Conversation, "submit">;
	context: Context;
	extensionRunner: SeamExtensionRunner;
	/** The facade's prompt override, so pi.sendUserMessage keeps its dispatch defaults. */
	prompt: (text: string, promptOptions?: PromptOptions) => Promise<void>;
	runState: DurableFacadeRunState;
	steeringMessages: string[];
	followUpMessages: string[];
	emitQueueUpdate: () => void;
	recordTitle: (text: string) => void;
	pendingQueuedInputs: QueuedInput[];
	/** Show a display:true custom message in the live session (in-memory append + message events). */
	recordVisibleCustomMessage?: (message: VisibleCustomMessage) => void;
	/** Allocate a unique durable echo token before writing a visible custom message. */
	beginVisibleEcho?: () => string;
	/** Discard a token whose durable write failed. */
	cancelVisibleEcho?: (token: string) => void;
	reportError: (message: string, error: unknown) => void;
	/** Wait until the watch chain has applied the terminal view of a run started after `runStartsBefore`. */
	waitForRunSettled?: (runStartsBefore: number, settledRun: boolean) => Promise<void>;
}

export type VisibleCustomMessage = {
	customType: string;
	content: UserInput;
	display: boolean;
	details?: unknown;
	timestamp: number;
};

export type DurableFacadeSeam = DurableRuntimeSeam & {
	/** Queue a nested input from inside before_agent_start without waiting on the idle preparation gate. */
	queueNestedInput(input: {
		text: string;
		images?: readonly ImageContent[];
		whenBusy: "steer" | "followUp";
	}): Promise<void>;
};

/**
 * Map the seven stable extension-facing entry points onto the durable root
 * conversation (ticket 014 section 4). The compacting/queueing rules mirror
 * the facade prompt override; the tool events map the durable tool hooks.
 */
export function createRuntimeSeam(deps: DurableRuntimeSeamDeps): DurableFacadeSeam {
	const { root, context, runState } = deps;

	const removePendingQueued = (queued: QueuedInput): void => {
		const index = deps.pendingQueuedInputs.indexOf(queued);
		if (index !== -1) deps.pendingQueuedInputs.splice(index, 1);
	};

	/** Report a queued input that settled without being delivered, without an unhandled rejection. */
	const watchQueuedSettlement = (queued: QueuedInput, submission: Submission): void => {
		void Promise.resolve()
			.then(() => submission.wait(context))
			.then(
				(settled) => {
					const record = settled as { status?: unknown; reason?: unknown; detail?: unknown };
					if (record.status === "done" || record.status === "unanswered") removePendingQueued(queued);
					if (record.status !== "unanswered") return;
					// User-requested aborts (run abort, clearQueue) are not failures.
					if (record.reason === "aborted") return;
					const reason = typeof record.reason === "string" ? record.reason : "unknown";
					const detail = typeof record.detail === "string" && record.detail.length > 0 ? record.detail : undefined;
					deps.extensionRunner.emitError({
						extensionPath: "<runtime>",
						event: "queue_input",
						error: detail ?? `queued input was not delivered (${reason})`,
					});
				},
				(error) => {
					removePendingQueued(queued);
					deps.extensionRunner.emitError({
						extensionPath: "<runtime>",
						event: "queue_input",
						error: errorMessageOf(error),
					});
				},
			)
			.catch(() => undefined);
	};

	const queueInput = async (
		content: UserInput,
		text: string,
		behavior: "steer" | "followUp",
		entry: InputEntry | undefined,
		recordTitle: boolean,
		onAdmitted?: () => void,
	): Promise<void> => {
		// The parent's queue display mirrors user input only: a custom-message
		// entry is placed as a custom message and, like upstream sendCustomMessage,
		// never enters the steering/followUp text mirrors.
		const isCustomMessage = entry?.kind === "tui.custom-message";
		const mirror = behavior === "followUp" ? deps.followUpMessages : deps.steeringMessages;
		const mirrorIndex = mirror.length;
		if (!isCustomMessage) {
			mirror.push(text);
			deps.emitQueueUpdate();
		}
		let submission: Submission;
		try {
			submission = await root.submit(
				{
					type: "input",
					content,
					whenBusy: behavior,
					...(entry === undefined ? {} : { entry }),
				},
				context,
			);
		} catch (error) {
			// Roll back the queue mirror: nothing was admitted. Re-read the
			// current array in case clearQueue replaced it while submitting.
			if (!isCustomMessage) {
				const current = behavior === "followUp" ? deps.followUpMessages : deps.steeringMessages;
				if (current === mirror) {
					const index = current[mirrorIndex] === text ? mirrorIndex : current.lastIndexOf(text);
					if (index !== -1 && current[index] === text) current.splice(index, 1);
				}
				deps.emitQueueUpdate();
			}
			throw error;
		}
		if (recordTitle) deps.recordTitle(text);
		// Queued input returns at admission, like the stable steer()/followUp();
		// durable settles it only when the run ends, and failures surface later.
		onAdmitted?.();
		const queued: QueuedInput = { text, submission, behavior, mirrored: !isCustomMessage };
		deps.pendingQueuedInputs.push(queued);
		watchQueuedSettlement(queued, submission);
	};

	const submitIdle = async (
		content: UserInput,
		text: string,
		entry: InputEntry | undefined,
		recordTitle: boolean,
		onAdmitted?: () => void,
	): Promise<void> => {
		const wasRunning = runState.running;
		const previousAbortRequested = runState.abortRequested;
		runState.running = true;
		runState.abortRequested = false;
		const before = runState.runStarts;
		let submission: Submission;
		try {
			submission = await root.submit(
				{
					type: "input",
					content,
					whenBusy: "steer",
					...(entry === undefined ? {} : { entry }),
				},
				context,
			);
		} catch (error) {
			// Roll back the busy flag so a rejected submit does not wedge the facade.
			if (runState.runStarts === before) {
				runState.running = wasRunning;
				runState.abortRequested = previousAbortRequested;
			}
			throw error;
		}
		if (recordTitle) deps.recordTitle(text);
		// The submission is admitted: the run starts from here, while the wait
		// below stretches to the run's end. Admission-time observers (the
		// prompt preflight hook) fire now, not at settlement.
		onAdmitted?.();
		let settledRun = false;
		try {
			const settled = await submission.wait(context);
			if (settled.status === "unanswered" && settled.reason === "no_model") {
				throw new Error(formatNoModelSelectedMessage());
			}
			settledRun = settled.status === "done" || settled.status === "unanswered";
		} catch (error) {
			if (runState.runStarts === before) runState.running = wasRunning;
			throw error;
		}
		// The submission can settle before the watch chain applies the run's
		// final view; prompt() must resolve with that view already ingested.
		await deps.waitForRunSettled?.(before, settledRun);
		// If no run ever started (input dropped before a run began), clear
		// the busy flag here; otherwise the agent_end translation clears it.
		if (runState.runStarts === before) {
			await sleep(200);
			if (runState.runStarts === before) {
				runState.running = wasRunning;
			} else {
				await deps.waitForRunSettled?.(before, settledRun);
			}
		}
	};

	const resolveWhenBusy = (whenBusy: "steer" | "followUp" | undefined): "steer" | "followUp" => {
		if (runState.running && whenBusy === undefined) {
			throw new Error(
				"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
			);
		}
		return whenBusy ?? "steer";
	};

	const submitPreparedInput = async (
		content: UserInput,
		text: string,
		whenBusy: "steer" | "followUp" | undefined,
		entry: InputEntry | undefined,
		onAdmitted?: () => void,
	): Promise<void> => {
		if (runState.compacting) {
			throw new Error(
				"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
			);
		}
		if (runState.running) {
			await queueInput(content, text, resolveWhenBusy(whenBusy), entry, true, onAdmitted);
			return;
		}
		await submitIdle(content, text, entry, true, onAdmitted);
	};

	const writeContextMessage = async (data: JsonObject, content: UserInput): Promise<number> => {
		const timestamp = Date.now();
		await root.submit(
			{
				type: "write",
				entry: {
					kind: "tui.custom-message",
					data,
					model: [{ role: "user", content, timestamp }],
				},
			},
			context,
		);
		return timestamp;
	};

	return {
		async submitInput(input, onAdmitted) {
			await submitPreparedInput(
				buildInputContent(input.text, input.images),
				input.text,
				input.whenBusy,
				undefined,
				onAdmitted,
			);
		},
		async queueNestedInput(input) {
			await queueInput(buildInputContent(input.text, input.images), input.text, input.whenBusy, undefined, true);
		},
		async submitWrite(entry) {
			if (entry.kind.startsWith("pi.")) {
				throw new Error(
					`durable-tui: entry kind "${entry.kind}" is reserved (the "pi." prefix belongs to pi core)`,
				);
			}
			const draft: SubmissionDraft = {
				type: "write",
				entry: { kind: entry.kind, ...(entry.data === undefined ? {} : { data: entry.data }) },
			};
			await root.submit(draft, context);
		},
		async emitToolCall(call) {
			const input = cloneArguments(call.input);
			const before = serializeInput(input);
			try {
				const result = await deps.extensionRunner.emitToolCall({
					type: "tool_call",
					toolName: call.toolName,
					toolCallId: call.toolCallId,
					...(call.parentToolCallId === undefined ? {} : { parentToolCallId: call.parentToolCallId }),
					input,
				} as ToolCallEvent);
				if (result?.block) return { block: result.reason ?? "blocked by extension" };
				if (before !== undefined && serializeInput(input) !== before) {
					return { arguments: input as JsonObject };
				}
				return {};
			} catch (error) {
				return { block: error instanceof Error ? error.message : String(error) };
			}
		},
		async emitToolResult(call, result) {
			const event = {
				type: "tool_result",
				toolName: call.toolName,
				toolCallId: call.toolCallId,
				...(call.parentToolCallId === undefined ? {} : { parentToolCallId: call.parentToolCallId }),
				input: call.input,
				content: result.output ?? [],
				...(result.details === undefined ? {} : { details: result.details }),
				...(result.structuredOutput === undefined ? {} : { structuredContent: result.structuredOutput }),
				isError: result.isError === true,
				usage: result.usage,
			} as ToolResultEvent;
			let change: ToolResultEventResult | undefined;
			try {
				change = await deps.extensionRunner.emitToolResult(event);
			} catch (error) {
				deps.reportError("tool_result dispatch failed", error);
				return result;
			}
			if (change === undefined) return result;
			const next: Record<string, unknown> = { ...result };
			if (change.content !== undefined) {
				next.output = change.content;
				// Replacing content drops structured output unless replaced too.
				if (change.structuredContent === undefined) delete next.structuredOutput;
			}
			if (change.structuredContent !== undefined) next.structuredOutput = change.structuredContent;
			if (change.details !== undefined) next.details = toJsonValue(change.details);
			if (change.isError !== undefined) next.isError = change.isError;
			if (change.usage !== undefined) next.usage = change.usage;
			return next as unknown as ToolExecutionResult;
		},
		async persistCustomEntry(entry) {
			try {
				const data: JsonObject = {
					customType: entry.customType,
					...(entry.data === undefined ? {} : { data: toJsonValue(entry.data) }),
				};
				await root.submit({ type: "write", entry: { kind: "tui.custom-entry", data } }, context);
			} catch (error) {
				// Memory persistence already happened in the runtime binding; the
				// entry just stays visible for this process only.
				deps.extensionRunner.emitError({
					extensionPath: "<runtime>",
					event: "append_entry",
					error: error instanceof Error ? error.message : String(error),
				});
			}
		},
		async sendUserMessage(content, options) {
			const { text, images } = splitContent(content);
			await deps.prompt(text, {
				expandPromptTemplates: options?.expandPromptTemplates ?? false,
				...(options?.deliverAs === undefined ? {} : { streamingBehavior: options.deliverAs }),
				...(images === undefined ? {} : { images }),
				source: "extension",
			});
		},
		async sendMessage(message, options) {
			if (runState.compacting) {
				throw new Error(
					"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
				);
			}
			const { text, images } = splitContent(message.content);
			const content = buildInputContent(text, images);
			const data: JsonObject = {
				customType: message.customType,
				...(message.display === undefined ? {} : { display: message.display }),
				...(message.details === undefined ? {} : { details: toJsonValue(message.details) }),
			};
			const entry: InputEntry = { kind: "tui.custom-message", data };
			const writeContextOnly = async (): Promise<void> => {
				const echoToken = message.display === true ? deps.beginVisibleEcho?.() : undefined;
				const writeData: JsonObject = echoToken === undefined ? data : { ...data, [ECHO_TOKEN_FIELD]: echoToken };
				let timestamp: number;
				try {
					timestamp = await writeContextMessage(writeData, content);
				} catch (error) {
					if (echoToken !== undefined) deps.cancelVisibleEcho?.(echoToken);
					throw error;
				}
				if (message.display === true) {
					deps.recordVisibleCustomMessage?.({
						customType: message.customType,
						content,
						display: true,
						...(message.details === undefined ? {} : { details: message.details }),
						timestamp,
					});
				}
			};
			if (runState.running) {
				if (options?.triggerTurn === false) {
					// Busy context-only message: durable queues the write in the
					// inbox and places it at the next boundary, so the same run's
					// later generations see it. A display:true record is mirrored
					// into the live session now; its durable echo is suppressed.
					await writeContextOnly();
					return;
				}
				const behavior =
					options?.deliverAs === "followUp" || options?.deliverAs === "nextTurn" ? "followUp" : "steer";
				await queueInput(content, text, behavior, entry, false);
				return;
			}
			if (options?.triggerTurn !== true || options?.deliverAs === "nextTurn") {
				await writeContextOnly();
				return;
			}
			await submitIdle(content, text, entry, false);
		},
	};
}

type PendingVisibleEcho = {
	token: string;
	expiresAt: number;
};

const MODEL_THINKING_LEVELS: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function isModelThinkingLevel(value: string): value is ModelThinkingLevel {
	return MODEL_THINKING_LEVELS.has(value);
}

/**
 * Resolve the facade `seedAgent` option (ticket 016 §4.1.5): a model missing
 * from the runtime falls back with a warning; a valid thinking level is
 * clamped to the seeded model's capabilities.
 */
function resolveSeedAgent(
	seed: SeedAgentConfig | undefined,
	services: Pick<AgentSessionServices, "modelRuntime" | "diagnostics">,
): { readonly model?: ModelRef; readonly thinkingLevel?: ModelThinkingLevel } {
	if (seed === undefined) return {};
	let model: ModelRef | undefined;
	let modelObject: Model<Api> | undefined;
	if (seed.model !== undefined) {
		const resolved = services.modelRuntime.getModel(seed.model.provider, seed.model.modelId);
		if (resolved === undefined) {
			services.diagnostics.push({
				type: "warning",
				message: `seedAgent model ${seed.model.provider}/${seed.model.modelId} is not available; using the default model`,
			});
		} else {
			model = { provider: seed.model.provider, modelId: seed.model.modelId };
			modelObject = resolved;
		}
	}
	let thinkingLevel: ModelThinkingLevel | undefined;
	if (seed.thinkingLevel !== undefined) {
		if (isModelThinkingLevel(seed.thinkingLevel)) {
			thinkingLevel =
				modelObject === undefined ? seed.thinkingLevel : clampThinkingLevel(modelObject, seed.thinkingLevel);
		} else {
			services.diagnostics.push({
				type: "warning",
				message: `seedAgent thinking level ${seed.thinkingLevel} is not supported; using the default`,
			});
		}
	}
	return {
		...(model === undefined ? {} : { model }),
		...(thinkingLevel === undefined ? {} : { thinkingLevel }),
	};
}

/**
 * Upstream SessionManager keeps `sessionFile` private and only populates it
 * for persisted managers. Durable sessions persist in SQLite, so this names
 * the session's carrier path on the in-memory manager instead; the single
 * structural write, guarded by the facade session-identity tests.
 */
type SessionFileInternals = {
	sessionFile?: string;
};

function attachSessionFileIdentity(manager: SessionManager, sessionFile: string): void {
	(manager as unknown as SessionFileInternals).sessionFile = sessionFile;
}

/** Retag the rebuilt transcript header with this durable session's directory id. */
function withRebuiltSessionId(entries: readonly FileEntry[], id: string): FileEntry[] {
	const [header, ...rest] = entries;
	if (header?.type !== "session") return [...entries];
	return [{ ...header, id }, ...rest];
}

function customMessageData(entry: EntryRecord): JsonObject | undefined {
	const data = entry.data;
	if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
	return data as JsonObject;
}

function customMessageDisplay(entry: EntryRecord): boolean {
	return customMessageData(entry)?.display === true;
}

function customMessageEchoToken(entry: EntryRecord): string | undefined {
	const token = customMessageData(entry)?.[ECHO_TOKEN_FIELD];
	return typeof token === "string" ? token : undefined;
}

function branchToContextMessages(entries: readonly SessionEntry[]): AgentMessage[] {
	const messages: AgentMessage[] = [];
	for (const entry of entries) {
		if (entry.type === "message") {
			messages.push(entry.message);
		} else if (entry.type === "custom_message") {
			messages.push({
				role: "custom",
				customType: entry.customType,
				content: entry.content ?? [],
				display: entry.display,
				...(entry.details === undefined ? {} : { details: entry.details }),
				timestamp: Date.parse(entry.timestamp) || Date.now(),
			});
		} else if (entry.type === "compaction") {
			messages.push({
				role: "compactionSummary",
				summary: entry.summary,
				tokensBefore: entry.tokensBefore,
				timestamp: Date.parse(entry.timestamp) || Date.now(),
			});
		} else if (entry.type === "branch_summary") {
			messages.push({
				role: "branchSummary",
				summary: entry.summary,
				fromId: entry.fromId,
				timestamp: Date.parse(entry.timestamp) || Date.now(),
			});
		}
	}
	return messages;
}

/** Whether an appended durable entry produced the given message_end payload (possibly a clone). */
function durableEntryMatchesMessage(entry: EntryRecord, message: unknown): boolean {
	if (entry.kind === "tui.custom-message") {
		const data = entry.data;
		if (typeof data !== "object" || data === null || Array.isArray(data)) return false;
		const record = data as { customType?: unknown; display?: unknown; details?: unknown };
		if (typeof record.customType !== "string" || record.display !== true) return false;
		const source = entry.model?.[0];
		if (source === undefined) return false;
		const content = (source as { content?: unknown }).content;
		if (typeof content !== "string" && !Array.isArray(content)) return false;
		const candidate = message as {
			role?: unknown;
			customType?: unknown;
			content?: unknown;
			display?: unknown;
			details?: unknown;
		};
		return (
			candidate.role === "custom" &&
			candidate.customType === record.customType &&
			candidate.display === true &&
			sameJson(candidate.content, content) &&
			sameJson(candidate.details, record.details)
		);
	}
	const source = entry.model?.[0];
	if (source === undefined) return false;
	const role = (source as { role?: unknown }).role;
	if (role === "system") return false;
	const candidate = message as { role?: unknown; content?: unknown };
	if (candidate.role !== role) return false;
	if (role === "user" && typeof (source as { content?: unknown }).content === "string") {
		return sameJson(candidate.content, [{ type: "text", text: (source as { content: string }).content }]);
	}
	return sameJson(source, message);
}

function sameJson(left: unknown, right: unknown): boolean {
	try {
		return JSON.stringify(left) === JSON.stringify(right);
	} catch {
		return false;
	}
}

function isConversationBusyError(error: unknown): boolean {
	if (error instanceof ConversationBusy) return true;
	return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "ConversationBusy";
}

function errorMessageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function buildInputContent(text: string, images: readonly ImageContent[] | undefined): UserInput {
	if (images === undefined || images.length === 0) return text;
	return [{ type: "text", text }, ...images];
}

function splitContent(content: string | readonly (TextContent | ImageContent)[]): {
	text: string;
	images: ImageContent[] | undefined;
} {
	if (typeof content === "string") return { text: content, images: undefined };
	const textParts: string[] = [];
	const images: ImageContent[] = [];
	for (const part of content) {
		if (part.type === "text") textParts.push(part.text);
		else images.push(part);
	}
	return { text: textParts.join("\n"), images: images.length === 0 ? undefined : images };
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

function cloneArguments(input: Record<string, unknown>): Record<string, unknown> {
	try {
		return structuredClone(input) as Record<string, unknown>;
	} catch {
		return { ...input };
	}
}

function serializeInput(input: Record<string, unknown>): string | undefined {
	try {
		return JSON.stringify(input);
	} catch {
		return undefined;
	}
}

function contentText(message: { content?: unknown }): string {
	const content = message.content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { type: "text"; text: string } =>
				typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text",
		)
		.map((block) => block.text)
		.join("\n");
}
