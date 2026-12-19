import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { CreateAgentSessionRuntimeFactory } from "../src/core/agent-session-runtime.ts";
import type { AgentSessionRuntimeDiagnostic } from "../src/core/agent-session-services.ts";
import type {
	ExtensionAPI,
	ExtensionContext,
	SessionBeforeForkEvent,
	SessionBeforeSwitchEvent,
	SessionBeforeTreeEvent,
	SessionStartEvent,
} from "../src/core/extensions/types.ts";
import { getDefaultSessionDir, type SessionManager } from "../src/core/session-manager.ts";
import { createDurableForkHost, createMainRuntimeFactory } from "../src/experimental/durable-tui/main.ts";
import sessionGuardExtension, {
	FORK_BEFORE_NOT_USER_NOTICE,
	FORK_ENTRY_NOT_FOUND_NOTICE,
	FORK_UNAVAILABLE_NOTICE,
	RESUME_IMPORT_CANCELLED_NOTICE,
	RESUME_IMPORT_CONFIRM_MESSAGE,
	RESUME_IMPORT_CONFIRM_TITLE,
	TREE_COMPACTING_NOTICE,
	TREE_ENTRY_NOT_FOUND_NOTICE,
	TREE_FORK_ROLLED_BACK_NOTICE,
	TREE_FORKED_NOTICE,
	TREE_UNSUPPORTED_NOTICE,
} from "../src/experimental/durable-tui/session-guard.ts";
import { setPendingSwitch, takePendingSwitch } from "../src/experimental/durable-tui/session-import-seam.ts";
import type {
	DurableTuiCurrentSession,
	DurableTuiSeam,
	DurableTuiSessionFacade,
	DurableTuiSessionFacadeOptions,
	SeedAgentConfig,
} from "../src/experimental/durable-tui/session-import-types.ts";
import { planStockImport } from "../src/experimental/durable-tui/session-import-wiring.ts";
import { tuiSessionsRoot } from "../src/experimental/durable-tui/session-location.ts";
import {
	FATAL_SWITCH_TEARDOWN_ERROR_CODE,
	type SwitchHostBaseOptions,
	setFatalSwitchTeardownHandler,
} from "../src/experimental/durable-tui/session-switch-host.ts";

type Handler<E> = (
	event: E,
	ctx: ExtensionContext,
) => Promise<{ cancel?: boolean } | undefined> | { cancel?: boolean } | undefined;

/** Capture the handlers the guard registers, without a real extension runner. */
function register() {
	const handlers = new Map<string, Handler<never>>();
	const api = {
		on: (event: string, handler: Handler<never>) => {
			handlers.set(event, handler);
			return () => handlers.delete(event);
		},
	} as unknown as ExtensionAPI;
	sessionGuardExtension(api);
	return handlers;
}

function context(cwd: string, confirmResult = true) {
	const notify = vi.fn();
	const confirm = vi.fn(async () => confirmResult);
	const ctx = { hasUI: true, cwd, ui: { notify, confirm } } as unknown as ExtensionContext;
	return { ctx, notify, confirm };
}

const TS = "2026-01-02T03:04:05.000Z";
const CWD = "/tmp/pi-durable-tui-guard-test/project";
const SESSION_ID = "1794385047177-09d86d9f-d724-4a65-9307-b397f4446936";

const tempDirs: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
let agentDir = "";

function tempDir(prefix = "durable-tui-guard-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function carrierPath(cwd: string, id = SESSION_ID): string {
	return join(tuiSessionsRoot(cwd), id, "carrier.jsonl");
}

function writeStockSession(options: { cwd?: string; entries?: unknown[]; dir?: string; name?: string } = {}): string {
	const dir = options.dir ?? tempDir();
	const filePath = join(dir, options.name ?? "stock.jsonl");
	const header = { type: "session", version: 3, id: "source-1", timestamp: TS, cwd: options.cwd ?? dir };
	const entries = options.entries ?? [
		{
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: TS,
			message: { role: "user", content: "hello", timestamp: 1 },
		},
	];
	const lines = [header, ...entries].map((entry) => JSON.stringify(entry));
	writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
	return filePath;
}

function normalizedCwd(dir: string): string {
	const resolved = join(dir);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

function writeImportedSession(dir: string, hash: string, id: string, sidecarId = id): string {
	const sessionDir = join(tuiSessionsRoot(normalizedCwd(dir)), id);
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(
		join(sessionDir, "session.json"),
		JSON.stringify({
			id: sidecarId,
			cwd: dir,
			createdAt: TS,
			updatedAt: TS,
			importedFrom: { sourceId: "source-1", sourceCwd: dir, sourceCreatedAt: TS, contentHash: hash, skipped: {} },
		}),
		"utf8",
	);
	writeFileSync(join(sessionDir, "session.sqlite"), "", "utf8");
	return sessionDir;
}

const FORK_SEED_AGENT: SeedAgentConfig = {
	model: { provider: "prov", modelId: "model-a" },
	thinkingLevel: "off",
};

function forkEntry(fields: object): EntryRecord {
	return { conversationId: 1, ...fields } as unknown as EntryRecord;
}

function userMessage(text: string, timestamp = 1000) {
	return { role: "user", content: [{ type: "text", text }], timestamp };
}

function assistantMessage(text: string, timestamp = 1001) {
	return { role: "assistant", content: [{ type: "text", text }], timestamp };
}

function wrappedSummary(text: string): string {
	return `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${text}\n</summary>`;
}

function compactedView(): EntryRecord[] {
	return [
		forkEntry({
			id: 10,
			kind: "pi.compaction",
			head: 5,
			model: [userMessage(wrappedSummary("Key points."), 5000)],
			data: { reason: "manual" },
		}),
		forkEntry({ id: 5, kind: "pi.user", model: [userMessage("old question", 100)] }),
		forkEntry({ id: 6, kind: "pi.assistant", model: [assistantMessage("old answer", 101)] }),
		forkEntry({ id: 8, kind: "pi.user", model: [userMessage("retained question", 102)] }),
		forkEntry({ id: 11, kind: "pi.user", model: [userMessage("after compaction", 200)] }),
		forkEntry({ id: 12, kind: "pi.assistant", model: [assistantMessage("after answer", 201)] }),
	];
}

function writeForkSidecar(locationId: string, meta: { title?: string; createdAt?: string } = {}): void {
	const directory = join(tuiSessionsRoot(CWD), locationId);
	mkdirSync(directory, { recursive: true });
	writeFileSync(
		join(directory, "session.json"),
		JSON.stringify({
			id: locationId,
			cwd: CWD,
			createdAt: meta.createdAt ?? TS,
			updatedAt: meta.createdAt ?? TS,
			...(meta.title === undefined ? {} : { title: meta.title }),
		}),
		"utf8",
	);
}

function setupForkSeam(entries: EntryRecord[], config: SeedAgentConfig = FORK_SEED_AGENT) {
	const current: DurableTuiCurrentSession = {
		locationId: SESSION_ID,
		cwd: CWD,
		session: {} as AgentSession,
		close: vi.fn(async () => {}),
		activeEntries: vi.fn(async () => entries),
		durableEntryIdFor: () => undefined,
		agentConfig: vi.fn(async () => config),
		runState: () => ({ running: false, compacting: false }),
	};
	const currentLocationId = SESSION_ID;
	const forkHost = createDurableForkHost(() => currentLocationId);
	(globalThis as { __durableTui?: Partial<DurableTuiSeam> }).__durableTui = { current, forkHost };
	return { current, forkHost };
}

const TREE_NEW_SESSION_ID = "1794385047178-19d86d9f-d724-4a65-9307-b397f4446937";

function treeEvent(targetId: string): SessionBeforeTreeEvent {
	return {
		type: "session_before_tree",
		preparation: {
			targetId,
			oldLeafId: "leaf",
			commonAncestorId: null,
			entriesToSummarize: [],
			userWantsSummary: false,
		},
		signal: new AbortController().signal,
	};
}

/** Context with the editor text access the /tree prefill path uses. */
function treeContext(cwd: string, editorText = "") {
	const { ctx, notify, confirm } = context(cwd);
	const setEditorText = vi.fn();
	const getEditorText = vi.fn(() => editorText);
	const ui = ctx.ui as unknown as Record<string, unknown>;
	ui.getEditorText = getEditorText;
	ui.setEditorText = setEditorText;
	return { ctx, notify, confirm, setEditorText, getEditorText };
}

/**
 * Drain the tree handler's deferred notices (setTimeout(0)): the handler
 * schedules them so navigateTree's "Navigation cancelled" status write lands
 * first and the durable-tui notice is what stays on screen.
 */
async function flushDeferred(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * A context whose getters throw once `markStale()` ran, the way
 * ExtensionRunner.invalidate + assertActive make every ctx getter throw
 * "stale-context" after the runtime tears the session down. Records any
 * post-teardown getter access so tests can assert the handler stopped
 * touching the old ctx.
 */
function staleProneContext(cwd: string, editorText = "") {
	let stale = false;
	const staleAccesses: string[] = [];
	const staleGuard = (prop: string) => {
		if (stale) {
			staleAccesses.push(prop);
			throw new Error("stale-context: This extension ctx is stale after session replacement or reload.");
		}
	};
	const notify = vi.fn();
	const setEditorText = vi.fn();
	const getEditorText = vi.fn(() => editorText);
	const ui = { notify, confirm: vi.fn(async () => true), getEditorText, setEditorText };
	const ctx = {
		get hasUI() {
			staleGuard("hasUI");
			return true;
		},
		get cwd() {
			staleGuard("cwd");
			return cwd;
		},
		get ui() {
			staleGuard("ui");
			return ui;
		},
	} as unknown as ExtensionContext;
	return {
		ctx,
		notify,
		setEditorText,
		getEditorText,
		markStale: () => {
			stale = true;
		},
		staleAccesses,
	};
}

/**
 * Mount a fork host wired like main() boots it: `fork` stands in for the
 * upstream runtime fork (which would emit session_before_fork and run the
 * factory). A non-cancelled fork installs the new location id the way the
 * factory's fork branch activates the new facade, unless `switchTo` says
 * otherwise (a no-op switchTo models the factory's rollback).
 */
function setupTreeSeam(
	entries: EntryRecord[],
	options: {
		fork?: (entryId: string, position: "before" | "at") => Promise<{ cancelled: boolean; selectedText?: string }>;
		switchTo?: (entryId: string, position: "before" | "at") => void;
		config?: SeedAgentConfig;
	} = {},
) {
	let currentLocationId = SESSION_ID;
	// The live facade run state (durable-agent-session's DurableFacadeRunState):
	// the tree gate reads it instead of the proxy session's isStreaming /
	// isCompacting, so tests flip these flags directly.
	const runState = { running: false, compacting: false };
	const current: DurableTuiCurrentSession = {
		locationId: SESSION_ID,
		cwd: CWD,
		session: {} as AgentSession,
		close: vi.fn(async () => {}),
		activeEntries: vi.fn(async () => entries),
		durableEntryIdFor: () => undefined,
		agentConfig: vi.fn(async () => options.config ?? FORK_SEED_AGENT),
		runState: () => runState,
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
	// main.ts mounts the durable session proxy on the seam too; the tree
	// handler reads its isStreaming/isCompacting for the in-flight gate.
	(globalThis as { __durableTui?: Partial<DurableTuiSeam> }).__durableTui = {
		session: current.session as unknown as Partial<DurableTuiSeam>["session"],
		current,
		forkHost,
	};
	return {
		current,
		forkHost,
		runState,
		setLocationId: (locationId: string) => {
			currentLocationId = locationId;
		},
	};
}

beforeEach(() => {
	agentDir = tempDir("durable-tui-guard-agent-");
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	takePendingSwitch();
	delete (globalThis as { __durableTui?: unknown }).__durableTui;
	vi.restoreAllMocks();
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("durable-tui session guard", () => {
	test("registers a fork token for a user message after compaction", async () => {
		const handlers = register();
		const { ctx, notify, confirm } = context(CWD);
		const handler = handlers.get("session_before_fork") as Handler<SessionBeforeForkEvent>;
		writeForkSidecar(SESSION_ID, { title: "Parent title" });
		const { current } = setupForkSeam(compactedView());

		expect(await handler({ type: "session_before_fork", entryId: "11", position: "before" }, ctx)).toBeUndefined();
		expect(notify).not.toHaveBeenCalled();
		expect(confirm).not.toHaveBeenCalled();
		expect(current.activeEntries).toHaveBeenCalledTimes(1);
		const token = takePendingSwitch();
		if (token?.kind !== "fork") throw new Error("expected a fork token");
		expect(token.plan.parent).toEqual({ id: SESSION_ID, entryId: "11", position: "before" });
		expect(token.plan.source).toEqual({ id: SESSION_ID, cwd: CWD, createdAt: TS });
		expect(token.plan.title).toBe("Parent title");
		expect(token.plan.compaction).toEqual({ summary: "Key points.", timestamp: 5000, firstKeptIndex: 0 });
		expect(token.plan.keptCount).toBe(3);
		expect(token.plan.entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant", "pi.user"]);
		expect(token.plan.empty).toBe(false);
		expect(token.seedAgent).toEqual(FORK_SEED_AGENT);
	});

	test("registers a fork token for a user message inside the retained segment", async () => {
		const handlers = register();
		const { ctx, notify } = context(CWD);
		const handler = handlers.get("session_before_fork") as Handler<SessionBeforeForkEvent>;
		writeForkSidecar(SESSION_ID);
		setupForkSeam(compactedView());

		expect(await handler({ type: "session_before_fork", entryId: "8", position: "before" }, ctx)).toBeUndefined();
		expect(notify).not.toHaveBeenCalled();
		const token = takePendingSwitch();
		if (token?.kind !== "fork") throw new Error("expected a fork token");
		expect(token.plan.parent).toEqual({ id: SESSION_ID, entryId: "8", position: "before" });
		expect(token.plan.compaction).toEqual({ summary: "Key points.", timestamp: 5000, firstKeptIndex: 0 });
		expect(token.plan.keptCount).toBe(2);
		expect(token.plan.entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant"]);
	});

	test("registers a fork token at a leaf for /clone", async () => {
		const handlers = register();
		const { ctx, notify } = context(CWD);
		const handler = handlers.get("session_before_fork") as Handler<SessionBeforeForkEvent>;
		writeForkSidecar(SESSION_ID);
		setupForkSeam([
			forkEntry({ id: 1, kind: "pi.user", model: [userMessage("hello", 1)] }),
			forkEntry({ id: 2, kind: "pi.assistant", model: [assistantMessage("hi there", 2)] }),
		]);

		expect(await handler({ type: "session_before_fork", entryId: "2", position: "at" }, ctx)).toBeUndefined();
		expect(notify).not.toHaveBeenCalled();
		const token = takePendingSwitch();
		if (token?.kind !== "fork") throw new Error("expected a fork token");
		expect(token.plan.parent).toEqual({ id: SESSION_ID, entryId: "2", position: "at" });
		expect(token.plan.entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant"]);
		expect(token.plan.keptCount).toBe(2);
		expect(token.plan.compaction).toBeUndefined();
		expect(token.plan.empty).toBe(false);
	});

	test("cancels a fork for a missing entry and clears the stale token", async () => {
		const handlers = register();
		const { ctx, notify } = context(CWD);
		const handler = handlers.get("session_before_fork") as Handler<SessionBeforeForkEvent>;
		setupForkSeam([forkEntry({ id: 1, kind: "pi.user", model: [userMessage("hello", 1)] })]);
		setPendingSwitch({ kind: "resume", targetPath: "/tmp/stale.jsonl" });

		expect(await handler({ type: "session_before_fork", entryId: "missing", position: "before" }, ctx)).toEqual({
			cancel: true,
		});
		expect(notify).toHaveBeenCalledWith(FORK_ENTRY_NOT_FOUND_NOTICE, "warning");
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("cancels a fork before a non-user message and clears the stale token", async () => {
		const handlers = register();
		const { ctx, notify } = context(CWD);
		const handler = handlers.get("session_before_fork") as Handler<SessionBeforeForkEvent>;
		setupForkSeam(compactedView());
		setPendingSwitch({ kind: "resume", targetPath: "/tmp/stale.jsonl" });

		expect(await handler({ type: "session_before_fork", entryId: "6", position: "before" }, ctx)).toEqual({
			cancel: true,
		});
		expect(notify).toHaveBeenCalledWith(FORK_BEFORE_NOT_USER_NOTICE, "warning");
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("passes an empty fork before the first user message through with an empty plan", async () => {
		const handlers = register();
		const { ctx, notify } = context(CWD);
		const handler = handlers.get("session_before_fork") as Handler<SessionBeforeForkEvent>;
		writeForkSidecar(SESSION_ID);
		setupForkSeam([
			forkEntry({ id: 1, kind: "pi.user", model: [userMessage("hello", 1)] }),
			forkEntry({ id: 2, kind: "pi.assistant", model: [assistantMessage("hi there", 2)] }),
		]);

		expect(await handler({ type: "session_before_fork", entryId: "1", position: "before" }, ctx)).toBeUndefined();
		expect(notify).not.toHaveBeenCalled();
		const token = takePendingSwitch();
		if (token?.kind !== "fork") throw new Error("expected a fork token");
		expect(token.plan.parent).toEqual({ id: SESSION_ID, entryId: "1", position: "before" });
		expect(token.plan.entries).toEqual([]);
		expect(token.plan.keptCount).toBe(0);
		expect(token.plan.empty).toBe(true);
	});

	test("cancels a fork when no fork host is mounted", async () => {
		const handlers = register();
		const { ctx, notify } = context(CWD);
		const handler = handlers.get("session_before_fork") as Handler<SessionBeforeForkEvent>;

		expect(await handler({ type: "session_before_fork", entryId: "1", position: "before" }, ctx)).toEqual({
			cancel: true,
		});
		expect(notify).toHaveBeenCalledWith(FORK_UNAVAILABLE_NOTICE, "warning");
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("refuses tree navigation with a notice pointing to /fork when no fork host is mounted", async () => {
		const handlers = register();
		const { ctx, notify } = context(CWD);
		const handler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;

		expect(await handler(treeEvent("e1"), ctx)).toEqual({ cancel: true });
		await flushDeferred();
		expect(notify).toHaveBeenCalledWith(TREE_UNSUPPORTED_NOTICE, "warning");
		expect(TREE_UNSUPPORTED_NOTICE).toBe(
			"durable-tui: tree navigation is not supported — use /fork to branch from a message, or /new for a fresh session (staying in the current session)",
		);
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("tree selection on a user message forks before it, prefills the editor and reports the switch", async () => {
		const handlers = register();
		const { ctx, notify, setEditorText, getEditorText } = treeContext(CWD);
		const handler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;
		writeForkSidecar(SESSION_ID, { title: "Parent title" });
		const fork = vi.fn(async () => ({ cancelled: false, selectedText: "third question" }));
		setupTreeSeam(compactedView(), { fork });

		expect(await handler(treeEvent("11"), ctx)).toEqual({ cancel: true });
		// Upstream tree semantics for a user message: the leaf moves to the
		// parent, so the fork cuts before the message.
		expect(fork).toHaveBeenCalledWith("11", "before");
		// The notice is deferred past navigateTree's "Navigation cancelled"
		// status write, so nothing is on screen yet when the handler resolves.
		expect(notify).not.toHaveBeenCalled();
		await flushDeferred();
		expect(notify).toHaveBeenCalledWith(TREE_FORKED_NOTICE, "info");
		expect(getEditorText).toHaveBeenCalledTimes(1);
		expect(setEditorText).toHaveBeenCalledTimes(1);
		expect(setEditorText).toHaveBeenCalledWith("third question");
		// The /tree handler itself registers no token; the fork token lives only
		// on the session_before_fork path inside the real runtime fork.
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("keeps the editor untouched when it already has text or the cut is not a user message", async () => {
		const handlers = register();
		const { ctx, notify, setEditorText, getEditorText } = treeContext(CWD, "draft in progress");
		const handler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;
		writeForkSidecar(SESSION_ID);
		const fork = vi.fn(async (_entryId: string, position: "before" | "at") =>
			position === "before"
				? { cancelled: false, selectedText: "third question" }
				: { cancelled: false, selectedText: undefined },
		);
		setupTreeSeam(compactedView(), { fork });

		await handler(treeEvent("11"), ctx);
		await flushDeferred();
		// Non-empty editor: the fork still succeeds, but upstream does not
		// overwrite the draft.
		expect(fork).toHaveBeenCalledWith("11", "before");
		expect(notify).toHaveBeenCalledWith(TREE_FORKED_NOTICE, "info");
		expect(getEditorText).toHaveBeenCalledTimes(1);
		expect(setEditorText).not.toHaveBeenCalled();

		// Assistant message: the entry becomes the cut ("at"), no editor text.
		const { ctx: ctx2, notify: notify2, getEditorText: getEditorText2 } = treeContext(CWD);
		setupTreeSeam(compactedView(), { fork });
		await handler(treeEvent("12"), ctx2);
		await flushDeferred();
		expect(fork).toHaveBeenCalledWith("12", "at");
		expect(notify2).toHaveBeenCalledWith(TREE_FORKED_NOTICE, "info");
		expect(getEditorText2).not.toHaveBeenCalled();
		expect(setEditorText).not.toHaveBeenCalled();
	});

	test("a refused fork (cancelled) leaves the seam empty and stays in the session", async () => {
		const handlers = register();
		const { ctx, notify, setEditorText } = treeContext(CWD);
		const handler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;
		writeForkSidecar(SESSION_ID);
		const fork = vi.fn(async () => ({ cancelled: true }));
		setupTreeSeam(compactedView(), { fork });

		expect(await handler(treeEvent("11"), ctx)).toEqual({ cancel: true });
		expect(fork).toHaveBeenCalledWith("11", "before");
		expect(notify).not.toHaveBeenCalledWith(TREE_FORKED_NOTICE, "info");
		expect(setEditorText).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("an entry outside the active view refuses with the tree notice and no token", async () => {
		const handlers = register();
		const { ctx, notify } = treeContext(CWD);
		const handler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;
		writeForkSidecar(SESSION_ID);
		const fork = vi.fn(async () => ({ cancelled: false }));
		setupTreeSeam(compactedView(), { fork });

		expect(await handler(treeEvent("missing"), ctx)).toEqual({ cancel: true });
		expect(fork).not.toHaveBeenCalled();
		await flushDeferred();
		expect(notify).toHaveBeenCalledWith(TREE_ENTRY_NOT_FOUND_NOTICE, "warning");
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("a rollback after teardown reports the restored session instead of success", async () => {
		const handlers = register();
		const { ctx, notify, setEditorText } = treeContext(CWD);
		const handler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;
		writeForkSidecar(SESSION_ID);
		// The factory's fail-soft path restores the previous session: cancelled is
		// false but the mounted location id never changes (no-op switchTo).
		const fork = vi.fn(async () => ({ cancelled: false, selectedText: "third question" }));
		setupTreeSeam(compactedView(), { fork, switchTo: () => {} });

		expect(await handler(treeEvent("11"), ctx)).toEqual({ cancel: true });
		expect(fork).toHaveBeenCalledWith("11", "before");
		await flushDeferred();
		expect(notify).toHaveBeenCalledWith(TREE_FORK_ROLLED_BACK_NOTICE, "warning");
		expect(notify).not.toHaveBeenCalledWith(TREE_FORKED_NOTICE, "info");
		expect(setEditorText).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("the fork token registered during the tree-driven fork is consumed exactly once", async () => {
		const handlers = register();
		const { ctx, notify } = treeContext(CWD);
		const forkHandler = handlers.get("session_before_fork") as Handler<SessionBeforeForkEvent>;
		const treeHandler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;
		writeForkSidecar(SESSION_ID, { title: "Parent title" });
		// Stand-in for runtime.fork: emit session_before_fork — the real guard
		// registers the one-shot token there — and the wrapper below installs the
		// new location the way the factory's fork branch activates the facade.
		const fork = async (entryId: string, position: "before" | "at") => {
			await forkHandler({ type: "session_before_fork", entryId, position }, ctx);
			return { cancelled: false, selectedText: "third question" };
		};
		setupTreeSeam(compactedView(), { fork });

		expect(await treeHandler(treeEvent("11"), ctx)).toEqual({ cancel: true });
		// Same path as /fork: the token is registered by session_before_fork and
		// consumed once by the factory on reason "fork".
		const token = takePendingSwitch();
		if (token?.kind !== "fork") throw new Error("expected a fork token from the tree-driven fork");
		expect(token.plan.parent).toEqual({ id: SESSION_ID, entryId: "11", position: "before" });
		expect(token.seedAgent).toEqual(FORK_SEED_AGENT);
		expect(takePendingSwitch()).toBeUndefined();
		await flushDeferred();
		expect(notify).toHaveBeenCalledWith(TREE_FORKED_NOTICE, "info");
	});

	test("survives a ctx that goes stale during the switch: cancel kept, old ctx untouched, prefill works", async () => {
		const handlers = register();
		// Mirrors the real defect: forkAndSwitch tears the live session down
		// (dispose → extensionRunner.invalidate), after which every ctx getter
		// throws stale-context. The old mock contexts never go stale, so the
		// handler's post-switch ctx.hasUI / ctx.ui reads passed them.
		const stale = staleProneContext(CWD);
		const handler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;
		writeForkSidecar(SESSION_ID);
		const fork = vi.fn(async () => {
			// Teardown happens inside the switch, before the outcome returns.
			stale.markStale();
			return { cancelled: false, selectedText: "third question" };
		});
		setupTreeSeam(compactedView(), { fork });

		// Before the fix the stale getter threw out of the handler, the runner
		// swallowed it as extension_error, no cancel came back, and upstream
		// navigateTree kept branch/resetLeaf (and even a Summarize request)
		// running on the disposed session.
		expect(await handler(treeEvent("11"), stale.ctx)).toEqual({ cancel: true });
		// The pre-switch capture is the only UI access: no stale getter ran.
		expect(stale.staleAccesses).toEqual([]);
		// Editor prefill and the success notice still land, through the ui
		// captured before the switch (its methods bind the persistent TUI).
		expect(stale.setEditorText).toHaveBeenCalledWith("third question");
		await flushDeferred();
		expect(stale.notify).toHaveBeenCalledWith(TREE_FORKED_NOTICE, "info");
	});

	test("returns cancel and keeps the success notice when the post-switch prefill throws", async () => {
		const handlers = register();
		const { ctx, notify, setEditorText, getEditorText } = treeContext(CWD);
		getEditorText.mockImplementation(() => {
			throw new Error("editor gone");
		});
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const handler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;
		writeForkSidecar(SESSION_ID);
		const fork = vi.fn(async () => ({ cancelled: false, selectedText: "third question" }));
		setupTreeSeam(compactedView(), { fork });

		expect(await handler(treeEvent("11"), ctx)).toEqual({ cancel: true });
		expect(setEditorText).not.toHaveBeenCalled();
		await flushDeferred();
		// The switch DID happen: a failing prefill is logged, not misreported as
		// a failed navigation.
		expect(notify).toHaveBeenCalledWith(TREE_FORKED_NOTICE, "info");
		expect(notify).not.toHaveBeenCalledWith(expect.stringContaining("could not fork"), "warning");
		expect(consoleError).toHaveBeenCalledWith("[durable-tui] tree editor prefill failed:", expect.any(Error));
	});

	test("cancels with the upstream wording while a durable response is streaming", async () => {
		const handlers = register();
		const { ctx, notify } = treeContext(CWD);
		const handler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;
		writeForkSidecar(SESSION_ID);
		const fork = vi.fn(async () => ({ cancelled: false }));
		const { runState } = setupTreeSeam(compactedView(), { fork });
		// The gate reads the facade's durable run state: `running` covers a live
		// prompt, which navigateTree's raw-session guard never sees.
		runState.running = true;

		expect(await handler(treeEvent("11"), ctx)).toEqual({ cancel: true });
		expect(fork).not.toHaveBeenCalled();
		await flushDeferred();
		expect(notify).toHaveBeenCalledWith(
			"durable-tui: wait for the current response to finish before navigating the session tree (staying in the current session)",
			"warning",
		);
	});

	test("cancels with the upstream wording while a durable compaction is running", async () => {
		const handlers = register();
		const { ctx, notify } = treeContext(CWD);
		const handler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;
		writeForkSidecar(SESSION_ID);
		const fork = vi.fn(async () => ({ cancelled: false }));
		const { runState } = setupTreeSeam(compactedView(), { fork });
		runState.compacting = true;

		expect(await handler(treeEvent("11"), ctx)).toEqual({ cancel: true });
		expect(fork).not.toHaveBeenCalled();
		await flushDeferred();
		expect(notify).toHaveBeenCalledWith(
			"durable-tui: wait for the current compaction or tree navigation to finish before navigating the session tree (staying in the current session)",
			"warning",
		);
	});

	test("forks while upstream navigateTree flags its own branch summary as compacting", async () => {
		// The real path: upstream AgentSession.navigateTree sets its
		// branch-summary abort controller BEFORE emitting session_before_tree,
		// and the durable proxy folds the raw session's isCompacting into its
		// own (runState.compacting || raw.isCompacting). During every /tree the
		// proxy therefore reports isCompacting=true while no durable compaction
		// runs. The gate must read the durable run state, not the proxy: the
		// navigation proceeds and forks.
		const handlers = register();
		const { ctx, notify } = treeContext(CWD);
		const handler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;
		writeForkSidecar(SESSION_ID);
		const fork = vi.fn(async () => ({ cancelled: false }));
		// setupTreeSeam mounts runState all-false (no durable run/compaction).
		const { current } = setupTreeSeam(compactedView(), { fork });
		// Model the durable proxy mid-navigation: its isCompacting is the merge
		// `runState.compacting || raw.isCompacting`, and upstream navigateTree's
		// branch-summary controller makes the raw side true — while the durable
		// side (runState) stays idle.
		(current.session as unknown as { isCompacting: boolean }).isCompacting = true;

		expect(await handler(treeEvent("11"), ctx)).toEqual({ cancel: true });
		expect(fork).toHaveBeenCalledWith("11", "before");
		await flushDeferred();
		expect(notify).toHaveBeenCalledWith(TREE_FORKED_NOTICE, "info");
		expect(notify).not.toHaveBeenCalledWith(TREE_COMPACTING_NOTICE, "warning");
	});

	test("surfaces a fatal switch teardown through the registered finisher and still cancels", async () => {
		const handlers = register();
		const { ctx, notify } = treeContext(CWD);
		const handler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;
		writeForkSidecar(SESSION_ID);
		const fatal = Object.assign(
			new Error("durable-tui: the previous session could not be restored after a failed switch — exiting."),
			{
				code: FATAL_SWITCH_TEARDOWN_ERROR_CODE,
			},
		);
		const fork = vi.fn(async () => {
			throw fatal;
		});
		setupTreeSeam(compactedView(), { fork });
		const handled: string[] = [];
		setFatalSwitchTeardownHandler((message) => {
			handled.push(message);
		});

		try {
			// Cancel still blocks upstream navigateTree from driving the disposed
			// session; the entry finisher ends the process right afterwards.
			expect(await handler(treeEvent("11"), ctx)).toEqual({ cancel: true });
			await flushDeferred();
			expect(handled).toEqual([fatal.message]);
			expect(notify).not.toHaveBeenCalled();
		} finally {
			setFatalSwitchTeardownHandler(undefined);
			await flushDeferred();
		}
	});

	test("allows a switch through a durable carrier path without confirming", async () => {
		const handlers = register();
		const { ctx, notify, confirm } = context(CWD);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;

		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: carrierPath(CWD) }, ctx),
		).toBeUndefined();
		expect(notify).not.toHaveBeenCalled();
		expect(confirm).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("gets out of the way of new-session switches and clears stale tokens", async () => {
		const handlers = register();
		const { ctx, notify } = context(CWD);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		setPendingSwitch({ kind: "resume", targetPath: "/tmp/stale.jsonl" });

		expect(await handler({ type: "session_before_switch", reason: "new" }, ctx)).toBeUndefined();
		expect(notify).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("confirms a stock session resume and registers a resume token", async () => {
		const handlers = register();
		const { ctx, notify, confirm } = context(CWD, true);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const stockPath = writeStockSession();

		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).toHaveBeenCalledWith(RESUME_IMPORT_CONFIRM_TITLE, RESUME_IMPORT_CONFIRM_MESSAGE);
		expect(notify).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toEqual({ kind: "resume", targetPath: stockPath, sourcePath: stockPath });
	});

	test("cancels the resume and leaves no token when the confirmation is declined", async () => {
		const handlers = register();
		const { ctx, notify, confirm } = context(CWD, false);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const stockPath = writeStockSession();
		setPendingSwitch({ kind: "resume", targetPath: "/tmp/stale.jsonl" });

		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toEqual({ cancel: true });
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(RESUME_IMPORT_CANCELLED_NOTICE, "info");
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("reuses an already imported session on a hash hit without confirming", async () => {
		const handlers = register();
		const { ctx, notify, confirm } = context(CWD, false);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const sourceDir = tempDir();
		const stockPath = writeStockSession({ cwd: sourceDir, dir: sourceDir });
		const plan = planStockImport({ kind: "file", path: stockPath });
		const importedId = "1794385047180-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		const importedDir = writeImportedSession(sourceDir, plan.contentHash, importedId);

		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toEqual({
			kind: "reuse",
			targetPath: stockPath,
			locationId: importedId,
			cwd: normalizedCwd(sourceDir),
			directory: importedDir,
			sourcePath: stockPath,
		});
	});

	test("resolves reuse against the source header cwd when it differs from ctx.cwd and ignores the sidecar id", async () => {
		const handlers = register();
		const currentDir = tempDir();
		const sourceDir = tempDir();
		const { ctx, notify, confirm } = context(currentDir, false);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const stockPath = writeStockSession({ cwd: sourceDir, dir: sourceDir });
		const plan = planStockImport({ kind: "file", path: stockPath });
		const importedId = "1794385047180-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const importedDir = writeImportedSession(sourceDir, plan.contentHash, importedId, "sidecar-wrong-id");

		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toEqual({
			kind: "reuse",
			targetPath: stockPath,
			locationId: importedId,
			cwd: normalizedCwd(sourceDir),
			directory: importedDir,
			sourcePath: stockPath,
		});
	});

	test("normalizes a symlinked source header cwd to the same root in the guard and the host", async () => {
		const handlers = register();
		const projectDir = tempDir();
		const symlinkCwd = join(tempDir(), "project-link");
		symlinkSync(projectDir, symlinkCwd, "dir");
		const realProject = realpathSync(projectDir);
		const { ctx, notify, confirm } = context(symlinkCwd, false);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const stockPath = writeStockSession({ cwd: symlinkCwd, dir: projectDir });
		const plan = planStockImport({ kind: "file", path: stockPath });
		const importedId = "1794385047183-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
		const importedDir = writeImportedSession(projectDir, plan.contentHash, importedId);
		expect(importedDir).toBe(join(tuiSessionsRoot(realProject), importedId));

		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toEqual({
			kind: "reuse",
			targetPath: stockPath,
			locationId: importedId,
			cwd: realProject,
			directory: importedDir,
			sourcePath: stockPath,
		});

		// Re-register the token and let the host open the same normalized cwd.
		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		const createdFacade = makeFacade(NEXT_ID, realProject);
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => createdFacade.facade);
		const factory = createMainRuntimeFactory({ createDurableTuiSession: create, baseOptions: {} });
		const sessionManager = { getSessionFile: () => stockPath } as unknown as SessionManager;
		await factory({
			cwd: symlinkCwd,
			agentDir: "/agent",
			sessionManager,
			sessionStartEvent: { type: "session_start", reason: "resume" },
		});
		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options.cwd).toBe(realProject);
		expect(options.sessionId).toBe(importedId);
		expect(options.continueSession).toBe(false);
	});

	test("does not reuse an import stored under the old current cwd when the source header cwd differs", async () => {
		const handlers = register();
		const currentDir = tempDir();
		const sourceDir = tempDir();
		const { ctx, notify, confirm } = context(currentDir, true);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const stockPath = writeStockSession({ cwd: sourceDir, dir: sourceDir });
		const plan = planStockImport({ kind: "file", path: stockPath });
		writeImportedSession(currentDir, plan.contentHash, "1794385047181-cccccccc-cccc-4ccc-8ccc-cccccccccccc");

		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(notify).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toEqual({ kind: "resume", targetPath: stockPath, sourcePath: stockPath });
	});

	test("falls back to the current cwd root for reuse when the source cwd is missing", async () => {
		const handlers = register();
		const currentDir = tempDir();
		const { ctx, notify, confirm } = context(currentDir, false);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const missingCwd = join(tempDir(), "gone-project");
		const stockPath = writeStockSession({ cwd: missingCwd, dir: currentDir });
		const plan = planStockImport({ kind: "file", path: stockPath });
		const importedId = "1794385047182-dddddddd-dddd-4ddd-8ddd-dddddddddddd";
		const importedDir = writeImportedSession(currentDir, plan.contentHash, importedId);

		// First event defers to upstream's missing-cwd prompt.
		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toBeUndefined();

		// Continue retry re-emits the event; the effective cwd is the current cwd.
		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toEqual({
			kind: "reuse",
			targetPath: stockPath,
			locationId: importedId,
			cwd: normalizedCwd(currentDir),
			directory: importedDir,
			sourcePath: stockPath,
		});
	});

	test("cancels a corrupt session file (missing header) and leaves no token", async () => {
		const handlers = register();
		const { ctx, notify, confirm } = context(CWD, true);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const dir = tempDir();
		const stockPath = join(dir, "broken.jsonl");
		writeFileSync(stockPath, "not json\n", "utf8");
		setPendingSwitch({ kind: "resume", targetPath: "/tmp/stale.jsonl" });

		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toEqual({ cancel: true });
		expect(confirm).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("not a valid pi session file"), "warning");
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("cancels an empty stock session and leaves no token", async () => {
		const handlers = register();
		const { ctx, notify, confirm } = context(CWD, true);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const stockPath = writeStockSession({ entries: [] });

		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toEqual({ cancel: true });
		expect(confirm).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("no messages to import"), "warning");
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("cancels an unreadable target path and leaves no token", async () => {
		const handlers = register();
		const { ctx, notify, confirm } = context(CWD, true);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const dir = tempDir();

		expect(await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: dir }, ctx)).toEqual({
			cancel: true,
		});
		expect(confirm).not.toHaveBeenCalled();
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("cannot read"), "warning");
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("does not cancel or register when the source cwd is missing, then registers on the Continue retry", async () => {
		const handlers = register();
		const { ctx, notify, confirm } = context(CWD, true);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const missingCwd = join(tempDir(), "gone-project");
		const stockPath = writeStockSession({ cwd: missingCwd });

		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(notify).not.toHaveBeenCalled();
		expect(confirm).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toBeUndefined();

		// Continue re-emits the event with a cwdOverride; the token is registered.
		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(takePendingSwitch()).toEqual({ kind: "resume", targetPath: stockPath, sourcePath: stockPath });
	});

	test("registers an import token with destinationExistedBefore for a /import copy", async () => {
		const handlers = register();
		const { ctx, notify, confirm } = context(CWD, true);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const copyPath = join(tempDir(), "copy.jsonl");
		expect(existsSync(copyPath)).toBe(false);

		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: copyPath }, ctx),
		).toBeUndefined();
		expect(notify).not.toHaveBeenCalled();
		expect(confirm).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toEqual({
			kind: "import",
			targetPath: copyPath,
			resolvedTargetPath: resolve(copyPath),
			destinationExistedBefore: false,
		});
	});

	test("does not mistake a carrier path from another project for a durable target", async () => {
		const handlers = register();
		const { ctx } = context(CWD, true);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const otherCarrier = join(
			tuiSessionsRoot("/tmp/pi-durable-tui-guard-test/elsewhere"),
			SESSION_ID,
			"carrier.jsonl",
		);

		// The path does not exist on disk, so it looks like an /import copy.
		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: otherCarrier }, ctx),
		).toBeUndefined();
		expect(takePendingSwitch()).toEqual({
			kind: "import",
			targetPath: otherCarrier,
			resolvedTargetPath: resolve(otherCarrier),
			destinationExistedBefore: false,
		});
	});

	test("clears the missing-cwd retry marker after a declined import confirmation", async () => {
		const handlers = register();
		const { ctx, notify, confirm } = context(CWD, false);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const missingCwd = join(tempDir(), "gone-project");
		const stockPath = writeStockSession({ cwd: missingCwd });

		// First event defers to upstream's missing-cwd prompt.
		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).not.toHaveBeenCalled();

		// Continue retry reaches the import confirmation; declining clears the marker.
		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toEqual({ cancel: true });
		expect(confirm).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(RESUME_IMPORT_CANCELLED_NOTICE, "info");
		confirm.mockClear();
		notify.mockClear();

		// The next /resume for the same path must defer to the missing-cwd prompt again.
		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
	});

	test("clears the missing-cwd retry marker on a non-resume switch event", async () => {
		const handlers = register();
		const { ctx, confirm } = context(CWD, true);
		const handler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const missingCwd = join(tempDir(), "gone-project");
		const stockPath = writeStockSession({ cwd: missingCwd });

		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(await handler({ type: "session_before_switch", reason: "new" }, ctx)).toBeUndefined();
		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).not.toHaveBeenCalled();
	});

	test("clears the missing-cwd retry marker when fork or tree runs before the next resume", async () => {
		const handlers = register();
		const { ctx, confirm } = context(CWD, true);
		const switchHandler = handlers.get("session_before_switch") as Handler<SessionBeforeSwitchEvent>;
		const forkHandler = handlers.get("session_before_fork") as Handler<SessionBeforeForkEvent>;
		const treeHandler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;
		const missingCwd = join(tempDir(), "gone-project");
		const stockPath = writeStockSession({ cwd: missingCwd });

		expect(
			await switchHandler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).not.toHaveBeenCalled();

		await forkHandler({ type: "session_before_fork", entryId: "missing", position: "before" }, ctx);
		expect(
			await switchHandler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).not.toHaveBeenCalled();

		await treeHandler(
			{
				type: "session_before_tree",
				preparation: {
					targetId: "e1",
					oldLeafId: "e2",
					commonAncestorId: null,
					entriesToSummarize: [],
					userWantsSummary: false,
				},
				signal: new AbortController().signal,
			},
			ctx,
		);
		expect(
			await switchHandler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).not.toHaveBeenCalled();
	});
});

// --- main.ts runtime factory wiring -----------------------------------------

type FactoryOptions = Parameters<CreateAgentSessionRuntimeFactory>[0];
const STARTUP_CWD = "/tmp/pi-durable-tui-main-test/startup";
const PREVIOUS_ID = "1700000000000-11111111-1111-4111-8111-111111111111";
const NEXT_ID = "1700000000001-22222222-2222-4222-8222-222222222222";
const REUSED_ID = "1700000000002-33333333-3333-4333-8333-333333333333";
const EFFECTIVE_CWD = "/tmp/pi-durable-tui-main-test/effective";

function makeFakeSession() {
	return {
		model: { provider: "prov", id: "model-a" },
		thinkingLevel: "off",
		addExtensionPaths: vi.fn(),
		dispose: vi.fn(),
	};
}

function makeFacade(locationId: string, cwd: string, diagnostics: AgentSessionRuntimeDiagnostic[] = []) {
	const session = makeFakeSession();
	const facade: DurableTuiSessionFacade = {
		session: session as unknown as AgentSession,
		services: { diagnostics } as unknown as DurableTuiSessionFacade["services"],
		extensionsResult: {},
		modelFallbackMessage: undefined,
		locationId,
		throwingRuntimeFactory: async () => {
			throw new Error("unused");
		},
		close: vi.fn(async () => {}),
		cwd,
		conversationId: 1,
		activeEntries: async () => [],
		durableEntryIdFor: () => undefined,
		agentConfig: async () => ({}),
		runState: () => ({ running: false, compacting: false }),
	};
	return { facade, session };
}

function stockManager(spec: { cwd?: string; sessionFile: string }): SessionManager {
	const entries = [
		{
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: TS,
			message: { role: "user", content: "hello", timestamp: 1 },
		},
	];
	const header = { type: "session", version: 3, id: "source-1", timestamp: TS, cwd: spec.cwd ?? STARTUP_CWD };
	return {
		getSessionFile: () => spec.sessionFile,
		getHeader: () => header,
		getEntries: () => entries,
		getBranch: () => entries,
	} as unknown as SessionManager;
}

function emptyManagerOptions(spec: {
	cwd?: string;
	sessionFile?: string;
	reason?: SessionStartEvent["reason"];
	previousSessionFile?: string;
}): FactoryOptions {
	const sessionManager = { getSessionFile: () => spec.sessionFile } as unknown as SessionManager;
	const reason = spec.reason;
	return {
		cwd: spec.cwd ?? STARTUP_CWD,
		agentDir: "/agent",
		sessionManager,
		...(reason === undefined
			? {}
			: {
					sessionStartEvent: {
						type: "session_start",
						reason,
						...(spec.previousSessionFile === undefined ? {} : { previousSessionFile: spec.previousSessionFile }),
					},
				}),
	};
}

function stockOptions(spec: {
	cwd?: string;
	sessionFile: string;
	reason?: SessionStartEvent["reason"];
	previousSessionFile?: string;
}): FactoryOptions {
	const reason = spec.reason ?? "new";
	return {
		cwd: STARTUP_CWD,
		agentDir: "/agent",
		sessionManager: stockManager(spec),
		sessionStartEvent: {
			type: "session_start",
			reason,
			...(spec.previousSessionFile === undefined ? {} : { previousSessionFile: spec.previousSessionFile }),
		},
	};
}

function setupSeam(currentCwd = STARTUP_CWD) {
	const previousSession = makeFakeSession();
	const current: DurableTuiCurrentSession = {
		locationId: PREVIOUS_ID,
		cwd: currentCwd,
		session: previousSession as unknown as AgentSession,
		close: vi.fn(async () => {}),
		activeEntries: async () => [],
		durableEntryIdFor: () => undefined,
		agentConfig: async () => ({}),
		runState: () => ({ running: false, compacting: false }),
	};
	const seam: Partial<DurableTuiSeam> = {
		session: { addExtensionPaths: () => undefined },
		appliedExtensionPaths: new Set<string>(),
		current,
	};
	(globalThis as { __durableTui?: Partial<DurableTuiSeam> }).__durableTui = seam;
	return { current };
}

describe("durable-tui main runtime factory wiring", () => {
	const baseOptions: SwitchHostBaseOptions = {
		model: { provider: "prov", model: "model-a" },
		extraExtensions: ["/ext/boot"],
	};

	afterEach(() => {
		takePendingSwitch();
		delete (globalThis as { __durableTui?: unknown }).__durableTui;
	});

	test("new session: passes boot base options and a fresh cwd to createDurableTuiSession", async () => {
		const { current } = setupSeam();
		const { facade } = makeFacade(NEXT_ID, STARTUP_CWD);
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => facade);
		const onLocationChange = vi.fn();
		const factory = createMainRuntimeFactory({
			createDurableTuiSession: create,
			baseOptions,
			onLocationChange,
		});

		const result = await factory(emptyManagerOptions({}));

		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options).toEqual({
			...(baseOptions as object),
			cwd: STARTUP_CWD,
			continueSession: false,
		});
		expect("sessionId" in options).toBe(false);
		expect("importPlan" in options).toBe(false);
		expect(result.session).toBe(facade.session);
		expect(onLocationChange).toHaveBeenCalledWith(NEXT_ID);
		const seam = (globalThis as { __durableTui?: Partial<DurableTuiSeam> }).__durableTui;
		expect(seam?.current?.locationId).toBe(NEXT_ID);
		expect(seam?.current?.cwd).toBe(STARTUP_CWD);
		expect(seam?.current?.session).toBe(facade.session);
		await seam?.current?.close();
		expect(facade.close).toHaveBeenCalledTimes(1);
		expect(current.locationId).toBe(PREVIOUS_ID);
	});

	test("carrier switch: resolves the durable id and cwd from the carrier path", async () => {
		setupSeam();
		const { facade } = makeFacade(NEXT_ID, STARTUP_CWD);
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => facade);
		const factory = createMainRuntimeFactory({ createDurableTuiSession: create, baseOptions });
		const carrier = carrierPath(STARTUP_CWD, NEXT_ID);

		const result = await factory(
			emptyManagerOptions({
				reason: "resume",
				sessionFile: carrier,
				previousSessionFile: carrierPath(STARTUP_CWD, PREVIOUS_ID),
			}),
		);

		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options.cwd).toBe(STARTUP_CWD);
		expect(options.sessionId).toBe(NEXT_ID);
		expect(options.continueSession).toBe(false);
		expect("importPlan" in options).toBe(false);
		expect(result.session).toBe(facade.session);
	});

	test("reuse token: opens the already imported session directory without importing", async () => {
		setupSeam();
		const { facade } = makeFacade(REUSED_ID, STARTUP_CWD);
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => facade);
		const factory = createMainRuntimeFactory({ createDurableTuiSession: create, baseOptions });
		const stockPath = "/tmp/pi-durable-tui-main-test/stock.jsonl";
		setPendingSwitch({
			kind: "reuse",
			targetPath: stockPath,
			locationId: REUSED_ID,
			cwd: EFFECTIVE_CWD,
			directory: join(tuiSessionsRoot(EFFECTIVE_CWD), REUSED_ID),
			sourcePath: stockPath,
		});

		await factory(emptyManagerOptions({ reason: "resume", sessionFile: stockPath }));

		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options.sessionId).toBe(REUSED_ID);
		expect(options.cwd).toBe(EFFECTIVE_CWD);
		expect(options.continueSession).toBe(false);
		expect("importPlan" in options).toBe(false);
		expect("sidecar" in options).toBe(false);
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("resume token: imports the stock manager into a new durable session", async () => {
		setupSeam();
		const { facade } = makeFacade(NEXT_ID, STARTUP_CWD);
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => facade);
		const factory = createMainRuntimeFactory({ createDurableTuiSession: create, baseOptions });
		const stockPath = "/tmp/pi-durable-tui-main-test/stock-new.jsonl";
		const plan = planStockImport({
			kind: "manager",
			manager: stockManager({ sessionFile: stockPath }),
		});
		expect(plan.empty).toBe(false);
		setPendingSwitch({ kind: "resume", targetPath: stockPath, sourcePath: stockPath });

		const result = await factory(stockOptions({ sessionFile: stockPath, reason: "resume" }));

		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options.cwd).toBe(STARTUP_CWD);
		expect(options.continueSession).toBe(false);
		expect(options.importPlan?.entries.length).toBe(plan.entries.length);
		expect(options.sidecar?.importedFrom?.contentHash).toBe(plan.contentHash);
		expect(options.sidecar?.importedFrom?.sourceId).toBe("source-1");
		expect(result.session).toBe(facade.session);
		expect(result.diagnostics).toContainEqual({
			type: "info",
			message: `Imported ${plan.entries.length} messages into a durable session`,
		});
	});

	test("import token: imports the /import copy and removes it after the switch", async () => {
		setupSeam();
		const { facade } = makeFacade(NEXT_ID, STARTUP_CWD);
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => facade);
		const factory = createMainRuntimeFactory({ createDurableTuiSession: create, baseOptions });
		const sessionDir = getDefaultSessionDir(STARTUP_CWD);
		const copyPath = join(sessionDir, "imported-copy.jsonl");
		writeStockSession({ dir: sessionDir, name: "imported-copy.jsonl" });
		setPendingSwitch({
			kind: "import",
			targetPath: copyPath,
			resolvedTargetPath: copyPath,
			destinationExistedBefore: false,
		});

		await factory(stockOptions({ cwd: STARTUP_CWD, sessionFile: copyPath, reason: "resume" }));

		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options.importPlan?.empty).toBe(false);
		expect(options.sidecar?.importedFrom?.sourceId).toBe("source-1");
		expect(existsSync(copyPath)).toBe(false);
	});

	test("passes boot plus runtime extension sources without replaying settings packages", async () => {
		setupSeam();
		const nextSession = makeFakeSession();
		const { facade } = makeFacade(NEXT_ID, STARTUP_CWD);
		const facadeWithSession = { ...facade, session: nextSession as unknown as AgentSession };
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => facadeWithSession);
		const seam = (globalThis as { __durableTui?: Partial<DurableTuiSeam> }).__durableTui;
		if (seam === undefined) throw new Error("expected seam");
		seam.appliedExtensionPaths = new Set(["/settings/loaded-by-upstream"]);
		seam.runtimeExtensionSources = ["/ext/boot", "/ext/runtime"];
		const factory = createMainRuntimeFactory({
			createDurableTuiSession: create,
			baseOptions: { extraExtensions: ["/ext/boot"] },
		});

		await factory(emptyManagerOptions({}));

		expect(create).toHaveBeenCalledTimes(1);
		expect(create.mock.calls[0]![0].extraExtensions).toEqual(["/ext/boot", "/ext/runtime"]);
		expect(nextSession.addExtensionPaths).not.toHaveBeenCalled();
	});

	test("fork host tracks onLocationChange and reads the updated live session", async () => {
		setupSeam();
		const { facade } = makeFacade(NEXT_ID, STARTUP_CWD);
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => facade);
		let locationId = PREVIOUS_ID;
		const forkHost = createDurableForkHost(() => locationId);
		const seam = (globalThis as { __durableTui?: Partial<DurableTuiSeam> }).__durableTui;
		if (seam === undefined) throw new Error("expected seam");
		seam.forkHost = forkHost;
		const factory = createMainRuntimeFactory({
			createDurableTuiSession: create,
			baseOptions,
			onLocationChange: (next) => {
				locationId = next;
			},
		});
		expect(forkHost.currentLocationId).toBe(PREVIOUS_ID);

		await factory(emptyManagerOptions({}));

		expect(forkHost.currentLocationId).toBe(NEXT_ID);
		expect(seam.current?.locationId).toBe(NEXT_ID);
		expect(seam.current?.activeEntries).toBeTypeOf("function");
		expect(seam.current?.agentConfig).toBeTypeOf("function");
		await expect(forkHost.planFork("missing", "before")).rejects.toThrow("not in the active view");
	});
});
