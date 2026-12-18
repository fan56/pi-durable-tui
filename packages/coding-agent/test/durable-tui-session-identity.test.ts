import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { EntryRecord, Submission, SubmissionDraft } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { SessionManager } from "../src/core/session-manager.ts";
import {
	createDurableTuiSession,
	type DurableTuiSession,
} from "../src/experimental/durable-tui/durable-agent-session.ts";
import type { TuiSessionLocation } from "../src/experimental/durable-tui/session-location.ts";

vi.mock("../src/utils/sleep.ts", () => ({
	sleep: async () => undefined,
}));

const SESSION_ID_A = "1794385047177-09d86d9f-d724-4a65-9307-b397f4446936";
const SESSION_ID_B = "1794385047178-6f9c8c6e-1b1b-4f2f-8f4a-94a5a1e1b2c3";

const h = vi.hoisted(() => ({
	session: undefined as unknown,
	root: undefined as unknown,
	harness: undefined as unknown,
	services: undefined as unknown,
	sessionFactory: undefined as unknown,
	location: undefined as unknown as TuiSessionLocation,
	rootEntries: [] as EntryRecord[],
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
	createAgentSessionFromServices: vi.fn(async (options: unknown) => {
		const factory = h.sessionFactory as (options: unknown) => Promise<AgentSession>;
		const session = await factory(options);
		h.session = session;
		return { session, extensionsResult: {} };
	}),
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

type SessionContextLike = {
	sessionManager?: {
		getSessionId?: () => string;
		getSessionFile?: () => string | undefined;
	};
};

// Verbatim copies of pi-topic-memory/index.ts:143-156 (includeSubagents=false).
function sidOf(ctx: SessionContextLike): string {
	return ctx.sessionManager?.getSessionId?.() ?? "";
}

function isSubagentSession(ctx: SessionContextLike): boolean {
	return ctx.sessionManager?.getSessionFile?.() === undefined;
}

function tracks(ctx: SessionContextLike, includeSubagents: boolean): boolean {
	if (!isSubagentSession(ctx)) return true;
	return includeSubagents;
}

class FakeAgentSession {
	_steeringMessages: string[] = [];
	_followUpMessages: string[] = [];
	_entryIdsByMessage = new WeakMap<object, string>();
	isIdle = true;
	isCompacting = false;
	model: { provider: string; id: string } | undefined = { provider: "faux", id: "faux-1" };
	promptTemplates: readonly unknown[] = [];
	dispose = vi.fn(async () => undefined);
	sessionManager: SessionManager;
	_emit = vi.fn();
	_emitQueueUpdate = vi.fn();
	_handleAgentEvent = vi.fn(async (_event: unknown) => undefined);
	_tryExecuteExtensionCommand = vi.fn(async (_text: string) => false);
	_runInputHandlers = vi.fn(async (text: string) => ({ text, images: undefined }));
	extensionRunner: {
		runtime: {
			sendMessage: ReturnType<typeof vi.fn>;
			sendUserMessage: ReturnType<typeof vi.fn>;
			appendEntry: ReturnType<typeof vi.fn>;
		};
		emitError: ReturnType<typeof vi.fn>;
		emit: ReturnType<typeof vi.fn>;
		emitToolCall: ReturnType<typeof vi.fn>;
		emitToolResult: ReturnType<typeof vi.fn>;
		getCommand: ReturnType<typeof vi.fn>;
		createCommandContext: ReturnType<typeof vi.fn>;
		hasHandlers: ReturnType<typeof vi.fn>;
		emitInput: ReturnType<typeof vi.fn>;
		hasUI: () => boolean;
		getUIContext: () => { notify: ReturnType<typeof vi.fn> };
	};

	constructor(sessionManager: SessionManager, cwd: string) {
		this.sessionManager = sessionManager;
		this.extensionRunner = {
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
			createCommandContext: vi.fn(() => ({
				getSystemPromptOptions: () => ({ cwd }),
			})),
			hasHandlers: vi.fn(() => false),
			emitInput: vi.fn(async () => ({ action: "continue" as const })),
			hasUI: () => true,
			getUIContext: () => ({ notify: vi.fn() }),
		};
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

const tempDirs: string[] = [];
const createdSessions: DurableTuiSession[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-identity-"));
	tempDirs.push(dir);
	return dir;
}

function makeLocation(base: string, id: string, created: boolean): TuiSessionLocation {
	const directory = join(base, id);
	mkdirSync(directory, { recursive: true });
	return {
		id,
		directory,
		database: join(directory, "session.sqlite"),
		cwd: base,
		created,
		release: vi.fn(async () => undefined),
	};
}

function setupSession(options: { location: TuiSessionLocation; rootId?: number; entries?: EntryRecord[] }): void {
	const location = options.location;
	h.location = location;
	h.rootEntries = options.entries ?? [];
	h.root = {
		id: options.rootId ?? 1,
		configure: vi.fn(async () => undefined),
		agent: vi.fn(async () => ({ model: undefined, thinkingLevel: undefined, tools: [] })),
		context: vi.fn(async () => ({ entries: h.rootEntries })),
		watch: vi.fn(async () => ({
			start: vi.fn(),
			stop: vi.fn(async () => undefined),
		})),
		submit: vi.fn(async (_draft: SubmissionDraft, _context: Context) => ({}) as unknown as Submission),
		abort: vi.fn(async () => undefined),
		compact: vi.fn(async () => "task-1"),
		entries: vi.fn(async () => ({ items: [] })),
	};
	h.harness = {
		root: vi.fn(async () => h.root),
		close: vi.fn(async () => undefined),
		resume: vi.fn(),
	};
	h.services = {
		cwd: location.cwd,
		agentDir: location.directory,
		modelRuntime: { getModel: vi.fn(() => undefined), hasConfiguredAuth: vi.fn(() => true) },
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
	h.sessionFactory = async (opts: unknown) => {
		const manager = (opts as { sessionManager: SessionManager }).sessionManager;
		return new FakeAgentSession(manager, location.cwd);
	};
}

async function openFacade(location: TuiSessionLocation, entries?: EntryRecord[]): Promise<DurableTuiSession> {
	setupSession({ location, ...(entries === undefined ? {} : { entries }) });
	const created = await createDurableTuiSession({ cwd: location.cwd, continueSession: !location.created });
	createdSessions.push(created);
	return created;
}

function userEntry(): EntryRecord {
	return {
		id: 1,
		kind: "pi.user",
		model: [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }],
	} as unknown as EntryRecord;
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

describe("durable-tui facade session identity", () => {
	test("a new durable session exposes a carrier session file and its directory id", async () => {
		const base = makeTempDir();
		const location = makeLocation(base, SESSION_ID_A, true);
		const created = await openFacade(location);
		const manager = created.session.sessionManager;

		const sessionFile = manager.getSessionFile();
		expect(sessionFile).toBe(join(location.directory, "carrier.jsonl"));
		expect(existsSync(sessionFile!)).toBe(false);
		expect(manager.getSessionId()).toBe(SESSION_ID_A);
		expect(manager.isPersisted()).toBe(false);

		// Appending to the in-memory transcript must not materialize a JSONL file.
		manager.appendCustomEntry("identity-test", {});
		expect(readdirSync(location.directory)).toEqual([]);

		// A later shutdown event carries a real path (no undefined session file).
		expect(created.session.sessionManager.getSessionFile()).toBe(sessionFile);
	});

	test("the session file and session id are stable across a restart", async () => {
		const base = makeTempDir();
		const first = await openFacade(makeLocation(base, SESSION_ID_A, true));
		const fileBefore = first.session.sessionManager.getSessionFile();
		const idBefore = first.session.sessionManager.getSessionId();
		await first.close();
		createdSessions.pop();

		const resumedLocation = makeLocation(base, SESSION_ID_A, false);
		const resumed = await openFacade(resumedLocation, [userEntry()]);
		const manager = resumed.session.sessionManager;

		expect(manager.getSessionFile()).toBe(fileBefore);
		expect(manager.getSessionId()).toBe(idBefore);
		expect(manager.getSessionId()).toBe(SESSION_ID_A);
		expect(manager.getBranch()).toHaveLength(1);
		expect(manager.getSessionFile()).toBe(join(resumedLocation.directory, "carrier.jsonl"));
	});

	test("different durable sessions expose different session files and ids", async () => {
		const base = makeTempDir();
		const a = await openFacade(makeLocation(base, SESSION_ID_A, true));
		const b = await openFacade(makeLocation(base, SESSION_ID_B, true));

		expect(a.session.sessionManager.getSessionFile()).not.toBe(b.session.sessionManager.getSessionFile());
		expect(a.session.sessionManager.getSessionId()).not.toBe(b.session.sessionManager.getSessionId());
		expect(a.session.sessionManager.getSessionFile()).toBe(join(base, SESSION_ID_A, "carrier.jsonl"));
		expect(b.session.sessionManager.getSessionFile()).toBe(join(base, SESSION_ID_B, "carrier.jsonl"));
	});

	test("pi-topic-memory's subagent gate passes on a durable facade session", async () => {
		const base = makeTempDir();
		const created = await openFacade(makeLocation(base, SESSION_ID_A, true));
		const ctx: SessionContextLike = { sessionManager: created.session.sessionManager };

		expect(isSubagentSession(ctx)).toBe(false);
		expect(tracks(ctx, false)).toBe(true);
		expect(sidOf(ctx)).toBe(SESSION_ID_A);
	});
});
