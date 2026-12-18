import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Submission, SubmissionDraft, ToolRegistration } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { PromptOptions } from "../src/core/agent-session.ts";
import type {
	ToolCallEvent,
	ToolCallEventResult,
	ToolInfo,
	ToolResultEvent,
	ToolResultEventResult,
} from "../src/core/extensions/types.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import {
	createDurableTuiSession,
	createRuntimeSeam,
	type DurableFacadeRunState,
	type DurableRuntimeSeamDeps,
	type DurableTuiSession,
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
		install: vi.fn(),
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
vi.mock("../src/experimental/durable-tui/tool-bridge.ts", () => ({
	createStableToolBridge: vi.fn(() => ({ sync: vi.fn(), knownToolNames: new Set<string>() })),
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
	isIdle = true;
	isCompacting = false;
	model: unknown = undefined;
	promptTemplates: readonly unknown[] = [];
	stableInfos: ToolInfo[] = [];
	_emit = vi.fn();
	_emitQueueUpdate = vi.fn();
	_handleAgentEvent = vi.fn(async (_event: unknown) => undefined);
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

async function setupFacade(options: { stableInfos?: ToolInfo[]; tools?: ToolRegistration[] } = {}): Promise<{
	created: DurableTuiSession;
	session: FakeFacadeSession;
	runner: FakeRunner;
	root: {
		configure: ReturnType<typeof vi.fn>;
		agent: ReturnType<typeof vi.fn>;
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
			{ type: "message", id: "m1", parentId: null, timestamp: "", message: { role: "user", content: "hi" } },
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
	const root = {
		id: "conv-1",
		configure: vi.fn(async (change: { tools?: { remove?: readonly { name: string }[] } }) => {
			if (change.tools?.remove !== undefined) toolState.removed = change.tools.remove.map((tool) => tool.name);
		}),
		agent: vi.fn(async () => ({
			model: undefined,
			thinkingLevel: undefined,
			tools: tools.filter((tool) => !toolState.removed.includes(tool.name)),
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
			return submission as unknown as Submission;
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
	h.registry.snapshot.mockImplementation(() => ({
		tools: () => tools.map((tool) => ({ extension: { name: "test" }, tool })),
	}));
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

	test("setActiveToolsByName removes tools and re-enables them on a later call", async () => {
		const { created, runner, root } = await setupFacade();
		const handoff = durableTools[1] as ToolRegistration;
		expect(created.session.getActiveToolNames()).toEqual(["read", "orchestrator_handoff", "subagent"]);
		expect(runner.runtime.getActiveTools()).toEqual(["read", "orchestrator_handoff", "subagent"]);
		root.configure.mockClear();

		runner.runtime.setActiveTools(["read", "subagent"]);
		await vi.waitFor(() => expect(created.session.getActiveToolNames()).toEqual(["read", "subagent"]));
		expect(root.configure).toHaveBeenLastCalledWith({ tools: { remove: [handoff] } }, BACKGROUND_CONTEXT);

		runner.runtime.setActiveTools(["read", "orchestrator_handoff", "subagent"]);
		await vi.waitFor(() =>
			expect(created.session.getActiveToolNames()).toEqual(["read", "orchestrator_handoff", "subagent"]),
		);
		expect(root.configure).toHaveBeenLastCalledWith({ tools: { remove: [] } }, BACKGROUND_CONTEXT);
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
});

describe("durable-tui facade agent_before_settle", () => {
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

	test("continue: true triggers another run with followUp when no model context was added", async () => {
		const { created, runner, session, root } = await setupFacade();
		runner.hasHandlers.mockImplementation((event: string) => event === "agent_before_settle");
		runner.emitBoundary.mockResolvedValueOnce({
			entries: [{ type: "custom", customType: "orchestrator:role", data: { role: "planner" } }],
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

		await vi.waitFor(() =>
			expect(root.submit).toHaveBeenCalledWith(
				{
					type: "input",
					content: "",
					whenBusy: "followUp",
					entry: {
						kind: "tui.custom-message",
						data: { customType: "durable-tui:continue", display: false },
					},
				},
				BACKGROUND_CONTEXT,
			),
		);
		expect(runner.emit).not.toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
		expect(session._emit).not.toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
		expect(created.session.isStreaming).toBe(true);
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
		expect(runner.emit).not.toHaveBeenCalledWith({ type: "agent_settled", aborted: false });
		expect(created.session.isStreaming).toBe(true);
	});
});
