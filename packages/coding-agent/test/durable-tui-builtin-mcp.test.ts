import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Submission, SubmissionDraft } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createDurableTuiSession } from "../src/experimental/durable-tui/durable-agent-session.ts";
import {
	isBuiltinMcpEnabledBySettings,
	readBuiltinMcpSettingsPatterns,
	shouldLoadBuiltInMcpViaCliPath,
} from "../src/experimental/durable-tui/extension-picker.ts";
import { PENDING_NAMESPACE_FACTORY_NAME } from "../src/experimental/durable-tui/pending-namespaces.ts";
import { createStableToolBridge } from "../src/experimental/durable-tui/tool-bridge.ts";
import { builtInExtensions } from "../src/extensions/index.ts";

vi.mock("../src/utils/sleep.ts", () => ({
	sleep: vi.fn(async () => undefined),
}));

const h = vi.hoisted(() => ({
	session: undefined as unknown,
	root: undefined as unknown,
	harness: undefined as unknown,
	services: undefined as unknown,
	sessionManager: undefined as unknown,
	servicesOptions: [] as unknown[],
	location: {
		cwd: "/tmp/pi-durable-tui-builtin-mcp-test/project",
		directory: "/tmp/pi-durable-tui-builtin-mcp-test/session",
		database: "/tmp/pi-durable-tui-builtin-mcp-test/session/session.sqlite",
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
	createAgentSessionServices: vi.fn(async (options: unknown) => {
		h.servicesOptions.push(options);
		return h.services;
	}),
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

class FakeAgentSession {
	isIdle = true;
	isCompacting = false;
	extensionRunner = {
		runtime: {
			sendMessage: vi.fn(),
			sendUserMessage: vi.fn(),
			appendEntry: vi.fn(),
		},
		emitError: vi.fn(),
		emit: vi.fn(async () => undefined),
		emitToolCall: vi.fn(async () => undefined),
		emitToolResult: vi.fn(async () => undefined),
		getCommand: vi.fn(() => undefined),
		createCommandContext: vi.fn(() => undefined),
		emitBeforeAgentStart: vi.fn(async () => undefined),
		hasHandlers: vi.fn(() => false),
		emitInput: vi.fn(async () => ({ action: "handled" as const })),
		hasUI: vi.fn(() => false),
		getUIContext: vi.fn(() => ({ notify: vi.fn() })),
	};
	promptTemplates: readonly unknown[] = [];
	_emit = vi.fn();
	_emitQueueUpdate = vi.fn();
	_handleAgentEvent = vi.fn(async () => undefined);
	_tryExecuteExtensionCommand = vi.fn(async () => false);
	_runInputHandlers = vi.fn(async (text: string) => ({ text, images: undefined }));
	dispose = vi.fn(async () => undefined);
	reload = vi.fn(async (_options?: { beforeSessionStart?: () => void | Promise<void> }) => undefined);
	sessionManager = {
		appendCustomEntry: vi.fn(() => "entry-1"),
		getEntry: vi.fn(() => undefined),
	};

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

function buildFacadeFixtures(): void {
	const session = new FakeAgentSession();
	const submission = {
		id: "sub-1",
		status: vi.fn(async () => ({})),
		wait: vi.fn(async () => ({})),
		abort: vi.fn(async () => "aborted" as const),
	};
	const root = {
		id: "conv-1",
		configure: vi.fn(async () => undefined),
		agent: vi.fn(async () => ({ model: undefined, thinkingLevel: undefined, tools: [] })),
		context: vi.fn(async () => ({ entries: [] })),
		watch: vi.fn(async () => ({ start: vi.fn(), stop: vi.fn(async () => undefined) })),
		submit: vi.fn(
			async (_draft: SubmissionDraft, _context: unknown): Promise<Submission> => submission as unknown as Submission,
		),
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
		resourceLoader: {},
		diagnostics: [],
	};
	h.session = session;
	h.root = root;
	h.harness = harness;
	h.services = services;
	h.sessionManager = { appendCompaction: vi.fn(() => "entry-1") };
}

async function createFacade(options: {
	noExtensions?: boolean;
	extraExtensions?: string[];
	builtinMcpCliPathGate?: boolean;
}): Promise<void> {
	const tui = await createDurableTuiSession({ cwd: h.location.cwd, ...options });
	await tui.close();
}

const mcpFactoryEntry = builtInExtensions.find((extension) => extension.name === "mcp");
if (mcpFactoryEntry === undefined) throw new Error("built-in mcp extension missing");
const mcpFactory = mcpFactoryEntry;

function lastServicesOptions(): {
	resourceLoaderOptions?: {
		noExtensions?: boolean;
		additionalExtensionPaths?: string[];
		extensionFactories?: Array<{ name?: string }>;
	};
} {
	const options = h.servicesOptions.at(-1) as {
		resourceLoaderOptions?: {
			noExtensions?: boolean;
			additionalExtensionPaths?: string[];
			extensionFactories?: Array<{ name?: string }>;
		};
	};
	expect(options).toBeDefined();
	return options;
}

describe("durable facade built-in MCP wiring", () => {
	const defaultLocationCwd = "/tmp/pi-durable-tui-builtin-mcp-test/project";
	beforeEach(() => {
		h.servicesOptions.length = 0;
		buildFacadeFixtures();
	});
	afterEach(() => {
		h.location.cwd = defaultLocationCwd;
	});

	test("default boot passes the built-in mcp factory plus the fork's pending-sync factory, upstream discovery untouched", async () => {
		await createFacade({});
		const options = lastServicesOptions();
		const factories = options.resourceLoaderOptions?.extensionFactories ?? [];
		expect(factories.map((factory) => factory.name)).toEqual(["mcp", PENDING_NAMESPACE_FACTORY_NAME]);
		expect(factories[0]).toBe(mcpFactory);
		expect(options.resourceLoaderOptions?.noExtensions).toBeUndefined();
		expect(options.resourceLoaderOptions?.additionalExtensionPaths).toBeUndefined();
	});

	test("the other built-in extensions are never passed", async () => {
		await createFacade({ noExtensions: true, extraExtensions: ["/tmp/some-ext"] });
		const options = lastServicesOptions();
		const names = (options.resourceLoaderOptions?.extensionFactories ?? []).map((factory) => factory.name);
		expect(names).toEqual(["mcp", PENDING_NAMESPACE_FACTORY_NAME]);
		expect(names).not.toContain("codemode");
		expect(names).not.toContain("tool-search");
		expect(names).not.toContain("llama.cpp");
	});

	test("--no-extensions keeps the factory pass but flags noExtensions (upstream skips built-ins there; the fork's non-builtin pending-sync factory still rides along)", async () => {
		await createFacade({ noExtensions: true });
		const options = lastServicesOptions();
		expect(options.resourceLoaderOptions?.noExtensions).toBe(true);
		expect(options.resourceLoaderOptions?.extensionFactories?.map((factory) => factory.name)).toEqual([
			"mcp",
			PENDING_NAMESPACE_FACTORY_NAME,
		]);
	});

	test("extra extensions ride on additionalExtensionPaths next to the factory pass", async () => {
		await createFacade({ extraExtensions: ["/tmp/only-ext"] });
		const options = lastServicesOptions();
		expect(options.resourceLoaderOptions?.additionalExtensionPaths).toEqual(["/tmp/only-ext"]);
		expect(options.resourceLoaderOptions?.extensionFactories?.map((factory) => factory.name)).toEqual([
			"mcp",
			PENDING_NAMESPACE_FACTORY_NAME,
		]);
	});

	test("filtered boot gate: the session cwd's settings leave builtin:mcp enabled, so it rides the CLI path", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-durable-gate-cwd-"));
		try {
			h.location.cwd = join(root, "project");
			await createFacade({ builtinMcpCliPathGate: true });
			const options = lastServicesOptions();
			expect(options.resourceLoaderOptions?.additionalExtensionPaths).toEqual(["builtin:mcp"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("filtered boot gate: a -builtin:mcp in the session cwd's project settings drops the CLI path", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-durable-gate-off-"));
		try {
			const cwd = join(root, "project");
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ extensions: ["-builtin:mcp"] }));
			h.location.cwd = cwd;
			await createFacade({ builtinMcpCliPathGate: true });
			const options = lastServicesOptions();
			expect(options.resourceLoaderOptions?.additionalExtensionPaths).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("filtered boot gate: two sessions in the same process decide independently per their own cwd (P2-4)", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-durable-gate-two-"));
		try {
			const enabledCwd = join(root, "enabled");
			const disabledCwd = join(root, "disabled");
			mkdirSync(join(disabledCwd, ".pi"), { recursive: true });
			writeFileSync(join(disabledCwd, ".pi", "settings.json"), JSON.stringify({ extensions: ["-builtin:mcp"] }));
			h.location.cwd = enabledCwd;
			await createFacade({ builtinMcpCliPathGate: true });
			// Fresh facade fixtures: the headless contract binds once per session.
			buildFacadeFixtures();
			h.location.cwd = disabledCwd;
			await createFacade({ builtinMcpCliPathGate: true });
			const first = h.servicesOptions.at(-2) as { resourceLoaderOptions?: { additionalExtensionPaths?: string[] } };
			const second = h.servicesOptions.at(-1) as { resourceLoaderOptions?: { additionalExtensionPaths?: string[] } };
			expect(first.resourceLoaderOptions?.additionalExtensionPaths).toEqual(["builtin:mcp"]);
			expect(second.resourceLoaderOptions?.additionalExtensionPaths).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("filtered boot gate: /reload re-decides the CLI path from the current settings (P2-4)", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-durable-gate-reload-"));
		try {
			const cwd = join(root, "project");
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			const settingsPath = join(cwd, ".pi", "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ extensions: ["-builtin:mcp"] }));
			h.location.cwd = cwd;
			// Simulate a loader whose CLI path list still carries builtin:mcp from
			// an earlier state (the real loader is mocked away here); the reload
			// override must resync it from the current settings before reloading.
			const loaderPaths = ["builtin:mcp", "/tmp/kept-ext"];
			(h.services as { resourceLoader: unknown }).resourceLoader = { additionalExtensionPaths: loaderPaths };
			const tui = await createDurableTuiSession({ cwd, builtinMcpCliPathGate: true });
			const session = tui.session as unknown as { reload: (options?: unknown) => Promise<void> };
			await session.reload();
			expect(loaderPaths).toEqual(["/tmp/kept-ext"]);
			// The reload reaches the raw session.
			const fakeSession = h.session as unknown as { reload: ReturnType<typeof vi.fn> };
			expect(fakeSession.reload).toHaveBeenCalledTimes(1);
			// Settings flip back on: the next reload restores the CLI path, first.
			writeFileSync(settingsPath, JSON.stringify({ extensions: ["+builtin:mcp"] }));
			await session.reload();
			expect(loaderPaths).toEqual(["builtin:mcp", "/tmp/kept-ext"]);
			await tui.close();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("the tool bridge reads the pending-namespace holder snapshot (A-WP5b)", async () => {
		await createFacade({});
		const bridgeOptions = vi.mocked(createStableToolBridge).mock.calls.at(-1)?.[0];
		expect(typeof bridgeOptions?.pendingNamespaces).toBe("function");
		// The holder starts empty: no pushes happened before the factory runs
		// inside the (mocked-away) resource loader.
		expect(bridgeOptions?.pendingNamespaces?.()).toEqual([]);
	});
});

describe("built-in MCP settings gate", () => {
	test("no settings patterns leaves it enabled", () => {
		expect(isBuiltinMcpEnabledBySettings([], [])).toBe(true);
	});

	test("global -builtin:mcp and !builtin:mcp disable it, +builtin:mcp keeps it", () => {
		expect(isBuiltinMcpEnabledBySettings(["-builtin:mcp"], [])).toBe(false);
		expect(isBuiltinMcpEnabledBySettings(["!builtin:mcp"], [])).toBe(false);
		expect(isBuiltinMcpEnabledBySettings(["+builtin:mcp"], [])).toBe(true);
	});

	test("other built-ins and unrelated patterns do not match", () => {
		expect(isBuiltinMcpEnabledBySettings(["-builtin:codemode"], [])).toBe(true);
		expect(isBuiltinMcpEnabledBySettings(["-builtin:tool-search"], [])).toBe(true);
		expect(isBuiltinMcpEnabledBySettings(["-builtin:llama.cpp"], [])).toBe(true);
	});

	test("project overrides win over the global setting, last match wins", () => {
		expect(isBuiltinMcpEnabledBySettings(["-builtin:mcp"], ["+builtin:mcp"])).toBe(true);
		expect(isBuiltinMcpEnabledBySettings(["+builtin:mcp"], ["-builtin:mcp"])).toBe(false);
		expect(isBuiltinMcpEnabledBySettings(["-builtin:mcp"], ["!other", "+builtin:mcp"])).toBe(true);
	});

	test("the per-session CLI-path gate reads the current settings for the given cwd (P2-4)", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-durable-gate-helper-"));
		try {
			const agentDir = join(root, "agent");
			const enabledCwd = join(root, "enabled");
			const disabledCwd = join(root, "disabled");
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(join(disabledCwd, ".pi"), { recursive: true });
			writeFileSync(join(disabledCwd, ".pi", "settings.json"), JSON.stringify({ extensions: ["-builtin:mcp"] }));
			expect(await shouldLoadBuiltInMcpViaCliPath(enabledCwd, agentDir)).toBe(true);
			expect(await shouldLoadBuiltInMcpViaCliPath(disabledCwd, agentDir)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("reads extension patterns from global and project settings", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-durable-builtin-mcp-gate-"));
		try {
			const agentDir = join(root, "agent");
			const cwd = join(root, "project");
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: ["-builtin:mcp"] }));
			writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ extensions: ["+builtin:mcp"] }));

			const patterns = await readBuiltinMcpSettingsPatterns(cwd, agentDir);
			expect(patterns.global).toEqual(["-builtin:mcp"]);
			expect(patterns.project).toEqual(["+builtin:mcp"]);
			expect(isBuiltinMcpEnabledBySettings(patterns.global, patterns.project)).toBe(true);

			const missing = await readBuiltinMcpSettingsPatterns(join(root, "nope"), join(root, "nope-agent"));
			expect(missing.global).toEqual([]);
			expect(missing.project).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("resource-loader built-in mcp semantics with the factory pass", () => {
	let root = "";
	let agentDir = "";
	let cwd = "";
	const previousAgentDirEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "pi-durable-builtin-mcp-loader-"));
		agentDir = join(root, "agent");
		cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		for (const key of ["PI_CODING_AGENT_DIR", "PI_AGENT_DIR"]) {
			previousAgentDirEnv[key] = process.env[key];
			process.env[key] = agentDir;
		}
	});

	afterEach(() => {
		for (const [key, value] of Object.entries(previousAgentDirEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});

	function makeLoader(options: {
		noExtensions?: boolean;
		additionalExtensionPaths?: string[];
	}): DefaultResourceLoader {
		return new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager: SettingsManager.create(cwd, agentDir),
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			...options,
			extensionFactories: [mcpFactory],
		});
	}

	async function loadedBuiltinPaths(loader: DefaultResourceLoader): Promise<string[]> {
		await loader.reload();
		const { extensions, errors } = loader.getExtensions();
		expect(errors).toEqual([]);
		return extensions.filter((extension) => extension.path.startsWith("builtin:")).map((extension) => extension.path);
	}

	test("default boot: settings without exclusions load builtin:mcp from the factory", async () => {
		const paths = await loadedBuiltinPaths(makeLoader({}));
		expect(paths).toEqual(["builtin:mcp"]);
	});

	test("default boot: settings -builtin:mcp keep the factory unused (upstream discovery decides)", async () => {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ extensions: ["-builtin:mcp"] }));
		const paths = await loadedBuiltinPaths(makeLoader({}));
		expect(paths).toEqual([]);
	});

	test("filtered boot: noExtensions plus the builtin:mcp CLI path still loads it", async () => {
		const paths = await loadedBuiltinPaths(
			makeLoader({ noExtensions: true, additionalExtensionPaths: ["builtin:mcp"] }),
		);
		expect(paths).toEqual(["builtin:mcp"]);
	});

	test("user --no-extensions: noExtensions without the CLI path loads no built-ins", async () => {
		const paths = await loadedBuiltinPaths(makeLoader({ noExtensions: true }));
		expect(paths).toEqual([]);
	});
});
