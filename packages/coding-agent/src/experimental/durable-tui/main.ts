#!/usr/bin/env node
// durable-tui entry: boot the STABLE interactive-mode TUI on the durable
// Harness through the AgentSession facade (wayfinder tickets 006/009).
//
// A deliberate subset of stable's flags:
//   --continue, -c          attach the newest durable session for this cwd
//   --provider P --model M  explicit initial model
//   --no-extensions, -ne    load no global settings package; manifest untouched
//   --with-extensions       ignore the disabled list and load every global package
//   -e, --extension PATH    load one extra extension (repeatable)
//   -p, --print             one-shot print mode (upstream flags; --mode json too)
//   --mode rpc              upstream JSON-RPC mode over stdin/stdout
//   --list                  print the sessions recorded for this cwd and exit
//   --version, -v           print the durable-tui version and exit
//   -h, --help              usage
//
// Extension modes: the default loads every global settings package minus the
// ones disabled through /extensions (no manifest means all packages, matching
// upstream pi). With nothing disabled upstream loads the settings packages
// itself, exactly like --with-extensions. --no-extensions restores upstream
// semantics: global packages are skipped without reading the manifest.
// --with-extensions is the escape hatch: it ignores the disabled list and lets
// upstream load everything.

import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setCapabilityOverrides } from "@earendil-works/pi-tui";
import chalk from "chalk";
import { parseArgs as parseUpstreamArgs } from "../../cli/args.ts";
import { getAgentDir, VERSION } from "../../config.ts";
import { AgentSessionRuntime, type CreateAgentSessionRuntimeFactory } from "../../core/agent-session-runtime.ts";
import { takeOverStdout } from "../../core/output-guard.ts";
import type { FullscreenExitOutput } from "../../core/settings-manager.ts";
import { InteractiveMode, type InteractiveModeOptions } from "../../modes/interactive/interactive-mode.ts";
import { initTheme, setThemeJsonValidator, stopThemeWatcher } from "../../modes/interactive/theme/theme.ts";
import { validateThemeJson } from "../../modes/interactive/theme/theme-schema.ts";
import { createDurableTuiSession } from "./durable-agent-session.ts";
import {
	isBuiltinMcpEnabledBySettings,
	loadEnabledPackages,
	readBuiltinMcpSettingsPatterns,
	readGlobalPackages,
	resolveExtensionBootPlan,
	shouldLoadBuiltInMcpViaCliPath,
} from "./extension-picker.ts";
import { resolveExtensionBootMode } from "./extensions-manager.ts";
import {
	createFatalSwitchTeardownFinisher,
	type FatalSwitchTeardownFinisher,
	guardSessionSwitchMethods,
	installFatalSwitchTeardownFinisher,
} from "./fatal-switch-teardown.ts";
import {
	type DurableEntryFlags,
	parsePrintArgs,
	rejectRpcFileArgs,
	resolveEntryDecision,
	resolveSiblingExtensionPath,
	runDurablePrintMode,
	runDurableRpcMode,
} from "./print-mode-entry.ts";
import { type ForkPlanErrorCode, planFork } from "./session-fork-plan.ts";
import { removeImportCopy } from "./session-import-seam.ts";
import type {
	CreateDurableTuiSessionFn,
	DurableTuiCurrentSession,
	DurableTuiForkHost,
	DurableTuiSeam,
	ForkPlan,
	ForkPosition,
	ImportSourceMeta,
	TreeForkSwitchDeps,
	TreeForkSwitchResult,
} from "./session-import-types.ts";
import { createForkPlanDeps, planStockImport } from "./session-import-wiring.ts";
import { migrateLegacySessionsRoot, tuiSessionsRoot } from "./session-location.ts";
import { findImportedByHash, listSessions, readMeta } from "./session-meta.ts";
import {
	createGlobalSwitchHostSeam,
	createRuntimeFactory,
	isFatalSwitchTeardownMessage,
	type SwitchHostBaseOptions,
	setFatalSwitchTeardownHandler,
} from "./session-switch-host.ts";
import { checkForDurableTuiUpdate } from "./update-check.ts";

/**
 * Fork layer: resolve a bundling-agnostic path to one of the entry's sibling
 * extension modules.
 *
 * The local launcher runs main.ts from source, where the sibling is
 * `./name.ts`. The released bundle is a single `durable-tui-runtime.js` whose
 * enqueued extensions are emitted as `./name.js` next to it. Checking the
 * `.ts` sibling first keeps source runs (and any future .ts-preserving build)
 * working, and the `.js` sibling is what the release archive relies on.
 */
function resolveSiblingExtension(relativeBase: string): string {
	return resolveSiblingExtensionPath(relativeBase, import.meta.url);
}

/** Inputs main.ts can inject when building the runtime factory (tests use the seam). */
export interface MainRuntimeFactoryInput {
	createDurableTuiSession: CreateDurableTuiSessionFn;
	baseOptions: SwitchHostBaseOptions;
	onLocationChange?: (locationId: string) => void;
}

/**
 * Build the runtime factory behind /new, /sessions, /resume and /import
 * (ticket 016 §4.0, WP6c). Kept as a pure assembly function so it can be
 * tested without booting the TUI.
 */
export function createMainRuntimeFactory(input: MainRuntimeFactoryInput): CreateAgentSessionRuntimeFactory {
	return createRuntimeFactory({
		createDurableTuiSession: input.createDurableTuiSession,
		removeImportCopy,
		planImport: planStockImport,
		findImportedByHash,
		sessionsRoot: tuiSessionsRoot,
		baseOptions: input.baseOptions,
		seam: createGlobalSwitchHostSeam(),
		...(input.onLocationChange === undefined ? {} : { onLocationChange: input.onLocationChange }),
		closeCurrent: async (current) => {
			await current.close();
		},
		discardCreated: async (facade) => {
			// WP4b: delete a created directory while its lock is still held, then close.
			if (facade.discardAndClose !== undefined) {
				await facade.discardAndClose();
				return;
			}
			await facade.close();
			await facade.discardCreated?.();
		},
	});
}

/** Build the fork host mounted on `__durableTui.forkHost` (ticket 016 §4.0.2, WP7b). */
export function createDurableForkHost(
	getCurrentLocationId: () => string,
	switchDeps: TreeForkSwitchDeps = {},
): DurableTuiForkHost {
	return {
		get currentLocationId(): string {
			return getCurrentLocationId();
		},
		async planFork(entryId: string, position: ForkPosition): Promise<ForkPlan> {
			const current = (globalThis as { __durableTui?: Partial<DurableTuiSeam> }).__durableTui?.current;
			if (current === undefined) throw forkHostError("currentUnavailable", "no live durable session is open");
			const locationId = getCurrentLocationId();
			const entries = await current.activeEntries();
			// The stock fork selector passes in-memory session entry ids (random
			// strings); planFork matches durable entry ids (numbers). Rebuilt
			// transcripts reuse the durable id as the session id, so a direct
			// match remains valid there and for callers holding durable ids.
			const cutEntryId = resolveCutEntryId(current, entries, entryId);
			if (cutEntryId === undefined) {
				throw forkHostError("entryNotFound", `Entry ${entryId} is not in the active view`);
			}
			const meta = await readMeta(join(tuiSessionsRoot(current.cwd), locationId));
			const source: ImportSourceMeta = {
				id: locationId,
				cwd: current.cwd,
				createdAt: meta?.createdAt ?? "",
			};
			const result = planFork(entries, cutEntryId, position, createForkPlanDeps(source, meta?.title));
			if (!result.ok) throw forkHostError(result.error.code, result.error.message);
			return result.plan;
		},
		async treePositionFor(entryId: string): Promise<ForkPosition> {
			const current = (globalThis as { __durableTui?: Partial<DurableTuiSeam> }).__durableTui?.current;
			// No live session: let forkAndSwitch surface currentUnavailable.
			if (current === undefined) return "at";
			const entries = await current.activeEntries();
			// Upstream tree semantics (resolveTreeNavigationTarget): a DIRECTLY
			// selected user message moves the leaf to its parent and prefills the
			// editor, so the fork cuts before it; every other selection — metadata
			// leaves resolved through the ancestor walk included — becomes the cut
			// point ("at"). Custom messages cannot take "before" either: upstream
			// runtime.fork rejects non-user entries there (core, unchangeable);
			// documented divergence from the ticket's sketch.
			const isActive = (id: string): boolean => entries.some((entry) => String(entry.id) === id);
			const durable = current.durableEntryIdFor?.(entryId);
			const directId =
				durable !== undefined && isActive(String(durable))
					? String(durable)
					: isActive(entryId)
						? entryId
						: undefined;
			const cutEntry = directId === undefined ? undefined : entries.find((entry) => String(entry.id) === directId);
			return cutEntry?.kind === "pi.user" ? "before" : "at";
		},
		async forkAndSwitch(entryId: string, position: ForkPosition): Promise<TreeForkSwitchResult> {
			// Pre-validate through the same plan the guard's session_before_fork
			// handler will rebuild, so entry/position problems refuse before the
			// upstream fork flow tears anything down.
			await this.planFork(entryId, position);
			if (switchDeps.fork === undefined) {
				throw forkHostError("currentUnavailable", "the session runtime is not ready for switching yet");
			}
			const beforeLocationId = getCurrentLocationId();
			const result = await switchDeps.fork(entryId, position);
			if (result.cancelled) return { switched: false };
			// A factory failure after teardown rolls back to the previous session
			// (same location id); report that as not switched so the caller does not
			// claim success over a restored session.
			const switched = getCurrentLocationId() !== beforeLocationId;
			if (!switched) return { switched: false, rolledBack: true };
			// The user-message prefill itself runs in the guard handler through
			// ctx.ui.setEditorText (upstream prefills only an empty editor).
			const editorText = result.selectedText;
			return {
				switched: true,
				...(editorText === undefined || editorText === "" ? {} : { editorText }),
			};
		},
	};
}

type InMemoryBranchEntry = { readonly id: string };
type InMemoryBranchManager = { getBranch?(fromId?: string): readonly InMemoryBranchEntry[] };

function resolveCutEntryId(
	current: DurableTuiCurrentSession,
	entries: Awaited<ReturnType<DurableTuiCurrentSession["activeEntries"]>>,
	entryId: string,
): string | undefined {
	const isActive = (id: string): boolean => entries.some((entry) => String(entry.id) === id);
	const mappedEntryId = (sessionEntryId: string): string | undefined => {
		const durable = current.durableEntryIdFor?.(sessionEntryId);
		if (durable !== undefined) {
			const durableId = String(durable);
			if (isActive(durableId)) return durableId;
		}
		return isActive(sessionEntryId) ? sessionEntryId : undefined;
	};
	// An unmapped leaf (model/thinking/session info or a custom entry) falls back
	// along the in-memory parent chain to the nearest mapped active entry.
	const direct = mappedEntryId(entryId);
	if (direct !== undefined) return direct;
	const manager = (current.session as unknown as { sessionManager?: InMemoryBranchManager } | undefined)
		?.sessionManager;
	const branch = manager?.getBranch?.(entryId) ?? [];
	for (let index = branch.length - 1; index >= 0; index--) {
		const candidate = branch[index]?.id;
		if (candidate === undefined) continue;
		const resolved = mappedEntryId(candidate);
		if (resolved !== undefined) return resolved;
	}
	return undefined;
}

function forkHostError(code: ForkPlanErrorCode | "currentUnavailable", message: string): Error {
	return Object.assign(new Error(message), { code });
}

interface TuiArgs {
	continueSession: boolean;
	sessionId: string | undefined;
	provider: string | undefined;
	model: string | undefined;
	noExtensions: boolean;
	withExtensions: boolean;
	extraExtensions: string[];
	systemPrompt: string | undefined;
	appendSystemPrompt: string[];
	list: boolean;
}

function parseArgs(argv: readonly string[]): TuiArgs {
	const args: TuiArgs = {
		continueSession: false,
		sessionId: undefined,
		provider: undefined,
		model: undefined,
		noExtensions: false,
		withExtensions: false,
		extraExtensions: [],
		systemPrompt: undefined,
		appendSystemPrompt: [],
		list: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		const value = () => {
			const next = argv[++i];
			if (next === undefined) {
				console.error(`durable-tui: ${arg} requires a value`);
				process.exit(1);
			}
			return next;
		};
		switch (arg) {
			case "--continue":
			case "-c":
				args.continueSession = true;
				break;
			case "--provider":
				args.provider = value();
				break;
			case "--model":
				args.model = value();
				break;
			case "--no-extensions":
			case "-ne":
				args.noExtensions = true;
				break;
			case "--with-extensions":
				args.withExtensions = true;
				break;
			case "--extension":
			case "-e":
				args.extraExtensions.push(value());
				break;
			case "--system-prompt":
				args.systemPrompt = value();
				break;
			case "--append-system-prompt":
				args.appendSystemPrompt.push(value());
				break;
			case "--session":
				args.sessionId = value();
				break;
			case "--list":
				args.list = true;
				break;
			case "--help":
			case "-h":
				process.stdout.write(
					"usage: pi-durable-tui [--continue|-c] [--session ID] [--provider P --model M] [--no-extensions|-ne] [--with-extensions] [-e PATH]... [--system-prompt TEXT] [--append-system-prompt TEXT]... [--list] [--version|-v]\n" +
						"       pi-durable-tui -p [prompt] [--mode text|json] [--session ID] [--provider P --model M] [-e PATH]...\n" +
						"       pi-durable-tui --mode rpc [--session ID] [--provider P --model M] [-e PATH]...\n",
				);
				process.exit(0);
				break;
			default:
				if (arg.startsWith("--provider=")) args.provider = arg.slice("--provider=".length);
				else if (arg.startsWith("--model=")) args.model = arg.slice("--model=".length);
				else {
					console.error(`durable-tui: unknown argument ${arg}`);
					process.exit(1);
				}
		}
	}
	return args;
}

// Fork startup notice: check the fork's own npm release line, never upstream
// pi's. Upstream's check is disabled in the interactive path through the
// supported PI_SKIP_VERSION_CHECK env flag.
export class DurableTuiInteractiveMode extends InteractiveMode {
	private readonly skipUpdateCheck: boolean;
	/** Shared one-shot fatal finisher (also guards the runtime's switch methods). */
	private readonly fatalFinisher: FatalSwitchTeardownFinisher;
	/** Unregisters the switch host's fatal handler; called from stop() to avoid a stale handler. */
	private unregisterFatalTeardown: (() => void) | undefined;

	constructor(
		runtimeHost: AgentSessionRuntime,
		options: InteractiveModeOptions,
		skipUpdateCheck: boolean,
		fatalFinisher: FatalSwitchTeardownFinisher,
	) {
		super(runtimeHost, options);
		this.skipUpdateCheck = skipUpdateCheck;
		this.fatalFinisher = fatalFinisher;
		this.unregisterFatalTeardown = installFatalSwitchTeardownFinisher(this.fatalFinisher.finish);
	}

	override async run(): Promise<void> {
		await this.init();
		void checkForDurableTuiUpdate(VERSION, { skip: this.skipUpdateCheck })
			.then((update) => {
				if (update !== undefined) this.showWarning(update.notice);
			})
			.catch(() => {});
		return super.run();
	}

	override showError(errorMessage: string): void {
		if (isFatalSwitchTeardownMessage(errorMessage)) {
			// Fatal switch teardown: finish synchronously (terminal restore, sync
			// guidance write, exit(1)) BEFORE upstream's handleFatalRuntimeError
			// continues past showError — its recordCrash would log this exit as a
			// crash and its second stop/exit could truncate the guidance.
			this.fatalFinisher.finish(errorMessage);
			return;
		}
		super.showError(errorMessage);
	}

	override stop(fullscreenExitOutput?: FullscreenExitOutput): void {
		this.unregisterFatalTeardown?.();
		this.unregisterFatalTeardown = undefined;
		// Undefined falls through to super's default (the settings' exit output).
		super.stop(fullscreenExitOutput);
	}
}

// The released bundle's launcher imports this module and calls main();
// source runs reach it through the direct-execution guard below.
export async function main(): Promise<void> {
	const rawArgv = process.argv.slice(2);
	// Version takes precedence over every other mode and must not touch sessions,
	// extensions, or the network.
	if (parseUpstreamArgs(rawArgv).version) {
		process.stdout.write(`pi-durable-tui ${VERSION}\n`);
		process.exit(0);
	}
	const entry = resolveEntryDecision(await parsePrintArgs(rawArgv));
	// Non-interactive protocols own stdout: route stray process.stdout writes
	// (extension boot diagnostics, package installs) to stderr before anything
	// runs. Upstream main.ts does the same before runtime creation.
	if (entry.path !== "interactive") takeOverStdout();
	// Upstream main.ts rejects @file arguments for RPC mode before any boot.
	rejectRpcFileArgs(entry);
	const cwd = realpathSync(process.cwd());
	// Carry pre-rename sessions (durable-p1-sessions) over before anything reads
	// the sessions root — --list, clean boots, and full-mode boots all attach.
	migrateLegacySessionsRoot();

	let bootFlags: DurableEntryFlags;
	if (entry.path !== "interactive") {
		bootFlags = entry.flags;
	} else {
		const args = parseArgs(rawArgv);
		if (args.list) {
			const sessions = await listSessions(tuiSessionsRoot(cwd));
			if (sessions.length === 0) {
				console.log(`No durable-tui sessions recorded for ${cwd}`);
			} else {
				for (const session of sessions) {
					const name = session.name === undefined ? "" : `  name: ${session.name}`;
					const title = session.title === undefined ? "" : `  ${session.title.slice(0, 60)}`;
					console.log(`${session.createdAt}  ${session.id}${name}${title}`);
				}
			}
			process.exit(0);
		}
		bootFlags = args;
	}

	// --- startup extensions --------------------------------------------------
	// Default mode loads every global settings package minus the manifest's
	// disabled list. With nothing disabled it leaves upstream discovery on
	// (identical to --with-extensions). When packages are disabled, upstream skips
	// settings packages and the enabled set rides on additionalExtensionPaths:
	// local directories by path and installed npm packages by their managed
	// directory (same directory settings resolution uses, so resources register
	// once); uninstalled npm specs keep their raw `npm:` source.
	// --no-extensions skips global packages without touching the manifest;
	// --with-extensions ignores the manifest and lets upstream load all.
	const extensionMode = resolveExtensionBootMode(bootFlags);
	let packageBootSources: string[] = [];
	let appliedExtensionSources: string[] = [];
	let skipUpstreamExtensions = extensionMode === "none";
	if (extensionMode === "enabled") {
		const { all, enabled, legacyManifestMigration } = await loadEnabledPackages();
		const plan = await resolveExtensionBootPlan({ mode: "enabled", packages: all, enabled });
		packageBootSources = plan.additionalExtensionPaths ?? [];
		appliedExtensionSources = plan.appliedSources;
		skipUpstreamExtensions = plan.noExtensions;
		if (legacyManifestMigration !== undefined) {
			console.error(
				`[durable-tui] legacy extension selection retired (backup: ${legacyManifestMigration.backupPath}); loading all settings packages; re-disable via /extensions`,
			);
		}
		console.error(`[durable-tui] extensions: ${enabled.length} loaded, ${all.length - enabled.length} skipped`);
	} else if (extensionMode === "all") {
		const all = await readGlobalPackages();
		const plan = await resolveExtensionBootPlan({ mode: "all", packages: all });
		appliedExtensionSources = plan.appliedSources;
		console.error(`[durable-tui] extensions: ${all.length} loaded (disabled list ignored)`);
	} else {
		console.error("[durable-tui] extensions: 0 loaded (--no-extensions)");
	}
	// Filtered boot (default mode with a non-empty disabled list) turns upstream
	// discovery off, which under upstream semantics also skips built-in
	// extensions (resource-loader keeps only CLI paths under noExtensions). The
	// built-in MCP extension must still load here — the manifest's disabled list
	// manages settings packages only, never built-ins — so it rides on the CLI
	// path mechanism, the same route upstream uses for `-e builtin:<name>`
	// (which always enables), but only when settings leave it enabled (the same
	// `-builtin:mcp` check upstream discovery applies). A user's explicit
	// --no-extensions keeps upstream semantics: no built-in extensions at all.
	const builtinMcpSettingsEnabled = await (async () => {
		if (extensionMode !== "enabled" || !skipUpstreamExtensions) return false;
		const patterns = await readBuiltinMcpSettingsPatterns(cwd, getAgentDir());
		return isBuiltinMcpEnabledBySettings(patterns.global, patterns.project);
	})();
	const loadBuiltInMcpViaCliPath = shouldLoadBuiltInMcpViaCliPath(
		extensionMode,
		skipUpstreamExtensions,
		builtinMcpSettingsEnabled,
	);

	// Switch-host base options are reused for every later switch; cwd and the
	// per-switch fields (sessionId, importPlan, seedAgent, sidecar,
	// sessionStartEvent) are supplied by the switch host.
	const baseOptions: SwitchHostBaseOptions = {
		...(bootFlags.model === undefined
			? {}
			: { model: { ...(bootFlags.provider ? { provider: bootFlags.provider } : {}), model: bootFlags.model } }),
		// Only a filtered boot set asks upstream to skip settings packages; the
		// default with nothing disabled and --with-extensions leave it on.
		...(skipUpstreamExtensions ? { noExtensions: true } : {}),
		// CLI system prompt flags, the same loader options upstream main.ts passes.
		...(bootFlags.systemPrompt === undefined ? {} : { systemPrompt: bootFlags.systemPrompt }),
		...(bootFlags.appendSystemPrompt.length === 0 ? {} : { appendSystemPrompt: bootFlags.appendSystemPrompt }),
		// The /sessions picker ships with the entry itself; explicit CLI paths
		// (and even --no-extensions) keep it loaded.
		//
		// Fork layer: resolve next to THIS module. Under `node --import source-resolver`
		// (the local launcher) the module is main.ts next to these .ts files; in the
		// released bundle it is durable-tui-runtime.js and the extensions are emitted
		// as sibling .js. Try the sibling of the running file first, then both
		// extensions, so one build artifact serves both layouts.
		extraExtensions: [
			...(loadBuiltInMcpViaCliPath ? ["builtin:mcp"] : []),
			...bootFlags.extraExtensions,
			...packageBootSources,
			resolveSiblingExtension("./sessions-extension"),
			resolveSiblingExtension("./extensions-manager"),
			resolveSiblingExtension("./activity-panel"),
			resolveSiblingExtension("./session-guard"),
		],
	};
	const sessionFlags = { cwd, ...baseOptions };
	const tui = await createDurableTuiSession({
		...sessionFlags,
		continueSession: bootFlags.continueSession,
		...(bootFlags.sessionId === undefined ? {} : { sessionId: bootFlags.sessionId }),
	});
	// The /extensions command (jiti module) reaches back for append-only
	// extension loading through this seam — objects cannot travel via
	// process.env. The switch host keeps `current` and `session` fresh after
	// every switch or rollback; forkHost reads that live state through getters.
	let currentLocationId = tui.locationId;
	// /tree's fork-and-switch reuses the upstream runtime fork (the /fork flow).
	// The runtime and the TUI editor exist only after boot completes, so the
	// deps object is filled in below and the fork host resolves it lazily.
	const forkSwitchDeps: TreeForkSwitchDeps = {};
	const seam: Partial<DurableTuiSeam> = {
		session: tui.session as unknown as DurableTuiSeam["session"],
		appliedExtensionPaths: new Set(appliedExtensionSources),
		current: {
			locationId: tui.locationId,
			cwd: tui.cwd,
			session: tui.session,
			close: () => tui.close(),
			activeEntries: () => tui.activeEntries(),
			durableEntryIdFor: (sessionEntryId) => tui.durableEntryIdFor?.(sessionEntryId),
			agentConfig: () => tui.agentConfig(),
			runState: () => tui.runState(),
		},
		forkHost: createDurableForkHost(() => currentLocationId, forkSwitchDeps),
	};
	(globalThis as { __durableTui?: unknown }).__durableTui = seam;
	setThemeJsonValidator(validateThemeJson);
	initTheme(tui.services.settingsManager.getTheme(), true);
	setCapabilityOverrides(tui.services.settingsManager.getTerminalCapabilityOverrides());
	for (const diagnostic of tui.services.diagnostics) {
		if (diagnostic.type !== "info") console.error(`[durable-tui] ${diagnostic.type}: ${diagnostic.message}`);
	}

	// The runtime factory serves /new, /sessions, /resume (stock and durable)
	// and /import through the switch host (ticket 016). Factory diagnostics are
	// collected by AgentSessionRuntime and shown on rebind through
	// takeUnreportedDiagnostics(); rollback warnings arrive the same way.
	// InteractiveMode's quit path ends in process.exit(0), so a finally block
	// would never run. Node runs synchronous "exit" listeners on process.exit —
	// that's our only reliable hook for the resume hint. Print mode keeps stdout
	// for the response only.
	if (entry.path === "interactive") {
		process.on("exit", () => {
			printResumeHint(currentLocationId);
		});
	}
	const runtimeFactory = createMainRuntimeFactory({
		createDurableTuiSession,
		baseOptions,
		onLocationChange: (locationId) => {
			currentLocationId = locationId;
		},
	});
	const runtime = new AgentSessionRuntime(tui.session, tui.services, runtimeFactory);
	// Fatal switch teardown: one shared synchronous finisher for every mode. The
	// switch host's fatal error (a switch failed AND the fallback restore failed
	// too) must end the process with the recovery guidance instead of surfacing
	// as a "Navigation cancelled", a protocol error response, or a selector
	// callback on a disposed session. Interactive writes to stdout; print/RPC
	// write to stderr because the protocol owns stdout. The interactive mode
	// re-registers the same finisher through its constructor and unregisters it
	// in stop(); the print/RPC registration lives until the process ends.
	let restoreInteractiveTerminal: (() => void) | undefined;
	const fatalFinisher = createFatalSwitchTeardownFinisher({
		fd: entry.path === "interactive" ? 1 : 2,
		stop: () => restoreInteractiveTerminal?.(),
		stopBackground: () => stopThemeWatcher(),
	});
	guardSessionSwitchMethods(runtime, fatalFinisher.finish);
	if (entry.path !== "interactive") {
		setFatalSwitchTeardownHandler(fatalFinisher.finish);
	}
	// /tree's fork-and-switch goes through the upstream runtime fork — the same
	// session_before_fork token path as the /fork command (ticket 016 §4.3).
	forkSwitchDeps.fork = (entryId, position) => runtime.fork(entryId, { position });
	if (entry.path === "print") {
		process.exitCode = await runDurablePrintMode(runtime, entry.printArgs.options);
		await tui.close();
		stopThemeWatcher();
	} else if (entry.path === "rpc") {
		process.exitCode = await runDurableRpcMode(runtime);
		await tui.close();
		stopThemeWatcher();
	} else {
		try {
			const skipDurableUpdateCheck = process.env.PI_SKIP_VERSION_CHECK !== undefined;
			// Upstream's version check compares this fork's VERSION against the
			// upstream pi release line and tells users to run `pi update`, which
			// would reinstall upstream pi. Disable it via the supported env flag and
			// let DurableTuiInteractiveMode check @aiwayds/pi-durable-tui instead.
			process.env.PI_SKIP_VERSION_CHECK = "1";
			const interactiveMode = new DurableTuiInteractiveMode(
				runtime,
				{ modelFallbackMessage: tui.modelFallbackMessage },
				skipDurableUpdateCheck,
				fatalFinisher,
			);
			// The finisher's terminal restore targets the live TUI stop path (set
			// only once the mode exists; print/RPC leave it unset).
			restoreInteractiveTerminal = () => interactiveMode.stop();
			await interactiveMode.run();
		} finally {
			await tui.close();
			stopThemeWatcher();
		}
	}
}

/** Mirror stable's exit line: the exact command that reattaches this session. */
function printResumeHint(locationId: string): void {
	if (!process.stdout.isTTY) return;
	// execArgv carries the preload flags (--import source-resolver.ts, tsx,
	// etc.) that argv strips — without them the reconstructed command would
	// resolve workspace imports against package dist and fail to boot.
	const command = [process.execPath, ...process.execArgv, ...process.argv.slice(1), "--session", locationId]
		.map(quoteArg)
		.join(" ");
	process.stdout.write(`${chalk.dim("To resume this session:")} ${command}\n`);
}

function quoteArg(value: string): string {
	if (!/[^a-zA-Z0-9_\-./~:@=]/.test(value)) return value;
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * True only when this module is the process entry, not imported (e.g. by
 * tests). Release bundles run main.ts as `durable-tui-runtime.js` behind the
 * `durable-tui.js` launcher, so argv[1] never matches there; that launcher
 * calls the exported main() explicitly instead.
 */
function isDirectExecution(): boolean {
	const argvEntry = process.argv[1];
	if (argvEntry === undefined) return false;
	const modulePath = fileURLToPath(import.meta.url);
	try {
		return realpathSync(resolve(argvEntry)) === realpathSync(modulePath);
	} catch {
		return resolve(argvEntry) === resolve(modulePath);
	}
}

if (isDirectExecution()) {
	await main();
}
