import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ImageContent, Message, SystemMessage, TextContent, Tool, UserMessage } from "@earendil-works/pi-ai";
import type { Submission, SubmissionDraft, ToolExecutionResult } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { BeforeAgentStartEventResult } from "../src/core/extensions/types.ts";
import type { PromptTemplate } from "../src/core/prompt-templates.ts";
import type { Skill } from "../src/core/skills.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import { normalizeBuildSystemPromptOptions } from "../src/core/system-prompt.ts";
import {
	createDurableTuiSession,
	createRuntimeSeam,
	type DurableFacadeRunState,
	type DurableRuntimeSeamDeps,
	type DurableTuiSession,
	type VisibleCustomMessage,
} from "../src/experimental/durable-tui/durable-agent-session.ts";
import { createStableToolBridge } from "../src/experimental/durable-tui/tool-bridge.ts";

vi.mock("../src/utils/sleep.ts", () => ({
	sleep: vi.fn(async () => undefined),
}));

const h = vi.hoisted(() => ({
	session: undefined as unknown,
	root: undefined as unknown,
	harness: undefined as unknown,
	services: undefined as unknown,
	sessionManager: undefined as unknown,
	location: {
		cwd: "/tmp/pi-durable-tui-facade-prompt-test/project",
		directory: "/tmp/pi-durable-tui-facade-prompt-test/session",
		database: "/tmp/pi-durable-tui-facade-prompt-test/session/session.sqlite",
		id: "location-1",
		created: true,
		release: vi.fn(async () => undefined),
	},
	registry: {
		install: vi.fn(),
		subscribe: vi.fn(),
		snapshot: vi.fn(() => ({ tools: () => [] })),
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

const tempDirs: string[] = [];
const createdSessions: DurableTuiSession[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-facade-prompt-"));
	tempDirs.push(dir);
	return dir;
}

function makeSkill(dir: string, name: string, fileContents?: string): Skill {
	const filePath = join(dir, `${name}.md`);
	if (fileContents !== undefined) writeFileSync(filePath, fileContents);
	return {
		name,
		description: "fixture skill",
		filePath,
		baseDir: dir,
		sourceInfo: createSyntheticSourceInfo(filePath, { source: "local", baseDir: dir }),
		disableModelInvocation: false,
	};
}

function makeTemplate(name: string, content: string): PromptTemplate {
	return {
		name,
		description: "fixture template",
		content,
		sourceInfo: createSyntheticSourceInfo(`/tmp/${name}.md`, { source: "local" }),
		filePath: `/tmp/${name}.md`,
	};
}

// Fixtures for the systemPrompt override projection tests (ticket 020 B-WP2b): the facade
// installs the real `pi-system-prompt-override` extension on the (mocked) registry, so the
// tests drive its `beforeRequest` handler to observe the holder the facade keeps.
const runningView = {
	conversation: { id: "conv-1" },
	entries: [],
	docs: { "pi.live": { run: { taskId: "t1", inputs: [], turns: 0 } } },
};
const settledView = { conversation: { id: "conv-1" }, entries: [], docs: {} };
const overrideTool = (name: string): Tool => ({ name, description: `${name} tool`, parameters: {} });
const baseSystemMessage: SystemMessage = {
	role: "system",
	content: "<base>base</base>",
	sections: { persona: "<persona>executor</persona>" },
	toolsAdded: [overrideTool("read"), overrideTool("bash")],
	timestamp: 1,
};
const userMessage: UserMessage = { role: "user", content: "hello", timestamp: 2 };

type OverrideProjection = { readonly messages: readonly Message[] } | undefined;
type OverrideRequestHandler = (request: { readonly messages: readonly Message[] }) => Promise<OverrideProjection>;

/** The content of the projected head system message. */
function headContent(projected: OverrideProjection): unknown {
	const head = projected?.messages[0] as { role: string; content?: unknown } | undefined;
	if (head?.role !== "system") throw new Error("projection did not produce a system head");
	return head.content;
}

/** Locate the installed `pi-system-prompt-override` extension's beforeRequest handler. */
function overrideBeforeRequest(): OverrideRequestHandler {
	const calls = h.registry.install.mock.calls;
	for (let index = calls.length - 1; index >= 0; index--) {
		const extension = calls[index]?.[0] as
			| { name?: string; hooks?: { handlers?: Record<string, OverrideRequestHandler> }[] }
			| undefined;
		if (extension?.name !== "pi-system-prompt-override") continue;
		const handler = extension.hooks?.[0]?.handlers?.beforeRequest;
		if (handler !== undefined) return handler;
	}
	throw new Error("system prompt override extension is not installed");
}

function normalizeUserContent(content: string | (TextContent | ImageContent)[] | undefined): string | null {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return null;
	return content
		.filter((part): part is TextContent => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

type BeforeStartState = {
	messages: BeforeAgentStartEventResult["message"][];
	systemPrompt: string | undefined;
	triggers: unknown[];
};

class FakeAgentSession {
	_steeringMessages: string[] = [];
	_followUpMessages: string[] = [];
	_entryIdsByMessage = new WeakMap<object, string>();
	isIdle = true;
	isCompacting = false;
	model: { provider: string; id: string } | undefined = { provider: "faux", id: "faux-1" };
	extensionRunner: {
		runtime: {
			sendMessage: (message: unknown, options?: unknown) => void;
			sendUserMessage: (content: unknown, options?: unknown) => void;
			appendEntry: (customType: string, data?: unknown) => void;
		};
		emitError: ReturnType<typeof vi.fn>;
		emit: ReturnType<typeof vi.fn>;
		emitToolCall: ReturnType<typeof vi.fn>;
		emitToolResult: ReturnType<typeof vi.fn>;
		getCommand: ReturnType<typeof vi.fn>;
		createCommandContext: ReturnType<typeof vi.fn>;
		emitBeforeAgentStart: ReturnType<typeof vi.fn>;
		hasHandlers: (eventType: string) => boolean;
		emitInput: (
			text: string,
			images: ImageContent[] | undefined,
			source: string,
			streamingBehavior?: "steer" | "followUp",
		) => Promise<
			{ action: "handled" } | { action: "continue" } | { action: "transform"; text: string; images?: ImageContent[] }
		>;
		hasUI: () => boolean;
		getUIContext: () => { notify: ReturnType<typeof vi.fn> };
	};
	promptTemplates: readonly PromptTemplate[];
	_emit = vi.fn();
	_emitQueueUpdate = vi.fn();
	_handleAgentEvent = vi.fn(async (_event: unknown) => undefined);
	_tryExecuteExtensionCommand = vi.fn(async (_text: string) => false);
	_runInputHandlers = vi.fn(async (text: string) => ({
		text,
		images: undefined as ImageContent[] | undefined,
	}));
	dispose = vi.fn(async () => undefined);
	sessionManager = h.sessionManager;

	constructor(runner: FakeAgentSession["extensionRunner"], templates: readonly PromptTemplate[]) {
		this.extensionRunner = runner;
		this.promptTemplates = templates;
	}

	_refreshToolRegistry(): void {}

	getActiveToolNames(): string[] {
		return [];
	}

	getAllTools(): [] {
		return [];
	}

	getToolDefinition(): undefined {
		return undefined;
	}

	getContextUsage(): undefined {
		return undefined;
	}

	abort(): void {}
}

async function setupFacade(): Promise<{
	created: DurableTuiSession;
	root: {
		submit: ReturnType<typeof vi.fn>;
	};
	submitted: SubmissionDraft[];
	session: AgentSession;
	runner: FakeAgentSession["extensionRunner"];
	beforeStart: BeforeStartState;
	notify: ReturnType<typeof vi.fn>;
	emitError: ReturnType<typeof vi.fn>;
	skills: Skill[];
	templates: PromptTemplate[];
	sessionManager: {
		appendCustomMessageEntry: ReturnType<typeof vi.fn>;
	};
	emit: ReturnType<typeof vi.fn>;
	target: FakeAgentSession;
	pushView: (value: unknown) => void;
}> {
	const templates: PromptTemplate[] = [];
	const skills: Skill[] = [];
	const beforeStart: BeforeStartState = {
		messages: [],
		systemPrompt: undefined,
		triggers: [],
	};
	const notify = vi.fn();
	const emitError = vi.fn();
	const runner: FakeAgentSession["extensionRunner"] = {
		runtime: {
			sendMessage: vi.fn(),
			sendUserMessage: vi.fn(),
			appendEntry: vi.fn(),
		},
		emitError,
		emit: vi.fn(async () => undefined),
		emitToolCall: vi.fn(async () => undefined),
		emitToolResult: vi.fn(async () => undefined),
		getCommand: vi.fn(() => undefined),
		createCommandContext: vi.fn(() => ({
			getSystemPromptOptions: () => normalizeBuildSystemPromptOptions({ cwd: h.location.cwd }),
		})),
		emitBeforeAgentStart: vi.fn(async (trigger: unknown, options: unknown) => {
			beforeStart.triggers.push(trigger);
			const normalized = normalizeBuildSystemPromptOptions(
				options as Parameters<typeof normalizeBuildSystemPromptOptions>[0],
			);
			if (beforeStart.systemPrompt !== undefined) normalized.forceSystemPrompt = beforeStart.systemPrompt;
			return { messages: beforeStart.messages, systemPromptOptions: normalized };
		}),
		hasHandlers: vi.fn(() => false),
		emitInput: vi.fn(async () => ({ action: "continue" as const })),
		hasUI: () => true,
		getUIContext: () => ({ notify }),
	};
	const sessionManager = {
		appendCompaction: vi.fn(() => "entry-1"),
		appendCustomEntry: vi.fn(() => "custom-1"),
		appendCustomMessageEntry: vi.fn(() => "custom-message-1"),
		getEntry: vi.fn(),
	};
	h.sessionManager = sessionManager;
	const session = new FakeAgentSession(runner, templates);
	const submitted: SubmissionDraft[] = [];
	const submission = {
		id: "sub-1",
		status: vi.fn(async () => ({})),
		wait: vi.fn(async () => ({})),
		abort: vi.fn(async () => "aborted" as const),
	};
	let watchCallback: ((call: { kind: "value"; value: unknown }) => void) | undefined;
	const root = {
		id: "conv-1",
		configure: vi.fn(async () => undefined),
		agent: vi.fn(async () => ({ model: undefined, thinkingLevel: undefined, tools: [] })),
		context: vi.fn(async () => ({ entries: [] })),
		watch: vi.fn(async () => ({
			start: vi.fn((callback: (call: { kind: "value"; value: unknown }) => void) => {
				watchCallback = callback;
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
	};
	const services = {
		cwd: h.location.cwd,
		agentDir: h.location.directory,
		modelRuntime: { getModel: vi.fn(() => undefined), hasConfiguredAuth: vi.fn(() => true) },
		settingsManager: {
			getRetrySettings: vi.fn(() => ({ maxRetries: 1 })),
			getCompactionSettings: vi.fn(() => ({})),
		},
		resourceLoader: {
			getSkills: vi.fn(() => ({ skills, diagnostics: [] })),
			getPrompts: vi.fn(() => ({ prompts: templates, diagnostics: [] })),
		},
		diagnostics: [],
	};
	h.session = session;
	h.root = root;
	h.harness = harness;
	h.services = services;
	const created = await createDurableTuiSession({ cwd: h.location.cwd, continueSession: false });
	createdSessions.push(created);
	return {
		created,
		root,
		submitted,
		session: created.session,
		runner,
		beforeStart,
		notify,
		emitError,
		skills,
		templates,
		sessionManager,
		emit: session._emit,
		target: session,
		pushView: (value: unknown) => watchCallback?.({ kind: "value", value }),
	};
}

function createSeamHarness(options: { running?: boolean } = {}) {
	const submitted: SubmissionDraft[] = [];
	const submission = {
		id: "sub-1",
		status: vi.fn(async () => ({})),
		wait: vi.fn(async () => ({})),
		abort: vi.fn(async () => "aborted" as const),
	};
	const submit = vi.fn(async (draft: SubmissionDraft, _context: Context): Promise<Submission> => {
		submitted.push(draft);
		return submission as unknown as Submission;
	});
	const emitToolCall = vi.fn(async () => undefined);
	const emitToolResult = vi.fn(async () => undefined);
	const runState: DurableFacadeRunState = {
		running: options.running ?? false,
		compacting: false,
		abortRequested: false,
		runStarts: 0,
	};
	const visible = vi.fn((_message: VisibleCustomMessage) => undefined);
	const deps: DurableRuntimeSeamDeps = {
		root: { submit } as unknown as DurableRuntimeSeamDeps["root"],
		context: BACKGROUND_CONTEXT,
		extensionRunner: { emitToolCall, emitToolResult } as unknown as DurableRuntimeSeamDeps["extensionRunner"],
		prompt: vi.fn(async () => undefined),
		runState,
		steeringMessages: [],
		followUpMessages: [],
		emitQueueUpdate: vi.fn(),
		recordTitle: vi.fn(),
		pendingQueuedInputs: [],
		recordVisibleCustomMessage: visible,
		reportError: vi.fn(),
	};
	const seam = createRuntimeSeam(deps);
	return { seam, submit, submitted, submission, runState, visible };
}

beforeEach(() => {
	vi.clearAllMocks();
});

afterEach(async () => {
	while (createdSessions.length > 0) {
		const created = createdSessions.pop();
		if (created !== undefined) await created.close();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

describe("durable-tui facade prompt: images and expansion", () => {
	test("passes prompt images into input handlers, durable input content, and before_agent_start", async () => {
		const { session, root, runner, beforeStart } = await setupFacade();
		const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
		vi.mocked(runner.hasHandlers).mockReturnValue(true);

		await session.prompt("look at this", { images: [image] });

		expect(runner.emitInput).toHaveBeenCalledWith("look at this", [image], "interactive", undefined);
		expect(root.submit).toHaveBeenCalledWith(
			{
				type: "input",
				content: [{ type: "text", text: "look at this" }, image],
				whenBusy: "steer",
			},
			BACKGROUND_CONTEXT,
		);
		expect(beforeStart.triggers[0]).toEqual({
			messageType: "user",
			prompt: "look at this",
			images: [image],
		});
	});

	test("reports prompt dispatch to preflightResult for rpc mode", async () => {
		const { session, runner, target } = await setupFacade();
		const started = vi.fn();
		await session.prompt("hello", { preflightResult: started });
		expect(started).toHaveBeenCalledTimes(1);
		expect(started).toHaveBeenCalledWith("started");

		vi.mocked(runner.hasHandlers).mockReturnValue(true);
		vi.mocked(runner.emitInput).mockResolvedValueOnce({ action: "handled" });
		const inputHandled = vi.fn();
		await session.prompt("intercepted", { preflightResult: inputHandled });
		expect(inputHandled).toHaveBeenCalledTimes(1);
		expect(inputHandled).toHaveBeenCalledWith("handled");

		vi.mocked(runner.emitInput).mockResolvedValue({ action: "continue" });
		vi.mocked(target._tryExecuteExtensionCommand).mockResolvedValueOnce(true);
		const commandHandled = vi.fn();
		await session.prompt("/custom-command", { preflightResult: commandHandled });
		expect(commandHandled).toHaveBeenCalledTimes(1);
		expect(commandHandled).toHaveBeenCalledWith("handled");
	});

	test("expands skill commands before prompt templates and preserves the expanded result", async () => {
		const { session, submitted, skills, templates } = await setupFacade();
		const dir = makeTempDir();
		const skill = makeSkill(dir, "review", "Check the diff.");
		skills.push(skill);
		templates.push(makeTemplate("skill:review", "TEMPLATE $ARGUMENTS"));

		await session.prompt("/skill:review src/app.ts");

		expect(
			normalizeUserContent((submitted[0] as { content?: string | (TextContent | ImageContent)[] }).content),
		).toBe(
			`<skill name="review" location="${skill.filePath}">\nReferences are relative to ${dir}.\n\nCheck the diff.\n</skill>\n\nsrc/app.ts`,
		);
	});

	test("expands prompt templates for interactive prompts but not for sendUserMessage", async () => {
		const { session, submitted, templates, runner } = await setupFacade();
		templates.push(makeTemplate("deploy", "Deploy $1 then $ARGUMENTS"));

		await session.prompt("/deploy alpha beta");
		expect(submitted[0]).toEqual({
			type: "input",
			content: "Deploy alpha then alpha beta",
			whenBusy: "steer",
		});

		const before = submitted.length;
		runner.runtime.sendUserMessage("/deploy alpha beta");
		await vi.waitFor(() => expect(submitted.length).toBe(before + 1));
		expect(submitted[before]).toEqual({
			type: "input",
			content: "/deploy alpha beta",
			whenBusy: "steer",
		});
		expect(runner.emitError).not.toHaveBeenCalled();
	});

	test("keeps the original text and reports skill read failures through emitError", async () => {
		const { session, submitted, skills, emitError } = await setupFacade();
		const dir = makeTempDir();
		const broken = makeSkill(dir, "broken");
		skills.push(broken);

		await session.prompt("/skill:broken arg");

		expect(submitted[0]).toEqual({
			type: "input",
			content: "/skill:broken arg",
			whenBusy: "steer",
		});
		expect(emitError).toHaveBeenCalledWith({
			extensionPath: broken.filePath,
			event: "skill_expansion",
			error: expect.any(String),
		});
	});
});

describe("durable-tui facade prompt: before_agent_start", () => {
	test.each([
		["display false", false],
		["display true", true],
	] as const)("writes a tui.custom-message before the user input (%s)", async (_name, display) => {
		const { session, submitted, beforeStart } = await setupFacade();
		beforeStart.messages = [
			{
				customType: "ctx.inject",
				content: "injected context",
				display,
			},
		];

		await session.prompt("ordinary prompt");

		expect(submitted).toEqual([
			{
				type: "write",
				entry: {
					kind: "tui.custom-message",
					data: { customType: "ctx.inject", display, ...(display ? { echoToken: expect.any(String) } : {}) },
					model: [{ role: "user", content: "injected context", timestamp: expect.any(Number) }],
				},
			},
			{
				type: "input",
				content: "ordinary prompt",
				whenBusy: "steer",
			},
		]);
	});

	test("show an idle display:true before_agent_start message in the live session", async () => {
		const { session, beforeStart, sessionManager, emit } = await setupFacade();
		beforeStart.messages = [{ customType: "ctx.shown", content: "visible injection", display: true }];

		await session.prompt("hello");

		expect(sessionManager.appendCustomMessageEntry).toHaveBeenCalledTimes(1);
		expect(sessionManager.appendCustomMessageEntry).toHaveBeenCalledWith(
			"ctx.shown",
			"visible injection",
			true,
			undefined,
		);
		const calls = emit.mock.calls as [{ type?: string; message?: { role?: string; customType?: string } }][];
		expect(
			calls.filter(([event]) => event.type === "message_start" && event.message?.customType === "ctx.shown"),
		).toHaveLength(1);
		expect(
			calls.filter(([event]) => event.type === "message_end" && event.message?.customType === "ctx.shown"),
		).toHaveLength(1);
	});

	test("replays an idle display:true before_agent_start message once when its durable echo arrives", async () => {
		const { session, beforeStart, submitted, sessionManager, emit, target, pushView } = await setupFacade();
		beforeStart.messages = [{ customType: "ctx.shown", content: "visible injection", display: true }];

		await session.prompt("hello");

		const writeDraft = submitted.find(
			(draft): draft is Extract<SubmissionDraft, { type: "write" }> => draft.type === "write",
		);
		if (writeDraft === undefined) throw new Error("write draft missing");
		const token = (writeDraft.entry.data as { echoToken?: unknown } | undefined)?.echoToken;
		if (typeof token !== "string") throw new Error("echo token missing");
		const source = writeDraft.entry.model?.[0] as { timestamp: number } | undefined;
		if (source === undefined) throw new Error("write model timestamp missing");
		const emittedBefore = emit.mock.calls.length;

		pushView({ conversation: { id: "conv-1" }, entries: [], docs: {} });
		pushView({
			conversation: { id: "conv-1" },
			entries: [
				{
					id: "durable-shown",
					kind: "tui.custom-message",
					data: { customType: "ctx.shown", display: true, echoToken: token },
					model: [{ role: "user", content: "visible injection", timestamp: source.timestamp }],
				},
			],
			docs: { "pi.live": { run: { taskId: "t1", inputs: [], turns: 0 } } },
		});
		await vi.waitFor(() =>
			expect(
				(target._handleAgentEvent.mock.calls as [{ type?: string }][]).some(
					([event]) => event.type === "agent_start",
				),
			).toBe(true),
		);
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(sessionManager.appendCustomMessageEntry).toHaveBeenCalledTimes(1);
		const emittedAfter = emit.mock.calls.slice(emittedBefore) as [
			{ type?: string; message?: { customType?: string } },
		][];
		expect(
			emittedAfter.filter(([event]) => event.type === "message_start" && event.message?.customType === "ctx.shown"),
		).toHaveLength(0);
		const ingested = target._handleAgentEvent.mock.calls as [
			{ type?: string; message?: { role?: string; customType?: string } },
		][];
		expect(
			ingested.filter(
				([event]) =>
					(event.type === "message_start" || event.type === "message_end") && event.message?.role === "custom",
			),
		).toHaveLength(0);
	});

	test("writes every before_agent_start message in handler order", async () => {
		const { session, submitted, beforeStart } = await setupFacade();
		beforeStart.messages = [
			{ customType: "ctx.first", content: "first", display: false },
			{ customType: "ctx.second", content: "second", display: true, details: { source: "memory" } },
		];

		await session.prompt("ordinary prompt");

		expect(submitted.map((draft) => draft.type)).toEqual(["write", "write", "input"]);
		expect(submitted).toEqual([
			{
				type: "write",
				entry: {
					kind: "tui.custom-message",
					data: { customType: "ctx.first", display: false },
					model: [{ role: "user", content: "first", timestamp: expect.any(Number) }],
				},
			},
			{
				type: "write",
				entry: {
					kind: "tui.custom-message",
					data: {
						customType: "ctx.second",
						display: true,
						details: { source: "memory" },
						echoToken: expect.any(String),
					},
					model: [{ role: "user", content: "second", timestamp: expect.any(Number) }],
				},
			},
			{
				type: "input",
				content: "ordinary prompt",
				whenBusy: "steer",
			},
		]);
	});

	test("keeps prompt images on the user input and out of the injected message", async () => {
		const { session, submitted, beforeStart } = await setupFacade();
		const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
		beforeStart.messages = [{ customType: "ctx.inject", content: "injected context", display: false }];

		await session.prompt("look at this", { images: [image] });

		expect(submitted).toEqual([
			{
				type: "write",
				entry: {
					kind: "tui.custom-message",
					data: { customType: "ctx.inject", display: false },
					model: [{ role: "user", content: "injected context", timestamp: expect.any(Number) }],
				},
			},
			{
				type: "input",
				content: [{ type: "text", text: "look at this" }, image],
				whenBusy: "steer",
			},
		]);
	});

	test("submits ordinary user input when no before_agent_start message is returned", async () => {
		const { session, submitted } = await setupFacade();

		await session.prompt("ordinary prompt");

		expect(submitted).toEqual([
			{
				type: "input",
				content: "ordinary prompt",
				whenBusy: "steer",
			},
		]);
	});

	test("emits before_agent_start for idle steer and followUp triggers too", async () => {
		const { session, beforeStart, submitted } = await setupFacade();

		expect(await session.steer("steer me")).toBe("queued");
		expect(await session.followUp("follow me")).toBe("queued");

		expect(beforeStart.triggers).toHaveLength(2);
		expect(beforeStart.triggers[0]).toEqual({ messageType: "user", prompt: "steer me" });
		expect(beforeStart.triggers[1]).toEqual({ messageType: "user", prompt: "follow me" });
		expect(submitted.map((draft) => (draft as { content?: unknown }).content)).toEqual(["steer me", "follow me"]);
	});

	test.each(["steer", "followUp"] as const)(
		"writes before_agent_start messages before the idle %s input",
		async (method) => {
			const { session, beforeStart, submitted } = await setupFacade();
			beforeStart.messages = [{ customType: "ctx.inject", content: "injected context", display: false }];

			const disposition =
				method === "steer" ? await session.steer("queued prompt") : await session.followUp("queued prompt");

			expect(disposition).toBe("queued");
			expect(submitted).toEqual([
				{
					type: "write",
					entry: {
						kind: "tui.custom-message",
						data: { customType: "ctx.inject", display: false },
						model: [{ role: "user", content: "injected context", timestamp: expect.any(Number) }],
					},
				},
				{
					type: "input",
					content: "queued prompt",
					whenBusy: "steer",
				},
			]);
		},
	);

	test("queues the input without re-emitting before_agent_start when a run starts during the await", async () => {
		const { session, runner, beforeStart, submitted, pushView } = await setupFacade();
		beforeStart.messages = [{ customType: "ctx.inject", content: "injected context", display: false }];
		runner.emitBeforeAgentStart.mockImplementation(async (trigger: unknown, options: unknown) => {
			beforeStart.triggers.push(trigger);
			pushView({
				conversation: { id: "conv-1" },
				entries: [],
				docs: { "pi.live": { run: { taskId: "t1", inputs: [], turns: 0 } } },
			});
			await vi.waitFor(() => expect(session.isStreaming).toBe(true));
			return {
				messages: beforeStart.messages,
				systemPromptOptions: normalizeBuildSystemPromptOptions(
					options as Parameters<typeof normalizeBuildSystemPromptOptions>[0],
				),
			};
		});

		await expect(session.prompt("raced prompt")).resolves.toBeUndefined();

		expect(runner.emitBeforeAgentStart).toHaveBeenCalledTimes(1);
		expect(submitted).toEqual([
			{
				type: "write",
				entry: {
					kind: "tui.custom-message",
					data: { customType: "ctx.inject", display: false },
					model: [{ role: "user", content: "injected context", timestamp: expect.any(Number) }],
				},
			},
			{
				type: "input",
				content: "raced prompt",
				whenBusy: "steer",
			},
		]);
	});
});

/** System-prompt-override projection tests (ticket 020 §4.2, B-WP2b). */
describe("durable-tui facade systemPrompt override wiring", () => {
	test("sets the holder override for the run whose before_agent_start handler returned a system prompt", async () => {
		const { session, beforeStart } = await setupFacade();
		beforeStart.systemPrompt = "handler prompt";

		await session.prompt("one");

		const projected = await overrideBeforeRequest()({ messages: [baseSystemMessage, userMessage] });
		expect(headContent(projected)).toBe("handler prompt");
		// The projection is the upstream shape: one head system message with the
		// current tool declarations, sections dropped, non-system messages kept.
		const projectedMessages = projected?.messages ?? [];
		expect(projectedMessages).toHaveLength(2);
		const head = projectedMessages[0] as { sections?: unknown };
		expect(head.sections).toBeUndefined();
		expect(projectedMessages[1]).toBe(userMessage);
	});

	test("does not set an override when handlers leave the base prompt untouched", async () => {
		const { session } = await setupFacade();

		await session.prompt("plain");

		expect(await overrideBeforeRequest()({ messages: [baseSystemMessage, userMessage] })).toBeUndefined();
	});

	test("clears the override when the run settles normally", async () => {
		const { session, beforeStart, target, pushView } = await setupFacade();
		beforeStart.systemPrompt = "handler prompt";
		await session.prompt("one");

		// Start the run (agent_start), then end it (agent_end -> settleRun).
		pushView(runningView);
		await vi.waitFor(() => expect(session.isStreaming).toBe(true));
		pushView(settledView);
		await vi.waitFor(() =>
			expect(
				(target._handleAgentEvent.mock.calls as [{ type?: string }][]).some(
					([event]) => event.type === "agent_end",
				),
			).toBe(true),
		);
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(await overrideBeforeRequest()({ messages: [baseSystemMessage, userMessage] })).toBeUndefined();
	});

	test("clears the override when the submission fails before the run starts", async () => {
		const { session, root, beforeStart } = await setupFacade();
		beforeStart.systemPrompt = "handler prompt";
		root.submit.mockRejectedValueOnce(new Error("storage down"));

		await expect(session.prompt("doomed")).rejects.toThrow("storage down");

		expect(await overrideBeforeRequest()({ messages: [baseSystemMessage, userMessage] })).toBeUndefined();
	});

	test("clears the override when the run is aborted", async () => {
		const { session, root, beforeStart } = await setupFacade();
		beforeStart.systemPrompt = "handler prompt";
		const never = new Promise<never>(() => {});
		root.submit.mockImplementation(
			async () =>
				({
					id: "sub-hold",
					wait: vi.fn(() => never),
					status: vi.fn(),
					abort: vi.fn(),
				}) as unknown as Submission,
		);

		const pending = session.prompt("abort me");
		pending.catch(() => undefined);
		await vi.waitFor(() => expect(session.isStreaming).toBe(true));

		await session.abort();

		// Abort is one of the run's ends (ticket 020 §4.2 rule 2): the override is
		// dropped right away, including when the abort lands before any agent_end.
		expect(await overrideBeforeRequest()({ messages: [baseSystemMessage, userMessage] })).toBeUndefined();
	});

	test("discards the override when the input turns into a queued follow-up mid-preparation", async () => {
		const { session, runner, beforeStart, pushView } = await setupFacade();
		beforeStart.systemPrompt = "queued override";
		runner.emitBeforeAgentStart.mockImplementation(async (trigger: unknown, options: unknown) => {
			beforeStart.triggers.push(trigger);
			pushView(runningView);
			await vi.waitFor(() => expect(session.isStreaming).toBe(true));
			const normalized = normalizeBuildSystemPromptOptions(
				options as Parameters<typeof normalizeBuildSystemPromptOptions>[0],
			);
			if (beforeStart.systemPrompt !== undefined) normalized.forceSystemPrompt = beforeStart.systemPrompt;
			return { messages: beforeStart.messages, systemPromptOptions: normalized };
		});

		await expect(session.prompt("raced prompt")).resolves.toBeUndefined();

		// The queued run starts without a before_agent_start pass, so this
		// preparation's override must not linger (ticket 020 §4.2 rule 3).
		expect(await overrideBeforeRequest()({ messages: [baseSystemMessage, userMessage] })).toBeUndefined();
	});
});

describe("durable-tui facade seam: sendMessage context-only paths", () => {
	test("idle without triggerTurn writes a model-bearing custom message without starting a run", async () => {
		const harness = createSeamHarness();

		await harness.seam.sendMessage({ customType: "ctx", content: "remember", display: false });

		expect(harness.submit).toHaveBeenCalledTimes(1);
		const draft = harness.submitted[0] as {
			type: string;
			entry: {
				kind: string;
				data: { customType: string; display?: boolean };
				model?: [{ role: string; content: unknown; timestamp: unknown }];
			};
		};
		expect(draft.type).toBe("write");
		expect(draft.entry.kind).toBe("tui.custom-message");
		expect(draft.entry.data).toEqual({ customType: "ctx", display: false });
		expect(draft.entry.model).toEqual([{ role: "user", content: "remember", timestamp: expect.any(Number) }]);
		expect(harness.runState.running).toBe(false);
		expect(harness.submission.wait).not.toHaveBeenCalled();
		expect(harness.visible).not.toHaveBeenCalled();
	});

	test("idle display true surfaces the custom message after the durable write", async () => {
		const harness = createSeamHarness();

		await harness.seam.sendMessage({
			customType: "ctx",
			content: "shown",
			display: true,
			details: { source: "test" },
		});

		const draft = harness.submitted[0] as unknown as {
			entry: { model: [{ timestamp: number }] };
		};
		expect(harness.visible).toHaveBeenCalledWith({
			customType: "ctx",
			content: "shown",
			display: true,
			details: { source: "test" },
			timestamp: draft.entry.model[0].timestamp,
		});
	});

	test("idle nextTurn writes context without starting a run", async () => {
		const harness = createSeamHarness();

		await harness.seam.sendMessage({ customType: "ctx", content: "next turn" }, { deliverAs: "nextTurn" });

		expect((harness.submitted[0] as { type: string }).type).toBe("write");
		expect(harness.submitted[0]).toMatchObject({
			type: "write",
			entry: {
				kind: "tui.custom-message",
				data: { customType: "ctx" },
				model: [{ role: "user", content: "next turn", timestamp: expect.any(Number) }],
			},
		});
		expect(harness.runState.running).toBe(false);
	});

	test("busy triggerTurn false writes a queued context message and surfaces display true immediately", async () => {
		const harness = createSeamHarness({ running: true });

		await harness.seam.sendMessage({ customType: "ctx", content: "delayed", display: true }, { triggerTurn: false });

		expect(harness.submit).toHaveBeenCalledTimes(1);
		expect(harness.submitted[0]).toEqual({
			type: "write",
			entry: {
				kind: "tui.custom-message",
				data: { customType: "ctx", display: true },
				model: [{ role: "user", content: "delayed", timestamp: expect.any(Number) }],
			},
		});
		const draft = harness.submitted[0] as unknown as {
			entry: { model: [{ timestamp: number }] };
		};
		expect(harness.visible).toHaveBeenCalledWith({
			customType: "ctx",
			content: "delayed",
			display: true,
			timestamp: draft.entry.model[0].timestamp,
		});
		expect(harness.runState.running).toBe(true);
		expect(harness.submission.wait).not.toHaveBeenCalled();
	});

	test("busy display true sendMessage shows the custom message during the current run", async () => {
		const { session, runner, sessionManager, emit, pushView } = await setupFacade();
		pushView({
			conversation: { id: "conv-1" },
			entries: [],
			docs: { "pi.live": { run: { taskId: "t1", inputs: [], turns: 0 } } },
		});
		await vi.waitFor(() => expect(session.isStreaming).toBe(true));

		runner.runtime.sendMessage({ customType: "ctx", content: "busy shown", display: true }, { triggerTurn: false });

		await vi.waitFor(() => expect(sessionManager.appendCustomMessageEntry).toHaveBeenCalledTimes(1));
		expect(sessionManager.appendCustomMessageEntry).toHaveBeenCalledWith("ctx", "busy shown", true, undefined);
		const eventMessage = {
			role: "custom",
			customType: "ctx",
			content: "busy shown",
			display: true,
			timestamp: expect.any(Number),
		};
		expect(emit).toHaveBeenNthCalledWith(1, { type: "message_start", message: eventMessage });
		expect(emit).toHaveBeenNthCalledWith(2, { type: "message_end", message: eventMessage });
	});
	test("idle display true sendMessage appends the in-memory session entry and emits message events", async () => {
		const { runner, sessionManager, emit } = await setupFacade();

		runner.runtime.sendMessage({ customType: "ctx", content: "shown", display: true });

		await vi.waitFor(() => expect(sessionManager.appendCustomMessageEntry).toHaveBeenCalledTimes(1));
		expect(sessionManager.appendCustomMessageEntry).toHaveBeenCalledWith("ctx", "shown", true, undefined);
		const eventMessage = {
			role: "custom",
			customType: "ctx",
			content: "shown",
			display: true,
			timestamp: expect.any(Number),
		};
		expect(emit).toHaveBeenNthCalledWith(1, { type: "message_start", message: eventMessage });
		expect(emit).toHaveBeenNthCalledWith(2, { type: "message_end", message: eventMessage });
	});

	test("display true sendMessage write failure leaves no in-memory entry and reports", async () => {
		const { runner, root, sessionManager, emitError } = await setupFacade();
		root.submit.mockRejectedValueOnce(new Error("write failed"));

		runner.runtime.sendMessage({ customType: "ctx", content: "lost", display: true }, { triggerTurn: false });

		await vi.waitFor(() =>
			expect(emitError).toHaveBeenCalledWith({
				extensionPath: "<runtime>",
				event: "send_message",
				error: "write failed",
			}),
		);
		expect(sessionManager.appendCustomMessageEntry).not.toHaveBeenCalled();
	});
});

function withDeadline<T>(promise: Promise<T>, ms = 500): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("blocked past deadline")), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

describe("durable-tui facade prompt: submit failure and queue lifecycle", () => {
	test("idle prompt submit failure restores idle state and allows the next prompt", async () => {
		const { session, root, submitted } = await setupFacade();
		root.submit.mockRejectedValueOnce(new Error("storage down"));

		await expect(session.prompt("first")).rejects.toThrow("storage down");

		expect(session.isIdle).toBe(true);
		expect(session.isStreaming).toBe(false);
		const raw = session as unknown as { _steeringMessages: string[]; _followUpMessages: string[] };
		expect(raw._steeringMessages).toEqual([]);
		expect(raw._followUpMessages).toEqual([]);

		await expect(session.prompt("second")).resolves.toBeUndefined();
		expect(submitted.at(-1)).toEqual({ type: "input", content: "second", whenBusy: "steer" });
	});

	test("two concurrent prompts emit before_agent_start once and submit both inputs", async () => {
		const { session, runner, beforeStart, submitted } = await setupFacade();
		beforeStart.messages = [{ customType: "ctx.inject", content: "injected once", display: false }];

		await Promise.all([session.prompt("first"), session.prompt("second")]);

		expect(runner.emitBeforeAgentStart).toHaveBeenCalledTimes(1);
		expect(submitted.filter((draft) => draft.type === "write")).toHaveLength(1);
		const inputs = submitted.filter((draft) => draft.type === "input");
		expect(inputs.map((draft) => (draft as { content?: unknown }).content)).toEqual(["first", "second"]);
	});

	test("reports orphaned injected context when the input submission fails after writes", async () => {
		const { session, runner, beforeStart, root, submitted } = await setupFacade();
		beforeStart.messages = [{ customType: "ctx.inject", content: "orphan context", display: false }];
		const original = root.submit.getMockImplementation() as
			| ((draft: SubmissionDraft, context: Context) => Promise<Submission>)
			| undefined;
		root.submit.mockImplementation(async (draft: SubmissionDraft, context: Context) => {
			if (draft.type === "input") throw new Error("compaction started");
			if (original === undefined) throw new Error("missing default submit implementation");
			return original(draft, context);
		});

		await expect(session.prompt("lost prompt")).rejects.toThrow("compaction started");

		expect(submitted.map((draft) => draft.type)).toEqual(["write"]);
		expect(runner.emitError).toHaveBeenCalledWith({
			extensionPath: "<durable-tui>",
			event: "before_agent_start",
			error: expect.stringContaining("orphan"),
		});
	});

	test("prompt, steer, and followUp return once queued while the active run's inputs settle only at run end", async () => {
		const { session, root, pushView, submitted } = await setupFacade();
		pushView({
			conversation: { id: "conv-1" },
			entries: [],
			docs: { "pi.live": { run: { taskId: "t1", inputs: [], turns: 0 } } },
		});
		await vi.waitFor(() => expect(session.isStreaming).toBe(true));
		const never = new Promise<never>(() => {});
		root.submit.mockImplementation(async (draft: SubmissionDraft) => {
			submitted.push(draft);
			return {
				id: `sub-${submitted.length}`,
				wait: vi.fn(() => never),
				status: vi.fn(),
				abort: vi.fn(),
			} as unknown as Submission;
		});

		await expect(
			withDeadline(session.prompt("queued prompt", { streamingBehavior: "steer" })),
		).resolves.toBeUndefined();
		await expect(withDeadline(session.steer("queued steer"))).resolves.toBe("queued");
		await expect(withDeadline(session.followUp("queued follow up"))).resolves.toBe("queued");

		expect(submitted.map((draft) => (draft as { content?: unknown }).content)).toEqual([
			"queued prompt",
			"queued steer",
			"queued follow up",
		]);
	});

	test("clearQueue aborts only queued inputs that were not yet placed", async () => {
		const { session, root, pushView, submitted, target } = await setupFacade();
		const abortPlaced = vi.fn(async () => "aborted" as const);
		const abortQueued = vi.fn(async () => "aborted" as const);
		const never = new Promise<never>(() => {});
		const submissions = [
			{ id: "sub-1", wait: vi.fn(() => never), status: vi.fn(), abort: abortPlaced },
			{ id: "sub-2", wait: vi.fn(() => never), status: vi.fn(), abort: abortQueued },
		];
		root.submit.mockImplementation(async (draft: SubmissionDraft) => {
			submitted.push(draft);
			return submissions[submitted.length - 1] as unknown as Submission;
		});
		pushView({
			conversation: { id: "conv-1" },
			entries: [],
			docs: { "pi.live": { run: { taskId: "t1", inputs: [], turns: 0 } } },
		});
		await vi.waitFor(() => expect(session.isStreaming).toBe(true));
		await session.steer("placed input");
		await session.followUp("still queued");
		const callsBefore = target._handleAgentEvent.mock.calls.length;
		pushView({
			conversation: { id: "conv-1" },
			entries: [
				{
					id: "e1",
					kind: "pi.assistant",
					model: [{ role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
				},
			],
			docs: { "pi.live": { run: { taskId: "t1", inputs: ["sub-1"], turns: 0 } } },
		});
		await vi.waitFor(() => expect(target._handleAgentEvent.mock.calls.length).toBeGreaterThan(callsBefore));
		const raw = target as unknown as { _steeringMessages: string[]; _followUpMessages: string[] };
		expect(raw._steeringMessages).toEqual([]);
		expect(raw._followUpMessages).toEqual(["still queued"]);

		(target as unknown as { clearQueue: () => { steering: string[]; followUp: string[] } }).clearQueue = vi.fn(
			() => ({ steering: ["placed input"], followUp: ["still queued"] }),
		);
		session.clearQueue();

		expect(abortPlaced).not.toHaveBeenCalled();
		expect(abortQueued).toHaveBeenCalledWith(BACKGROUND_CONTEXT);
	});
});

describe("durable-tui facade prompt: idle preparation and preflight", () => {
	test("prompt rejects with no-model guidance before before_agent_start and durable writes", async () => {
		const { session, runner, beforeStart, submitted, target } = await setupFacade();
		target.model = undefined;

		await expect(session.prompt("hello")).rejects.toThrow(/No model selected\./);

		expect(beforeStart.triggers).toEqual([]);
		expect(runner.emitBeforeAgentStart).not.toHaveBeenCalled();
		expect(submitted).toEqual([]);
	});

	// Review P2: idle steer/followUp start a run when claimed, so the model/auth
	// preflight must reject at admission — not after the caller (RPC steer /
	// follow_up) already saw success.
	test("idle steer rejects with the no-model guidance at admission", async () => {
		const { session, runner, beforeStart, submitted, target } = await setupFacade();
		target.model = undefined;

		await expect(session.steer("hello")).rejects.toThrow(/No model selected\./);

		expect(beforeStart.triggers).toEqual([]);
		expect(runner.emitBeforeAgentStart).not.toHaveBeenCalled();
		expect(submitted).toEqual([]);
	});

	test("idle followUp rejects with the no-model guidance at admission", async () => {
		const { session, runner, beforeStart, submitted, target } = await setupFacade();
		target.model = undefined;

		await expect(session.followUp("hello")).rejects.toThrow(/No model selected\./);

		expect(beforeStart.triggers).toEqual([]);
		expect(runner.emitBeforeAgentStart).not.toHaveBeenCalled();
		expect(submitted).toEqual([]);
	});

	test("busy steer without a model still queues at admission without the preflight", async () => {
		const { session, root, submitted, target, pushView } = await setupFacade();
		target.model = undefined;
		const never = new Promise<never>(() => {});
		root.submit.mockImplementation(async (draft: SubmissionDraft) => {
			submitted.push(draft);
			return {
				id: "sub-busy",
				wait: vi.fn(() => never),
				status: vi.fn(),
				abort: vi.fn(async () => "aborted" as const),
			} as unknown as Submission;
		});
		pushView({
			conversation: { id: "conv-1" },
			entries: [],
			docs: { "pi.live": { run: { taskId: "t1", inputs: [], turns: 0 } } },
		});
		await vi.waitFor(() => expect(session.isStreaming).toBe(true));

		await expect(session.steer("busy steer")).resolves.toBe("queued");

		expect(submitted.map((draft) => (draft as { type: string; whenBusy?: string }).whenBusy)).toEqual(["steer"]);
		expect(submitted.every((draft) => (draft as { type: string }).type === "input")).toBe(true);
	});

	test("reports orphaned injected context when a before_agent_start write fails midway", async () => {
		const { session, runner, beforeStart, root, submitted } = await setupFacade();
		beforeStart.messages = [
			{ customType: "ctx.first", content: "first", display: false },
			{ customType: "ctx.second", content: "second", display: false },
		];
		const defaultSubmit = root.submit.getMockImplementation() as
			| ((draft: SubmissionDraft, context: Context) => Promise<Submission>)
			| undefined;
		if (defaultSubmit === undefined) throw new Error("missing default submit implementation");
		let writes = 0;
		root.submit.mockImplementation(async (draft: SubmissionDraft, context: Context) => {
			if (draft.type === "write") {
				writes++;
				if (writes === 2) throw new Error("second write failed");
			}
			return defaultSubmit(draft, context);
		});

		await expect(session.prompt("hello")).rejects.toThrow("second write failed");

		expect(submitted.map((draft) => draft.type)).toEqual(["write"]);
		expect(runner.emitError).toHaveBeenCalledWith({
			extensionPath: "<durable-tui>",
			event: "before_agent_start",
			error: expect.stringContaining("1 message(s); the injected context remains orphaned"),
		});
	});

	test("before_agent_start nested sendUserMessage, steer, and followUp queue without deadlock", async () => {
		const { session, runner, beforeStart, submitted, emitError } = await setupFacade();
		runner.emitBeforeAgentStart.mockImplementation(async (trigger: unknown, options: unknown) => {
			beforeStart.triggers.push(trigger);
			runner.runtime.sendUserMessage("nested message", { deliverAs: "steer" });
			await session.steer("nested steer");
			await session.followUp("nested follow up");
			return {
				messages: beforeStart.messages,
				systemPromptOptions: normalizeBuildSystemPromptOptions(
					options as Parameters<typeof normalizeBuildSystemPromptOptions>[0],
				),
			};
		});

		await withDeadline(session.prompt("outer prompt"), 1000);

		const inputs = submitted.filter(
			(draft): draft is Extract<SubmissionDraft, { type: "input" }> => draft.type === "input",
		);
		await vi.waitFor(
			() =>
				expect(inputs.map((draft) => [draft.content, draft.whenBusy])).toEqual(
					expect.arrayContaining([
						["nested message", "steer"],
						["nested steer", "steer"],
						["nested follow up", "followUp"],
						["outer prompt", "steer"],
					]),
				),
			{ timeout: 1000 },
		);
		expect(emitError).not.toHaveBeenCalled();
	});

	test("a concurrent prompt reports a timeout when idle preparation never finishes", async () => {
		type BeforeStartOutcome = {
			messages: BeforeAgentStartEventResult["message"][];
			systemPromptOptions: ReturnType<typeof normalizeBuildSystemPromptOptions>;
		};
		const { session, runner, beforeStart, submitted, emitError } = await setupFacade();
		let releaseFirst!: (value: BeforeStartOutcome) => void;
		const firstGate = new Promise<BeforeStartOutcome>((resolve) => {
			releaseFirst = resolve;
		});
		let firstResult: BeforeStartOutcome | undefined;
		runner.emitBeforeAgentStart.mockImplementationOnce(async (trigger: unknown, options: unknown) => {
			beforeStart.triggers.push(trigger);
			firstResult = {
				messages: [],
				systemPromptOptions: normalizeBuildSystemPromptOptions(
					options as Parameters<typeof normalizeBuildSystemPromptOptions>[0],
				),
			};
			return await firstGate;
		});

		const first = session.prompt("slow");
		first.catch(() => undefined);
		await vi.waitFor(() => expect(beforeStart.triggers).toHaveLength(1));
		vi.useFakeTimers();
		try {
			const second = session.prompt("waiter");
			await vi.advanceTimersByTimeAsync(30_000);
			vi.useRealTimers();
			await withDeadline(second, 1000);
			expect(emitError).toHaveBeenCalledWith({
				extensionPath: "<durable-tui>",
				event: "before_agent_start",
				error: expect.stringContaining("timed out waiting for idle preparation"),
			});
			expect(
				submitted.some(
					(draft) =>
						draft.type === "input" &&
						(draft as { content?: unknown }).content === "waiter" &&
						(draft as { whenBusy?: unknown }).whenBusy === "steer",
				),
			).toBe(true);
			if (firstResult === undefined) throw new Error("first before_agent_start result missing");
			releaseFirst(firstResult);
			await withDeadline(first, 1000);
		} finally {
			vi.useRealTimers();
			if (firstResult !== undefined) releaseFirst(firstResult);
		}
	});

	test("prompt waits for the delayed watch terminal view instead of returning early", async () => {
		const { session, root, submitted, target, pushView } = await setupFacade();
		pushView({ conversation: { id: "conv-1" }, entries: [], docs: {} });
		await new Promise((resolve) => setTimeout(resolve, 5));
		let resolveWait!: (value: unknown) => void;
		const waitPromise = new Promise<unknown>((resolve) => {
			resolveWait = resolve;
		});
		const delayedSubmission = {
			id: "sub-delayed",
			status: vi.fn(async () => ({})),
			wait: vi.fn(async () => await waitPromise),
			abort: vi.fn(async () => "aborted" as const),
		};
		const defaultSubmit = root.submit.getMockImplementation() as
			| ((draft: SubmissionDraft, context: Context) => Promise<Submission>)
			| undefined;
		if (defaultSubmit === undefined) throw new Error("missing default submit implementation");
		root.submit.mockImplementationOnce(async (draft: SubmissionDraft, context: Context) => {
			await defaultSubmit(draft, context);
			return delayedSubmission as unknown as Submission;
		});

		let promptResolved = false;
		const promptPromise = session.prompt("delayed").then(() => {
			promptResolved = true;
		});
		await vi.waitFor(() => expect(submitted).toHaveLength(1));
		resolveWait({ status: "done", entry: "e1", answer: "a1" });
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(promptResolved).toBe(false);

		pushView({
			conversation: { id: "conv-1" },
			entries: [],
			docs: { "pi.live": { run: { taskId: "t1", inputs: [], turns: 0 } } },
		});
		await vi.waitFor(() => expect(session.isStreaming).toBe(true));
		await new Promise((resolve) => setTimeout(resolve, 15));
		expect(promptResolved).toBe(false);

		pushView({ conversation: { id: "conv-1" }, entries: [], docs: {} });
		await withDeadline(promptPromise, 1000);
		expect(promptResolved).toBe(true);
		expect(session.isStreaming).toBe(false);
		expect(
			target._handleAgentEvent.mock.calls.some(([event]) => (event as { type?: string }).type === "agent_end"),
		).toBe(true);
	});
});

describe("durable-tui facade tool bridge wiring", () => {
	test("passes seam tool hooks to createStableToolBridge", async () => {
		const { runner } = await setupFacade();
		const bridgeCalls = vi.mocked(createStableToolBridge).mock.calls;
		const options = bridgeCalls.at(-1)?.[0];
		if (options?.hooks === undefined) throw new Error("tool bridge hooks missing");
		expect(options.hooks.emitToolCall).toBeTypeOf("function");
		expect(options.hooks.emitToolResult).toBeTypeOf("function");

		await options.hooks.emitToolCall({
			toolCallId: "call-1",
			toolName: "echo",
			input: { text: "hi" },
		});
		expect(runner.emitToolCall).toHaveBeenCalledWith({
			type: "tool_call",
			toolName: "echo",
			toolCallId: "call-1",
			input: { text: "hi" },
		});

		const result: ToolExecutionResult = { output: [{ type: "text", text: "ok" }], isError: false };
		await options.hooks.emitToolResult({ toolCallId: "call-1", toolName: "echo", input: {} }, result);
		expect(runner.emitToolResult).toHaveBeenCalledWith({
			type: "tool_result",
			toolName: "echo",
			toolCallId: "call-1",
			input: {},
			content: [{ type: "text", text: "ok" }],
			isError: false,
			usage: undefined,
		});
	});
});

describe("durable-tui facade steer/followUp forwarding", () => {
	test("forwards steer images and rpc source into input handlers, durable input, and before_agent_start", async () => {
		const { session, runner, beforeStart, submitted } = await setupFacade();
		const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
		vi.mocked(runner.hasHandlers).mockReturnValue(true);

		expect(await session.steer("look at this", [image], { source: "rpc" })).toBe("queued");

		expect(runner.emitInput).toHaveBeenCalledWith("look at this", [image], "rpc", undefined);
		expect(submitted.filter((draft) => draft.type === "input")).toEqual([
			{
				type: "input",
				content: [{ type: "text", text: "look at this" }, image],
				whenBusy: "steer",
			},
		]);
		expect(beforeStart.triggers[0]).toEqual({
			messageType: "user",
			prompt: "look at this",
			images: [image],
		});
	});

	test("forwards followUp images and rpc source into input handlers, durable input, and before_agent_start", async () => {
		const { session, runner, beforeStart, submitted } = await setupFacade();
		const image = { type: "image" as const, data: "BBBB", mimeType: "image/png" };
		vi.mocked(runner.hasHandlers).mockReturnValue(true);

		expect(await session.followUp("look later", [image], { source: "rpc" })).toBe("queued");

		expect(runner.emitInput).toHaveBeenCalledWith("look later", [image], "rpc", undefined);
		// An idle submission starts a new run, so the seam marks it "steer"
		// regardless of the followUp behavior it was called with.
		expect(submitted.filter((draft) => draft.type === "input")).toEqual([
			{
				type: "input",
				content: [{ type: "text", text: "look later" }, image],
				whenBusy: "steer",
			},
		]);
		expect(beforeStart.triggers[0]).toEqual({
			messageType: "user",
			prompt: "look later",
			images: [image],
		});
	});

	test.each(["steer", "followUp"] as const)("keeps %s images and source unset when not provided", async (method) => {
		const { session, runner, submitted } = await setupFacade();
		vi.mocked(runner.hasHandlers).mockReturnValue(true);

		const disposition = method === "steer" ? await session.steer("plain") : await session.followUp("plain");

		expect(disposition).toBe("queued");
		expect(runner.emitInput).toHaveBeenCalledWith("plain", undefined, "interactive", undefined);
		const inputs = submitted.filter((draft) => draft.type === "input");
		// An idle submission starts a new run, so the seam marks it "steer"
		// regardless of the queueing behavior it was called with.
		expect(inputs).toEqual([{ type: "input", content: "plain", whenBusy: "steer" }]);
	});

	test("forwards busy steer images and rpc source into the queued input", async () => {
		const { session, root, runner, pushView, submitted } = await setupFacade();
		pushView({
			conversation: { id: "conv-1" },
			entries: [],
			docs: { "pi.live": { run: { taskId: "t1", inputs: [], turns: 0 } } },
		});
		await vi.waitFor(() => expect(session.isStreaming).toBe(true));
		const never = new Promise<never>(() => {});
		root.submit.mockImplementation(async (draft: SubmissionDraft) => {
			submitted.push(draft);
			return {
				id: `sub-${submitted.length}`,
				wait: vi.fn(() => never),
				status: vi.fn(),
				abort: vi.fn(),
			} as unknown as Submission;
		});
		const image = { type: "image" as const, data: "CCCC", mimeType: "image/png" };
		vi.mocked(runner.hasHandlers).mockReturnValue(true);

		expect(await withDeadline(session.steer("busy look", [image], { source: "rpc" }))).toBe("queued");

		expect(runner.emitInput).toHaveBeenCalledWith("busy look", [image], "rpc", "steer");
		expect(submitted.at(-1)).toEqual({
			type: "input",
			content: [{ type: "text", text: "busy look" }, image],
			whenBusy: "steer",
		});
	});
});

describe("durable-tui facade preflight timing", () => {
	test("fires the prompt preflight with started at admission, before the run settles", async () => {
		const { session, root, submitted } = await setupFacade();
		let settleRun!: () => void;
		const runSettled = new Promise<void>((resolve) => {
			settleRun = vi.fn(resolve);
		});
		root.submit.mockImplementation(async (draft: SubmissionDraft) => {
			submitted.push(draft);
			return {
				id: "sub-1",
				wait: vi.fn(() => runSettled.then(() => ({}))),
				status: vi.fn(),
				abort: vi.fn(),
			} as unknown as Submission;
		});
		const preflight = vi.fn();

		const pending = session.prompt("slow run", { preflightResult: preflight });
		pending.catch(() => undefined);
		await vi.waitFor(() => expect(preflight).toHaveBeenCalledTimes(1));
		expect(preflight).toHaveBeenCalledWith("started");
		expect(settleRun).not.toHaveBeenCalled();

		settleRun();
		await expect(pending).resolves.toBeUndefined();
		expect(preflight).toHaveBeenCalledTimes(1);
	});

	test("fires the prompt preflight with handled when an input handler absorbs the message", async () => {
		const { session, runner, submitted } = await setupFacade();
		vi.mocked(runner.hasHandlers).mockReturnValue(true);
		vi.mocked(runner.emitInput).mockResolvedValue({ action: "handled" as const });
		const preflight = vi.fn();

		await session.prompt("absorbed", { preflightResult: preflight });

		expect(preflight).toHaveBeenCalledTimes(1);
		expect(preflight).toHaveBeenCalledWith("handled");
		expect(submitted).toEqual([]);
	});

	test("fires the prompt preflight with queued while the run is streaming", async () => {
		const { session, root, pushView, submitted } = await setupFacade();
		pushView({
			conversation: { id: "conv-1" },
			entries: [],
			docs: { "pi.live": { run: { taskId: "t1", inputs: [], turns: 0 } } },
		});
		await vi.waitFor(() => expect(session.isStreaming).toBe(true));
		const never = new Promise<never>(() => {});
		root.submit.mockImplementation(async (draft: SubmissionDraft) => {
			submitted.push(draft);
			return {
				id: "sub-1",
				wait: vi.fn(() => never),
				status: vi.fn(),
				abort: vi.fn(),
			} as unknown as Submission;
		});
		const preflight = vi.fn();

		await session.prompt("queued prompt", { streamingBehavior: "steer", preflightResult: preflight });

		expect(preflight).toHaveBeenCalledTimes(1);
		expect(preflight).toHaveBeenCalledWith("queued");
	});

	test("does not fire the prompt preflight when admission rejects", async () => {
		const { session, root } = await setupFacade();
		root.submit.mockRejectedValueOnce(new Error("storage down"));
		const preflight = vi.fn();

		await expect(session.prompt("rejected", { preflightResult: preflight })).rejects.toThrow("storage down");

		expect(preflight).not.toHaveBeenCalled();
	});

	test("idle steer resolves queued at admission while the started run is still settling", async () => {
		const { session, root, submitted } = await setupFacade();
		let settleRun!: () => void;
		const runSettled = new Promise<void>((resolve) => {
			settleRun = vi.fn(resolve);
		});
		root.submit.mockImplementation(async (draft: SubmissionDraft) => {
			submitted.push(draft);
			return {
				id: "sub-1",
				wait: vi.fn(() => runSettled.then(() => ({}))),
				status: vi.fn(),
				abort: vi.fn(),
			} as unknown as Submission;
		});

		const pending = session.steer("idle steer");
		await vi.waitFor(() => expect(submitted).toHaveLength(1));
		await expect(withDeadline(pending, 100)).resolves.toBe("queued");
		expect(settleRun).not.toHaveBeenCalled();

		settleRun();
	});

	test("reports a late idle-steer settlement failure through the runner after resolving", async () => {
		const { session, root, runner, submitted } = await setupFacade();
		let failRun!: (error: Error) => void;
		const runFailed = new Promise<never>((_resolve, reject) => {
			failRun = reject;
		});
		root.submit.mockImplementation(async (draft: SubmissionDraft) => {
			submitted.push(draft);
			return {
				id: "sub-1",
				wait: vi.fn(() => runFailed),
				status: vi.fn(),
				abort: vi.fn(),
			} as unknown as Submission;
		});

		await expect(withDeadline(session.steer("doomed steer"), 500)).resolves.toBe("queued");
		failRun(new Error("storage died mid-run"));
		await vi.waitFor(() =>
			expect(runner.emitError).toHaveBeenCalledWith(
				expect.objectContaining({ event: "input", error: expect.stringContaining("storage died") }),
			),
		);
	});
});
