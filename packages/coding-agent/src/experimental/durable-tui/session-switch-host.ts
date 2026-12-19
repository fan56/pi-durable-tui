// durable-tui: the runtime factory behind /sessions, /resume, /import and
// /fork (ticket 016 §4.0, §4.1.6/4.1.7, §4.2.4; WP6b).
//
// Every switch resolves one branch from the one-shot seam token, the session
// start event reason and the current facade metadata, then creates the next
// facade. Any failure after teardown rolls back to the previous session with a
// warning diagnostic; refusals of unsupported targets throw as before.

import { basename } from "node:path";
import type { AgentSession } from "../../core/agent-session.ts";
import type {
	CreateAgentSessionRuntimeFactory,
	CreateAgentSessionRuntimeResult,
} from "../../core/agent-session-runtime.ts";
import type { AgentSessionRuntimeDiagnostic } from "../../core/agent-session-services.ts";
import type { SessionStartEvent } from "../../core/extensions/types.ts";
import { matchesPendingSwitch, takePendingSwitch } from "./session-import-seam.ts";
import type {
	CreateRuntimeFactoryDeps,
	DurableTuiCurrentSession,
	DurableTuiSeam,
	DurableTuiSessionFacade,
	DurableTuiSessionFacadeOptions,
	DurableTuiSessionSidecarSeed,
	FindImportedByHashFn,
	ForkPlan,
	ImportedFromRecord,
	ImportPlan,
	PendingSwitch,
	PlanImportFn,
	RemoveImportCopyOptions,
	SeedAgentConfig,
} from "./session-import-types.ts";
import { normalizeSessionCwd } from "./session-location.ts";

const CARRIER_SUFFIX = "/carrier.jsonl";
const SESSION_ID_PATTERN = /^\d{13}-[0-9a-f-]{36}$/u;

export const NON_DURABLE_SWITCH_ERROR =
	"durable-tui: switching to non-durable sessions is not supported here — use /sessions to pick a durable session";
export const CROSS_STORE_FORK_ERROR = "durable-tui: cross-store fork is not supported yet (planned)";
export const EMPTY_IMPORT_ERROR = "durable-tui: the selected session has no importable content";

/** Needle the fork layer entry uses to recognize the fatal teardown message. */
export const FATAL_SWITCH_TEARDOWN_MARKER = "the previous session could not be restored after a failed switch";
/** `error.code` of the fatal error thrown when even the fallback restore fails. */
export const FATAL_SWITCH_TEARDOWN_ERROR_CODE = "fatalSwitchTeardown";

/**
 * Fatal switch failure: the switch threw after teardown AND reopening the
 * previous session failed too. The runtime still points at the disposed
 * previous session and the seam at its closed facade, so the process cannot
 * continue. Carries the previous session's location id for the recovery hint.
 */
export function fatalSwitchTeardownError(
	label: string,
	switchError: unknown,
	previous: DurableTuiCurrentSession,
	fallbackError: unknown,
): Error {
	const switchReason = switchError instanceof Error ? switchError.message : String(switchError);
	const fallbackReason = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
	const locationId = previous.locationId;
	const message = [
		`durable-tui: ${FATAL_SWITCH_TEARDOWN_MARKER} — exiting.`,
		`What happened: the ${label} switch failed (${switchReason}), and reopening the previous session ${locationId} failed too (${fallbackReason}).`,
		"No data was lost: the previous session is closed but intact on disk.",
		`To recover: run this command again with --session ${locationId} from this directory.`,
	].join("\n");
	return Object.assign(new Error(message), { code: FATAL_SWITCH_TEARDOWN_ERROR_CODE, locationId });
}

/** Finisher the fork layer entry installs to end the process on a fatal teardown. */
export type FatalSwitchTeardownHandler = (message: string) => void;

let fatalSwitchTeardownHandler: FatalSwitchTeardownHandler | undefined;

/** Register (or clear) the entry's fatal-teardown finisher. Main wires the TUI stop path. */
export function setFatalSwitchTeardownHandler(handler: FatalSwitchTeardownHandler | undefined): void {
	fatalSwitchTeardownHandler = handler;
}

/**
 * Report a fatal switch teardown to the entry's finisher. Deferred to the next
 * macrotask so the switch caller (navigateTree, runtime.fork) unwinds first.
 * Without a finisher (print/RPC/headless paths catch the thrown error
 * themselves), log it and mark the exit code so the process still fails.
 */
export function reportFatalSwitchTeardown(message: string): void {
	const handler = fatalSwitchTeardownHandler;
	if (handler === undefined) {
		console.error(message);
		process.exitCode = 1;
		return;
	}
	setTimeout(() => {
		try {
			handler(message);
		} catch (error) {
			console.error("[durable-tui] fatal teardown handler failed:", error);
			process.exit(1);
		}
	}, 0);
}

/** True when an error message is the fatal switch-teardown guidance. */
export function isFatalSwitchTeardownMessage(message: string): boolean {
	return message.includes(FATAL_SWITCH_TEARDOWN_MARKER);
}

/** Seam access the switch host needs; production binds globalThis.__durableTui. */
export interface SwitchHostSeam {
	takePendingSwitch(): PendingSwitch | undefined;
	isMatching(
		token: PendingSwitch | undefined,
		reason: SessionStartEvent["reason"],
		sessionFile: string | undefined,
	): token is PendingSwitch;
	getCurrent(): DurableTuiCurrentSession | undefined;
	setCurrent(current: DurableTuiCurrentSession): void;
	setSession(session: AgentSession): void;
	getRuntimeExtensionSources(): readonly string[];
}

/** Boot-time facade options reused on every switch (no per-switch fields). */
export type SwitchHostBaseOptions = Omit<
	DurableTuiSessionFacadeOptions,
	"cwd" | "continueSession" | "sessionId" | "importPlan" | "seedAgent" | "sessionStartEvent" | "sidecar"
>;

/** Everything the runtime factory depends on, injected for tests. */
export interface SessionSwitchHostDeps extends CreateRuntimeFactoryDeps {
	planImport: PlanImportFn;
	findImportedByHash: FindImportedByHashFn;
	sessionsRoot: (cwd: string) => string;
	baseOptions: SwitchHostBaseOptions;
	seam: SwitchHostSeam;
	/** Keep main.ts' exit-hint location id in sync after each switch or rollback. */
	onLocationChange?: (locationId: string) => void;
	/** WP4b hook: await the previous facade's close before reopening its directory. */
	closeCurrent?: (current: DurableTuiCurrentSession) => Promise<void>;
	/** WP4b hook: discard a newly created session after a post-create failure. */
	discardCreated?: (facade: DurableTuiSessionFacade, cwd: string) => Promise<void>;
}

type RuntimeFactoryOptions = Parameters<CreateAgentSessionRuntimeFactory>[0];
type ImportToken = Extract<PendingSwitch, { kind: "import" }>;

type SwitchBranch =
	| { kind: "reuse"; locationId: string; cwd: string; directory: string }
	| { kind: "resume-import"; token: Extract<PendingSwitch, { kind: "resume" | "import" }> }
	| { kind: "fork"; plan: ForkPlan }
	| { kind: "carrier"; locationId: string; cwd: string }
	| { kind: "new" };

interface CreateFacadeSpec {
	cwd: string;
	continueSession: boolean;
	sessionId?: string;
	importPlan?: ImportPlan;
	seedAgent?: SeedAgentConfig;
	sidecar?: DurableTuiSessionSidecarSeed;
	sessionStartEvent?: SessionStartEvent;
}

interface SeamHost {
	__durableTui?: Partial<DurableTuiSeam>;
}

function ensureGlobalSeam(): Partial<DurableTuiSeam> {
	const host = globalThis as SeamHost;
	let seam = host.__durableTui;
	if (seam === undefined) {
		seam = {};
		host.__durableTui = seam;
	}
	return seam;
}

/** Production seam adapter backed by globalThis.__durableTui and WP6a helpers. */
export function createGlobalSwitchHostSeam(): SwitchHostSeam {
	return {
		takePendingSwitch: () => takePendingSwitch(),
		isMatching: (token, reason, sessionFile) => matchesPendingSwitch(token, reason, sessionFile),
		getCurrent: () => ensureGlobalSeam().current,
		setCurrent: (current) => {
			ensureGlobalSeam().current = current;
		},
		setSession: (session) => {
			ensureGlobalSeam().session = session as unknown as DurableTuiSeam["session"];
		},
		getRuntimeExtensionSources: () => ensureGlobalSeam().runtimeExtensionSources ?? [],
	};
}

/** Create the upstream AgentSessionRuntime factory bound to the given deps. */
export function createRuntimeFactory(deps: SessionSwitchHostDeps): CreateAgentSessionRuntimeFactory {
	const seam = deps.seam;
	const closeCurrent =
		deps.closeCurrent ??
		(async (current: DurableTuiCurrentSession): Promise<void> => {
			await current.close();
		});
	const baseOptions = (): SwitchHostBaseOptions =>
		mergeRuntimeExtensions(deps.baseOptions, seam.getRuntimeExtensionSources());

	const createFacade = (spec: CreateFacadeSpec, baseEvent: SessionStartEvent | undefined) => {
		const startEvent = spec.sessionStartEvent ?? baseEvent;
		const facadeOptions: DurableTuiSessionFacadeOptions = {
			...baseOptions(),
			cwd: spec.cwd,
			continueSession: spec.continueSession,
			...(spec.sessionId === undefined ? {} : { sessionId: spec.sessionId }),
			...(spec.importPlan === undefined ? {} : { importPlan: spec.importPlan }),
			...(spec.seedAgent === undefined ? {} : { seedAgent: spec.seedAgent }),
			...(spec.sidecar === undefined ? {} : { sidecar: spec.sidecar }),
			...(startEvent === undefined ? {} : { sessionStartEvent: startEvent }),
		};
		return deps.createDurableTuiSession(facadeOptions);
	};

	const activate = (facade: DurableTuiSessionFacade): void => {
		seam.setCurrent({
			locationId: facade.locationId,
			cwd: facade.cwd,
			session: facade.session,
			close: () => facade.close(),
			activeEntries: () => facade.activeEntries(),
			durableEntryIdFor: (sessionEntryId) => facade.durableEntryIdFor(sessionEntryId),
			agentConfig: () => facade.agentConfig(),
			runState: () => facade.runState(),
		});
		seam.setSession(facade.session);
		deps.onLocationChange?.(facade.locationId);
	};

	const cleanupImportCopy = async (token: ImportToken, cwd: string): Promise<void> => {
		if (token.destinationExistedBefore !== false) return;
		const cleanupOptions: RemoveImportCopyOptions = { cwd };
		try {
			const result = await deps.removeImportCopy(
				token.resolvedTargetPath,
				token.destinationExistedBefore,
				cleanupOptions,
			);
			if (
				result.removed === false &&
				result.reason !== "destination-existed" &&
				result.reason !== "empty-path" &&
				result.reason !== "source-file"
			) {
				const detail = result.error === undefined ? "" : ` — ${result.error}`;
				console.error(
					`[durable-tui] import copy cleanup skipped (${result.reason ?? "unknown"}): ${result.path ?? token.resolvedTargetPath}${detail}`,
				);
			}
		} catch (error) {
			console.error("[durable-tui] import copy cleanup failed:", error);
		}
	};

	return async (options: RuntimeFactoryOptions): Promise<CreateAgentSessionRuntimeResult> => {
		const reason = options.sessionStartEvent?.reason ?? "new";
		const sessionFile = options.sessionManager.getSessionFile();
		const rawToken = seam.takePendingSwitch();
		const token = seam.isMatching(rawToken, reason, sessionFile) ? rawToken : undefined;
		const previous = seam.getCurrent();
		// Target refusals stay outside the fail-soft wrapper, mirroring the old factory.
		const branch = resolveBranch(deps, options, token, previous);
		const cleanupToken = token?.kind === "import" ? token : undefined;
		const label = branchLabel(token, branch);

		let created: DurableTuiSessionFacade | undefined;
		let createdCwd: string | undefined;
		let createdNewDirectory = false;
		let copyCleaned = false;

		try {
			let facade: DurableTuiSessionFacade;
			let diagnostics: AgentSessionRuntimeDiagnostic[] = [];

			switch (branch.kind) {
				case "reuse": {
					const cwd = normalizeSessionCwd(branch.cwd);
					createdCwd = cwd;
					createdNewDirectory = false;
					facade = await createFacade(
						{ cwd, continueSession: false, sessionId: basename(branch.directory) },
						options.sessionStartEvent,
					);
					break;
				}
				case "resume-import": {
					const plan = deps.planImport({ kind: "manager", manager: options.sessionManager });
					if (plan.empty) throw new Error(EMPTY_IMPORT_ERROR);
					const cwd = normalizeSessionCwd(options.cwd);
					const root = deps.sessionsRoot(cwd);
					const existing = await deps.findImportedByHash(root, plan.contentHash);
					if (existing !== undefined) {
						createdCwd = cwd;
						createdNewDirectory = false;
						facade = await createFacade(
							{ cwd, continueSession: false, sessionId: basename(existing.directory) },
							options.sessionStartEvent,
						);
					} else {
						createdCwd = cwd;
						createdNewDirectory = true;
						facade = await createFacade(
							{
								cwd,
								continueSession: false,
								importPlan: plan,
								...(plan.seedAgent === undefined ? {} : { seedAgent: plan.seedAgent }),
								sidecar: importSidecar(plan),
							},
							options.sessionStartEvent,
						);
						diagnostics = importDiagnostics(plan);
					}
					break;
				}
				case "fork": {
					const plan = branch.plan;
					const cwd = normalizeSessionCwd(previous?.cwd ?? options.cwd);
					const seedAgent = forkSeedAgent(token, previous);
					const sidecar: DurableTuiSessionSidecarSeed = {
						parent: plan.parent,
						...(plan.title === undefined ? {} : { title: plan.title }),
					};
					createdCwd = cwd;
					createdNewDirectory = true;
					facade = await createFacade(
						{
							cwd,
							continueSession: false,
							importPlan: plan,
							...(seedAgent === undefined ? {} : { seedAgent }),
							sidecar,
						},
						options.sessionStartEvent,
					);
					break;
				}
				case "carrier": {
					const cwd = normalizeSessionCwd(branch.cwd);
					createdCwd = cwd;
					createdNewDirectory = false;
					facade = await createFacade(
						{ cwd, continueSession: false, sessionId: branch.locationId },
						options.sessionStartEvent,
					);
					break;
				}
				case "new": {
					const cwd = normalizeSessionCwd(options.cwd);
					createdCwd = cwd;
					createdNewDirectory = true;
					facade = await createFacade({ cwd, continueSession: false }, options.sessionStartEvent);
					break;
				}
			}

			created = facade;
			activate(facade);
			if (cleanupToken !== undefined) {
				copyCleaned = true;
				await cleanupImportCopy(cleanupToken, normalizeSessionCwd(previous?.cwd ?? options.cwd));
			}
			return toRuntimeResult(facade, diagnostics);
		} catch (error) {
			if (created !== undefined) {
				if (createdNewDirectory) {
					try {
						const cwd = createdCwd ?? normalizeSessionCwd(options.cwd);
						if (deps.discardCreated !== undefined) {
							await deps.discardCreated(created, cwd);
						} else if (created.discardAndClose !== undefined) {
							await created.discardAndClose();
						} else {
							await created.close();
							await created.discardCreated?.();
						}
					} catch (discardError) {
						console.error("[durable-tui] discarding created session failed:", discardError);
					}
				} else {
					try {
						await created.close();
					} catch (closeError) {
						console.error("[durable-tui] closing failed switch facade failed:", closeError);
					}
				}
				created = undefined;
			}
			if (cleanupToken !== undefined && !copyCleaned) {
				copyCleaned = true;
				await cleanupImportCopy(cleanupToken, normalizeSessionCwd(previous?.cwd ?? options.cwd));
			}
			if (previous === undefined) throw error;
			try {
				await closeCurrent(previous);
				const fallback = await reopenPrevious(deps, options, previous);
				activate(fallback);
				const warning: AgentSessionRuntimeDiagnostic = {
					type: "warning",
					message: fallbackWarning(label, error, previous.locationId),
				};
				return toRuntimeResult(fallback, [warning]);
			} catch (fallbackError) {
				// Both the switch and the fallback restore failed: the runtime still
				// points at the disposed previous session and the seam at its closed
				// facade, so staying is not an option. Raise a fatal, self-describing
				// error (the switch-host message text already carries the recovery
				// steps); the fork layer entries finish the process with it.
				throw fatalSwitchTeardownError(label, error, previous, fallbackError);
			}
		}
	};
}

function resolveBranch(
	deps: SessionSwitchHostDeps,
	options: RuntimeFactoryOptions,
	token: PendingSwitch | undefined,
	previous: DurableTuiCurrentSession | undefined,
): SwitchBranch {
	const reason = options.sessionStartEvent?.reason ?? "new";
	if (token?.kind === "reuse") {
		return { kind: "reuse", locationId: token.locationId, cwd: token.cwd, directory: token.directory };
	}
	if (token?.kind === "resume" || token?.kind === "import") return { kind: "resume-import", token };
	if (token?.kind === "fork") return { kind: "fork", plan: token.plan };
	if (reason === "resume") {
		const file = options.sessionManager.getSessionFile() ?? "";
		const carrierCwd = normalizeSessionCwd(previous?.cwd ?? options.cwd);
		const id = durableIdFromCarrierPath(file, carrierCwd, deps.sessionsRoot);
		if (id === undefined) throw new Error(NON_DURABLE_SWITCH_ERROR);
		return { kind: "carrier", locationId: id, cwd: carrierCwd };
	}
	if (reason === "fork") throw new Error(CROSS_STORE_FORK_ERROR);
	return { kind: "new" };
}

function durableIdFromCarrierPath(
	path: string,
	cwd: string,
	sessionsRoot: (cwd: string) => string,
): string | undefined {
	const root = sessionsRoot(cwd);
	if (!path.startsWith(`${root}/`) || !path.endsWith(CARRIER_SUFFIX)) return undefined;
	const id = path.slice(root.length + 1, path.length - CARRIER_SUFFIX.length);
	return SESSION_ID_PATTERN.test(id) ? id : undefined;
}

async function reopenPrevious(
	deps: SessionSwitchHostDeps,
	options: RuntimeFactoryOptions,
	previous: DurableTuiCurrentSession,
): Promise<DurableTuiSessionFacade> {
	const previousFile = options.sessionStartEvent?.previousSessionFile;
	const cwd = normalizeSessionCwd(previous.cwd);
	const parsedId =
		previousFile === undefined ? undefined : durableIdFromCarrierPath(previousFile, cwd, deps.sessionsRoot);
	const sessionId = parsedId ?? previous.locationId;
	const facadeOptions: DurableTuiSessionFacadeOptions = {
		...mergeRuntimeExtensions(deps.baseOptions, deps.seam.getRuntimeExtensionSources()),
		cwd,
		continueSession: false,
		sessionId,
		sessionStartEvent: {
			type: "session_start",
			reason: "resume",
			...(previousFile === undefined ? {} : { previousSessionFile: previousFile }),
		},
	};
	return deps.createDurableTuiSession(facadeOptions);
}

/** Merge runtime extension sources into the boot extraExtensions list, deduplicated. */
function mergeRuntimeExtensions(
	baseOptions: SwitchHostBaseOptions,
	runtimeSources: readonly string[],
): SwitchHostBaseOptions {
	if (runtimeSources.length === 0) return baseOptions;
	const merged: string[] = [];
	const seen = new Set<string>();
	for (const source of [...(baseOptions.extraExtensions ?? []), ...runtimeSources]) {
		if (seen.has(source)) continue;
		seen.add(source);
		merged.push(source);
	}
	return { ...baseOptions, extraExtensions: merged };
}

function branchLabel(token: PendingSwitch | undefined, branch: SwitchBranch): string {
	if (token?.kind === "import") return "import";
	if (token?.kind === "resume") return "resume import";
	if (token?.kind === "reuse") return "resume";
	if (token?.kind === "fork") return "fork";
	if (branch.kind === "carrier") return "resume";
	return "new session";
}

function fallbackWarning(label: string, error: unknown, locationId: string): string {
	const reason = error instanceof Error ? error.message : String(error);
	return `durable-tui: ${label} failed (${reason}); restored the previous session ${locationId}. Next step: fix the cause and retry the switch.`;
}

function importSidecar(plan: ImportPlan): DurableTuiSessionSidecarSeed {
	const importedFrom: ImportedFromRecord = {
		sourceId: plan.source.id,
		sourceCwd: plan.source.cwd,
		sourceCreatedAt: plan.source.createdAt,
		contentHash: plan.contentHash,
		skipped: plan.skipped,
	};
	return {
		importedFrom,
		...(plan.title === undefined ? {} : { title: plan.title }),
		...(plan.name === undefined ? {} : { name: plan.name }),
	};
}

function importDiagnostics(plan: ImportPlan): AgentSessionRuntimeDiagnostic[] {
	const diagnostics: AgentSessionRuntimeDiagnostic[] = [
		{ type: "info", message: `Imported ${plan.entries.length} messages into a durable session` },
	];
	const skipped = Object.entries(plan.skipped)
		.filter(([, count]) => count > 0)
		.map(([reason, count]) => `${reason} ${count}`);
	if (skipped.length > 0) {
		diagnostics.push({ type: "warning", message: `Not imported: ${skipped.join(", ")}` });
	}
	return diagnostics;
}

function forkSeedAgent(
	token: PendingSwitch | undefined,
	previous: DurableTuiCurrentSession | undefined,
): SeedAgentConfig | undefined {
	const fromToken = token === undefined ? undefined : seedAgentFromToken(token);
	if (fromToken !== undefined) return fromToken;
	const fromSession = seedAgentFromSession(previous?.session);
	if (fromSession !== undefined) return fromSession;
	if (token?.kind === "fork") return token.plan.seedAgent;
	return undefined;
}

function seedAgentFromToken(token: PendingSwitch): SeedAgentConfig | undefined {
	const record: unknown = token;
	if (!isRecord(record)) return undefined;
	return parseSeedAgent(record.seedAgent);
}

function parseSeedAgent(value: unknown): SeedAgentConfig | undefined {
	if (!isRecord(value)) return undefined;
	const result: SeedAgentConfig = {};
	const model = value.model;
	if (model !== undefined) {
		if (!isRecord(model) || typeof model.provider !== "string" || typeof model.modelId !== "string") return undefined;
		result.model = { provider: model.provider, modelId: model.modelId };
	}
	if (value.thinkingLevel !== undefined) {
		if (typeof value.thinkingLevel !== "string") return undefined;
		result.thinkingLevel = value.thinkingLevel;
	}
	return result.model === undefined && result.thinkingLevel === undefined ? undefined : result;
}

function seedAgentFromSession(session: AgentSession | undefined): SeedAgentConfig | undefined {
	if (session === undefined) return undefined;
	const result: SeedAgentConfig = {};
	const model = session.model;
	if (model !== undefined) result.model = { provider: model.provider, modelId: model.id };
	const thinkingLevel: unknown = session.thinkingLevel;
	if (typeof thinkingLevel === "string") result.thinkingLevel = thinkingLevel;
	return result.model === undefined && result.thinkingLevel === undefined ? undefined : result;
}

function toRuntimeResult(
	facade: DurableTuiSessionFacade,
	extraDiagnostics: readonly AgentSessionRuntimeDiagnostic[],
): CreateAgentSessionRuntimeResult {
	const serviceDiagnostics = Array.isArray(facade.services.diagnostics) ? facade.services.diagnostics : [];
	return {
		session: facade.session,
		extensionsResult: facade.extensionsResult as CreateAgentSessionRuntimeResult["extensionsResult"],
		modelFallbackMessage: facade.modelFallbackMessage,
		services: facade.services,
		diagnostics: [...serviceDiagnostics, ...extraDiagnostics],
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
