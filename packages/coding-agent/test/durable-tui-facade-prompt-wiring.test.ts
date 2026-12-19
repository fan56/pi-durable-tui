import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { PromptInput, PromptSection, Registry } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ToolDefinition } from "../src/core/extensions/types.ts";
import type { SettingsManager } from "../src/core/settings-manager.ts";
import { buildSystemPromptSections } from "../src/core/system-prompt.ts";
import type { BridgePromptOptions } from "../src/experimental/durable-tui/bridge-prompt.ts";
import {
	createDurableTuiSession,
	type DurableTuiSession,
} from "../src/experimental/durable-tui/durable-agent-session.ts";
import type { CodingRegistryOptions } from "../src/experimental/durable-tui/harness-setup.ts";
import { createPiPrompt } from "../src/experimental/durable-tui/prompt.ts";

// Wrap the upstream builder so tests can observe the options pi-prompt and the bridge re-render pass through; the
// mock delegates to the real implementation, so rendered output stays real.
vi.mock("../src/core/system-prompt.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/core/system-prompt.ts")>();
	return { ...actual, buildSystemPromptSections: vi.fn(actual.buildSystemPromptSections) };
});

const h = vi.hoisted(() => ({
	session: undefined as unknown,
	root: undefined as unknown,
	harness: undefined as unknown,
	services: undefined as unknown,
	sessionManager: undefined as unknown,
	registry: undefined as Registry | undefined,
	codingRegistry: undefined as
		| {
				settingsManager: unknown;
				cwd: string;
				options: CodingRegistryOptions | undefined;
		  }
		| undefined,
	bridgeOptions: undefined as BridgePromptOptions | undefined,
	systemPrompt: undefined as string | undefined,
	appendSystemPrompt: [] as string[],
	location: {
		cwd: "/tmp/pi-durable-tui-facade-prompt-wiring/project",
		directory: "/tmp/pi-durable-tui-facade-prompt-wiring/session",
		database: "/tmp/pi-durable-tui-facade-prompt-wiring/session/session.sqlite",
		id: "location-1",
		created: true,
		release: vi.fn(async () => undefined),
	},
}));

vi.mock("@earendil-works/pi-durable", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-durable")>();
	return {
		...actual,
		Harness: {
			open: vi.fn(async (_storage: unknown, options: { registry: Registry }) => {
				h.registry = options.registry;
				return h.harness;
			}),
		},
	};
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
// Real createCodingRegistry: the facade wiring under test must run against the real registry, pi-prompt sections, and
// the real bridge extension. Only the HTTP setup and the model resolution get stubbed out.
vi.mock("../src/experimental/durable-tui/harness-setup.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/experimental/durable-tui/harness-setup.ts")>();
	return {
		...actual,
		configureHarnessHttp: vi.fn(),
		findInitialAgentModel: vi.fn(async () => ({
			model: undefined,
			thinkingLevel: undefined,
			fallbackMessage: undefined,
		})),
		createCodingRegistry: vi.fn((settingsManager: unknown, cwd: string, options?: CodingRegistryOptions) => {
			h.codingRegistry = { settingsManager, cwd, options };
			return actual.createCodingRegistry(
				settingsManager as Parameters<typeof actual.createCodingRegistry>[0],
				cwd,
				options,
			);
		}),
	};
});
vi.mock("../src/experimental/durable-tui/bridge-prompt.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/experimental/durable-tui/bridge-prompt.ts")>();
	return {
		...actual,
		createBridgePromptExtension: vi.fn((options: BridgePromptOptions) => {
			h.bridgeOptions = options;
			return actual.createBridgePromptExtension(options);
		}),
	};
});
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
/** The stable session's tool registry view; the facade fixture's getToolDefinition reads it. */
let stableDefinitions = new Map<string, ToolDefinition>();

beforeEach(() => {
	vi.clearAllMocks();
	// Keep context files and skills deterministic: point the agent dir at an empty temp directory, and give the
	// session a real cwd so the real prompt load reads an empty project.
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-facade-prompt-wiring-"));
	tempDirs.push(dir);
	h.location.cwd = dir;
	h.registry = undefined;
	h.codingRegistry = undefined;
	h.bridgeOptions = undefined;
	h.systemPrompt = undefined;
	h.appendSystemPrompt = [];
	stableDefinitions = new Map();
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

function makeDefinition(name: string, options: { snippet?: string; guidelines?: string[] } = {}): ToolDefinition {
	return {
		name,
		label: name,
		description: `${name} fixture`,
		parameters: {},
		...(options.snippet === undefined ? {} : { promptSnippet: options.snippet }),
		...(options.guidelines === undefined ? {} : { promptGuidelines: options.guidelines }),
	} as unknown as ToolDefinition;
}

class FakeAgentSession {
	_steeringMessages: string[] = [];
	_followUpMessages: string[] = [];
	_entryIdsByMessage = new WeakMap<object, string>();
	isIdle = true;
	isCompacting = false;
	model: { id: string; name: string; provider: string } | undefined = {
		id: "model-a",
		name: "Model A",
		provider: "faux",
	};
	extensionRunner: Record<string, unknown> = {
		runtime: {
			getAllTools: vi.fn(() => []),
			getActiveTools: vi.fn(() => []),
			setActiveTools: vi.fn(),
			sendMessage: vi.fn(),
			sendUserMessage: vi.fn(),
			appendEntry: vi.fn(),
		},
		emitError: vi.fn(),
		emit: vi.fn(async () => undefined),
		emitToolCall: vi.fn(async () => undefined),
		emitToolResult: vi.fn(async () => undefined),
		getCommand: vi.fn(() => undefined),
		createCommandContext: vi.fn(() => ({ getSystemPromptOptions: () => ({ cwd: h.location.cwd }) })),
		emitBeforeAgentStart: vi.fn(async () => ({ messages: [] })),
		hasHandlers: vi.fn(() => false),
		hasUI: vi.fn(() => true),
		getUIContext: vi.fn(() => ({ notify: vi.fn() })),
	};
	promptTemplates: readonly unknown[] = [];
	_emit = vi.fn();
	_emitQueueUpdate = vi.fn();
	_handleAgentEvent = vi.fn(async (_event: unknown) => undefined);
	_tryExecuteExtensionCommand = vi.fn(async (_text: string) => false);
	_runInputHandlers = vi.fn(async (text: string) => ({ text, images: undefined }));
	dispose = vi.fn(async () => undefined);
	sessionManager = h.sessionManager;

	_refreshToolRegistry(): void {}

	getActiveToolNames(): string[] {
		return [];
	}

	getAllTools(): [] {
		return [];
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return stableDefinitions.get(name);
	}

	getContextUsage(): undefined {
		return undefined;
	}

	abort(): void {}
}

async function setupFacade(
	facadeOptions: Record<string, unknown> = {},
): Promise<{ created: DurableTuiSession; stableSession: FakeAgentSession }> {
	const sessionManager = {
		appendCompaction: vi.fn(() => "entry-1"),
		appendCustomEntry: vi.fn(() => "custom-1"),
		appendCustomMessageEntry: vi.fn(() => "custom-message-1"),
		getEntry: vi.fn(),
	};
	h.sessionManager = sessionManager;
	const session = new FakeAgentSession();
	const root = {
		id: "conv-1",
		configure: vi.fn(async () => undefined),
		agent: vi.fn(async () => ({ model: undefined, thinkingLevel: undefined, tools: [], callable: [] })),
		context: vi.fn(async () => ({ entries: [] })),
		watch: vi.fn(async () => ({
			start: vi.fn((_callback: unknown) => undefined),
			stop: vi.fn(async () => undefined),
		})),
		submit: vi.fn(async () => ({
			id: "sub-1",
			status: vi.fn(async () => ({})),
			wait: vi.fn(async () => ({})),
			abort: vi.fn(async () => "aborted" as const),
		})),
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
			getSkillPaths: () => [],
			getGlobalSettings: () => ({}),
			getHttpIdleTimeoutMs: () => 0,
			getRetrySettings: () => ({ maxRetries: 1 }),
			getCompactionSettings: () => ({}),
		},
		resourceLoader: {
			getSkills: vi.fn(() => ({ skills: [], diagnostics: [] })),
			getPrompts: vi.fn(() => ({ prompts: [], diagnostics: [] })),
			getSystemPrompt: vi.fn(() => h.systemPrompt),
			getAppendSystemPrompt: vi.fn(() => h.appendSystemPrompt),
		},
		diagnostics: [],
	};
	h.session = session;
	h.root = root;
	h.harness = harness;
	h.services = services;
	const created = await createDurableTuiSession({
		cwd: h.location.cwd,
		continueSession: false,
		...facadeOptions,
	});
	createdSessions.push(created);
	return { created, stableSession: session };
}

function makeInput(toolNames: readonly string[]): PromptInput {
	return {
		conversationId: "conversation",
		agent: {
			thinkingLevel: "off",
			// The real selection includes `pi-prompt`; the bridge wrap checks for
			// it and passes sections through otherwise (P2-3).
			extensions: [{ name: "pi-prompt" }],
			tools: toolNames.map((name) => ({ name })),
			callable: [],
			deferred: [],
			sections: [],
		},
		env: undefined,
		shown: {},
		read: {},
	} as unknown as PromptInput;
}

/** Resolve the installed `pi-bridge-prompt` wraps over `pi-prompt`'s sections the way durable applies them. */
function wrappedSections(registry: Registry): Map<string, PromptSection> {
	const snapshot = registry.snapshot();
	const piPrompt = snapshot.extension("pi-prompt");
	const bridge = snapshot.extension("pi-bridge-prompt");
	if (piPrompt === undefined || bridge === undefined) throw new Error("prompt extensions are not installed");
	const sections = new Map((piPrompt.sections ?? []).map((section) => [section.key, section]));
	for (const wrap of bridge.wraps ?? []) {
		if (wrap.kind !== "section") continue;
		const target = sections.get(wrap.section);
		if (target !== undefined) sections.set(wrap.section, wrap.wrap(target));
	}
	return sections;
}

function renderSection(section: PromptSection, input: PromptInput): string | undefined {
	const rendered = section.render(input, {} as Context);
	return typeof rendered === "string" ? rendered : undefined;
}

function lastBuildOptions(): Parameters<typeof buildSystemPromptSections>[0] {
	const calls = vi.mocked(buildSystemPromptSections).mock.calls;
	expect(calls.length).toBeGreaterThan(0);
	return calls[calls.length - 1]![0];
}

describe("durable-tui facade prompt wiring (A-WP2b / A-WP2c)", () => {
	test("the facade installs the bridge prompt extension after pi-prompt in the coding registry", async () => {
		await setupFacade();
		const installed = h
			.registry!.snapshot()
			.installed()
			.map((extension) => extension.name);
		expect(installed).toContain("pi-prompt");
		expect(installed).toContain("pi-bridge-prompt");
		expect(installed.indexOf("pi-prompt")).toBeLessThan(installed.indexOf("pi-bridge-prompt"));
	});

	test("the facade installs the system prompt override after pi-context-events (ticket 020 B-WP2b)", async () => {
		await setupFacade();
		// Registry order is hook order (durable dispatches `pi.generation`
		// beforeRequest in install order), so the projection must be installed
		// after `createCodingRegistry` put `pi-context-events` in — upstream also
		// projects the forced prompt after the `context` processors.
		const installed = h
			.registry!.snapshot()
			.installed()
			.map((extension) => extension.name);
		expect(installed).toContain("pi-context-events");
		expect(installed).toContain("pi-system-prompt-override");
		expect(installed.indexOf("pi-context-events")).toBeLessThan(installed.indexOf("pi-system-prompt-override"));
	});

	test("the bridge extension gets the stable session and the exact settings, cwd, and sources createPiPrompt got", async () => {
		await setupFacade();
		expect(h.bridgeOptions).toBeDefined();
		expect(h.codingRegistry).toBeDefined();
		// The STABLE session, not the facade proxy: the proxy's getToolDefinition override returns durable
		// ToolRegistrations without promptSnippet, which would silently strip every bridged snippet.
		expect(h.bridgeOptions!.session).toBe(h.session);
		expect(h.bridgeOptions!.settings).toBe(h.codingRegistry!.settingsManager);
		expect(h.bridgeOptions!.fallbackCwd).toBe(h.codingRegistry!.cwd);
		expect(h.codingRegistry!.options?.systemPromptSources).toBeDefined();
		expect(h.bridgeOptions!.sources).toBe(h.codingRegistry!.options?.systemPromptSources);
	});

	test("bridged snippets surface when rendered through the real facade proxy path", async () => {
		const definition = makeDefinition("memory_save", {
			snippet: "save a topic memory for later",
			guidelines: ["Save a memory when the user states a lasting preference"],
		});
		stableDefinitions.set("memory_save", definition);
		const { created } = await setupFacade();
		// The proxy is what extensions and the runtime see; its tool surface has no promptSnippet. The rendered
		// prompt below still carrying the snippet proves the extension reads the stable session behind the proxy.
		expect(created.session.getToolDefinition("memory_save")).toBeUndefined();
		expect((h.session as FakeAgentSession).getToolDefinition("memory_save")).toBe(definition);

		const input = makeInput(["read", "bash", "memory_save"]);
		const sections = wrappedSections(h.registry!);
		const tools = renderSection(sections.get("tools")!, input);
		const rules = renderSection(sections.get("rules")!, input);
		expect(tools).toContain("- memory_save: save a topic memory for later");
		expect(rules).toContain("- Save a memory when the user states a lasting preference");
	});

	test("SYSTEM.md and APPEND_SYSTEM.md reach the prompt through the shared sources, paragraphs joined with newlines", async () => {
		h.systemPrompt = "custom system prompt";
		h.appendSystemPrompt = ["first paragraph", "second paragraph"];
		await setupFacade();
		const snapshot = h.registry!.snapshot();
		const piPrompt = snapshot.extension("pi-prompt")!;
		const sections = new Map((piPrompt.sections ?? []).map((section) => [section.key, section]));
		const input = makeInput(["read", "bash"]);
		// SYSTEM.md replaces the preamble like upstream's customPrompt.
		expect(renderSection(sections.get("preamble")!, input)).toBe("custom system prompt");
		// APPEND_SYSTEM.md renders as the addendum with the paragraphs joined the way upstream joins them
		// (the builder wraps the section in its own tag).
		expect(renderSection(sections.get("addendum")!, input)).toBe(
			"<addendum>\nfirst paragraph\n\nsecond paragraph\n</addendum>",
		);
		// With SYSTEM.md the tools section renders nothing for pi-prompt; the bridge re-render agrees, so the
		// wrap must not resurrect or drop the section (the two extensions render from the same inputs).
		const wrapped = wrappedSections(h.registry!);
		expect(renderSection(wrapped.get("tools")!, input)).toBeUndefined();
	});

	test("without bridged snippets, the installed prompt is byte-identical to pi-prompt before the install", async () => {
		// A bridged-named tool whose stable definition carries no snippet: the bridge contributes nothing.
		stableDefinitions.set("memory_save", makeDefinition("memory_save"));
		await setupFacade();
		const coding = h.codingRegistry!;
		const sources = coding.options?.systemPromptSources;
		expect(sources).toBeDefined();
		// "Before the install": the same pi-prompt extension with the same settings, cwd, and sources object.
		const bare = createPiPrompt(coding.settingsManager as SettingsManager, coding.cwd, sources);
		const bareSections = new Map((bare.sections ?? []).map((section) => [section.key, section]));
		const wrapped = wrappedSections(h.registry!);
		const input = makeInput(["read", "bash", "memory_save"]);
		expect(wrapped.size).toBe(bareSections.size);
		for (const [key, section] of wrapped) {
			const bareSection = bareSections.get(key);
			expect(bareSection, `pi-prompt lost its ${key} section`).toBeDefined();
			expect(renderSection(section, input)).toBe(renderSection(bareSection!, input));
		}
	});

	test("a /model switch shows up in the next render through both pi-prompt and the bridge re-render", async () => {
		const { stableSession } = await setupFacade();
		const sections = wrappedSections(h.registry!);
		// First render: the build sees the session's current model.
		renderSection(sections.get("preamble")!, makeInput(["read", "bash"]));
		expect(lastBuildOptions().model).toEqual({ id: "model-a", name: "Model A", provider: "faux" });
		// /model switches the facade's current model; the next render (a fresh request input) uses it.
		stableSession.model = { id: "model-b", name: "Model B", provider: "faux" };
		renderSection(sections.get("tools")!, makeInput(["read", "bash"]));
		expect(lastBuildOptions().model).toEqual({ id: "model-b", name: "Model B", provider: "faux" });
		// The bridge re-render reads the same sources object, so it renders the switched model too.
		renderSection(sections.get("rules")!, makeInput(["read", "bash"]));
		expect(lastBuildOptions().model).toEqual({ id: "model-b", name: "Model B", provider: "faux" });
	});

	test("the facade forwards CLI --system-prompt / --append-system-prompt to the resource loader", async () => {
		const { createAgentSessionServices } = await import("../src/core/agent-session-services.ts");
		await setupFacade({ systemPrompt: "cli prompt", appendSystemPrompt: ["cli paragraph"] });
		const options = vi.mocked(createAgentSessionServices).mock.calls[0]?.[0]?.resourceLoaderOptions;
		expect(options).toMatchObject({ systemPrompt: "cli prompt", appendSystemPrompt: ["cli paragraph"] });
	});

	test("without the CLI prompt flags, the loader options carry neither", async () => {
		const { createAgentSessionServices } = await import("../src/core/agent-session-services.ts");
		await setupFacade();
		const options = vi.mocked(createAgentSessionServices).mock.calls[0]?.[0]?.resourceLoaderOptions;
		expect(options).not.toHaveProperty("systemPrompt");
		expect(options).not.toHaveProperty("appendSystemPrompt");
	});
});
