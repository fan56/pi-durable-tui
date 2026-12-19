import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	ConversationBusy,
	type Submission,
	type SubmissionDraft,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { PromptOptions } from "../src/core/agent-session.ts";
import type {
	BoundaryContextPreview,
	SessionBoundaryDraft,
	ToolCallEvent,
	ToolCallEventResult,
	ToolInfo,
	ToolResultEvent,
	ToolResultEventResult,
} from "../src/core/extensions/types.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import {
	CODEMODE_REACHES_TOOLS,
	createDiscoveryTools,
	DISCOVERY_TOOL_EXPOSURE,
	TOOL_SEARCH_REACHES_TOOLS,
} from "../src/experimental/durable-tui/discovery-tools.ts";
import {
	createDurableTuiSession,
	createRuntimeSeam,
	type DurableFacadeRunState,
	type DurableRuntimeSeamDeps,
	type DurableTuiSession,
	MAX_CONSECUTIVE_CONTINUATIONS,
} from "../src/experimental/durable-tui/durable-agent-session.ts";

vi.mock("../src/utils/sleep.ts", () => ({
	sleep: async () => undefined,
}));

vi.mock("../src/core/compaction/compaction.ts", () => ({
	prepareCompaction: vi.fn(() => ({ firstKeptEntryId: "m1", tokensBefore: 42 })),
}));

const h = vi.hoisted(() => ({
	session: undefined as unknown,
	root: undefined as unknown,
	harness: undefined as unknown,
	services: undefined as unknown,
	sessionManager: undefined as unknown,
	watchCallback: undefined as ((call: unknown) => void) | undefined,
	location: {
		cwd: "/tmp/pi-durable-tui-facade-tools-test/project",
		directory: "/tmp/pi-durable-tui-facade-tools-test/session",
		database: "/tmp/pi-durable-tui-facade-tools-test/session/session.sqlite",
		id: "location-1",
		created: true,
		release: vi.fn(async () => undefined),
	},
	registry: {
		/** Extensions the facade installed, in install order (replace-by-name like the real registry). */
		installedExtensions: [] as Array<{ name: string; tools?: readonly unknown[] }>,
		install: vi.fn((extension: { name: string; tools?: readonly unknown[] }) => {
			const index = h.registry.installedExtensions.findIndex((installed) => installed.name === extension.name);
			if (index === -1) h.registry.installedExtensions.push(extension);
			else h.registry.installedExtensions[index] = extension;
		}),
		subscribe: vi.fn(),
		snapshot: vi.fn(() => ({ tools: () => [] as unknown[] })),
	},
}));

vi.mock("@earendil-works/pi-durable", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-durable")>();
	return { ...actual, Harness: { open: vi.fn(async () => h.harness) } };
});
vi.mock("@earendil-works/pi-durable/storage/sqlite/node", () => ({
	openNodeSqliteStorage: vi.fn(async () => ({})),
}));
vi.mock("../src/core/agent-session-services.ts", () => ({
	createAgentSessionServices: vi.fn(async () => h.services),
	createAgentSessionFromServices: vi.fn(async () => ({ session: h.session, extensionsResult: {} })),
}));
vi.mock("../src/core/session-manager.ts", () => ({
	SessionManager: { inMemory: vi.fn(() => h.sessionManager) },
}));
vi.mock("../src/experimental/durable-tui/harness-setup.ts", () => ({
	configureHarnessHttp: vi.fn(),
	createCodingRegistry: vi.fn(() => h.registry),
	createHarnessSettings: vi.fn(() => ({})),
	ExecutionEnvs: class {
		env = {};
		async cleanup(): Promise<void> {}
	},
	findInitialAgentModel: vi.fn(async () => ({
		model: undefined,
		thinkingLevel: undefined,
		fallbackMessage: undefined,
	})),
}));
vi.mock("../src/experimental/durable-tui/session-location.ts", () => ({
	selectTuiSession: vi.fn(async () => h.location),
	selectTuiSessionById: vi.fn(async () => h.location),
}));
vi.mock("../src/experimental/durable-tui/session-meta.ts", () => ({
	readMeta: vi.fn(async () => ({})),
	setCurrentTuiSessionId: vi.fn(),
	updateMeta: vi.fn(async () => undefined),
	writeInitialMeta: vi.fn(async () => undefined),
}));
/** Names the (mocked) tool bridge last mirrored; tests may seed it. */
const bridgeMirroredToolNames = new Set<string>();
vi.mock("../src/experimental/durable-tui/tool-bridge.ts", () => ({
	createStableToolBridge: vi.fn(() => ({
		sync: vi.fn(),
		knownToolNames: new Set<string>(),
		mirroredToolNames: bridgeMirroredToolNames,
	})),
}));
vi.mock("../src/experimental/durable-tui/transcript-rebuild.ts", () => ({
	rebuildTranscript: vi.fn(() => ({ fileEntries: [], idMap: new Map(), stats: { mapped: 0, skipped: 0 } })),
}));

type FakeEntry = { id: string; type: string; customType?: string; data?: unknown; [key: string]: unknown };
type FakeRunner = {
	runtime: {
		sendMessage: ReturnType<typeof vi.fn>;
		sendUserMessage: ReturnType<typeof vi.fn>;
		appendEntry: ReturnType<typeof vi.fn>;
		getAllTools: () => unknown;
		getActiveTools: () => unknown;
		setActiveTools: (toolNames: string[]) => void;
	};
	emit: ReturnType<typeof vi.fn>;
	emitError: ReturnType<typeof vi.fn>;
	emitToolCall: ReturnType<typeof vi.fn>;
	emitToolResult: ReturnType<typeof vi.fn>;
	getCommand: ReturnType<typeof vi.fn>;
	hasHandlers: ReturnType<typeof vi.fn>;
	emitBoundary: ReturnType<typeof vi.fn>;
	hasUI: () => boolean;
	getUIContext: () => { notify: ReturnType<typeof vi.fn> };
};

const emptyPreview = {
	contextEntries: [],
	contextMessages: [],
	llmMessages: [],
	pendingMessages: [],
	canContinue: false,
};

class FakeFacadeSession {
	entries = new Map<string, FakeEntry>();
	_steeringMessages: string[] = [];
	_followUpMessages: string[] = [];
	_entryIdsByMessage = new WeakMap<object, string>();
	_entryCount = 0;
	isIdle = true;
	isCompacting = false;
	model: unknown = undefined;
	promptTemplates: readonly unknown[] = [];
	stableInfos: ToolInfo[] = [];
	_emit = vi.fn();
	_emitQueueUpdate = vi.fn();
	_handleAgentEvent = vi.fn(async (event: unknown) => {
		if (typeof event === "object" && event !== null && (event as { type?: unknown }).type === "message_end") {
			const message = (event as { message?: unknown }).message;
			if (typeof message === "object" && message !== null) {
				this._entryCount++;
				this._entryIdsByMessage.set(message, `session-${this._entryCount}`);
			}
		}
	});
	_tryExecuteExtensionCommand = vi.fn(async (_text: string) => false);
	_runInputHandlers = vi.fn(async (text: string) => ({ text, images: undefined }));
	dispose = vi.fn(async () => undefined);
	sessionManager = h.sessionManager;
	extensionRunner: FakeRunner;
	constructor() {
		this.extensionRunner = {
			runtime: {
				sendMessage: vi.fn(),
				sendUserMessage: vi.fn(),
				appendEntry: vi.fn(),
				getAllTools: () => [],
				getActiveTools: () => [],
				setActiveTools: () => {},
			},
			emit: vi.fn(async () => undefined),
			emitError: vi.fn(),
			emitToolCall: vi.fn(async () => undefined),
			emitToolResult: vi.fn(async () => undefined),
			getCommand: vi.fn(() => undefined),
			hasHandlers: vi.fn(() => false),
			emitBoundary: vi.fn(async () => ({ ...emptyPreview, entries: [], continue: false, valid: true })),
			hasUI: () => false,
			getUIContext: () => ({ notify: vi.fn() }),
		};
	}
	_refreshToolRegistry(): void {}
	getActiveToolNames(): string[] {
		return [];
	}
	getAllTools(): ToolInfo[] {
		return this.stableInfos;
	}
	getToolDefinition(): undefined {
		return undefined;
	}
	get pendingMessageCount(): number {
		return this._steeringMessages.length + this._followUpMessages.length;
	}
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}
	getFollowUpMessages(): readonly string[] {
		return this._followUpMessages;
	}
	clearQueue(): { steering: string[]; followUp: string[] } {
		const steering = [...this._steeringMessages];
		const followUp = [...this._followUpMessages];
		this._steeringMessages = [];
		this._followUpMessages = [];
		this._emitQueueUpdate();
		return { steering, followUp };
	}
	getContextUsage(): { tokens: number } {
		return { tokens: 42 };
	}
	abort(): void {}
}

const durableTools = [
	{ name: "read", description: "durable read", parameters: { type: "object", properties: {} } },
	{ name: "orchestrator_handoff", description: "durable handoff", parameters: { type: "object", properties: {} } },
	{ name: "subagent", description: "durable subagent", parameters: { type: "object", properties: {} } },
] as unknown as ToolRegistration[];

/**
 * Real durable discovery tool registrations (from a fresh createDiscoveryTools
 * build), for fixtures that need `codemode` / `tool_search` in the agent's tool
 * set. Only the two model tools; the codemode extension's internal
 * `pi.codemode.models.*` tools stay out of the fixture.
 */
function discoveryFixtureTools(): ToolRegistration[] {
	const discovery = createDiscoveryTools();
	const pick = (extension: { tools?: readonly unknown[] }, name: string): ToolRegistration => {
		const tool = (extension.tools ?? []).find((candidate) => (candidate as { name: string }).name === name);
		if (tool === undefined) throw new Error(`discovery tool ${name} not registered`);
		return tool as ToolRegistration;
	};
	return [pick(discovery.codemode, "codemode"), pick(discovery.toolSearch, "tool_search")];
}

/** The tool names of the last `{ tools: { remove } }` configure the fake root recorded. */
function lastRemovedNames(root: { configure: ReturnType<typeof vi.fn> }): string[] {
	const calls = root.configure.mock.calls as Array<[{ tools?: { remove?: Array<{ name: string }> } }]>;
	const withRemovals = calls.filter(([change]) => change?.tools?.remove !== undefined);
	const last = withRemovals.at(-1);
	if (last === undefined) throw new Error("no tools remove configure recorded");
	return (last[0].tools?.remove ?? []).map((tool) => tool.name);
}

async function setupFacade(
	options: {
		stableInfos?: ToolInfo[];
		tools?: ToolRegistration[];
		/** Simulate a harness whose agent state has not exposed `callable` yet. */
		omitAgentCallable?: boolean;
		/** Boot an existing (resumed) conversation instead of a created one. */
		created?: boolean;
		/** The stored `pi.agent` tools filter the (mocked) doc read reports. */
		storedFilter?: { remove: string[] } | string[];
	} = {},
): Promise<{
	created: DurableTuiSession;
	session: FakeFacadeSession;
	runner: FakeRunner;
	root: {
		configure: ReturnType<typeof vi.fn>;
		agent: ReturnType<typeof vi.fn>;
		commit: ReturnType<typeof vi.fn>;
		submit: ReturnType<typeof vi.fn>;
		compact: ReturnType<typeof vi.fn>;
		entries: ReturnType<typeof vi.fn>;
		abort: ReturnType<typeof vi.fn>;
	};
	submitted: SubmissionDraft[];
	sessionManager: {
		appendCompaction: ReturnType<typeof vi.fn>;
		appendCustomEntry: ReturnType<typeof vi.fn>;
		appendCustomMessageEntry: ReturnType<typeof vi.fn>;
		getEntry: ReturnType<typeof vi.fn>;
		getBranch: ReturnType<typeof vi.fn>;
	};
	harness: { waitForTask: ReturnType<typeof vi.fn> };
}> {
	const tools = options.tools ?? durableTools;
	const toolState = { removed: [] as string[] };
	const entries = new Map<string, FakeEntry>();
	const sessionManager = {
		appendCompaction: vi.fn((summary: string, firstKeptEntryId: string | null, tokensBefore: number) => {
			const id = `compaction-${entries.size + 1}`;
			entries.set(id, {
				type: "compaction",
				id,
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				summary,
				firstKeptEntryId: firstKeptEntryId ?? id,
				tokensBefore,
			});
			return id;
		}),
		appendCustomEntry: vi.fn((customType: string, data?: unknown) => {
			const id = `custom-${entries.size + 1}`;
			entries.set(id, { id, type: "custom", customType, data });
			return id;
		}),
		appendCustomMessageEntry: vi.fn((customType: string, content: unknown, display: boolean, details?: unknown) => {
			const id = `message-${entries.size + 1}`;
			entries.set(id, { id, type: "custom_message", customType, content, display, details });
			return id;
		}),
		getEntry: vi.fn((id: string) => entries.get(id)),
		getBranch: vi.fn(() => [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "",
				message: { role: "assistant", content: [{ type: "text", text: "done" }] },
			},
			...[...entries.values()].map((entry) => {
				if (entry.type === "custom_message") {
					return {
						type: "custom_message",
						id: entry.id,
						parentId: "m1",
						timestamp: "2026-01-01T00:00:00.000Z",
						customType: entry.customType,
						content: entry.content,
						display: entry.display,
						...(entry.details === undefined ? {} : { details: entry.details }),
					};
				}
				return entry;
			}),
		]),
	};
	h.sessionManager = sessionManager;
	const runner = new FakeRunnerImpl();
	const session = new FakeFacadeSession();
	session.extensionRunner = runner;
	session.stableInfos = options.stableInfos ?? [];
	h.session = session;
	const submitted: SubmissionDraft[] = [];
	const submission = {
		id: "sub-1",
		status: vi.fn(async () => ({})),
		wait: vi.fn(async () => ({})),
		abort: vi.fn(async () => "aborted" as const),
	};
	let submissionCount = 0;
	const root = {
		id: "conv-1",
		configure: vi.fn(async (change: { tools?: { remove?: readonly { name: string }[] } }) => {
			if (change.tools?.remove !== undefined) toolState.removed = change.tools.remove.map((tool) => tool.name);
		}),
		// The `pi.agent` doc read: the callback reads the doc and returns the
		// stored tools filter, like the real commit resolves to.
		commit: vi.fn(async (change: (tx: { doc: (token: unknown, id: string) => Promise<unknown> }) => unknown) =>
			change({ doc: async () => ({ tools: options.storedFilter }) }),
		),
		agent: vi.fn(async () => ({
			model: undefined,
			thinkingLevel: undefined,
			// Durable's resolveAgent keeps deferred tools off the model face.
			tools: tools.filter(
				(tool) => (tool as { deferred?: unknown }).deferred !== true && !toolState.removed.includes(tool.name),
			),
			// Durable resolves `callable` among the enabled tools that do not
			// declare themselves model-only (callers: ["model"]).
			...(options.omitAgentCallable
				? {}
				: {
						callable: tools.filter((tool) => {
							if ((tool as { deferred?: unknown }).deferred === true) return false;
							if (toolState.removed.includes(tool.name)) return false;
							const callers = (tool as { callers?: readonly string[] }).callers;
							return callers === undefined || callers.includes("tools");
						}),
					}),
		})),
		context: vi.fn(async () => ({ entries: [] })),
		watch: vi.fn(async () => ({
			start: vi.fn((callback: (call: unknown) => void) => {
				h.watchCallback = callback;
			}),
			stop: vi.fn(async () => undefined),
		})),
		submit: vi.fn(async (draft: SubmissionDraft, _context: Context) => {
			submitted.push(draft);
			submissionCount++;
			return { ...submission, id: `sub-${submissionCount}` } as unknown as Submission;
		}),
		abort: vi.fn(async () => undefined),
		compact: vi.fn(async () => "task-1"),
		entries: vi.fn(async () => ({ items: [] })),
	};
	const harness = {
		root: vi.fn(async () => root),
		close: vi.fn(async () => undefined),
		resume: vi.fn(),
		waitForTask: vi.fn(async () => ({ state: { outcome: { status: "completed" } } })),
	};
	const services = {
		cwd: h.location.cwd,
		agentDir: h.location.directory,
		modelRuntime: { getModel: vi.fn(() => undefined) },
		settingsManager: {
			getRetrySettings: vi.fn(() => ({ maxRetries: 1 })),
			getCompactionSettings: vi.fn(() => ({})),
		},
		resourceLoader: {
			getSkills: vi.fn(() => ({ skills: [], diagnostics: [] })),
			getPrompts: vi.fn(() => ({ prompts: [], diagnostics: [] })),
		},
		diagnostics: [],
	};
	h.root = root;
	h.harness = harness;
	h.services = services;
	// The registry snapshot: the fixture's tool pairs (standing in for the
	// coding tools createCodingRegistry installs) plus the extensions the
	// facade itself installed, in install order. The real Subagent extension is
	// excluded: its `subagent` tool is what the fixture's synthetic pair stands
	// in for, and the fixture's fake agent() only knows fixture objects.
	h.registry.snapshot.mockImplementation(() => ({
		tools: () => [
			...tools.map((tool) => ({ extension: { name: "test" }, tool })),
			...h.registry.installedExtensions
				.filter((installed) => installed.name !== "subagent")
				.flatMap((installed) => (installed.tools ?? []).map((tool) => ({ extension: installed, tool }))),
		],
	}));
	// Boot mode: `created: false` resumes, which is what exercises the stored
	// filter merge; `created` resets the shared location for the next test.
	h.location.created = options.created ?? true;
	const created = await createDurableTuiSession({ cwd: h.location.cwd, continueSession: false });
	await vi.waitFor(() => expect(root.agent).toHaveBeenCalled());
	return {
		created,
		session,
		runner,
		root,
		submitted,
		sessionManager,
		harness,
	};
}

class FakeRunnerImpl implements FakeRunner {
	runtime: FakeRunner["runtime"] = {
		sendMessage: vi.fn(),
		sendUserMessage: vi.fn(),
		appendEntry: vi.fn(),
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools: () => {},
	};
	emit = vi.fn(async () => undefined);
	emitError = vi.fn();
	emitToolCall = vi.fn(async () => undefined);
	emitToolResult = vi.fn(async () => undefined);
	getCommand = vi.fn(() => undefined);
	hasHandlers = vi.fn(() => false);
	emitBoundary = vi.fn(async () => ({ ...emptyPreview, entries: [], continue: false, valid: true }));
	hasUI = (): boolean => false;
	getUIContext = (): { notify: ReturnType<typeof vi.fn> } => ({ notify: vi.fn() });
}

async function driveRun(runner: FakeRunner, onEvents?: () => void): Promise<void> {
	const callback = h.watchCallback;
	if (callback === undefined) throw new Error("watch callback not captured");
	const view = (docs: Record<string, unknown>) => ({ docs, entries: [] });
	callback({ kind: "value", value: view({}) });
	callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
	callback({ kind: "value", value: view({}) });
	if (onEvents !== undefined) onEvents();
	await vi.waitFor(() => expect(runner.emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: false }));
}

beforeEach(() => {
	vi.clearAllMocks();
	h.watchCallback = undefined;
	h.registry.installedExtensions.length = 0;
	bridgeMirroredToolNames.clear();
});

describe("durable-tui runtime seam: item 1 regressions", () => {
	function createSeam(options: { submitImpl?: () => Promise<never> } = {}) {
		const submitted: SubmissionDraft[] = [];
		const submission = { id: "sub-1", wait: vi.fn(async () => ({})), status: vi.fn(), abort: vi.fn() };
		const submit = vi.fn(async (draft: SubmissionDraft, _context: Context) => {
			submitted.push(draft);
			if (options.submitImpl !== undefined) return options.submitImpl();
			return submission as unknown as Submission;
		});
		const emitError = vi.fn();
		const runState: DurableFacadeRunState = {
			running: false,
			compacting: false,
			abortRequested: false,
			runStarts: 0,
		};
		const deps: DurableRuntimeSeamDeps = {
			root: { submit } as unknown as DurableRuntimeSeamDeps["root"],
			context: BACKGROUND_CONTEXT,
			extensionRunner: {
				emitToolCall: vi.fn(async (_event: ToolCallEvent): Promise<ToolCallEventResult | undefined> => undefined),
				emitToolResult: vi.fn(
					async (_event: ToolResultEvent): Promise<ToolResultEventResult | undefined> => undefined,
				),
				emitError,
			} as unknown as DurableRuntimeSeamDeps["extensionRunner"],
			prompt: vi.fn(async (_text: string, _options?: PromptOptions): Promise<void> => undefined),
			runState,
			steeringMessages: [],
			followUpMessages: [],
			emitQueueUpdate: vi.fn(),
			recordTitle: vi.fn(),
			pendingQueuedInputs: [],
			reportError: vi.fn(),
		};
		const seam = createRuntimeSeam(deps);
		return { seam, submit, submitted, emitError, runState };
	}

	test("sendMessage context-only path writes the durable record without recordVisibleCustomMessage", async () => {
		const harness = createSeam();

		await expect(harness.seam.sendMessage({ customType: "ctx", content: "note" })).resolves.toBeUndefined();

		expect(harness.submit).toHaveBeenCalledWith(
			{
				type: "write",
				entry: {
					kind: "tui.custom-message",
					data: { customType: "ctx" },
					model: [{ role: "user", content: "note", timestamp: expect.any(Number) }],
				},
			},
			BACKGROUND_CONTEXT,
		);
	});

	test("sendMessage busy context-only path writes the durable record without recordVisibleCustomMessage", async () => {
		const harness = createSeam();
		harness.runState.running = true;

		await expect(
			harness.seam.sendMessage({ customType: "ctx", content: "busy note" }, { triggerTurn: false }),
		).resolves.toBeUndefined();

		expect(harness.submit).toHaveBeenCalledWith(
			{
				type: "write",
				entry: {
					kind: "tui.custom-message",
					data: { customType: "ctx" },
					model: [{ role: "user", content: "busy note", timestamp: expect.any(Number) }],
				},
			},
			BACKGROUND_CONTEXT,
		);
	});

	test("persistCustomEntry failure goes to extensionRunner.emitError with the append_entry event", async () => {
		const harness = createSeam({
			submitImpl: async () => {
				throw new Error("disk full");
			},
		});

		await expect(harness.seam.persistCustomEntry({ customType: "ext.note" })).resolves.toBeUndefined();

		expect(harness.emitError).toHaveBeenCalledWith({
			extensionPath: "<runtime>",
			event: "append_entry",
			error: "disk full",
		});
	});
});

describe("durable-tui facade tools", () => {
	test("getAllTools returns complete ToolInfo with bridged metadata and synthetic builtin sources", async () => {
		const stableInfos = [
			{
				name: "read",
				description: "stable read",
				parameters: { type: "object" },
				exposure: "direct",
				promptGuidelines: ["read guide"],
				sourceInfo: createSyntheticSourceInfo("builtin:read", { source: "builtin" }),
			},
			{
				name: "orchestrator_handoff",
				description: "stable handoff",
				parameters: { type: "object" },
				outputSchema: { type: "object" },
				promptGuidelines: ["handoff guide"],
				exposure: "model-only",
				namespace: { name: "orchestrator" },
				annotations: { readOnly: true },
				sourceInfo: {
					path: "/ext/orchestrator.ts",
					source: "local",
					scope: "user",
					origin: "top-level",
				},
			},
		] as unknown as ToolInfo[];
		const { created, runner } = await setupFacade({ stableInfos });

		const tools = created.session.getAllTools();
		expect(runner.runtime.getAllTools()).toEqual(tools);
		const byName = new Map(tools.map((tool) => [tool.name, tool]));

		const read = byName.get("read");
		expect(read).toMatchObject({
			name: "read",
			description: "durable read",
			parameters: durableTools[0]?.parameters,
			exposure: "direct",
			sourceInfo: { path: "builtin:read", source: "builtin", scope: "temporary", origin: "top-level" },
		});
		expect(read?.promptGuidelines).toBeUndefined();

		const handoff = byName.get("orchestrator_handoff");
		expect(handoff).toMatchObject({
			name: "orchestrator_handoff",
			description: "durable handoff",
			parameters: durableTools[1]?.parameters,
			outputSchema: { type: "object" },
			promptGuidelines: ["handoff guide"],
			exposure: "model-only",
			namespace: { name: "orchestrator" },
			annotations: { readOnly: true },
			sourceInfo: { path: "/ext/orchestrator.ts", source: "local", scope: "user", origin: "top-level" },
		});

		const subagent = byName.get("subagent");
		expect(subagent).toMatchObject({
			name: "subagent",
			exposure: "direct",
			sourceInfo: { path: "builtin:subagent", source: "builtin" },
		});
	});

	test("keeps precisely-mapped codemode/deferred bridged tools on the configured surface", async () => {
		// Ticket 020 A-WP5a: the bridge registers codemode exposures as
		// `callers: ["tools"]` and deferred as `deferred: true`, so both leave
		// the model face — but `pi.getAllTools()` reports configured tools,
		// active or not (the MCP extension derives its `listed` namespaces and
		// its `reachesTools` lookups from this surface). The facade re-attaches
		// stable metadata for the tools the bridge actually mirrored and skips
		// the ones it did not.
		const stableInfos = [
			{
				name: "mcp__server__codemode_tool",
				description: "stable codemode tool",
				parameters: { type: "object" },
				exposure: "codemode",
				namespace: { name: "mcp__server", description: "A server" },
				sourceInfo: { path: "/ext/mcp.ts", source: "local", scope: "user", origin: "top-level" },
			},
			{
				name: "mcp__server__deferred_tool",
				description: "stable deferred tool",
				parameters: { type: "object" },
				exposure: "deferred",
				sourceInfo: { path: "/ext/mcp.ts", source: "local", scope: "user", origin: "top-level" },
			},
			{
				name: "mcp__server__unbridged_tool",
				description: "filtered out, never mirrored",
				parameters: { type: "object" },
				exposure: "direct",
				sourceInfo: { path: "/ext/mcp.ts", source: "local", scope: "user", origin: "top-level" },
			},
		] as unknown as ToolInfo[];
		bridgeMirroredToolNames.add("mcp__server__codemode_tool");
		bridgeMirroredToolNames.add("mcp__server__deferred_tool");
		const { created, runner } = await setupFacade({ stableInfos });

		const tools = created.session.getAllTools();
		expect(runner.runtime.getAllTools()).toEqual(tools);
		const byName = new Map(tools.map((tool) => [tool.name, tool]));
		// Not in the model face (the active set), but on the configured surface.
		expect(created.session.getActiveToolNames()).not.toContain("mcp__server__codemode_tool");
		expect(byName.get("mcp__server__codemode_tool")).toMatchObject({
			name: "mcp__server__codemode_tool",
			description: "stable codemode tool",
			exposure: "codemode",
			namespace: { name: "mcp__server", description: "A server" },
			sourceInfo: { path: "/ext/mcp.ts", source: "local", scope: "user", origin: "top-level" },
		});
		expect(byName.get("mcp__server__deferred_tool")).toMatchObject({ exposure: "deferred" });
		// A stable tool the bridge did not mirror stays off the durable surface.
		expect(byName.has("mcp__server__unbridged_tool")).toBe(false);
	});

	test("setActiveToolsByName removes tools and re-enables them on a later call", async () => {
		const { created, runner, root } = await setupFacade();
		expect(created.session.getActiveToolNames()).toEqual(["read", "orchestrator_handoff", "subagent"]);
		expect(runner.runtime.getActiveTools()).toEqual(["read", "orchestrator_handoff", "subagent"]);
		root.configure.mockClear();

		runner.runtime.setActiveTools(["read", "subagent"]);
		await vi.waitFor(() => expect(created.session.getActiveToolNames()).toEqual(["read", "subagent"]));
		// The discovery tools are registered but inactive, so they join the
		// removal list of every active-set change that does not name them.
		expect(lastRemovedNames(root)).toEqual(["orchestrator_handoff", "codemode", "tool_search"]);

		runner.runtime.setActiveTools(["read", "orchestrator_handoff", "subagent"]);
		await vi.waitFor(() =>
			expect(created.session.getActiveToolNames()).toEqual(["read", "orchestrator_handoff", "subagent"]),
		);
		// Re-enabling `orchestrator_handoff` drops it from the removals while the
		// discovery tools stay default-removed.
		expect(lastRemovedNames(root)).toEqual(["codemode", "tool_search"]);
	});

	test("getCallableToolNames excludes model-only tools while getActiveToolNames keeps them", async () => {
		const tools = [
			durableTools[0],
			{ ...durableTools[1], callers: ["model"] },
			durableTools[2],
		] as unknown as ToolRegistration[];
		const { created } = await setupFacade({ tools });

		expect(created.session.getActiveToolNames()).toEqual(["read", "orchestrator_handoff", "subagent"]);
		expect(created.session.getCallableToolNames()).toEqual(["read", "subagent"]);
	});

	test("setActiveToolsByName refreshes the callable cache along with the active set", async () => {
		const tools = [
			durableTools[0],
			{ ...durableTools[1], callers: ["model"] },
			durableTools[2],
		] as unknown as ToolRegistration[];
		const { created, runner } = await setupFacade({ tools });
		expect(created.session.getCallableToolNames()).toEqual(["read", "subagent"]);

		// Removing the direct `subagent` tool must also drop it from the
		// callable surface once the activation change settles.
		runner.runtime.setActiveTools(["read", "subagent"]);
		await vi.waitFor(() => expect(created.session.getActiveToolNames()).toEqual(["read", "subagent"]));
		expect(created.session.getCallableToolNames()).toEqual(["read", "subagent"]);

		// Activating the model-only tool widens the active set but never the
		// script-callable surface.
		runner.runtime.setActiveTools(["read", "orchestrator_handoff"]);
		await vi.waitFor(() => expect(created.session.getActiveToolNames()).toEqual(["read", "orchestrator_handoff"]));
		expect(created.session.getCallableToolNames()).toEqual(["read"]);
	});

	test("getCallableToolNames reports an empty surface while the callable cache has not resolved", async () => {
		const { created } = await setupFacade({ omitAgentCallable: true });

		expect(created.session.getActiveToolNames()).toEqual(["read", "orchestrator_handoff", "subagent"]);
		// Unresolved callable state must not degrade into the model-visible
		// active list: scripts resolve nothing until the cache is populated.
		expect(created.session.getCallableToolNames()).toEqual([]);
	});
});

describe("durable-tui discovery tools (ticket 020 A-WP4)", () => {
	test("installs the discovery extensions after the facade's base registry install", async () => {
		await setupFacade();

		// The mocked createCodingRegistry hides the in-registry installs, so the
		// observed order starts at the facade's own first install (Subagent).
		// createCodingRegistry installs `pi-context-events` before returning, so
		// "after Subagent" is also "after pi-context-events". The durable
		// tool-search EXTENSION is named "tool-search"; its TOOL is "tool_search".
		const names = h.registry.install.mock.calls.map(([extension]) => (extension as { name: string }).name);
		expect(names.slice(0, 3)).toEqual(["subagent", "codemode", "tool-search"]);
	});

	test("getAllTools reports the discovery tools with model-only exposure and the verbatim reachesTools contracts", async () => {
		const { created, runner } = await setupFacade();

		const tools = created.session.getAllTools();
		expect(runner.runtime.getAllTools()).toEqual(tools);
		const codemode = tools.find((info) => info.name === "codemode");
		const toolSearch = tools.find((info) => info.name === "tool_search");
		expect(codemode).toBeDefined();
		expect(toolSearch).toBeDefined();

		// Exposure and the exact contract function objects (ticket 020 G4/U-9):
		// wrong values would only make the MCP extension over- or under-wait.
		expect(codemode?.exposure).toBe(DISCOVERY_TOOL_EXPOSURE);
		expect(codemode?.reachesTools).toBe(CODEMODE_REACHES_TOOLS);
		expect(codemode?.reachesTools?.({})).toEqual([]);
		expect(toolSearch?.exposure).toBe(DISCOVERY_TOOL_EXPOSURE);
		expect(toolSearch?.reachesTools).toBe(TOOL_SEARCH_REACHES_TOOLS);
		expect(toolSearch?.reachesTools?.({})).toBe("all");
		expect(codemode?.sourceInfo).toMatchObject({ path: "builtin:codemode", source: "builtin" });
		expect(toolSearch?.sourceInfo).toMatchObject({ path: "builtin:tool_search", source: "builtin" });

		// The codemode extension's internal script tools carry no discovery metadata.
		expect(tools.some((info) => info.name.startsWith("pi.codemode.models."))).toBe(false);
	});

	test("the discovery tools are not in the default provision set", async () => {
		const [codemodeRegistration, toolSearchRegistration] = discoveryFixtureTools();
		const { created, root } = await setupFacade({
			tools: [...durableTools, codemodeRegistration, toolSearchRegistration],
		});

		// Registered but inactive (upstream `defaultActive: false` parity), so
		// model requests carry neither declaration until MCP activates them.
		expect(created.session.getActiveToolNames()).toEqual(["read", "orchestrator_handoff", "subagent"]);
		expect(created.session.getCallableToolNames()).toEqual(["read", "orchestrator_handoff", "subagent"]);

		// The boot configure wrote exactly the discovery default removal.
		expect(lastRemovedNames(root)).toEqual(["codemode", "tool_search"]);
	});

	test("setActiveToolsByName puts an activated discovery tool into the provision set", async () => {
		const [codemodeRegistration, toolSearchRegistration] = discoveryFixtureTools();
		const { created, runner, root } = await setupFacade({
			tools: [...durableTools, codemodeRegistration, toolSearchRegistration],
		});

		runner.runtime.setActiveTools(["read", "orchestrator_handoff", "subagent", "codemode"]);
		await vi.waitFor(() =>
			expect(created.session.getActiveToolNames()).toEqual(["read", "orchestrator_handoff", "subagent", "codemode"]),
		);
		expect(runner.runtime.getActiveTools()).toEqual(["read", "orchestrator_handoff", "subagent", "codemode"]);
		// Model-only tools never widen the script-callable surface, and the
		// still-inactive tool_search stays removed.
		expect(created.session.getCallableToolNames()).toEqual(["read", "orchestrator_handoff", "subagent"]);
		expect(lastRemovedNames(root)).toEqual(["tool_search"]);
	});

	test("a fake ensureDiscoveryActive consumer activates codemode through the extension runtime surface", async () => {
		const [codemodeRegistration, toolSearchRegistration] = discoveryFixtureTools();
		const { created, runner } = await setupFacade({
			tools: [...durableTools, codemodeRegistration, toolSearchRegistration],
		});

		// Mimics `ensureDiscoveryActive` (src/extensions/mcp/index.ts): read the
		// full configured surface through the runner (what `pi.getAllTools()`
		// resolves to), require a truthy `reachesTools`, then extend the active
		// set with `pi.setActiveTools(...)`.
		const surface = runner.runtime.getAllTools() as ToolInfo[];
		const hasReachingTool = (name: string) => surface.some((tool) => tool.name === name && tool.reachesTools);
		expect(hasReachingTool("codemode")).toBe(true);
		expect(hasReachingTool("tool_search")).toBe(true);

		runner.runtime.setActiveTools([...(runner.runtime.getActiveTools() as string[]), "codemode"]);
		await vi.waitFor(() => expect(runner.runtime.getActiveTools()).toContain("codemode"));
		expect(created.session.getActiveToolNames()).toContain("codemode");
	});
});

describe("durable-tui facade compaction events", () => {
	test("compact emits session_compact once on success", async () => {
		const { created, session, runner, root, sessionManager } = await setupFacade();
		session.model = { provider: "test", id: "model" };
		root.entries.mockResolvedValueOnce({
			items: [
				{
					id: "durable-compaction-1",
					kind: "pi.compaction",
					model: [
						{
							role: "user",
							content: [{ type: "text", text: "<summary>Summary text</summary>" }],
							timestamp: 1,
						},
					],
					data: { reason: "manual" },
				},
			],
		});

		const result = await created.session.compact("please summarize");

		expect(result.summary).toBe("Summary text");
		expect(sessionManager.appendCompaction).toHaveBeenCalledWith("Summary text", null, 42);
		expect(runner.emit).toHaveBeenCalledTimes(1);
		expect(runner.emit).toHaveBeenCalledWith({
			type: "session_compact",
			compactionEntry: expect.objectContaining({
				type: "compaction",
				summary: "Summary text",
				firstKeptEntryId: "compaction-1",
				tokensBefore: 42,
			}),
			fromExtension: false,
			reason: "manual",
			willRetry: false,
		});
	});

	test("compact emits session_compact_failed once on failure", async () => {
		const { created, session, runner, root } = await setupFacade();
		session.model = { provider: "test", id: "model" };
		root.compact.mockRejectedValueOnce(new Error("boom"));

		await expect(created.session.compact("please summarize")).rejects.toThrow("boom");

		expect(runner.emit).toHaveBeenCalledTimes(1);
		expect(runner.emit).toHaveBeenCalledWith({
			type: "session_compact_failed",
			reason: "manual",
			errorMessage: "Compaction failed: boom",
			aborted: false,
			willRetry: false,
			fromExtension: false,
		});
	});

	test("resolves compaction heads through cloned adapter messages", async () => {
		const { sessionManager } = await setupFacade();
		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		const messageEntry = {
			id: "durable-entry-1",
			kind: "pi.assistant",
			model: [
				{
					role: "assistant",
					content: [{ type: "text", text: "earlier answer" }],
					timestamp: 10,
				},
			],
		};
		const liveDocs = { "pi.live": { run: {} } };
		callback({ kind: "value", value: { docs: {}, entries: [] } });
		callback({ kind: "value", value: { docs: liveDocs, entries: [messageEntry] } });
		await vi.waitFor(() => expect(h.session).toBeDefined());
		callback({
			kind: "value",
			value: {
				docs: liveDocs,
				entries: [
					messageEntry,
					{
						id: "durable-compaction-1",
						kind: "pi.compaction",
						head: "durable-entry-1",
						data: { reason: "threshold" },
					},
				],
			},
		});

		await vi.waitFor(() => expect(sessionManager.appendCompaction).toHaveBeenCalledWith("", "session-1", 0));
	});
});

describe("durable-tui facade agent_before_settle", () => {
	test("aborted run skips the settle boundary and settles as aborted", async () => {
		const { created, runner, session } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		const view = (docs: Record<string, unknown>) => ({ docs, entries: [] });
		callback({ kind: "value", value: view({}) });
		callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
		await vi.waitFor(() => expect(created.session.isIdle).toBe(false));

		await created.session.abort();
		callback({ kind: "value", value: view({}) });

		await vi.waitFor(() => expect(runner.emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: true }));
		expect(runner.emitBoundary).not.toHaveBeenCalled();
		expect(created.session.isStreaming).toBe(false);
		expect(session._emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: true });
	});

	test("settles normally when no agent_before_settle handlers are registered", async () => {
		const { runner, session } = await setupFacade();

		await driveRun(runner);

		expect(runner.emitBoundary).not.toHaveBeenCalled();
		expect(session._emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
	});

	test("appends boundary entries through the custom-entry path before settling", async () => {
		const { runner, session, root, sessionManager } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [
				{ type: "custom", customType: "orchestrator:role", data: { role: "planner" } },
				{
					type: "custom_message",
					customType: "orchestrator:notice",
					content: "review now",
					display: false,
					details: { kind: "review" },
				},
			],
			continue: false,
			context: emptyPreview,
			valid: true,
		});

		await driveRun(runner);

		expect(runner.emitBoundary).toHaveBeenCalledWith(
			{ type: "agent_before_settle", outcome: "completed" },
			expect.any(Function),
		);
		expect(sessionManager.appendCustomEntry).toHaveBeenCalledWith("orchestrator:role", { role: "planner" });
		expect(sessionManager.appendCustomMessageEntry).toHaveBeenCalledWith("orchestrator:notice", "review now", false, {
			kind: "review",
		});
		expect(session._emit).toHaveBeenCalledWith({
			type: "entry_appended",
			entry: expect.objectContaining({ type: "custom", customType: "orchestrator:role" }),
		});
		expect(root.submit).toHaveBeenCalledWith(
			{
				type: "write",
				entry: {
					kind: "tui.custom-entry",
					data: { customType: "orchestrator:role", data: { role: "planner" } },
				},
			},
			BACKGROUND_CONTEXT,
		);
		expect(root.submit).toHaveBeenCalledWith(
			{
				type: "write",
				entry: {
					kind: "tui.custom-message",
					data: { customType: "orchestrator:notice", display: false, details: { kind: "review" } },
					model: [{ role: "user", content: "review now", timestamp: expect.any(Number) }],
				},
			},
			BACKGROUND_CONTEXT,
		);
		expect(runner.emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
	});

	test("continue: true without model context reports an error and settles without a new run", async () => {
		const { created, runner, session, root } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [{ type: "custom", customType: "orchestrator:role", data: { role: "planner" } }],
			continue: true,
			context: emptyPreview,
			valid: true,
		});

		await driveRun(runner);

		expect(runner.emitError).toHaveBeenCalledWith({
			extensionPath: "<boundary>",
			event: "agent_before_settle",
			error: "agent_before_settle requested continuation without runnable model context",
		});
		expect(root.submit.mock.calls.some(([draft]) => draft.type === "continue")).toBe(false);
		const inputDrafts = (root.submit.mock.calls as [SubmissionDraft, Context][]).filter(
			([draft]) => draft.type === "input",
		);
		expect(inputDrafts).toHaveLength(0);
		expect(runner.emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
		expect(session._emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
		expect(created.session.isStreaming).toBe(false);
	});

	test("continue: true after a model-context draft uses the durable continue submission", async () => {
		const { created, runner, root } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [
				{
					type: "custom_message",
					customType: "orchestrator:notice",
					content: "review now",
					display: false,
				},
			],
			continue: true,
			context: emptyPreview,
			valid: true,
		});

		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		const view = (docs: Record<string, unknown>) => ({ docs, entries: [] });
		callback({ kind: "value", value: view({}) });
		callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
		callback({ kind: "value", value: view({}) });

		await vi.waitFor(() => expect(root.submit).toHaveBeenCalledWith({ type: "continue" }, BACKGROUND_CONTEXT));
		expect(runner.emitError).not.toHaveBeenCalled();
		expect(runner.emit).not.toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
		expect(created.session.isStreaming).toBe(true);
	});

	test("continue: true with a pending queued input is allowed without a model-content draft", async () => {
		const { created, runner, session, root } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		session._followUpMessages.push("queued prompt");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [],
			continue: true,
			context: emptyPreview,
			valid: true,
		});

		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		const view = (docs: Record<string, unknown>) => ({ docs, entries: [] });
		callback({ kind: "value", value: view({}) });
		callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
		callback({ kind: "value", value: view({}) });

		await vi.waitFor(() => expect(root.submit).toHaveBeenCalledWith({ type: "continue" }, BACKGROUND_CONTEXT));
		expect(runner.emitError).not.toHaveBeenCalled();
		expect(runner.emit).not.toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
		expect(created.session.isStreaming).toBe(true);
	});

	test("boundary context preview computes canContinue from drafts and pending inputs", async () => {
		const { runner } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		let before: BoundaryContextPreview | undefined;
		let after: BoundaryContextPreview | undefined;
		runner.emitBoundary.mockImplementationOnce(
			async (_event: unknown, buildContext: (entries: SessionBoundaryDraft[]) => BoundaryContextPreview) => {
				before = buildContext([]);
				after = buildContext([{ type: "custom_message", customType: "ctx", content: "next", display: false }]);
				return { ...emptyPreview, entries: [], continue: false, valid: true };
			},
		);

		await driveRun(runner);

		expect(before?.canContinue).toBe(false);
		expect(after?.canContinue).toBe(true);
		expect(after?.llmMessages.at(-1)?.role).toBe("user");
	});

	test("consecutive continuations stop at the limit with an error and settle", async () => {
		const { runner, session, root } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockImplementation(async () => ({
			...emptyPreview,
			entries: [{ type: "custom_message", customType: "ctx", content: "again", display: false }],
			continue: true,
			valid: true,
		}));
		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		const view = (docs: Record<string, unknown>) => ({ docs, entries: [] });
		callback({ kind: "value", value: view({}) });

		const continueCalls = () =>
			(root.submit.mock.calls as [SubmissionDraft, Context][]).filter(([draft]) => draft.type === "continue").length;
		for (let index = 0; index < MAX_CONSECUTIVE_CONTINUATIONS; index++) {
			callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
			callback({ kind: "value", value: view({}) });
			await vi.waitFor(() => expect(continueCalls()).toBe(index + 1));
		}
		expect(runner.emit).not.toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
		expect(session._emit).not.toHaveBeenCalledWith({ type: "agent_settled", aborted: false });

		callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
		callback({ kind: "value", value: view({}) });

		await vi.waitFor(() => expect(runner.emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: false }));
		expect(continueCalls()).toBe(MAX_CONSECUTIVE_CONTINUATIONS);
		expect(runner.emitError).toHaveBeenCalledWith({
			extensionPath: "<boundary>",
			event: "agent_before_settle",
			error: `agent_before_settle continuation limit reached (${MAX_CONSECUTIVE_CONTINUATIONS})`,
		});
	});

	test("non-busy continuation submission failures are reported and settle", async () => {
		const { runner, session, root } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [{ type: "custom_message", customType: "ctx", content: "next", display: false }],
			continue: true,
			context: emptyPreview,
			valid: true,
		});
		const previous = root.submit.getMockImplementation() as
			| ((draft: SubmissionDraft, context: Context) => Promise<Submission>)
			| undefined;
		root.submit.mockImplementation(async (draft: SubmissionDraft, context: Context) => {
			if (draft.type === "continue") throw new Error("storage exploded");
			if (previous === undefined) throw new Error("missing default submit implementation");
			return previous(draft, context);
		});

		await driveRun(runner);

		expect(runner.emitError).toHaveBeenCalledWith({
			extensionPath: "<boundary>",
			event: "agent_before_settle",
			error: "agent_before_settle continuation failed: storage exploded",
		});
		expect(root.submit.mock.calls.some(([draft]) => draft.type === "input")).toBe(false);
		expect(runner.emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
		expect(session._emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
	});

	test("busy continuation falls back to a non-empty followUp input", async () => {
		const { created, runner, root } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [{ type: "custom_message", customType: "ctx", content: "next", display: false }],
			continue: true,
			context: emptyPreview,
			valid: true,
		});
		const previous = root.submit.getMockImplementation() as
			| ((draft: SubmissionDraft, context: Context) => Promise<Submission>)
			| undefined;
		root.submit.mockImplementation(async (draft: SubmissionDraft, context: Context) => {
			if (draft.type === "continue") {
				throw new ConversationBusy("conv-1" as unknown as ConstructorParameters<typeof ConversationBusy>[0]);
			}
			if (previous === undefined) throw new Error("missing default submit implementation");
			return previous(draft, context);
		});
		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		const view = (docs: Record<string, unknown>) => ({ docs, entries: [] });
		callback({ kind: "value", value: view({}) });
		callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
		callback({ kind: "value", value: view({}) });

		await vi.waitFor(() =>
			expect(root.submit).toHaveBeenCalledWith(
				{
					type: "input",
					content: "Continue.",
					whenBusy: "followUp",
					entry: {
						kind: "tui.custom-message",
						data: { customType: "durable-tui:continue", display: false },
					},
				},
				BACKGROUND_CONTEXT,
			),
		);
		expect(runner.emitError).not.toHaveBeenCalled();
		expect(runner.emit).not.toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
		expect(created.session.isStreaming).toBe(true);
	});

	test("display true boundary custom_message is materialized once and the durable echo is suppressed", async () => {
		const { created, runner, session, root, sessionManager } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [{ type: "custom_message", customType: "ctx", content: "shown", display: true }],
			continue: false,
			context: emptyPreview,
			valid: true,
		});

		await driveRun(runner);

		expect(sessionManager.appendCustomMessageEntry).toHaveBeenCalledTimes(1);
		expect(sessionManager.appendCustomMessageEntry).toHaveBeenCalledWith("ctx", "shown", true, undefined);
		const emitted = session._emit.mock.calls as [{ type?: string; message?: { customType?: string } }][];
		expect(
			emitted.filter(([event]) => event.type === "message_start" && event.message?.customType === "ctx"),
		).toHaveLength(1);
		expect(
			emitted.filter(([event]) => event.type === "message_end" && event.message?.customType === "ctx"),
		).toHaveLength(1);
		expect(emitted.some(([event]) => event.type === "entry_appended")).toBe(false);

		const writeDraft = (root.submit.mock.calls as [SubmissionDraft, Context][])
			.map(([draft]) => draft)
			.find((draft) => draft.type === "write" && draft.entry.kind === "tui.custom-message");
		if (writeDraft?.type !== "write") throw new Error("custom message write draft not found");
		const source = writeDraft.entry.model?.[0] as { timestamp: number } | undefined;
		if (source === undefined) throw new Error("custom message write model missing");
		const writeData = writeDraft.entry.data as { echoToken?: unknown };
		expect(typeof writeData.echoToken).toBe("string");

		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		callback({
			kind: "value",
			value: {
				docs: { "pi.live": { run: {} } },
				entries: [
					{
						id: "durable-custom-1",
						kind: "tui.custom-message",
						data: { customType: "ctx", display: true, echoToken: writeData.echoToken },
						model: [{ role: "user", content: "shown", timestamp: source.timestamp }],
					},
				],
			},
		});
		await vi.waitFor(() => expect(created.session.isStreaming).toBe(true));
		await new Promise((resolve) => setTimeout(resolve, 10));

		expect(sessionManager.appendCustomMessageEntry).toHaveBeenCalledTimes(1);
		const afterEcho = session._emit.mock.calls as [{ type?: string; message?: { customType?: string } }][];
		expect(
			afterEcho.filter(([event]) => event.type === "message_start" && event.message?.customType === "ctx"),
		).toHaveLength(1);
		expect(
			afterEcho.filter(([event]) => event.type === "message_end" && event.message?.customType === "ctx"),
		).toHaveLength(1);
		const ingested = session._handleAgentEvent.mock.calls as [
			{ type?: string; message?: { role?: string; customType?: string } },
		][];
		expect(
			ingested.filter(
				([event]) =>
					(event.type === "message_start" || event.type === "message_end") && event.message?.role === "custom",
			),
		).toHaveLength(0);
	});

	test("echo suppression matches only the token entry among identical messages", async () => {
		const { created, runner, session, root, sessionManager } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [{ type: "custom_message", customType: "ctx", content: "same", display: true }],
			continue: false,
			context: emptyPreview,
			valid: true,
		});

		await driveRun(runner);

		const writeDraft = (root.submit.mock.calls as [SubmissionDraft, Context][])
			.map(([draft]) => draft)
			.find((draft) => draft.type === "write" && draft.entry.kind === "tui.custom-message");
		if (writeDraft?.type !== "write") throw new Error("custom message write draft not found");
		const source = writeDraft.entry.model?.[0] as { timestamp: number } | undefined;
		if (source === undefined) throw new Error("custom message write model missing");
		const token = (writeDraft.entry.data as { echoToken?: unknown }).echoToken;
		if (typeof token !== "string") throw new Error("echo token missing");

		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		const beforeIngested = session._handleAgentEvent.mock.calls.length;
		callback({
			kind: "value",
			value: {
				docs: { "pi.live": { run: {} } },
				entries: [
					{
						id: "durable-echo-a",
						kind: "tui.custom-message",
						data: { customType: "ctx", display: true, echoToken: token },
						model: [{ role: "user", content: "same", timestamp: source.timestamp }],
					},
					{
						id: "durable-echo-b",
						kind: "tui.custom-message",
						data: { customType: "ctx", display: true },
						model: [{ role: "user", content: "same", timestamp: source.timestamp }],
					},
				],
			},
		});
		await vi.waitFor(() => expect(session._handleAgentEvent.mock.calls.length).toBeGreaterThan(beforeIngested));
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(created.session.isStreaming).toBe(true);
		expect(sessionManager.appendCustomMessageEntry).toHaveBeenCalledTimes(1);
		const ingested = session._handleAgentEvent.mock.calls as [
			{ type?: string; message?: { role?: string; customType?: string } },
		][];
		const customEvents = ingested.filter(
			([event]) =>
				(event.type === "message_start" || event.type === "message_end") && event.message?.role === "custom",
		);
		expect(customEvents).toHaveLength(2);
		expect(customEvents.every(([event]) => event.message?.customType === "ctx")).toBe(true);
	});

	test("display true boundary write failure leaves no in-memory custom message", async () => {
		const { runner, session, root, sessionManager } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [{ type: "custom_message", customType: "ctx", content: "shown", display: true }],
			continue: false,
			context: emptyPreview,
			valid: true,
		});
		root.submit.mockRejectedValueOnce(new Error("write failed"));
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

		await driveRun(runner);

		expect(sessionManager.appendCustomMessageEntry).not.toHaveBeenCalled();
		const emitted = session._emit.mock.calls as [{ type?: string; message?: { role?: string } }][];
		expect(
			emitted.filter(
				([event]) =>
					(event.type === "message_start" || event.type === "message_end") && event.message?.role === "custom",
			),
		).toHaveLength(0);
		expect(runner.emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
		errorSpy.mockRestore();
	});

	test("non-ConversationBusy errors mentioning busy are reported and settle", async () => {
		const { created, runner, root } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [{ type: "custom_message", customType: "ctx", content: "next", display: false }],
			continue: true,
			context: emptyPreview,
			valid: true,
		});
		const original = root.submit.getMockImplementation() as
			| ((draft: SubmissionDraft, context: Context) => Promise<Submission>)
			| undefined;
		root.submit.mockImplementation(async (draft: SubmissionDraft, context: Context) => {
			if (draft.type === "continue") throw new Error("handler busy with other work");
			if (original === undefined) throw new Error("missing default submit implementation");
			return original(draft, context);
		});

		await driveRun(runner);

		expect(runner.emitError).toHaveBeenCalledWith({
			extensionPath: "<boundary>",
			event: "agent_before_settle",
			error: "agent_before_settle continuation failed: handler busy with other work",
		});
		expect(root.submit.mock.calls.some(([draft]) => draft.type === "input")).toBe(false);
		expect(runner.emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
		expect(created.session.isStreaming).toBe(false);
	});

	test("busy fallback continuation state clears when its submission settles", async () => {
		const { created, runner, root } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockImplementation(async () => ({
			...emptyPreview,
			entries: [{ type: "custom_message", customType: "ctx", content: "again", display: false }],
			continue: true,
			valid: true,
		}));
		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		let resolveFollowUp!: (value: unknown) => void;
		const followUpWait = new Promise((resolve) => {
			resolveFollowUp = resolve;
		});
		const happySubmission = {
			id: "sub-ok",
			status: vi.fn(async () => ({})),
			wait: vi.fn(async () => ({})),
			abort: vi.fn(async () => "aborted" as const),
		};
		let continueAttempts = 0;
		let followUpSubmitted = false;
		const defaultImpl = root.submit.getMockImplementation() as (
			draft: SubmissionDraft,
			context: Context,
		) => Promise<Submission>;
		root.submit.mockImplementation(async (draft: SubmissionDraft, context: Context) => {
			if (draft.type === "continue") {
				continueAttempts++;
				if (continueAttempts === 1) {
					throw new ConversationBusy("conv-1" as unknown as ConstructorParameters<typeof ConversationBusy>[0]);
				}
				return happySubmission as unknown as Submission;
			}
			if (draft.type === "input" && draft.content === "Continue.") {
				followUpSubmitted = true;
				return {
					id: "sub-busy-continuation",
					status: vi.fn(async () => ({})),
					wait: vi.fn(() => followUpWait),
					abort: vi.fn(async () => "aborted" as const),
				} as unknown as Submission;
			}
			return defaultImpl(draft, context);
		});
		const view = (docs: Record<string, unknown>) => ({ docs, entries: [] });
		callback({ kind: "value", value: view({}) });
		callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
		callback({ kind: "value", value: view({}) });
		await vi.waitFor(() => expect(followUpSubmitted).toBe(true));
		expect(created.session.isStreaming).toBe(true);

		resolveFollowUp({ status: "done", entry: "e", answer: "a" });
		await new Promise((resolve) => setTimeout(resolve, 10));

		callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
		callback({ kind: "value", value: view({}) });
		await vi.waitFor(() => expect(continueAttempts).toBe(2));
		for (let index = 0; index < MAX_CONSECUTIVE_CONTINUATIONS - 1; index++) {
			callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
			callback({ kind: "value", value: view({}) });
			await vi.waitFor(() => expect(continueAttempts).toBe(3 + index));
		}
		expect(runner.emitError).not.toHaveBeenCalled();
		callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
		callback({ kind: "value", value: view({}) });
		await vi.waitFor(() => expect(runner.emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: false }));
		expect(continueAttempts).toBe(1 + MAX_CONSECUTIVE_CONTINUATIONS);
		expect(runner.emitError).toHaveBeenCalledWith({
			extensionPath: "<boundary>",
			event: "agent_before_settle",
			error: `agent_before_settle continuation limit reached (${MAX_CONSECUTIVE_CONTINUATIONS})`,
		});
	});

	test("a continuation settling nothing_to_answer clears running and settles", async () => {
		const { created, runner, root } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [{ type: "custom_message", customType: "ctx", content: "next", display: false }],
			continue: true,
			context: emptyPreview,
			valid: true,
		});
		let resolveContinue!: (value: unknown) => void;
		const continueWait = new Promise((resolve) => {
			resolveContinue = resolve;
		});
		const original = root.submit.getMockImplementation() as (
			draft: SubmissionDraft,
			context: Context,
		) => Promise<Submission>;
		root.submit.mockImplementation(async (draft: SubmissionDraft, context: Context) => {
			if (draft.type === "continue") {
				return {
					id: "sub-nothing-to-answer",
					status: vi.fn(async () => ({})),
					wait: vi.fn(() => continueWait),
					abort: vi.fn(async () => "aborted" as const),
				} as unknown as Submission;
			}
			return original(draft, context);
		});
		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		const view = (docs: Record<string, unknown>) => ({ docs, entries: [] });
		callback({ kind: "value", value: view({}) });
		callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
		callback({ kind: "value", value: view({}) });
		await vi.waitFor(() => expect(root.submit).toHaveBeenCalledWith({ type: "continue" }, BACKGROUND_CONTEXT));
		expect(created.session.isStreaming).toBe(true);

		resolveContinue({ status: "unanswered", reason: "nothing_to_answer" });

		await vi.waitFor(() => expect(runner.emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: false }));
		expect(created.session.isStreaming).toBe(false);
		expect(runner.emitError).toHaveBeenCalledWith({
			extensionPath: "<boundary>",
			event: "agent_before_settle",
			error: "agent_before_settle continuation ended unanswered: nothing_to_answer",
		});
	});

	test("continuation limit rejects drafts before writing or displaying them", async () => {
		const { runner, root, sessionManager } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		let boundaryCalls = 0;
		runner.emitBoundary.mockImplementation(async () => {
			boundaryCalls++;
			const customType = boundaryCalls === MAX_CONSECUTIVE_CONTINUATIONS + 1 ? "ctx.limit" : "ctx.next";
			return {
				...emptyPreview,
				entries: [{ type: "custom_message", customType, content: "next", display: false }],
				continue: true,
				valid: true,
			};
		});
		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		const view = (docs: Record<string, unknown>) => ({ docs, entries: [] });
		callback({ kind: "value", value: view({}) });
		const continueCalls = () =>
			(root.submit.mock.calls as [SubmissionDraft, Context][]).filter(([draft]) => draft.type === "continue").length;
		for (let index = 0; index < MAX_CONSECUTIVE_CONTINUATIONS; index++) {
			callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
			callback({ kind: "value", value: view({}) });
			await vi.waitFor(() => expect(continueCalls()).toBe(index + 1));
		}
		callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
		callback({ kind: "value", value: view({}) });

		await vi.waitFor(() => expect(runner.emit).toHaveBeenCalledWith({ type: "agent_settled", aborted: false }));
		expect(sessionManager.appendCustomMessageEntry).not.toHaveBeenCalledWith("ctx.limit", "next", false, undefined);
		expect(
			root.submit.mock.calls.some(
				([draft]) =>
					draft.type === "write" &&
					draft.entry.kind === "tui.custom-message" &&
					(draft.entry.data as { customType?: unknown }).customType === "ctx.limit",
			),
		).toBe(false);
	});

	test("continue: true is allowed when the final context ends in a tool result", async () => {
		const { created, runner, root, sessionManager } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [],
			continue: true,
			context: emptyPreview,
			valid: true,
		});
		sessionManager.getBranch.mockReturnValue([
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "",
				message: { role: "user", content: [{ type: "text", text: "run" }] },
			},
			{
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp: "",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
				},
			},
			{
				type: "message",
				id: "m3",
				parentId: "m2",
				timestamp: "",
				message: {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "read",
					content: [{ type: "text", text: "ok" }],
					isError: false,
				},
			},
		]);
		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		const view = (docs: Record<string, unknown>) => ({ docs, entries: [] });
		callback({ kind: "value", value: view({}) });
		callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
		callback({ kind: "value", value: view({}) });

		await vi.waitFor(() => expect(root.submit).toHaveBeenCalledWith({ type: "continue" }, BACKGROUND_CONTEXT));
		expect(runner.emitError).not.toHaveBeenCalled();
		expect(runner.emit).not.toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
		expect(created.session.isStreaming).toBe(true);
	});

	test("queued input after clearQueue updates the current mirror and satisfies the boundary gate", async () => {
		const { created, runner, root, session } = await setupFacade();
		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		const view = (docs: Record<string, unknown>) => ({ docs, entries: [] });
		callback({ kind: "value", value: view({}) });
		callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
		await vi.waitFor(() => expect(created.session.isStreaming).toBe(true));

		created.session.clearQueue();
		await created.session.followUp("after clear");

		expect(session._followUpMessages).toEqual(["after clear"]);
		expect(session._steeringMessages).toEqual([]);
		expect(created.session.pendingMessageCount).toBe(1);
		expect(created.session.getFollowUpMessages()).toEqual(["after clear"]);

		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [],
			continue: true,
			context: emptyPreview,
			valid: true,
		});
		callback({ kind: "value", value: view({}) });

		await vi.waitFor(() => expect(root.submit).toHaveBeenCalledWith({ type: "continue" }, BACKGROUND_CONTEXT));
		expect(runner.emitError).not.toHaveBeenCalled();
	});

	test("failed admission rolls the queue mirror back on the current array after clearQueue", async () => {
		const { created, root, session } = await setupFacade();
		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");
		const view = (docs: Record<string, unknown>) => ({ docs, entries: [] });
		callback({ kind: "value", value: view({}) });
		callback({ kind: "value", value: view({ "pi.live": { run: {} } }) });
		await vi.waitFor(() => expect(created.session.isStreaming).toBe(true));

		created.session.clearQueue();
		await created.session.followUp("keep");
		root.submit.mockRejectedValueOnce(new Error("admission rejected"));
		await expect(created.session.followUp("rejected")).rejects.toThrow("admission rejected");

		expect(session._followUpMessages).toEqual(["keep"]);
		expect(created.session.pendingMessageCount).toBe(1);
	});
});

describe("durable-tui tools filter regressions (0.16.0 review)", () => {
	function deferredRegistration(): ToolRegistration {
		return {
			name: "mcp__srv__later",
			description: "a deferred MCP tool, loaded by tool_search",
			parameters: { type: "object", properties: {} },
			deferred: true,
		} as unknown as ToolRegistration;
	}

	test("P1-1: setActiveToolsByName never writes an unloaded deferred tool into remove", async () => {
		const deferred = deferredRegistration();
		const { created, runner, root } = await setupFacade({ tools: [...durableTools, deferred] });
		// The deferred tool is registered but not loaded: not in the active set.
		expect(created.session.getActiveToolNames()).not.toContain("mcp__srv__later");
		root.configure.mockClear();

		runner.runtime.setActiveTools(["read", "subagent"]);
		await vi.waitFor(() => expect(created.session.getActiveToolNames()).toEqual(["read", "subagent"]));
		const removed = lastRemovedNames(root);
		expect(removed).toEqual(["orchestrator_handoff", "codemode", "tool_search"]);
		// The deferred tool stays out of `{ remove }`: it is not loaded, so
		// tool_search and codemode scripts could never reach it again.
		expect(removed).not.toContain("mcp__srv__later");
	});

	test("P2-1: a stale caller list does not remove a tool registered after the caller's snapshot", async () => {
		const { created, runner, root } = await setupFacade();
		expect(created.session.getActiveToolNames()).toEqual(["read", "orchestrator_handoff", "subagent"]);

		// A peer extension registers a direct tool mid-start: the registry gains
		// it and the durable state has it enabled, but the facade's cache (and
		// so the caller's `getActiveTools()` snapshot below) does not yet.
		const fresh = {
			name: "fresh_tool",
			description: "registered by a peer extension",
			parameters: { type: "object", properties: {} },
		} as unknown as ToolRegistration;
		h.registry.install({ name: "peer-extension", tools: [fresh] });
		const allTools = [...durableTools, fresh];
		// Same shape as the fixture's agent(): the last configure's removals
		// come off the model face, everything (now including `fresh_tool`) else
		// stays enabled.
		root.agent.mockImplementation(async () => {
			const calls = root.configure.mock.calls as Array<[{ tools?: { remove?: readonly { name: string }[] } }]>;
			const removed = new Set(calls.at(-1)?.[0]?.tools?.remove?.map((tool) => tool.name) ?? []);
			return {
				model: undefined,
				thinkingLevel: undefined,
				tools: allTools.filter((tool) => !removed.has(tool.name)),
				callable: allTools.filter((tool) => !removed.has(tool.name)),
			};
		});

		// The caller read the active set before the registration: stale names.
		runner.runtime.setActiveTools(["read", "subagent"]);
		await vi.waitFor(() => expect(created.session.getActiveToolNames()).toEqual(["read", "subagent", "fresh_tool"]));
		// `orchestrator_handoff` was in the caller's snapshot and is not named:
		// removed. `fresh_tool` was not: kept enabled.
		expect(lastRemovedNames(root)).toEqual(["orchestrator_handoff", "codemode", "tool_search"]);
		expect(created.session.getActiveToolNames()).toContain("fresh_tool");
	});

	test("P1-2: boot keeps a stored removal of a tool that is not registered yet", async () => {
		const { root } = await setupFacade({
			created: false,
			storedFilter: { remove: ["mcp__gone__tool", "orchestrator_handoff"] },
		});
		// The stored removal survives the boot rewrite even though
		// `mcp__gone__tool` has no registration to reconstruct it from.
		const removed = lastRemovedNames(root);
		expect(removed).toContain("mcp__gone__tool");
		expect(removed).toContain("orchestrator_handoff");
		// The discovery defaults still apply on top of the stored filter.
		expect(removed).toContain("codemode");
		expect(removed).toContain("tool_search");
	});

	test("P1-2: a manually activated codemode stays active across a restart", async () => {
		const [codemodeRegistration, toolSearchRegistration] = discoveryFixtureTools();
		const { created, root } = await setupFacade({
			tools: [...durableTools, codemodeRegistration, toolSearchRegistration],
			created: false,
			// The previous session's filter: `codemode` activated (absent from the
			// removals), `tool_search` never activated.
			storedFilter: { remove: ["tool_search"] },
		});
		// The stored filter has no `codemode` removal and the resolved agent
		// has it active: the boot merge must not append it again.
		expect(lastRemovedNames(root)).toEqual(["tool_search"]);
		await vi.waitFor(() => expect(created.session.getActiveToolNames()).toContain("codemode"));
	});
});
