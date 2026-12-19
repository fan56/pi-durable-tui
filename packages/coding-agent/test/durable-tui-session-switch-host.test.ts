import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EntryId } from "@earendil-works/pi-durable";
import { describe, expect, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { CreateAgentSessionRuntimeFactory } from "../src/core/agent-session-runtime.ts";
import type { AgentSessionRuntimeDiagnostic } from "../src/core/agent-session-services.ts";
import type { SessionStartEvent } from "../src/core/extensions/types.ts";
import type { SessionManager } from "../src/core/session-manager.ts";
import { matchesPendingSwitch } from "../src/experimental/durable-tui/session-import-seam.ts";
import type {
	DurableTuiCurrentSession,
	DurableTuiSessionFacade,
	DurableTuiSessionFacadeOptions,
	FindImportedByHashFn,
	ForkPlan,
	ImportPlan,
	ImportSource,
	PendingSwitch,
	PlanImportFn,
	SeedAgentConfig,
	SkipReason,
} from "../src/experimental/durable-tui/session-import-types.ts";
import type { TuiSessionSummary } from "../src/experimental/durable-tui/session-meta.ts";
import {
	createRuntimeFactory,
	FATAL_SWITCH_TEARDOWN_ERROR_CODE,
	fatalSwitchTeardownError,
	isFatalSwitchTeardownMessage,
	reportFatalSwitchTeardown,
	type SessionSwitchHostDeps,
	type SwitchHostBaseOptions,
	type SwitchHostSeam,
	setFatalSwitchTeardownHandler,
} from "../src/experimental/durable-tui/session-switch-host.ts";

const TS = "2026-01-01T00:00:00.000Z";
const STARTUP_CWD = "/startup/project";
const EFFECTIVE_CWD = "/effective/project";
const PREVIOUS_CWD = "/previous/project";
const ID_A = "1700000000000-11111111-1111-4111-8111-111111111111";
const ID_B = "1700000000001-22222222-2222-4222-8222-222222222222";
const ID_C = "1700000000002-33333333-3333-4333-8333-333333333333";

type FactoryOptions = Parameters<CreateAgentSessionRuntimeFactory>[0];

function sessionsRoot(cwd: string): string {
	return `/sessions-root${cwd}`;
}

function carrierPath(cwd: string, id: string): string {
	return join(sessionsRoot(cwd), id, "carrier.jsonl");
}

interface FakeSession {
	model?: { provider: string; id: string };
	thinkingLevel: string;
	addExtensionPaths: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
}

function makeSession(overrides: Partial<FakeSession> = {}): FakeSession {
	return {
		thinkingLevel: "off",
		addExtensionPaths: vi.fn(),
		dispose: vi.fn(),
		...overrides,
	};
}

function asSession(session: FakeSession): AgentSession {
	return session as unknown as AgentSession;
}

function makeFacade(options: {
	locationId: string;
	cwd: string;
	session?: FakeSession;
	diagnostics?: AgentSessionRuntimeDiagnostic[];
	durableEntryIdFor?: (sessionEntryId: string) => EntryId | undefined;
}): DurableTuiSessionFacade {
	const session = options.session ?? makeSession();
	return {
		session: asSession(session),
		services: { diagnostics: options.diagnostics ?? [] } as unknown as DurableTuiSessionFacade["services"],
		extensionsResult: {},
		modelFallbackMessage: undefined,
		locationId: options.locationId,
		throwingRuntimeFactory: async () => {
			throw new Error("unused");
		},
		close: vi.fn(async () => {}),
		cwd: options.cwd,
		conversationId: 1,
		activeEntries: async () => [],
		durableEntryIdFor: options.durableEntryIdFor ?? (() => undefined),
		agentConfig: async () => ({}),
		runState: () => ({ running: false, compacting: false }),
	};
}

function makeRuntimeOptions(
	spec: {
		cwd?: string;
		sessionFile?: string;
		reason?: SessionStartEvent["reason"];
		previousSessionFile?: string;
	} = {},
): FactoryOptions {
	const sessionManager = {
		getSessionFile: () => spec.sessionFile,
	} as unknown as SessionManager;
	const reason = spec.reason;
	const sessionStartEvent: SessionStartEvent | undefined =
		reason === undefined
			? undefined
			: {
					type: "session_start",
					reason,
					...(spec.previousSessionFile === undefined ? {} : { previousSessionFile: spec.previousSessionFile }),
				};
	return {
		cwd: spec.cwd ?? STARTUP_CWD,
		agentDir: "/agent",
		sessionManager,
		...(sessionStartEvent === undefined ? {} : { sessionStartEvent }),
	};
}

function makeSeam(initial: { current?: DurableTuiCurrentSession; runtime?: string[] } = {}) {
	let pending: PendingSwitch | undefined;
	let current = initial.current;
	let session: AgentSession | undefined;
	const runtime = [...(initial.runtime ?? [])];
	const seam: SwitchHostSeam = {
		takePendingSwitch: () => {
			const token = pending;
			pending = undefined;
			return token;
		},
		isMatching: (token, reason, sessionFile) => matchesPendingSwitch(token, reason, sessionFile),
		getCurrent: () => current,
		setCurrent: (next) => {
			current = next;
		},
		setSession: (next) => {
			session = next;
		},
		getRuntimeExtensionSources: () => runtime,
	};
	return {
		seam,
		setPending(token: PendingSwitch) {
			pending = token;
		},
		pending: () => pending,
		current: () => current,
		session: () => session,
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

function makePlan(overrides: Partial<ImportPlan> = {}): ImportPlan {
	return {
		contentHash: "hash-1",
		source: { id: "source-1", cwd: "/source/cwd", createdAt: TS },
		entries: [{ kind: "pi.user", model: [{ role: "user", content: "hello", timestamp: 1 }] }],
		keptCount: 1,
		seedAgent: { model: { provider: "prov", modelId: "model-a" }, thinkingLevel: "off" },
		skipped: zeroSkipped(),
		empty: false,
		...overrides,
	};
}

function makeForkPlan(overrides: Partial<ForkPlan> = {}): ForkPlan {
	const base = makePlan(overrides);
	return {
		...base,
		parent: overrides.parent ?? { id: ID_A, entryId: "entry-1", position: "before" },
	};
}

function makeSummary(id: string): TuiSessionSummary {
	return {
		id,
		cwd: EFFECTIVE_CWD,
		createdAt: TS,
		updatedAt: TS,
		directory: join(sessionsRoot(EFFECTIVE_CWD), id),
	};
}

function makePrevious(spec: { locationId?: string; cwd?: string; session?: FakeSession } = {}) {
	const session = spec.session ?? makeSession();
	const previous: DurableTuiCurrentSession = {
		locationId: spec.locationId ?? ID_A,
		cwd: spec.cwd ?? PREVIOUS_CWD,
		session: asSession(session),
		close: vi.fn(async () => {}),
		activeEntries: async () => [],
		durableEntryIdFor: () => undefined,
		agentConfig: async () => ({}),
		runState: () => ({ running: false, compacting: false }),
	};
	return { previous, session };
}

function makeDeps(
	seamInfo: ReturnType<typeof makeSeam>,
	overrides: Partial<SessionSwitchHostDeps> = {},
): SessionSwitchHostDeps {
	const baseOptions: SwitchHostBaseOptions = { extraExtensions: ["/ext/boot"] };
	return {
		createDurableTuiSession: vi.fn(async () => makeFacade({ locationId: ID_B, cwd: STARTUP_CWD })),
		planImport: vi.fn(() => makePlan()),
		findImportedByHash: vi.fn(async () => undefined),
		removeImportCopy: vi.fn(async () => ({ removed: true })),
		sessionsRoot,
		baseOptions,
		seam: seamInfo.seam,
		...overrides,
	};
}

describe("durable-tui session switch host", () => {
	test("resolves a carrier path under the current cwd when it differs from the startup cwd", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: EFFECTIVE_CWD });
		const seamInfo = makeSeam({ current: previous });
		const nextFacade = makeFacade({ locationId: ID_B, cwd: EFFECTIVE_CWD });
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
		const onLocationChange = vi.fn();
		const deps = makeDeps(seamInfo, { createDurableTuiSession: create, onLocationChange });
		const factory = createRuntimeFactory(deps);

		const result = await factory(
			makeRuntimeOptions({
				cwd: STARTUP_CWD,
				sessionFile: carrierPath(EFFECTIVE_CWD, ID_B),
				reason: "resume",
				previousSessionFile: carrierPath(EFFECTIVE_CWD, ID_A),
			}),
		);

		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options.cwd).toBe(EFFECTIVE_CWD);
		expect(options.sessionId).toBe(ID_B);
		expect(options.continueSession).toBe(false);
		expect(result.session).toBe(nextFacade.session);
		expect(seamInfo.current()?.locationId).toBe(ID_B);
		expect(seamInfo.current()?.cwd).toBe(EFFECTIVE_CWD);
		expect(seamInfo.session()).toBe(nextFacade.session);
		expect(onLocationChange).toHaveBeenCalledWith(ID_B);
	});

	test("discards a newly created facade through discardAndClose when a post-create step fails", async () => {
		const seamInfo = makeSeam();
		const discardAndClose = vi.fn(async () => {});
		const nextFacade = { ...makeFacade({ locationId: ID_B, cwd: STARTUP_CWD }), discardAndClose };
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
		const onLocationChange = vi.fn(() => {
			throw new Error("location failed");
		});
		const deps = makeDeps(seamInfo, { createDurableTuiSession: create, onLocationChange });
		const factory = createRuntimeFactory(deps);

		await expect(factory(makeRuntimeOptions({ cwd: STARTUP_CWD }))).rejects.toThrow("location failed");

		expect(discardAndClose).toHaveBeenCalledTimes(1);
		expect(nextFacade.close).not.toHaveBeenCalled();
	});

	test("discards a token whose target path does not match and follows the original branch", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: EFFECTIVE_CWD });
		const seamInfo = makeSeam({ current: previous });
		const nextFacade = makeFacade({ locationId: ID_B, cwd: EFFECTIVE_CWD });
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
		const deps = makeDeps(seamInfo, { createDurableTuiSession: create });
		const factory = createRuntimeFactory(deps);
		seamInfo.setPending({
			kind: "reuse",
			targetPath: "/other/stock.jsonl",
			locationId: ID_C,
			cwd: EFFECTIVE_CWD,
			directory: join(sessionsRoot(EFFECTIVE_CWD), ID_C),
		});

		await factory(
			makeRuntimeOptions({
				cwd: STARTUP_CWD,
				sessionFile: carrierPath(EFFECTIVE_CWD, ID_B),
				reason: "resume",
				previousSessionFile: carrierPath(EFFECTIVE_CWD, ID_A),
			}),
		);

		expect(seamInfo.pending()).toBeUndefined();
		expect(create).toHaveBeenCalledTimes(1);
		expect(create.mock.calls[0]![0].sessionId).toBe(ID_B);
	});

	test("reuses an imported session on a content-hash hit without importing and cleans the copy once", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: EFFECTIVE_CWD });
		const seamInfo = makeSeam({ current: previous });
		const plan = makePlan({ contentHash: "hash-hit" });
		const planImport = vi.fn((_source: ImportSource) => plan);
		const findImportedByHash = vi.fn(async () => makeSummary(ID_C)) as unknown as FindImportedByHashFn;
		const removeImportCopy = vi.fn(async () => ({ removed: true }));
		const nextFacade = makeFacade({ locationId: ID_C, cwd: EFFECTIVE_CWD });
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
		const deps = makeDeps(seamInfo, {
			createDurableTuiSession: create,
			planImport: planImport as unknown as PlanImportFn,
			findImportedByHash,
			removeImportCopy,
		});
		const factory = createRuntimeFactory(deps);
		seamInfo.setPending({
			kind: "import",
			targetPath: "/stable/copy.jsonl",
			resolvedTargetPath: "/stable/resolved-copy.jsonl",
			destinationExistedBefore: false,
		});

		const result = await factory(
			makeRuntimeOptions({
				cwd: EFFECTIVE_CWD,
				sessionFile: "/stable/copy.jsonl",
				reason: "resume",
				previousSessionFile: carrierPath(EFFECTIVE_CWD, ID_A),
			}),
		);

		expect(planImport).toHaveBeenCalledTimes(1);
		expect(planImport.mock.calls[0]![0]).toMatchObject({ kind: "manager" });
		expect(findImportedByHash).toHaveBeenCalledWith(sessionsRoot(EFFECTIVE_CWD), "hash-hit");
		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options.cwd).toBe(EFFECTIVE_CWD);
		expect(options.sessionId).toBe(ID_C);
		expect(options.continueSession).toBe(false);
		expect("importPlan" in options).toBe(false);
		expect("sidecar" in options).toBe(false);
		expect(removeImportCopy).toHaveBeenCalledTimes(1);
		expect(removeImportCopy).toHaveBeenCalledWith("/stable/resolved-copy.jsonl", false, {
			cwd: EFFECTIVE_CWD,
		});
		expect(result.session).toBe(nextFacade.session);
		expect(result.diagnostics.some((diagnostic) => diagnostic.type === "info")).toBe(false);
	});

	test("normalizes a symlinked runtime cwd for the idempotent import lookup", async () => {
		const base = mkdtempSync(join(tmpdir(), "durable-tui-switch-host-"));
		try {
			const project = join(base, "project");
			const symlinkCwd = join(base, "project-link");
			mkdirSync(project);
			symlinkSync(project, symlinkCwd, "dir");
			const realProject = realpathSync(project);
			const { previous } = makePrevious({ locationId: ID_A, cwd: symlinkCwd });
			const seamInfo = makeSeam({ current: previous });
			const plan = makePlan({ contentHash: "hash-symlink" });
			const planImport = vi.fn((_source: ImportSource) => plan);
			const findImportedByHash = vi.fn(async () => makeSummary(ID_C)) as unknown as FindImportedByHashFn;
			const sessionsRootSpy = vi.fn((cwd: string) => `/sessions-root${cwd}`);
			const removeImportCopy = vi.fn(async () => ({ removed: true }));
			const nextFacade = makeFacade({ locationId: ID_C, cwd: realProject });
			const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
			const deps = makeDeps(seamInfo, {
				createDurableTuiSession: create,
				planImport: planImport as unknown as PlanImportFn,
				findImportedByHash,
				removeImportCopy,
				sessionsRoot: sessionsRootSpy,
			});
			const factory = createRuntimeFactory(deps);
			seamInfo.setPending({
				kind: "import",
				targetPath: "/stable/copy.jsonl",
				resolvedTargetPath: "/stable/resolved-copy.jsonl",
				destinationExistedBefore: false,
			});

			await factory(
				makeRuntimeOptions({
					cwd: symlinkCwd,
					sessionFile: "/stable/copy.jsonl",
					reason: "resume",
				}),
			);

			expect(sessionsRootSpy).toHaveBeenCalledWith(realProject);
			expect(findImportedByHash).toHaveBeenCalledWith(`/sessions-root${realProject}`, "hash-symlink");
			const options = create.mock.calls[0]![0];
			expect(options.cwd).toBe(realProject);
			expect(options.sessionId).toBe(ID_C);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("imports into a new directory with sidecar provenance, diagnostics and copy cleanup", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: EFFECTIVE_CWD });
		const seamInfo = makeSeam({ current: previous });
		const plan = makePlan({
			contentHash: "hash-new",
			title: "First prompt",
			name: "Named session",
			skipped: { ...zeroSkipped(), offBranch: 2 },
		});
		const planImport = vi.fn(() => plan);
		const removeImportCopy = vi.fn(async () => ({ removed: true }));
		const nextFacade = makeFacade({ locationId: ID_B, cwd: EFFECTIVE_CWD });
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
		const deps = makeDeps(seamInfo, {
			createDurableTuiSession: create,
			planImport: planImport as unknown as PlanImportFn,
			removeImportCopy,
		});
		const factory = createRuntimeFactory(deps);
		seamInfo.setPending({
			kind: "import",
			targetPath: "/stable/copy.jsonl",
			resolvedTargetPath: "/stable/copy.jsonl",
			destinationExistedBefore: false,
		});
		const previousFile = carrierPath(EFFECTIVE_CWD, ID_A);

		const result = await factory(
			makeRuntimeOptions({
				cwd: EFFECTIVE_CWD,
				sessionFile: "/stable/copy.jsonl",
				reason: "resume",
				previousSessionFile: previousFile,
			}),
		);

		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options.cwd).toBe(EFFECTIVE_CWD);
		expect(options.continueSession).toBe(false);
		expect(options.importPlan).toBe(plan);
		expect(options.seedAgent).toEqual(plan.seedAgent);
		expect(options.sidecar).toEqual({
			importedFrom: {
				sourceId: "source-1",
				sourceCwd: "/source/cwd",
				sourceCreatedAt: TS,
				contentHash: "hash-new",
				skipped: plan.skipped,
			},
			title: "First prompt",
			name: "Named session",
		});
		expect(options.sessionStartEvent).toEqual({
			type: "session_start",
			reason: "resume",
			previousSessionFile: previousFile,
		});
		expect(removeImportCopy).toHaveBeenCalledTimes(1);
		expect(result.diagnostics).toContainEqual({
			type: "info",
			message: "Imported 1 messages into a durable session",
		});
		expect(result.diagnostics).toContainEqual({ type: "warning", message: "Not imported: offBranch 2" });
		expect(seamInfo.current()?.locationId).toBe(ID_B);
	});

	test("keeps an /import copy that already existed before the import", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: EFFECTIVE_CWD });
		const seamInfo = makeSeam({ current: previous });
		const plan = makePlan({ contentHash: "hash-existing" });
		const removeImportCopy = vi.fn(async () => ({ removed: false }));
		const nextFacade = makeFacade({ locationId: ID_B, cwd: EFFECTIVE_CWD });
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
		const deps = makeDeps(seamInfo, {
			createDurableTuiSession: create,
			planImport: vi.fn(() => plan) as unknown as PlanImportFn,
			removeImportCopy,
		});
		const factory = createRuntimeFactory(deps);
		seamInfo.setPending({
			kind: "import",
			targetPath: "/stable/source.jsonl",
			resolvedTargetPath: "/stable/source.jsonl",
			destinationExistedBefore: true,
		});

		await factory(
			makeRuntimeOptions({
				cwd: EFFECTIVE_CWD,
				sessionFile: "/stable/source.jsonl",
				reason: "resume",
				previousSessionFile: carrierPath(EFFECTIVE_CWD, ID_A),
			}),
		);

		expect(create).toHaveBeenCalledTimes(1);
		expect(removeImportCopy).not.toHaveBeenCalled();
	});

	test("rolls back to the previous session with a warning when the factory fails", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: PREVIOUS_CWD });
		const seamInfo = makeSeam({ current: previous });
		const reopened = makeFacade({ locationId: ID_A, cwd: PREVIOUS_CWD });
		const create = vi
			.fn<SessionSwitchHostDeps["createDurableTuiSession"]>()
			.mockRejectedValueOnce(new Error("import write failed"))
			.mockResolvedValueOnce(reopened);
		const closeCurrent = vi.fn(async (_current: DurableTuiCurrentSession) => {});
		const removeImportCopy = vi.fn(async () => ({ removed: true }));
		const onLocationChange = vi.fn();
		const deps = makeDeps(seamInfo, {
			createDurableTuiSession: create,
			closeCurrent,
			removeImportCopy,
			onLocationChange,
		});
		const factory = createRuntimeFactory(deps);
		seamInfo.setPending({
			kind: "import",
			targetPath: "/stable/copy.jsonl",
			resolvedTargetPath: "/stable/copy.jsonl",
			destinationExistedBefore: false,
		});
		const previousFile = carrierPath(PREVIOUS_CWD, ID_A);

		const result = await factory(
			makeRuntimeOptions({
				cwd: EFFECTIVE_CWD,
				sessionFile: "/stable/copy.jsonl",
				reason: "resume",
				previousSessionFile: previousFile,
			}),
		);

		expect(create).toHaveBeenCalledTimes(2);
		const fallbackOptions = create.mock.calls[1]![0];
		expect(fallbackOptions.cwd).toBe(PREVIOUS_CWD);
		expect(fallbackOptions.sessionId).toBe(ID_A);
		expect(fallbackOptions.continueSession).toBe(false);
		expect("importPlan" in fallbackOptions).toBe(false);
		expect(fallbackOptions.sessionStartEvent).toEqual({
			type: "session_start",
			reason: "resume",
			previousSessionFile: previousFile,
		});
		expect(closeCurrent).toHaveBeenCalledWith(previous);
		expect(removeImportCopy).toHaveBeenCalledTimes(1);
		expect(result.session).toBe(reopened.session);
		const warning = result.diagnostics.find((diagnostic) => diagnostic.type === "warning");
		expect(warning?.message).toContain("import write failed");
		expect(warning?.message).toContain("restored the previous session");
		expect(seamInfo.current()?.locationId).toBe(ID_A);
		expect(seamInfo.current()?.cwd).toBe(PREVIOUS_CWD);
		expect(seamInfo.current()?.session).toBe(reopened.session);
		expect(seamInfo.session()).toBe(reopened.session);
		expect(onLocationChange).toHaveBeenLastCalledWith(ID_A);
	});

	test("throws a fatal error carrying the location id when restoring the previous session also fails", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: PREVIOUS_CWD });
		const seamInfo = makeSeam({ current: previous });
		const create = vi
			.fn<SessionSwitchHostDeps["createDurableTuiSession"]>()
			.mockRejectedValueOnce(new Error("import failed"))
			.mockRejectedValueOnce(new Error("reopen failed"));
		const deps = makeDeps(seamInfo, {
			createDurableTuiSession: create,
			planImport: vi.fn(() => makePlan()) as unknown as PlanImportFn,
		});
		const factory = createRuntimeFactory(deps);
		seamInfo.setPending({ kind: "resume", targetPath: "/stock/source.jsonl" });

		let fatal: unknown;
		try {
			await factory(
				makeRuntimeOptions({
					cwd: EFFECTIVE_CWD,
					sessionFile: "/stock/source.jsonl",
					reason: "resume",
					previousSessionFile: carrierPath(PREVIOUS_CWD, ID_A),
				}),
			);
		} catch (error) {
			fatal = error;
		}
		expect(fatal).toBeInstanceOf(Error);
		const error = fatal as Error & { code?: unknown; locationId?: unknown };
		// Distinguishable from an ordinary failure, tied to the disposed session.
		expect(error.code).toBe(FATAL_SWITCH_TEARDOWN_ERROR_CODE);
		expect(error.locationId).toBe(ID_A);
		expect(isFatalSwitchTeardownMessage(error.message)).toBe(true);
		// New-hire-executable guidance: what happened, data intact, how to reopen.
		expect(error.message).toContain("import failed");
		expect(error.message).toContain("reopen failed");
		expect(error.message).toContain("No data was lost");
		expect(error.message).toContain(`--session ${ID_A}`);
		expect(error.message).not.toContain("staying in the current session");
		// The previous session's lock was released by closeCurrent before the
		// reopen attempt; both facade creations ran (switch + fallback).
		expect(previous.close).toHaveBeenCalledTimes(1);
		expect(create).toHaveBeenCalledTimes(2);
		// The seam still holds the disposed previous session (nothing replaced it):
		// exactly the state the fatal finisher ends the process from.
		expect(seamInfo.current()?.locationId).toBe(ID_A);
	});

	test("reports the fatal teardown through the registered finisher and clears afterwards", async () => {
		const handled: string[] = [];
		setFatalSwitchTeardownHandler((message) => {
			handled.push(message);
		});
		try {
			reportFatalSwitchTeardown("durable-tui: fatal guidance");
			// Deferred: nothing before the macrotask queue drains.
			expect(handled).toEqual([]);
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(handled).toEqual(["durable-tui: fatal guidance"]);
		} finally {
			setFatalSwitchTeardownHandler(undefined);
		}
		// Without a finisher (print/RPC/headless callers print the thrown error
		// themselves), the report logs and marks the process failed instead.
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const previousExitCode = process.exitCode;
		try {
			reportFatalSwitchTeardown("durable-tui: fatal guidance 2");
			expect(consoleError).toHaveBeenCalledWith("durable-tui: fatal guidance 2");
			expect(process.exitCode).toBe(1);
		} finally {
			process.exitCode = previousExitCode;
			consoleError.mockRestore();
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});

	test("detects the fatal teardown message from the guidance text alone", () => {
		const error = fatalSwitchTeardownError(
			"fork",
			new Error("boom"),
			{
				locationId: ID_B,
			} as DurableTuiCurrentSession,
			new Error("reopen boom"),
		);
		expect(isFatalSwitchTeardownMessage(error.message)).toBe(true);
		expect(isFatalSwitchTeardownMessage("some unrelated failure")).toBe(false);
		// surviveError keeps working even when the message is wrapped by the
		// caller (handleFatalRuntimeError prefixes "Failed to resume session: ").
		expect(isFatalSwitchTeardownMessage(`Failed to resume session: ${error.message}`)).toBe(true);
	});

	test("fork token creates a new directory with the plan, parent sidecar and parent model", async () => {
		const parentSession = makeSession({
			model: { provider: "prov", id: "model-z" },
			thinkingLevel: "high",
		});
		const { previous } = makePrevious({
			locationId: ID_A,
			cwd: PREVIOUS_CWD,
			session: parentSession,
		});
		const seamInfo = makeSeam({ current: previous });
		const forkPlan = makeForkPlan({ title: "Parent title" });
		const nextFacade = makeFacade({ locationId: ID_B, cwd: PREVIOUS_CWD });
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
		const removeImportCopy = vi.fn(async () => ({ removed: true }));
		const deps = makeDeps(seamInfo, { createDurableTuiSession: create, removeImportCopy });
		const factory = createRuntimeFactory(deps);
		seamInfo.setPending({ kind: "fork", plan: forkPlan });

		const result = await factory(
			makeRuntimeOptions({
				cwd: PREVIOUS_CWD,
				reason: "fork",
				previousSessionFile: carrierPath(PREVIOUS_CWD, ID_A),
			}),
		);

		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options.cwd).toBe(PREVIOUS_CWD);
		expect(options.continueSession).toBe(false);
		expect(options.importPlan).toBe(forkPlan);
		expect(options.seedAgent).toEqual<SeedAgentConfig>({
			model: { provider: "prov", modelId: "model-z" },
			thinkingLevel: "high",
		});
		expect(options.sidecar).toEqual({ parent: forkPlan.parent, title: "Parent title" });
		expect(options.sessionStartEvent?.reason).toBe("fork");
		expect(removeImportCopy).not.toHaveBeenCalled();
		expect(result.session).toBe(nextFacade.session);
		expect(seamInfo.current()?.locationId).toBe(ID_B);
	});

	test("fork token seedAgent takes precedence over the previous session model", async () => {
		const parentSession = makeSession({
			model: { provider: "prov", id: "model-z" },
			thinkingLevel: "high",
		});
		const { previous } = makePrevious({ locationId: ID_A, cwd: PREVIOUS_CWD, session: parentSession });
		const seamInfo = makeSeam({ current: previous });
		const forkPlan = makeForkPlan();
		const nextFacade = makeFacade({ locationId: ID_B, cwd: PREVIOUS_CWD });
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
		const deps = makeDeps(seamInfo, { createDurableTuiSession: create });
		const factory = createRuntimeFactory(deps);
		seamInfo.setPending({
			kind: "fork",
			plan: forkPlan,
			seedAgent: { model: { provider: "other", modelId: "model-x" }, thinkingLevel: "low" },
		});

		await factory(makeRuntimeOptions({ cwd: PREVIOUS_CWD, reason: "fork" }));

		expect(create).toHaveBeenCalledTimes(1);
		expect(create.mock.calls[0]![0].seedAgent).toEqual({
			model: { provider: "other", modelId: "model-x" },
			thinkingLevel: "low",
		});
	});

	test("fork factory failure rolls back to the previous session and restores the location id", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: PREVIOUS_CWD });
		const seamInfo = makeSeam({ current: previous });
		const forkPlan = makeForkPlan();
		const reopened = makeFacade({ locationId: ID_A, cwd: PREVIOUS_CWD });
		const create = vi
			.fn<SessionSwitchHostDeps["createDurableTuiSession"]>()
			.mockRejectedValueOnce(new Error("fork write failed"))
			.mockResolvedValueOnce(reopened);
		const closeCurrent = vi.fn(async (_current: DurableTuiCurrentSession) => {});
		const onLocationChange = vi.fn();
		const deps = makeDeps(seamInfo, { createDurableTuiSession: create, closeCurrent, onLocationChange });
		const factory = createRuntimeFactory(deps);
		seamInfo.setPending({ kind: "fork", plan: forkPlan });
		const previousFile = carrierPath(PREVIOUS_CWD, ID_A);

		const result = await factory(
			makeRuntimeOptions({ cwd: PREVIOUS_CWD, reason: "fork", previousSessionFile: previousFile }),
		);

		expect(create).toHaveBeenCalledTimes(2);
		expect(create.mock.calls[0]![0].importPlan).toBe(forkPlan);
		expect(create.mock.calls[0]![0].sidecar).toMatchObject({ parent: forkPlan.parent });
		const fallbackOptions = create.mock.calls[1]![0];
		expect(fallbackOptions.cwd).toBe(PREVIOUS_CWD);
		expect(fallbackOptions.sessionId).toBe(ID_A);
		expect("importPlan" in fallbackOptions).toBe(false);
		expect(fallbackOptions.sessionStartEvent).toEqual({
			type: "session_start",
			reason: "resume",
			previousSessionFile: previousFile,
		});
		expect(closeCurrent).toHaveBeenCalledWith(previous);
		expect(result.session).toBe(reopened.session);
		const warning = result.diagnostics.find((diagnostic) => diagnostic.type === "warning");
		expect(warning?.message).toContain("fork failed");
		expect(warning?.message).toContain("fork write failed");
		expect(seamInfo.current()?.locationId).toBe(ID_A);
		expect(seamInfo.current()?.cwd).toBe(PREVIOUS_CWD);
		expect(onLocationChange).toHaveBeenLastCalledWith(ID_A);
	});

	test("reuses a registered directory from a reuse token without planning an import", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: EFFECTIVE_CWD });
		const seamInfo = makeSeam({ current: previous });
		const planImport = vi.fn(() => makePlan());
		const nextFacade = makeFacade({ locationId: ID_C, cwd: EFFECTIVE_CWD });
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
		const deps = makeDeps(seamInfo, {
			createDurableTuiSession: create,
			planImport: planImport as unknown as PlanImportFn,
		});
		const factory = createRuntimeFactory(deps);
		seamInfo.setPending({
			kind: "reuse",
			targetPath: "/stock/source.jsonl",
			locationId: ID_C,
			cwd: EFFECTIVE_CWD,
			directory: join(sessionsRoot(EFFECTIVE_CWD), ID_C),
		});

		const result = await factory(
			makeRuntimeOptions({
				cwd: EFFECTIVE_CWD,
				sessionFile: "/stock/source.jsonl",
				reason: "resume",
				previousSessionFile: carrierPath(EFFECTIVE_CWD, ID_A),
			}),
		);

		expect(planImport).not.toHaveBeenCalled();
		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options.cwd).toBe(EFFECTIVE_CWD);
		expect(options.sessionId).toBe(ID_C);
		expect(options.continueSession).toBe(false);
		expect(result.session).toBe(nextFacade.session);
	});

	test("reuse token opens the frozen cwd and directory basename instead of the runtime cwd", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: PREVIOUS_CWD });
		const seamInfo = makeSeam({ current: previous });
		const nextFacade = makeFacade({ locationId: ID_C, cwd: EFFECTIVE_CWD });
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
		const deps = makeDeps(seamInfo, { createDurableTuiSession: create });
		const factory = createRuntimeFactory(deps);
		seamInfo.setPending({
			kind: "reuse",
			targetPath: "/stock/source.jsonl",
			locationId: "stale-sidecar-id",
			cwd: EFFECTIVE_CWD,
			directory: join(sessionsRoot(EFFECTIVE_CWD), ID_C),
		});

		await factory(
			makeRuntimeOptions({
				cwd: STARTUP_CWD,
				sessionFile: "/stock/source.jsonl",
				reason: "resume",
				previousSessionFile: carrierPath(PREVIOUS_CWD, ID_A),
			}),
		);

		expect(create).toHaveBeenCalledTimes(1);
		const options = create.mock.calls[0]![0];
		expect(options.cwd).toBe(EFFECTIVE_CWD);
		expect(options.sessionId).toBe(ID_C);
		expect(options.continueSession).toBe(false);
	});

	test("updates the seam session and current after a switch and carries runtime extension sources", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: STARTUP_CWD });
		const seamInfo = makeSeam({ current: previous, runtime: ["/ext/boot", "/ext/runtime", "/ext/runtime"] });
		const nextSession = makeSession();
		const nextFacade = makeFacade({ locationId: ID_B, cwd: STARTUP_CWD, session: nextSession });
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
		const onLocationChange = vi.fn();
		const deps = makeDeps(seamInfo, { createDurableTuiSession: create, onLocationChange });
		const factory = createRuntimeFactory(deps);

		const result = await factory(makeRuntimeOptions({ cwd: STARTUP_CWD, reason: "new" }));

		expect(result.session).toBe(nextFacade.session);
		expect(seamInfo.session()).toBe(nextFacade.session);
		const current = seamInfo.current();
		expect(current?.locationId).toBe(ID_B);
		expect(current?.cwd).toBe(STARTUP_CWD);
		expect(current?.session).toBe(nextFacade.session);
		expect(current?.session).toBe(nextFacade.session);
		expect(await current?.activeEntries()).toEqual([]);
		expect(await current?.agentConfig()).toEqual({});
		await current?.close();
		expect(nextFacade.close).toHaveBeenCalledTimes(1);
		expect(onLocationChange).toHaveBeenCalledWith(ID_B);
		expect(create).toHaveBeenCalledTimes(1);
		expect(create.mock.calls[0]![0].extraExtensions).toEqual(["/ext/boot", "/ext/runtime"]);
		expect(nextSession.addExtensionPaths).not.toHaveBeenCalled();
	});

	test("carries runtime extension sources when reopening the previous session after a failure", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: PREVIOUS_CWD });
		const seamInfo = makeSeam({ current: previous, runtime: ["/ext/runtime"] });
		const reopened = makeFacade({ locationId: ID_A, cwd: PREVIOUS_CWD });
		const create = vi
			.fn<SessionSwitchHostDeps["createDurableTuiSession"]>()
			.mockRejectedValueOnce(new Error("switch failed"))
			.mockResolvedValueOnce(reopened);
		const deps = makeDeps(seamInfo, { createDurableTuiSession: create });
		const factory = createRuntimeFactory(deps);

		await factory(makeRuntimeOptions({ cwd: PREVIOUS_CWD, reason: "new" }));

		expect(create).toHaveBeenCalledTimes(2);
		expect(create.mock.calls[1]![0].extraExtensions).toEqual(["/ext/boot", "/ext/runtime"]);
	});

	test("keeps boot extraExtensions untouched when no runtime extension source exists", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: STARTUP_CWD });
		const seamInfo = makeSeam({ current: previous });
		const nextFacade = makeFacade({ locationId: ID_B, cwd: STARTUP_CWD });
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
		const deps = makeDeps(seamInfo, { createDurableTuiSession: create });
		const factory = createRuntimeFactory(deps);

		await factory(makeRuntimeOptions({ cwd: STARTUP_CWD, reason: "new" }));

		expect(create.mock.calls[0]![0].extraExtensions).toEqual(["/ext/boot"]);
	});

	test("forwards the entry id lookup to the new facade after a switch", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: STARTUP_CWD });
		const seamInfo = makeSeam({ current: previous });
		const durableEntryIdFor = vi.fn((sessionEntryId: string) =>
			sessionEntryId === "session-1" ? (1 as EntryId) : undefined,
		);
		const nextFacade = makeFacade({ locationId: ID_B, cwd: STARTUP_CWD, durableEntryIdFor });
		const create = vi.fn(async (_options: DurableTuiSessionFacadeOptions) => nextFacade);
		const deps = makeDeps(seamInfo, { createDurableTuiSession: create });
		const factory = createRuntimeFactory(deps);

		await factory(makeRuntimeOptions({ cwd: STARTUP_CWD, reason: "new" }));

		expect(seamInfo.current()?.durableEntryIdFor("session-1")).toBe(1);
		expect(seamInfo.current()?.durableEntryIdFor("missing")).toBeUndefined();
		expect(durableEntryIdFor.mock.calls).toEqual([["session-1"], ["missing"]]);
	});

	test("forwards the entry id lookup to the restored facade after a rollback", async () => {
		const { previous } = makePrevious({ locationId: ID_A, cwd: PREVIOUS_CWD });
		const seamInfo = makeSeam({ current: previous });
		const durableEntryIdFor = vi.fn((sessionEntryId: string) =>
			sessionEntryId === "session-2" ? (2 as EntryId) : undefined,
		);
		const reopened = makeFacade({ locationId: ID_A, cwd: PREVIOUS_CWD, durableEntryIdFor });
		const create = vi
			.fn<SessionSwitchHostDeps["createDurableTuiSession"]>()
			.mockRejectedValueOnce(new Error("switch failed"))
			.mockResolvedValueOnce(reopened);
		const deps = makeDeps(seamInfo, { createDurableTuiSession: create });
		const factory = createRuntimeFactory(deps);

		const result = await factory(makeRuntimeOptions({ cwd: PREVIOUS_CWD, reason: "new" }));

		expect(result.session).toBe(reopened.session);
		expect(seamInfo.current()?.durableEntryIdFor("session-2")).toBe(2);
		expect(seamInfo.current()?.durableEntryIdFor("missing")).toBeUndefined();
		expect(durableEntryIdFor.mock.calls).toEqual([["session-2"], ["missing"]]);
	});
});
