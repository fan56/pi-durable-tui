import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import type { SessionManager } from "../src/core/session-manager.ts";
import { createMainRuntimeFactory } from "../src/experimental/durable-tui/main.ts";
import sessionGuardExtension, {
	FORK_UNSUPPORTED_NOTICE,
	RESUME_IMPORT_CANCELLED_NOTICE,
	RESUME_IMPORT_CONFIRM_MESSAGE,
	RESUME_IMPORT_CONFIRM_TITLE,
	TREE_UNSUPPORTED_NOTICE,
} from "../src/experimental/durable-tui/session-guard.ts";
import { setPendingSwitch, takePendingSwitch } from "../src/experimental/durable-tui/session-import-seam.ts";
import type {
	DurableTuiCurrentSession,
	DurableTuiSeam,
	DurableTuiSessionFacade,
	DurableTuiSessionFacadeOptions,
} from "../src/experimental/durable-tui/session-import-types.ts";
import { planStockImport } from "../src/experimental/durable-tui/session-import-wiring.ts";
import { tuiSessionsRoot } from "../src/experimental/durable-tui/session-location.ts";
import type { SwitchHostBaseOptions } from "../src/experimental/durable-tui/session-switch-host.ts";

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

function writeImportedSession(dir: string, hash: string, id: string): void {
	const sessionDir = join(tuiSessionsRoot(dir), id);
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(
		join(sessionDir, "session.json"),
		JSON.stringify({
			id,
			cwd: dir,
			createdAt: TS,
			updatedAt: TS,
			importedFrom: { sourceId: "source-1", sourceCwd: dir, sourceCreatedAt: TS, contentHash: hash, skipped: {} },
		}),
		"utf8",
	);
	writeFileSync(join(sessionDir, "session.sqlite"), "", "utf8");
}

beforeEach(() => {
	agentDir = tempDir("durable-tui-guard-agent-");
	process.env.PI_CODING_AGENT_DIR = agentDir;
});

afterEach(() => {
	takePendingSwitch();
	vi.restoreAllMocks();
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("durable-tui session guard", () => {
	test("refuses a fork before the runtime tears the live session down", () => {
		const handlers = register();
		const { ctx, notify } = context(CWD);
		const handler = handlers.get("session_before_fork") as Handler<SessionBeforeForkEvent>;

		expect(handler({ type: "session_before_fork", entryId: "e1", position: "before" }, ctx)).toEqual({
			cancel: true,
		});
		expect(notify).toHaveBeenCalledWith(FORK_UNSUPPORTED_NOTICE, "warning");
	});

	test("refuses tree navigation and stays in the current session", () => {
		const handlers = register();
		const { ctx, notify } = context(CWD);
		const handler = handlers.get("session_before_tree") as Handler<SessionBeforeTreeEvent>;

		expect(
			handler(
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
			),
		).toEqual({ cancel: true });
		expect(notify).toHaveBeenCalledWith(TREE_UNSUPPORTED_NOTICE, "warning");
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
		const stockPath = writeStockSession();
		const plan = planStockImport({ kind: "file", path: stockPath });
		const importedId = "1794385047180-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
		writeImportedSession(CWD, plan.contentHash, importedId);

		expect(
			await handler({ type: "session_before_switch", reason: "resume", targetSessionFile: stockPath }, ctx),
		).toBeUndefined();
		expect(confirm).not.toHaveBeenCalled();
		expect(notify).not.toHaveBeenCalled();
		expect(takePendingSwitch()).toEqual({
			kind: "reuse",
			targetPath: stockPath,
			locationId: importedId,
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
			destinationExistedBefore: false,
		});
	});
});

// --- main.ts runtime factory wiring -----------------------------------------

type FactoryOptions = Parameters<CreateAgentSessionRuntimeFactory>[0];
const STARTUP_CWD = "/tmp/pi-durable-tui-main-test/startup";
const PREVIOUS_ID = "1700000000000-11111111-1111-4111-8111-111111111111";
const NEXT_ID = "1700000000001-22222222-2222-4222-8222-222222222222";
const REUSED_ID = "1700000000002-33333333-3333-4333-8333-333333333333";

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
		agentConfig: async () => ({}),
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
		setPendingSwitch({ kind: "reuse", targetPath: stockPath, locationId: REUSED_ID, sourcePath: stockPath });

		await factory(emptyManagerOptions({ reason: "resume", sessionFile: stockPath }));

		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options.sessionId).toBe(REUSED_ID);
		expect(options.cwd).toBe(STARTUP_CWD);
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
		const dir = tempDir();
		const copyPath = join(dir, "imported-copy.jsonl");
		writeStockSession({ dir, name: "imported-copy.jsonl" });
		setPendingSwitch({ kind: "import", targetPath: copyPath, destinationExistedBefore: false });

		await factory(stockOptions({ cwd: STARTUP_CWD, sessionFile: copyPath, reason: "resume" }));

		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options.importPlan?.empty).toBe(false);
		expect(options.sidecar?.importedFrom?.sourceId).toBe("source-1");
		expect(existsSync(copyPath)).toBe(false);
	});
});
