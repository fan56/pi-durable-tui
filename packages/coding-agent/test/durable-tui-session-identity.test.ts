import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message, UserMessage } from "@earendil-works/pi-ai";
import type { EntryDraft, EntryRecord, ModelRef, Submission, SubmissionDraft } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { SessionStartEvent } from "../src/core/extensions/types.ts";
import { buildContextEntries, type SessionManager } from "../src/core/session-manager.ts";
import { createDurableTuiSession } from "../src/experimental/durable-tui/durable-agent-session.ts";
import type {
	DurableTuiSessionFacade,
	DurableTuiSessionFacadeOptions,
	DurableTuiSessionSidecarSeed,
	ImportCompactionPlan,
	ImportEntry,
	ImportPlan,
	SeedAgentConfig,
	SkipReason,
} from "../src/experimental/durable-tui/session-import-types.ts";
import { ImportVerificationError } from "../src/experimental/durable-tui/session-import-write.ts";
import {
	selectTuiSession,
	selectTuiSessionById,
	type TuiSessionLocation,
	tuiSessionsRoot,
} from "../src/experimental/durable-tui/session-location.ts";
import { writeInitialMeta } from "../src/experimental/durable-tui/session-meta.ts";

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
	realLocation: false,
	rootEntries: [] as EntryRecord[],
	agentState: {
		model: undefined as ModelRef | undefined,
		thinkingLevel: undefined as string | undefined,
		tools: [] as unknown[],
	},
	initialModel: {
		model: undefined as ModelRef | undefined,
		thinkingLevel: undefined as string | undefined,
		fallbackMessage: undefined as string | undefined,
	},
	initialCalls: [] as unknown[][],
	models: new Map<string, unknown>(),
	sessionOptions: undefined as
		| {
				sessionManager?: SessionManager;
				model?: { provider: string; id: string };
				thinkingLevel?: string;
				sessionStartEvent?: SessionStartEvent;
		  }
		| undefined,
	events: [] as string[],
	afterWrite: undefined as (() => void) | undefined,
	watchCallback: undefined as ((call: unknown) => void) | undefined,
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
		h.sessionOptions = options as typeof h.sessionOptions;
		h.events.push("session");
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
	findInitialAgentModel: vi.fn(async (...args: unknown[]) => {
		h.initialCalls.push(args);
		return h.initialModel;
	}),
}));
vi.mock("../src/experimental/durable-tui/session-location.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/experimental/durable-tui/session-location.ts")>();
	return {
		...actual,
		selectTuiSession: vi.fn(
			async (...args: Parameters<typeof actual.selectTuiSession>): Promise<TuiSessionLocation> =>
				h.realLocation ? actual.selectTuiSession(...args) : h.location,
		),
		selectTuiSessionById: vi.fn(
			async (...args: Parameters<typeof actual.selectTuiSessionById>): Promise<TuiSessionLocation> =>
				h.realLocation ? actual.selectTuiSessionById(...args) : h.location,
		),
	};
});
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
	thinkingLevel: string | undefined = "off";
	setModel = vi.fn(async (model: { provider: string; id: string }) => {
		this.model = model;
	});
	setThinkingLevel = vi.fn((level: string) => {
		this.thinkingLevel = level;
	});
	promptTemplates: readonly unknown[] = [];
	dispose = vi.fn(async () => undefined);
	sessionManager: SessionManager;
	_emit = vi.fn();
	_emitQueueUpdate = vi.fn();
	_entryCount = 0;
	_handleAgentEvent = vi.fn(async (event: unknown) => {
		if (typeof event === "object" && event !== null && (event as { type?: unknown }).type === "message_end") {
			const message = (event as { message?: unknown }).message;
			if (typeof message === "object" && message !== null) {
				this._entryCount++;
				this._entryIdsByMessage.set(message, `live-session-${this._entryCount}`);
			}
		}
	});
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
const createdSessions: DurableTuiSessionFacade[] = [];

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

/** Minimal durable ContextView: head marker first, then entries from its head id on. */
function fakeContextView(records: readonly EntryRecord[]): {
	head?: EntryRecord;
	entries: EntryRecord[];
	contributions: never[][];
	messages: Message[];
} {
	let head: EntryRecord | undefined;
	for (const record of records) if (record.head !== undefined) head = record;
	const entries: EntryRecord[] = [];
	if (head === undefined) {
		entries.push(...records);
	} else {
		const start = Number(head.head);
		entries.push(head);
		for (const record of records) {
			if (record.id === head.id || record.head !== undefined) continue;
			if (Number(record.id) >= start) entries.push(record);
		}
	}
	const messages: Message[] = [];
	for (const entry of entries) {
		for (const message of entry.model ?? []) {
			if (
				message.role === "assistant" &&
				(message.stopReason === "aborted" || message.stopReason === "error" || message.stopReason === "deferred")
			) {
				continue;
			}
			messages.push(message);
		}
	}
	return { ...(head === undefined ? {} : { head }), entries, contributions: entries.map(() => []), messages };
}

function setupSession(options: { location: TuiSessionLocation; rootId?: number; entries?: EntryRecord[] }): void {
	const location = options.location;
	h.location = location;
	h.rootEntries = [...(options.entries ?? [])];
	h.agentState = { model: undefined, thinkingLevel: undefined, tools: [] };
	let nextId = h.rootEntries.reduce((max, item) => Math.max(max, Number(item.id)), 0) + 1;
	h.root = {
		id: options.rootId ?? 1,
		configure: vi.fn(async (change: { model?: ModelRef; thinkingLevel?: string }) => {
			h.events.push("configure");
			h.agentState = {
				...h.agentState,
				...(change.model === undefined ? {} : { model: change.model }),
				...(change.thinkingLevel === undefined ? {} : { thinkingLevel: change.thinkingLevel }),
			};
		}),
		agent: vi.fn(async () => ({
			...(h.agentState.model === undefined ? {} : { model: h.agentState.model }),
			thinkingLevel: h.agentState.thinkingLevel ?? "off",
			tools: h.agentState.tools,
		})),
		context: vi.fn(async () => fakeContextView(h.rootEntries)),
		commit: vi.fn(
			async (
				callback: (tx: {
					appendEntry: (conversationId: unknown, draft: EntryDraft) => Promise<EntryRecord>;
				}) => Promise<unknown>,
				_context: Context,
			) => {
				h.events.push("write");
				const result = await callback({
					appendEntry: async (_conversationId: unknown, draft: EntryDraft) => {
						const id = nextId++;
						const head = draft.head === "self" ? id : draft.head;
						const record = {
							id,
							conversationId: 1,
							kind: draft.kind,
							...(draft.model === undefined ? {} : { model: draft.model }),
							...(draft.data === undefined ? {} : { data: draft.data }),
							...(head === undefined ? {} : { head }),
							...(draft.edits === undefined ? {} : { edits: draft.edits }),
						} as unknown as EntryRecord;
						h.rootEntries.push(record);
						return record;
					},
				});
				h.afterWrite?.();
				return result;
			},
		),
		watch: vi.fn(async () => ({
			start: vi.fn((callback: (call: unknown) => void) => {
				h.watchCallback = callback;
			}),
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
		modelRuntime: {
			getModel: vi.fn((provider: string, modelId: string) => h.models.get(`${provider}/${modelId}`)),
			hasConfiguredAuth: vi.fn(() => true),
		},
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
		const agent = new FakeAgentSession(manager, location.cwd);
		const thinkingLevel = (opts as { thinkingLevel?: string }).thinkingLevel;
		if (thinkingLevel !== undefined) agent.thinkingLevel = thinkingLevel;
		return agent;
	};
}

async function openFacade(
	location: TuiSessionLocation,
	entries?: EntryRecord[],
	options: Partial<DurableTuiSessionFacadeOptions> = {},
): Promise<DurableTuiSessionFacade> {
	setupSession({ location, ...(entries === undefined ? {} : { entries }) });
	const created = await createDurableTuiSession({ cwd: location.cwd, continueSession: !location.created, ...options });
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

function importedUser(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function importedAssistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "faux",
		provider: "faux",
		model: "faux",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
}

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

function makeImportPlan(
	entries: ImportEntry[],
	options: { keptCount?: number; compaction?: ImportCompactionPlan; seedAgent?: SeedAgentConfig } = {},
): ImportPlan {
	return {
		contentHash: "content-hash",
		source: { id: "source-session", cwd: "/tmp/source", createdAt: "2026-01-01T00:00:00.000Z" },
		entries,
		keptCount: options.keptCount ?? entries.length,
		...(options.compaction === undefined ? {} : { compaction: options.compaction }),
		...(options.seedAgent === undefined ? {} : { seedAgent: options.seedAgent }),
		skipped: zeroSkipped(),
		empty: entries.length === 0 && options.compaction === undefined,
	};
}

function textOf(message: AgentMessage | undefined): string {
	if (message === undefined || message.role === "system") return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(item): item is { type: string; text?: string } =>
				typeof item === "object" && item !== null && (item as { type?: unknown }).type === "text",
		)
		.map((item) => item.text ?? "")
		.join("");
}

beforeEach(() => {
	vi.clearAllMocks();
	h.initialModel = { model: undefined, thinkingLevel: undefined, fallbackMessage: undefined };
	h.initialCalls = [];
	h.models.clear();
	h.events = [];
	h.sessionOptions = undefined;
	h.afterWrite = undefined;
	h.watchCallback = undefined;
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

	test("durableEntryIdFor resolves rebuilt transcript entries and rejects unknown ids", async () => {
		const base = makeTempDir();
		const location = makeLocation(base, SESSION_ID_A, false);
		const created = await openFacade(location, [userEntry()]);

		expect(created.session.sessionManager.getBranch().map((entry) => entry.id)).toEqual(["1"]);
		expect(created.durableEntryIdFor?.("1")).toBe(1);
		expect(created.durableEntryIdFor?.("missing")).toBeUndefined();
	});

	test("durableEntryIdFor translates live session entry ids back to durable ids", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const created = await openFacade(location);
		const callback = h.watchCallback;
		if (callback === undefined) throw new Error("watch callback not captured");

		h.rootEntries.push(userEntry());
		callback({ kind: "value", value: { ...fakeContextView(h.rootEntries), docs: {} } });

		await vi.waitFor(() => expect(created.durableEntryIdFor?.("live-session-1")).toBe(1));
		expect(created.durableEntryIdFor?.("missing")).toBeUndefined();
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

describe("durable-tui facade import seeding", () => {
	test("seeds a new session from an import plan and rebuilds the transcript from it", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const plan = makeImportPlan([
			{ kind: "pi.user", model: [importedUser("imported question")] },
			{ kind: "pi.assistant", model: [importedAssistant("imported answer")] },
		]);
		const created = await openFacade(location, undefined, { importPlan: plan });

		// The trailing configure is the facade's discovery-tool default-off
		// (ticket 020 A-WP4), applied once per boot after the session exists.
		expect(h.events).toEqual(["configure", "write", "session", "configure"]);
		await expect(created.activeEntries().then((entries) => entries.map((entry) => entry.kind))).resolves.toEqual([
			"pi.user",
			"pi.assistant",
		]);

		const branch = created.session.sessionManager.getBranch();
		expect(branch.map((entry) => entry.id)).toEqual(["1", "2"]);
		expect(branch.map((entry) => (entry.type === "message" ? entry.message.role : ""))).toEqual([
			"user",
			"assistant",
		]);
		const messages = created.session.sessionManager.buildSessionContext().messages;
		expect(messages.map(textOf)).toEqual(["imported question", "imported answer"]);
		const entries = await created.activeEntries();
		expect(entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant"]);
	});

	test("writes a compaction plan with the resolved head and rebuilds the compacted transcript", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const plan = makeImportPlan(
			[
				{ kind: "pi.user", model: [importedUser("u1")] },
				{ kind: "pi.assistant", model: [importedAssistant("a1")] },
				{ kind: "pi.user", model: [importedUser("u2")] },
				{ kind: "pi.assistant", model: [importedAssistant("a2")] },
			],
			{ keptCount: 3, compaction: { summary: "the summary", timestamp: 500, firstKeptIndex: 1 } },
		);
		const created = await openFacade(location, undefined, { importPlan: plan });

		const active = await created.activeEntries();
		expect(active.map((entry) => entry.kind)).toEqual(["pi.compaction", "pi.assistant", "pi.user", "pi.assistant"]);
		expect(active.map((entry) => String(entry.id))).toEqual(["5", "2", "3", "4"]);
		expect(String(active[0]!.head)).toBe("2");

		const branch = created.session.sessionManager.getBranch();
		expect(branch.map((entry) => entry.id)).toEqual(["5", "2", "3", "4"]);
		const compaction = branch.find((entry) => entry.type === "compaction");
		if (compaction?.type !== "compaction") throw new Error("expected a compaction entry");
		expect(compaction.summary).toBe("the summary");
		expect(compaction.firstKeptEntryId).toBe("2");
		expect(created.session.sessionManager.getEntry("2")?.type).toBe("message");
		const context = buildContextEntries(created.session.sessionManager.getEntries());
		expect(context.map((entry) => entry.id)).toEqual(["5", "2", "3", "4"]);
	});

	test("seedAgent overrides the CLI model and the settings default", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const seedModel = { provider: "faux", id: "faux-1", reasoning: true };
		const cliModel = { provider: "cli", id: "cli-model", reasoning: false };
		h.models.set("faux/faux-1", seedModel);
		h.models.set("cli/cli-model", cliModel);
		h.initialModel = {
			model: { provider: "cli", modelId: "cli-model" },
			thinkingLevel: "low",
			fallbackMessage: undefined,
		};
		const created = await openFacade(location, undefined, {
			model: { provider: "cli", model: "cli-model" },
			seedAgent: { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "high" },
		});

		expect(h.initialCalls[0]?.[2]).toEqual({ provider: "cli", model: "cli-model" });
		expect(h.sessionOptions?.model).toMatchObject({ provider: "faux", id: "faux-1" });
		expect(h.sessionOptions?.thinkingLevel).toBe("high");
		expect(await created.agentConfig()).toEqual({
			model: { provider: "faux", modelId: "faux-1" },
			thinkingLevel: "high",
		});
	});

	test("seedAgent falls back to the default model with a warning when its model is unavailable", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const cliModel = { provider: "cli", id: "cli-model", reasoning: false };
		h.models.set("cli/cli-model", cliModel);
		h.initialModel = {
			model: { provider: "cli", modelId: "cli-model" },
			thinkingLevel: "low",
			fallbackMessage: undefined,
		};
		const created = await openFacade(location, undefined, {
			seedAgent: { model: { provider: "missing", modelId: "none" }, thinkingLevel: "off" },
		});

		expect(h.sessionOptions?.model).toMatchObject({ provider: "cli", id: "cli-model" });
		expect(h.sessionOptions?.thinkingLevel).toBe("off");
		expect(created.services.diagnostics).toEqual([
			expect.objectContaining({
				type: "warning",
				message: expect.stringContaining("missing/none"),
			}),
		]);
	});

	test("passes sessionStartEvent through to createAgentSessionFromServices", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const event: SessionStartEvent = { type: "session_start", reason: "fork" };
		await openFacade(location, undefined, { sessionStartEvent: event });

		expect(h.sessionOptions?.sessionStartEvent).toEqual(event);
	});

	test("keeps the defaults for a new session without import options", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const cliModel = { provider: "cli", id: "cli-model", reasoning: false };
		h.models.set("cli/cli-model", cliModel);
		h.initialModel = {
			model: { provider: "cli", modelId: "cli-model" },
			thinkingLevel: "low",
			fallbackMessage: undefined,
		};
		const created = await openFacade(location);

		// The trailing configure is the facade's discovery-tool default-off
		// (ticket 020 A-WP4), applied once per boot after the session exists.
		expect(h.events).toEqual(["configure", "session", "configure"]);
		const root = h.root as { commit: ReturnType<typeof vi.fn> };
		expect(root.commit).not.toHaveBeenCalled();
		expect(h.sessionOptions?.model).toMatchObject({ provider: "cli", id: "cli-model" });
		expect(h.sessionOptions?.thinkingLevel).toBe("low");
		expect(h.sessionOptions?.sessionStartEvent).toBeUndefined();
		expect(vi.mocked(writeInitialMeta)).toHaveBeenCalledWith(location, undefined);
		expect(created.session.sessionManager.getBranch()).toEqual([]);
	});

	test("returns the effective cwd and the root conversation id", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const created = await openFacade(location);

		expect(created.cwd).toBe(location.cwd);
		expect(created.conversationId).toBe(1);
		await expect(created.activeEntries().then((entries) => entries.length)).resolves.toBe(0);
	});

	test("writes the sidecar seed fields for a new session", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const actualMeta = await vi.importActual<typeof import("../src/experimental/durable-tui/session-meta.ts")>(
			"../src/experimental/durable-tui/session-meta.ts",
		);
		vi.mocked(writeInitialMeta).mockImplementationOnce((target, seed) => actualMeta.writeInitialMeta(target, seed));
		const sidecar: DurableTuiSessionSidecarSeed = {
			title: "Imported session",
			name: "imported-name",
			importedFrom: {
				sourceId: "source-session",
				sourceCwd: "/tmp/source",
				sourceCreatedAt: "2026-01-01T00:00:00.000Z",
				contentHash: "content-hash",
				skipped: zeroSkipped(),
			},
			parent: { id: "parent-session", entryId: "7", position: "at" },
		};
		await openFacade(location, undefined, { sidecar });

		expect(vi.mocked(writeInitialMeta)).toHaveBeenCalledWith(location, sidecar);
		const stored = JSON.parse(readFileSync(join(location.directory, "session.json"), "utf-8")) as Record<
			string,
			unknown
		>;
		expect(stored).toMatchObject({
			id: SESSION_ID_A,
			cwd: location.cwd,
			title: "Imported session",
			name: "imported-name",
			importedFrom: sidecar.importedFrom,
			parent: sidecar.parent,
		});
	});

	test("throws a verification error and releases the location when the imported projection mismatches", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const plan = makeImportPlan([{ kind: "pi.user", model: [importedUser("imported question")] }]);
		// Drop the written entry before verifyImport reads the projection.
		h.afterWrite = () => {
			h.rootEntries.pop();
		};

		await expect(openFacade(location, undefined, { importPlan: plan })).rejects.toBeInstanceOf(
			ImportVerificationError,
		);
		const harness = h.harness as { close: ReturnType<typeof vi.fn> };
		expect(harness.close).toHaveBeenCalled();
		expect(location.release).toHaveBeenCalled();
	});

	test("propagates a write failure before any entry is stored", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const plan = makeImportPlan([{ kind: "pi.user", model: [importedUser("imported question")] }], {
			keptCount: 5,
		});

		await expect(openFacade(location, undefined, { importPlan: plan })).rejects.toBeInstanceOf(RangeError);
		expect(h.rootEntries).toEqual([]);
		expect(h.events).not.toContain("write");
		expect(h.events).not.toContain("session");
		expect(location.release).toHaveBeenCalled();
	});

	test("treats an empty plan as a no-op transcript", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const created = await openFacade(location, undefined, { importPlan: makeImportPlan([]) });

		// The trailing configure is the facade's discovery-tool default-off
		// (ticket 020 A-WP4), applied once per boot after the session exists.
		expect(h.events).toEqual(["configure", "session", "configure"]);
		expect(h.rootEntries).toEqual([]);
		expect(created.session.sessionManager.getSessionId()).toBe(SESSION_ID_A);
		expect(created.session.sessionManager.getBranch()).toEqual([]);
	});
});

describe("durable-tui facade close and failed creation cleanup", () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(() => {
		process.env.PI_CODING_AGENT_DIR = makeTempDir();
		h.realLocation = true;
	});

	afterEach(() => {
		h.realLocation = false;
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	});

	async function openRealFacade(
		cwd: string,
		options: Partial<DurableTuiSessionFacadeOptions> = {},
		prepare?: () => void,
	): Promise<{ created: DurableTuiSessionFacade; directory: string }> {
		const realCwd = realpathSync(cwd);
		const placeholder: TuiSessionLocation = {
			id: "placeholder",
			directory: join(cwd, "placeholder"),
			database: join(cwd, "placeholder", "session.sqlite"),
			cwd: realCwd,
			created: true,
			release: vi.fn(async () => undefined),
		};
		setupSession({ location: placeholder });
		prepare?.();
		const created = await createDurableTuiSession({ cwd, continueSession: false, ...options });
		createdSessions.push(created);
		return { created, directory: join(tuiSessionsRoot(realCwd), created.locationId) };
	}

	test("concurrent close calls share one in-flight promise and release the directory lock", async () => {
		const cwd = makeTempDir();
		let openGate: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			openGate = resolve;
		});
		const { created, directory } = await openRealFacade(cwd, {}, () => {
			const harness = h.harness as { close: ReturnType<typeof vi.fn> };
			harness.close = vi.fn(async () => {
				await gate;
			});
		});
		expect(existsSync(`${directory}.lock`)).toBe(true);

		const first = created.close();
		const second = created.close();
		expect(second).toBe(first);
		let settled = false;
		void first.then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);

		openGate?.();
		await Promise.all([first, second]);
		expect(existsSync(`${directory}.lock`)).toBe(false);
		expect(existsSync(directory)).toBe(true);

		const reopened = await openRealFacade(cwd, { sessionId: created.locationId });
		expect(reopened.created.locationId).toBe(created.locationId);
	});

	test("dispose releases the session lock synchronously for the quit path", async () => {
		const cwd = makeTempDir();
		const { created, directory } = await openRealFacade(cwd);
		expect(existsSync(`${directory}.lock`)).toBe(true);

		created.session.dispose();

		expect(existsSync(`${directory}.lock`)).toBe(false);
	});

	test("a post-create failure removes the new session directory and continue skips it", async () => {
		const cwd = makeTempDir();
		await expect(
			openRealFacade(cwd, {}, () => {
				const root = h.root as { watch: ReturnType<typeof vi.fn> };
				root.watch = vi.fn(async () => {
					throw new Error("watch boom");
				});
			}),
		).rejects.toThrow("watch boom");

		const root = tuiSessionsRoot(realpathSync(cwd));
		expect(readdirSync(root)).toEqual([]);
		await expect(selectTuiSession(cwd, true)).rejects.toThrow("No durable-tui session exists");
	});

	test("a post-create failure on an existing session directory keeps the directory", async () => {
		const cwd = makeTempDir();
		const { created, directory } = await openRealFacade(cwd);
		await created.close();
		createdSessions.pop();

		await expect(
			openRealFacade(cwd, { sessionId: created.locationId }, () => {
				const root = h.root as { watch: ReturnType<typeof vi.fn> };
				root.watch = vi.fn(async () => {
					throw new Error("watch boom");
				});
			}),
		).rejects.toThrow("watch boom");

		expect(existsSync(directory)).toBe(true);
		expect(existsSync(`${directory}.lock`)).toBe(false);
		const reopened = await selectTuiSessionById(cwd, created.locationId);
		expect(reopened.id).toBe(created.locationId);
		expect(reopened.created).toBe(false);
		await reopened.release();
	});

	test("a failing non-lock close step reports the error, resolves close, and releases the lock", async () => {
		const cwd = makeTempDir();
		const { created, directory } = await openRealFacade(cwd, {}, () => {
			const root = h.root as { watch: ReturnType<typeof vi.fn> };
			root.watch = vi.fn(async () => ({
				start: vi.fn(),
				stop: vi.fn(async () => {
					throw new Error("watch stop boom");
				}),
			}));
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await expect(created.close()).resolves.toBeUndefined();
			expect(errorSpy).toHaveBeenCalledWith("[durable-tui] close step watch.stop failed:", expect.any(Error));
		} finally {
			errorSpy.mockRestore();
		}
		expect(existsSync(`${directory}.lock`)).toBe(false);
		expect(existsSync(directory)).toBe(true);
	});

	test("a failing harness close reports the error, resolves close, and still releases the lock", async () => {
		const cwd = makeTempDir();
		const { created, directory } = await openRealFacade(cwd);
		const harness = h.harness as { close: ReturnType<typeof vi.fn> };
		harness.close.mockRejectedValueOnce(new Error("harness close boom"));
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await expect(created.close()).resolves.toBeUndefined();
			expect(errorSpy).toHaveBeenCalledWith("[durable-tui] close step harness.close failed:", expect.any(Error));
		} finally {
			errorSpy.mockRestore();
		}
		expect(existsSync(`${directory}.lock`)).toBe(false);
		expect(existsSync(directory)).toBe(true);
	});

	test("close rejects when the directory lock cannot be released", async () => {
		h.realLocation = false;
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		location.release = vi.fn(async () => {
			throw new Error("release boom");
		});
		const created = await openFacade(location);
		createdSessions.pop();
		const harness = h.harness as { close: ReturnType<typeof vi.fn> };
		expect(harness.close).not.toHaveBeenCalled();

		await expect(created.close()).rejects.toThrow("release boom");
		expect(location.release).toHaveBeenCalledTimes(1);
	});

	test("discardAndClose removes the created directory before releasing the lock", async () => {
		const agentDir = process.env.PI_CODING_AGENT_DIR;
		if (agentDir === undefined) throw new Error("expected PI_CODING_AGENT_DIR");
		h.realLocation = false;
		const partitionDir = join(agentDir, "experimental", "durable-tui-sessions", "0123456789abcdef01234567");
		const directory = join(partitionDir, SESSION_ID_A);
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "session.sqlite"), "", "utf8");
		const lockDir = `${directory}.lock`;
		mkdirSync(lockDir);
		const location = makeLocation(partitionDir, SESSION_ID_A, true);
		let directoryExistedAtRelease: boolean | undefined;
		let lockExistedAtRelease: boolean | undefined;
		location.release = vi.fn(async () => {
			directoryExistedAtRelease = existsSync(directory);
			lockExistedAtRelease = existsSync(lockDir);
			rmSync(lockDir, { recursive: true, force: true });
		});
		const created = await openFacade(location);
		createdSessions.pop();
		const harness = h.harness as { close: ReturnType<typeof vi.fn> };

		await created.discardAndClose?.();

		expect(harness.close).toHaveBeenCalledTimes(1);
		expect(directoryExistedAtRelease).toBe(false);
		expect(lockExistedAtRelease).toBe(true);
		expect(location.release).toHaveBeenCalledTimes(1);
		expect(existsSync(directory)).toBe(false);
		expect(existsSync(lockDir)).toBe(false);
	});

	test("a post-create failure removes the new directory and frees it for recreation", async () => {
		const cwd = makeTempDir();
		await expect(
			openRealFacade(cwd, {}, () => {
				const root = h.root as { watch: ReturnType<typeof vi.fn> };
				root.watch = vi.fn(async () => {
					throw new Error("watch boom");
				});
			}),
		).rejects.toThrow("watch boom");

		const root = tuiSessionsRoot(realpathSync(cwd));
		expect(readdirSync(root)).toEqual([]);
		// The directory name is free again and a fresh session can be created.
		const recreated = await selectTuiSession(cwd, false);
		expect(recreated.created).toBe(true);
		expect(existsSync(recreated.directory)).toBe(true);
		expect(existsSync(`${recreated.directory}.lock`)).toBe(true);
		await recreated.release();
		expect(existsSync(`${recreated.directory}.lock`)).toBe(false);
	});

	test("a failing discard during create failure still releases the lock and rethrows the original error", async () => {
		h.realLocation = false;
		const failingLocation = makeLocation(makeTempDir(), SESSION_ID_B, true);
		// Point the location outside the sessions root so discard refuses to delete it.
		failingLocation.directory = join(makeTempDir(), SESSION_ID_B);
		mkdirSync(failingLocation.directory, { recursive: true });
		setupSession({ location: failingLocation });
		const root = h.root as { watch: ReturnType<typeof vi.fn> };
		root.watch = vi.fn(async () => {
			throw new Error("watch boom");
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await expect(createDurableTuiSession({ cwd: failingLocation.cwd, continueSession: false })).rejects.toThrow(
				"watch boom",
			);
		} finally {
			errorSpy.mockRestore();
		}
		expect(failingLocation.release).toHaveBeenCalledTimes(1);
		expect(existsSync(failingLocation.directory)).toBe(true);
	});

	test("releasing a lock after its directory is gone does not throw", async () => {
		const cwd = makeTempDir();
		const location = await selectTuiSession(cwd, false);
		rmSync(location.directory, { recursive: true, force: true });
		await expect(location.release()).resolves.toBeUndefined();
		expect(existsSync(`${location.directory}.lock`)).toBe(false);

		const vanished = await selectTuiSession(cwd, false);
		// Simulate the lock directory disappearing along with the session directory.
		rmSync(vanished.directory, { recursive: true, force: true });
		rmSync(`${vanished.directory}.lock`, { recursive: true, force: true });
		await expect(vanished.release()).resolves.toBeUndefined();
	});
});

describe("durable-tui facade fork introspection (WP7a)", () => {
	type RootMock = {
		context: {
			(context?: Context): Promise<{ entries: EntryRecord[] }>;
			mock: { calls: unknown[][] };
		};
	};
	const rootMock = (): RootMock => h.root as RootMock;

	test("activeEntries matches root.context(context).entries order for an uncompacted session", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, false);
		const entries: EntryRecord[] = [
			userEntry(),
			{ id: 2, kind: "pi.assistant", model: [importedAssistant("answer")] } as unknown as EntryRecord,
			{ id: 3, kind: "pi.user", model: [importedUser("follow-up")] } as unknown as EntryRecord,
		];
		const created = await openFacade(location, entries);

		const context = rootMock().context.mock.calls[0]?.[0] as Context;
		const expected = await rootMock().context(context);
		const active = await created.activeEntries();

		expect(active.map((entry) => ({ id: String(entry.id), kind: entry.kind }))).toEqual(
			expected.entries.map((entry) => ({ id: String(entry.id), kind: entry.kind })),
		);
		expect(active.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant", "pi.user"]);
		expect(active.map((entry) => String(entry.id))).toEqual(["1", "2", "3"]);
	});

	test("activeEntries puts the pi.compaction marker first, then retained and later entries", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, false);
		const compaction = {
			id: 4,
			kind: "pi.compaction",
			head: 2,
			model: [
				{
					role: "user",
					content: [{ type: "text", text: "<summary>compacted</summary>" }],
					timestamp: 5,
				},
			],
			data: { reason: "manual" },
		} as unknown as EntryRecord;
		const entries: EntryRecord[] = [
			userEntry(),
			{ id: 2, kind: "pi.user", model: [importedUser("kept")] } as unknown as EntryRecord,
			{ id: 3, kind: "pi.assistant", model: [importedAssistant("kept answer")] } as unknown as EntryRecord,
			compaction,
			{ id: 5, kind: "pi.user", model: [importedUser("after compaction")] } as unknown as EntryRecord,
		];
		const created = await openFacade(location, entries);

		const context = rootMock().context.mock.calls[0]?.[0] as Context;
		const expected = await rootMock().context(context);
		const active = await created.activeEntries();

		expect(active.map((entry) => ({ id: String(entry.id), kind: entry.kind }))).toEqual(
			expected.entries.map((entry) => ({ id: String(entry.id), kind: entry.kind })),
		);
		expect(active.map((entry) => entry.kind)).toEqual(["pi.compaction", "pi.user", "pi.assistant", "pi.user"]);
		expect(active.map((entry) => String(entry.id))).toEqual(["4", "2", "3", "5"]);
		expect(String(active[0]?.head)).toBe("2");
	});

	test("activeEntries returns a snapshot copy whose mutation leaves the next read unchanged", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, false);
		const entries: EntryRecord[] = [
			userEntry(),
			{ id: 2, kind: "pi.assistant", model: [importedAssistant("answer")] } as unknown as EntryRecord,
		];
		const created = await openFacade(location, entries);
		const root = rootMock();

		const backingEntries = h.rootEntries.slice();
		root.context = vi.fn(async () => ({
			entries: backingEntries,
			contributions: backingEntries.map(() => []),
			messages: [],
		}));
		const first = await created.activeEntries();
		expect(first).not.toBe(backingEntries);
		expect(first.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant"]);
		first.push({ id: 99, kind: "pi.user" } as unknown as EntryRecord);
		expect(first).toHaveLength(3);
		expect(backingEntries).toHaveLength(2);
		expect((await created.activeEntries()).map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant"]);

		// Durable hands out fresh entry records per read; mutating one does not leak.
		root.context = vi.fn(async () => {
			const freshEntries = backingEntries.map((entry) => structuredClone(entry));
			return { entries: freshEntries, contributions: freshEntries.map(() => []), messages: [] };
		});
		const read = await created.activeEntries();
		(read[0] as { kind: string }).kind = "mutated";
		expect((await created.activeEntries()).map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant"]);
	});

	test("agentConfig returns the seedAgent model and thinking level", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		h.models.set("faux/faux-1", { provider: "faux", id: "faux-1", reasoning: true });
		const created = await openFacade(location, undefined, {
			seedAgent: { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "high" },
		});

		expect(await created.agentConfig()).toEqual({
			model: { provider: "faux", modelId: "faux-1" },
			thinkingLevel: "high",
		});
	});

	test("agentConfig returns durable default thinkingLevel off and no model when none was seeded", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const created = await openFacade(location);

		expect(await created.agentConfig()).toEqual({ thinkingLevel: "off" });
	});

	test("agentConfig reflects a mid-session model switch and thinking level change", async () => {
		const location = makeLocation(makeTempDir(), SESSION_ID_A, true);
		const firstModel = { provider: "faux", id: "faux-1", reasoning: true };
		const secondModel = { provider: "faux", id: "faux-2", reasoning: true };
		h.models.set("faux/faux-1", firstModel);
		h.models.set("faux/faux-2", secondModel);
		const created = await openFacade(location, undefined, {
			seedAgent: { model: { provider: "faux", modelId: "faux-1" }, thinkingLevel: "medium" },
		});
		expect(await created.agentConfig()).toEqual({
			model: { provider: "faux", modelId: "faux-1" },
			thinkingLevel: "medium",
		});

		await created.session.setModel(secondModel as never, {});
		expect(await created.agentConfig()).toEqual({
			model: { provider: "faux", modelId: "faux-2" },
			thinkingLevel: "medium",
		});

		created.session.setThinkingLevel("high");
		await vi.waitFor(async () => {
			expect(await created.agentConfig()).toEqual({
				model: { provider: "faux", modelId: "faux-2" },
				thinkingLevel: "high",
			});
		});
	});
});
