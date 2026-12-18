// durable-tui: the runtime factory behind /sessions, /resume, /import and
// /fork (ticket 016 §4.0, §4.1.6/4.1.7, §4.2.4; WP6b).
//
// Every switch resolves one branch from the one-shot seam token, the session
// start event reason and the current facade metadata, then creates the next
// facade. Any failure after teardown rolls back to the previous session with a
// warning diagnostic; refusals of unsupported targets throw as before.

import { realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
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

const CARRIER_SUFFIX = "/carrier.jsonl";
const SESSION_ID_PATTERN = /^\d{13}-[0-9a-f-]{36}$/u;

export const NON_DURABLE_SWITCH_ERROR =
	"durable-tui: switching to non-durable sessions is not supported here — use /sessions to pick a durable session";
export const CROSS_STORE_FORK_ERROR = "durable-tui: cross-store fork is not supported yet (planned)";
export const EMPTY_IMPORT_ERROR = "durable-tui: the selected session has no importable content";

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
	getAppliedExtensionPaths(): ReadonlySet<string>;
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
	/** Override for replaying applied extension paths onto a new facade. */
	replayExtensions?: (session: AgentSession, appliedPaths: ReadonlySet<string>) => void;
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
		getAppliedExtensionPaths: () => ensureGlobalSeam().appliedExtensionPaths ?? new Set<string>(),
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
	const replayExtensions =
		deps.replayExtensions ??
		((session: AgentSession, appliedPaths: ReadonlySet<string>): void => {
			const already = new Set(deps.baseOptions.extraExtensions ?? []);
			const pending = [...appliedPaths].filter((path) => !already.has(path));
			if (pending.length === 0) return;
			const target = session as unknown as { addExtensionPaths?: (paths: string[]) => void };
			if (typeof target.addExtensionPaths !== "function") {
				console.error(
					"[durable-tui] new facade does not expose addExtensionPaths; applied extensions not replayed",
				);
				return;
			}
			target.addExtensionPaths(pending);
		});

	const createFacade = (spec: CreateFacadeSpec, baseEvent: SessionStartEvent | undefined) => {
		const startEvent = spec.sessionStartEvent ?? baseEvent;
		const facadeOptions: DurableTuiSessionFacadeOptions = {
			...deps.baseOptions,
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
			agentConfig: () => facade.agentConfig(),
		});
		seam.setSession(facade.session);
		deps.onLocationChange?.(facade.locationId);
		try {
			const applied = seam.getAppliedExtensionPaths();
			if (applied.size > 0) replayExtensions(facade.session, applied);
		} catch (error) {
			console.error("[durable-tui] replaying applied extension paths failed:", error);
		}
	};

	const cleanupImportCopy = async (token: ImportToken): Promise<void> => {
		if (token.destinationExistedBefore !== false) return;
		const cleanupOptions: RemoveImportCopyOptions = { registeredPath: token.targetPath };
		const sourcePath = optionalSourcePath(token);
		if (sourcePath !== undefined) cleanupOptions.sourcePath = sourcePath;
		try {
			const result = await deps.removeImportCopy(token.targetPath, token.destinationExistedBefore, cleanupOptions);
			if (
				result.removed === false &&
				result.reason !== "destination-existed" &&
				result.reason !== "empty-path" &&
				result.reason !== "source-file"
			) {
				const detail = result.error === undefined ? "" : ` — ${result.error}`;
				console.error(
					`[durable-tui] import copy cleanup skipped (${result.reason ?? "unknown"}): ${result.path ?? token.targetPath}${detail}`,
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
					createdCwd = branch.cwd;
					createdNewDirectory = false;
					facade = await createFacade(
						{ cwd: branch.cwd, continueSession: false, sessionId: basename(branch.directory) },
						options.sessionStartEvent,
					);
					break;
				}
				case "resume-import": {
					const plan = deps.planImport({ kind: "manager", manager: options.sessionManager });
					if (plan.empty) throw new Error(EMPTY_IMPORT_ERROR);
					const root = deps.sessionsRoot(normalizeCwd(options.cwd));
					const existing = await deps.findImportedByHash(root, plan.contentHash);
					if (existing !== undefined) {
						createdCwd = options.cwd;
						createdNewDirectory = false;
						facade = await createFacade(
							{ cwd: options.cwd, continueSession: false, sessionId: basename(existing.directory) },
							options.sessionStartEvent,
						);
					} else {
						createdCwd = options.cwd;
						createdNewDirectory = true;
						facade = await createFacade(
							{
								cwd: options.cwd,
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
					const cwd = previous?.cwd ?? options.cwd;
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
					createdCwd = branch.cwd;
					createdNewDirectory = false;
					facade = await createFacade(
						{ cwd: branch.cwd, continueSession: false, sessionId: branch.locationId },
						options.sessionStartEvent,
					);
					break;
				}
				case "new": {
					createdCwd = options.cwd;
					createdNewDirectory = true;
					facade = await createFacade({ cwd: options.cwd, continueSession: false }, options.sessionStartEvent);
					break;
				}
			}

			created = facade;
			activate(facade);
			if (cleanupToken !== undefined) {
				copyCleaned = true;
				await cleanupImportCopy(cleanupToken);
			}
			return toRuntimeResult(facade, diagnostics);
		} catch (error) {
			if (created !== undefined) {
				try {
					await created.close();
				} catch (closeError) {
					console.error("[durable-tui] closing failed switch facade failed:", closeError);
				}
				if (createdNewDirectory) {
					try {
						await deps.discardCreated?.(created, createdCwd ?? options.cwd);
					} catch (discardError) {
						console.error("[durable-tui] discarding created session failed:", discardError);
					}
				}
				created = undefined;
			}
			if (cleanupToken !== undefined && !copyCleaned) {
				copyCleaned = true;
				await cleanupImportCopy(cleanupToken);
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
			} catch {
				throw error;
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
		const carrierCwd = previous?.cwd ?? options.cwd;
		const id = durableIdFromCarrierPath(file, carrierCwd, deps.sessionsRoot);
		if (id === undefined) throw new Error(NON_DURABLE_SWITCH_ERROR);
		return { kind: "carrier", locationId: id, cwd: carrierCwd };
	}
	if (reason === "fork") throw new Error(CROSS_STORE_FORK_ERROR);
	return { kind: "new" };
}

/** Match selectTuiSession's realpath(resolve(cwd)) normalization, tolerating missing paths. */
function normalizeCwd(cwd: string): string {
	const resolved = resolve(cwd);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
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
	const parsedId =
		previousFile === undefined ? undefined : durableIdFromCarrierPath(previousFile, previous.cwd, deps.sessionsRoot);
	const sessionId = parsedId ?? previous.locationId;
	const facadeOptions: DurableTuiSessionFacadeOptions = {
		...deps.baseOptions,
		cwd: previous.cwd,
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

function optionalSourcePath(token: ImportToken): string | undefined {
	const record: Record<string, unknown> = token as unknown as Record<string, unknown>;
	return typeof record.sourcePath === "string" ? record.sourcePath : undefined;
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
