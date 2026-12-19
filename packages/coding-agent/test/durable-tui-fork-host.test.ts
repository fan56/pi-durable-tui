import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EntryId, EntryRecord } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { SessionManager } from "../src/core/session-manager.ts";
import { createDurableForkHost } from "../src/experimental/durable-tui/main.ts";
import type {
	DurableTuiCurrentSession,
	DurableTuiSeam,
	DurableTuiSessionFacade,
	SeedAgentConfig,
} from "../src/experimental/durable-tui/session-import-types.ts";
import {
	createGlobalSwitchHostSeam,
	createRuntimeFactory,
} from "../src/experimental/durable-tui/session-switch-host.ts";

const CWD = "/tmp/pi-durable-tui-fork-host-test/project";
const SESSION_ID = "1794385047177-09d86d9f-d724-4a65-9307-b397f4446936";
const FORK_SEED_AGENT: SeedAgentConfig = {
	model: { provider: "faux", modelId: "faux-1" },
	thinkingLevel: "off",
};

function userMessage(text: string, timestamp: number) {
	return { role: "user", content: [{ type: "text", text }], timestamp };
}

function assistantMessage(text: string, timestamp: number) {
	return { role: "assistant", content: [{ type: "text", text }], timestamp };
}

function forkEntry(fields: object): EntryRecord {
	return { conversationId: 1, ...fields } as unknown as EntryRecord;
}

function view(): EntryRecord[] {
	return [
		forkEntry({ id: 5, kind: "pi.user", model: [userMessage("first question", 100)] }),
		forkEntry({ id: 6, kind: "pi.assistant", model: [assistantMessage("first answer", 101)] }),
		forkEntry({ id: 8, kind: "pi.user", model: [userMessage("second question", 102)] }),
		forkEntry({ id: 11, kind: "pi.user", model: [userMessage("third question", 200)] }),
		forkEntry({ id: 12, kind: "pi.assistant", model: [assistantMessage("third answer", 201)] }),
	];
}

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const tempDirs: string[] = [];

beforeEach(() => {
	const dir = mkdtempSync(join(tmpdir(), "durable-tui-fork-host-agent-"));
	tempDirs.push(dir);
	process.env.PI_CODING_AGENT_DIR = dir;
});

afterEach(() => {
	delete (globalThis as { __durableTui?: unknown }).__durableTui;
	vi.restoreAllMocks();
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setupForkHost(
	entries: EntryRecord[],
	sessionIds: ReadonlyMap<string, EntryId>,
	session: AgentSession = {} as AgentSession,
) {
	const current: DurableTuiCurrentSession = {
		locationId: SESSION_ID,
		cwd: CWD,
		session,
		close: vi.fn(async () => undefined),
		activeEntries: vi.fn(async () => entries),
		durableEntryIdFor: vi.fn((sessionEntryId: string) => sessionIds.get(sessionEntryId)),
		agentConfig: vi.fn(async () => FORK_SEED_AGENT),
		runState: () => ({ running: false, compacting: false }),
	};
	const forkHost = createDurableForkHost(() => SESSION_ID);
	(globalThis as { __durableTui?: Partial<DurableTuiSeam> }).__durableTui = { current, forkHost };
	return { current, forkHost };
}

const TREE_NEW_SESSION_ID = "1794385047178-29d86d9f-d724-4a65-9307-b397f4446938";

/** Mount a fork host with the /tree switch deps and a movable location id. */
function setupTreeHost(
	entries: EntryRecord[],
	sessionIds: ReadonlyMap<string, EntryId>,
	options: {
		fork?: (entryId: string, position: "before" | "at") => Promise<{ cancelled: boolean; selectedText?: string }>;
		switchTo?: (entryId: string, position: "before" | "at") => void;
		session?: AgentSession;
	} = {},
) {
	let currentLocationId = SESSION_ID;
	const current: DurableTuiCurrentSession = {
		locationId: SESSION_ID,
		cwd: CWD,
		session: options.session ?? ({} as AgentSession),
		close: vi.fn(async () => undefined),
		activeEntries: vi.fn(async () => entries),
		durableEntryIdFor: vi.fn((sessionEntryId: string) => sessionIds.get(sessionEntryId)),
		agentConfig: vi.fn(async () => FORK_SEED_AGENT),
		runState: () => ({ running: false, compacting: false }),
	};
	const fork = options.fork ?? (async () => ({ cancelled: false as boolean }));
	const forkHost = createDurableForkHost(() => currentLocationId, {
		fork: async (entryId, position) => {
			const result = await fork(entryId, position);
			if (!result.cancelled) {
				if (options.switchTo !== undefined) options.switchTo(entryId, position);
				else currentLocationId = TREE_NEW_SESSION_ID;
			}
			return result;
		},
	});
	(globalThis as { __durableTui?: Partial<DurableTuiSeam> }).__durableTui = { current, forkHost };
	return {
		current,
		forkHost,
		setLocationId: (locationId: string) => {
			currentLocationId = locationId;
		},
	};
}

function sessionWithBranch(branch: readonly { id: string; parentId?: string }[]): AgentSession {
	const byId = new Map(branch.map((entry) => [entry.id, entry]));
	return {
		sessionManager: {
			getBranch: (fromId?: string) => {
				const path: { id: string }[] = [];
				let current = fromId === undefined ? undefined : byId.get(fromId);
				while (current !== undefined) {
					path.push({ id: current.id });
					current = current.parentId === undefined ? undefined : byId.get(current.parentId);
				}
				return path.reverse();
			},
		},
	} as unknown as AgentSession;
}

describe("durable-tui fork host entry id translation", () => {
	test("translates session entry ids to durable ids before planning a fork", async () => {
		const sessionIds = new Map<string, EntryId>([
			["session-8", 8 as EntryId],
			["session-11", 11 as EntryId],
		]);
		const { forkHost } = setupForkHost(view(), sessionIds);

		const plan = await forkHost.planFork("session-11", "before");

		expect(plan.parent).toEqual({ id: SESSION_ID, entryId: "11", position: "before" });
		expect(plan.entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant", "pi.user"]);
	});

	test("translates the leaf session entry id for a clone at the current message", async () => {
		const sessionIds = new Map<string, EntryId>([["session-12", 12 as EntryId]]);
		const { forkHost } = setupForkHost(view(), sessionIds);

		const plan = await forkHost.planFork("session-12", "at");

		expect(plan.parent).toEqual({ id: SESSION_ID, entryId: "12", position: "at" });
		expect(plan.entries).toHaveLength(5);
	});

	test("passes through durable entry ids for rebuilt transcripts", async () => {
		const { forkHost } = setupForkHost(view(), new Map());

		const plan = await forkHost.planFork("8", "before");

		expect(plan.parent).toEqual({ id: SESSION_ID, entryId: "8", position: "before" });
		expect(plan.entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant"]);
	});

	test("returns a structured entryNotFound error when no durable entry matches", async () => {
		const { forkHost } = setupForkHost(view(), new Map());

		await expect(forkHost.planFork("session-unknown", "before")).rejects.toMatchObject({
			code: "entryNotFound",
		});
	});

	test("clones from the nearest mapped ancestor when the leaf is a model_change entry", async () => {
		const sessionIds = new Map<string, EntryId>([
			["session-8", 8 as EntryId],
			["session-11", 11 as EntryId],
		]);
		const session = sessionWithBranch([
			{ id: "session-8", parentId: "session-root" },
			{ id: "session-11", parentId: "session-8" },
			{ id: "session-model", parentId: "session-11" },
		]);
		const { forkHost } = setupForkHost(view(), sessionIds, session);

		const plan = await forkHost.planFork("session-model", "at");

		expect(plan.parent).toEqual({ id: SESSION_ID, entryId: "11", position: "at" });
		expect(plan.entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant", "pi.user", "pi.user"]);
	});

	test("clones from the nearest mapped ancestor when the leaf is a custom entry", async () => {
		const sessionIds = new Map<string, EntryId>([
			["session-8", 8 as EntryId],
			["session-11", 11 as EntryId],
		]);
		const session = sessionWithBranch([
			{ id: "session-8", parentId: "session-root" },
			{ id: "session-11", parentId: "session-8" },
			{ id: "session-info", parentId: "session-11" },
			{ id: "session-thinking", parentId: "session-info" },
			{ id: "session-custom", parentId: "session-thinking" },
		]);
		const { forkHost } = setupForkHost(view(), sessionIds, session);

		const plan = await forkHost.planFork("session-custom", "at");

		expect(plan.parent).toEqual({ id: SESSION_ID, entryId: "11", position: "at" });
		expect(plan.entries).toHaveLength(4);
	});

	test("skips mapped ancestors that are missing from the active view", async () => {
		const sessionIds = new Map<string, EntryId>([
			["session-8", 8 as EntryId],
			["session-11", 999 as EntryId],
		]);
		const session = sessionWithBranch([
			{ id: "session-8", parentId: "session-root" },
			{ id: "session-11", parentId: "session-8" },
			{ id: "session-model", parentId: "session-11" },
		]);
		const { forkHost } = setupForkHost(view(), sessionIds, session);

		const plan = await forkHost.planFork("session-model", "at");

		expect(plan.parent).toEqual({ id: SESSION_ID, entryId: "8", position: "at" });
	});

	test("returns entryNotFound when only metadata entries remain in the branch", async () => {
		const sessionIds = new Map<string, EntryId>();
		const session = sessionWithBranch([
			{ id: "session-info" },
			{ id: "session-thinking", parentId: "session-info" },
			{ id: "session-custom", parentId: "session-thinking" },
		]);
		const { forkHost } = setupForkHost(view(), sessionIds, session);

		await expect(forkHost.planFork("session-custom", "at")).rejects.toMatchObject({
			code: "entryNotFound",
		});
	});

	test("translates session entry ids after a switch installs the new current session", async () => {
		const sessionIds = new Map<string, EntryId>([["session-11", 11 as EntryId]]);
		const entries = view();
		const facade: DurableTuiSessionFacade = {
			session: {} as AgentSession,
			services: { diagnostics: [] } as unknown as DurableTuiSessionFacade["services"],
			extensionsResult: {},
			modelFallbackMessage: undefined,
			locationId: SESSION_ID,
			throwingRuntimeFactory: async () => {
				throw new Error("unused");
			},
			close: vi.fn(async () => undefined),
			cwd: CWD,
			conversationId: 1,
			activeEntries: async () => entries,
			durableEntryIdFor: (sessionEntryId) => sessionIds.get(sessionEntryId),
			agentConfig: async () => FORK_SEED_AGENT,
			runState: () => ({ running: false, compacting: false }),
		};
		const forkHost = createDurableForkHost(() => SESSION_ID);
		(globalThis as { __durableTui?: Partial<DurableTuiSeam> }).__durableTui = { forkHost };
		const factory = createRuntimeFactory({
			createDurableTuiSession: vi.fn(async () => facade),
			removeImportCopy: vi.fn(async () => ({ removed: true })),
			planImport: vi.fn(() => {
				throw new Error("unused");
			}),
			findImportedByHash: vi.fn(async () => undefined),
			sessionsRoot: () => CWD,
			baseOptions: {},
			seam: createGlobalSwitchHostSeam(),
		});
		const sessionManager = { getSessionFile: () => undefined } as unknown as SessionManager;

		await factory({ cwd: CWD, agentDir: "/agent", sessionManager });
		const plan = await forkHost.planFork("session-11", "before");

		expect(plan.parent).toEqual({ id: SESSION_ID, entryId: "11", position: "before" });
		expect(plan.entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant", "pi.user"]);
	});
});

describe("durable-tui fork host /tree approximation", () => {
	test("treePositionFor resolves user entries to a before cut", async () => {
		const sessionIds = new Map<string, EntryId>([["session-11", 11 as EntryId]]);
		const { forkHost } = setupTreeHost(view(), sessionIds);

		await expect(forkHost.treePositionFor?.("session-11")).resolves.toBe("before");
	});

	test("treePositionFor resolves assistant and unknown entries to an at cut", async () => {
		const sessionIds = new Map<string, EntryId>([["session-12", 12 as EntryId]]);
		const { forkHost } = setupTreeHost(view(), sessionIds);

		await expect(forkHost.treePositionFor?.("session-12")).resolves.toBe("at");
		// Unmapped id: the forkAndSwitch pre-validation surfaces entryNotFound;
		// the position default stays "at".
		await expect(forkHost.treePositionFor?.("session-unknown")).resolves.toBe("at");
	});

	test("treePositionFor resolves an unmapped leaf through its nearest user ancestor to at", async () => {
		const sessionIds = new Map<string, EntryId>([
			["session-8", 8 as EntryId],
			["session-11", 11 as EntryId],
		]);
		const session = sessionWithBranch([
			{ id: "session-8", parentId: "session-root" },
			{ id: "session-11", parentId: "session-8" },
			{ id: "session-model", parentId: "session-11" },
		]);
		const { forkHost } = setupTreeHost(view(), sessionIds, { session });

		// Upstream treats model/thinking selections as plain cut points: the
		// context keeps the user ancestor, so only a DIRECTLY selected user
		// message takes "before"; the ancestor walk cuts "at".
		await expect(forkHost.treePositionFor?.("session-model")).resolves.toBe("at");
	});

	test("forkAndSwitch forks before a user message and returns the editor prefill text", async () => {
		const sessionIds = new Map<string, EntryId>([["session-11", 11 as EntryId]]);
		const fork = vi.fn(async () => ({ cancelled: false, selectedText: "third question" }));
		const { forkHost } = setupTreeHost(view(), sessionIds, { fork });

		const outcome = await forkHost.forkAndSwitch?.("session-11", "before");

		expect(fork).toHaveBeenCalledTimes(1);
		expect(fork).toHaveBeenCalledWith("session-11", "before");
		expect(outcome).toEqual({ switched: true, editorText: "third question" });
	});

	test("forkAndSwitch reports a rollback when the location does not change", async () => {
		const sessionIds = new Map<string, EntryId>([["session-11", 11 as EntryId]]);
		const fork = vi.fn(async () => ({ cancelled: false, selectedText: "third question" }));
		// No-op switchTo: the factory restored the previous session after a
		// post-teardown failure.
		const { forkHost } = setupTreeHost(view(), sessionIds, { fork, switchTo: () => {} });

		const outcome = await forkHost.forkAndSwitch?.("session-11", "before");

		expect(fork).toHaveBeenCalledTimes(1);
		expect(outcome).toEqual({ switched: false, rolledBack: true });
	});

	test("forkAndSwitch reports a refused fork without a rollback flag", async () => {
		const sessionIds = new Map<string, EntryId>([["session-11", 11 as EntryId]]);
		const fork = vi.fn(async () => ({ cancelled: true }));
		const { forkHost } = setupTreeHost(view(), sessionIds, { fork });

		const outcome = await forkHost.forkAndSwitch?.("session-11", "before");

		expect(fork).toHaveBeenCalledTimes(1);
		expect(outcome).toEqual({ switched: false });
	});

	test("forkAndSwitch refuses an unknown entry before calling the runtime fork", async () => {
		const sessionIds = new Map<string, EntryId>();
		const fork = vi.fn(async () => ({ cancelled: false }));
		const { forkHost } = setupTreeHost(view(), sessionIds, { fork });

		await expect(forkHost.forkAndSwitch?.("session-unknown", "at")).rejects.toMatchObject({
			code: "entryNotFound",
		});
		expect(fork).not.toHaveBeenCalled();
	});

	test("forkAndSwitch refuses before the runtime exists", async () => {
		const sessionIds = new Map<string, EntryId>([["session-11", 11 as EntryId]]);
		// setupForkHost mounts the host without /tree switch deps — the state
		// before main() assigns the runtime fork.
		const { forkHost } = setupForkHost(view(), sessionIds);

		await expect(forkHost.forkAndSwitch?.("session-11", "before")).rejects.toMatchObject({
			code: "currentUnavailable",
		});
	});
});
