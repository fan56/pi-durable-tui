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
import { setCapabilityOverrides } from "@earendil-works/pi-tui";
import chalk from "chalk";
import { parseArgs as parseUpstreamArgs } from "../../cli/args.ts";
import { VERSION } from "../../config.ts";
import {
	AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	type CreateAgentSessionRuntimeResult,
} from "../../core/agent-session-runtime.ts";
import { InteractiveMode, type InteractiveModeOptions } from "../../modes/interactive/interactive-mode.ts";
import { initTheme, setThemeJsonValidator, stopThemeWatcher } from "../../modes/interactive/theme/theme.ts";
import { validateThemeJson } from "../../modes/interactive/theme/theme-schema.ts";
import { createDurableTuiSession } from "./durable-agent-session.ts";
import { loadEnabledPackages, readGlobalPackages, resolveExtensionBootPlan } from "./extension-picker.ts";
import { resolveExtensionBootMode } from "./extensions-manager.ts";
import {
	type DurableEntryFlags,
	type DurablePrintArgs,
	parsePrintArgs,
	resolveEntryDecision,
	resolveSiblingExtensionPath,
	runDurablePrintMode,
} from "./print-mode-entry.ts";
import { migrateLegacySessionsRoot, tuiSessionsRoot } from "./session-location.ts";
import { listSessions } from "./session-meta.ts";
import { durableIdFromCarrierPath } from "./sessions-extension.ts";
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

type TuiSession = Awaited<ReturnType<typeof createDurableTuiSession>>;
function toRuntimeResult(tui: TuiSession): CreateAgentSessionRuntimeResult {
	return {
		session: tui.session,
		extensionsResult: tui.extensionsResult as CreateAgentSessionRuntimeResult["extensionsResult"],
		modelFallbackMessage: tui.modelFallbackMessage,
		services: tui.services,
		diagnostics: [],
	};
}

interface TuiArgs {
	continueSession: boolean;
	sessionId: string | undefined;
	provider: string | undefined;
	model: string | undefined;
	noExtensions: boolean;
	withExtensions: boolean;
	extraExtensions: string[];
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
			case "--session":
				args.sessionId = value();
				break;
			case "--list":
				args.list = true;
				break;
			case "--help":
			case "-h":
				process.stdout.write(
					"usage: pi-durable-tui [--continue|-c] [--session ID] [--provider P --model M] [--no-extensions|-ne] [--with-extensions] [-e PATH]... [--list] [--version|-v]\n" +
						"       pi-durable-tui -p [prompt] [--mode text|json] [--session ID] [--provider P --model M] [-e PATH]...\n",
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
class DurableTuiInteractiveMode extends InteractiveMode {
	private readonly skipUpdateCheck: boolean;

	constructor(runtimeHost: AgentSessionRuntime, options: InteractiveModeOptions, skipUpdateCheck: boolean) {
		super(runtimeHost, options);
		this.skipUpdateCheck = skipUpdateCheck;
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
}

const rawArgv = process.argv.slice(2);
// Version takes precedence over every other mode and must not touch sessions,
// extensions, or the network.
if (parseUpstreamArgs(rawArgv).version) {
	process.stdout.write(`pi-durable-tui ${VERSION}\n`);
	process.exit(0);
}
const entry = resolveEntryDecision(await parsePrintArgs(rawArgv));
const cwd = realpathSync(process.cwd());
// Carry pre-rename sessions (durable-p1-sessions) over before anything reads
// the sessions root — --list, clean boots, and full-mode boots all attach.
migrateLegacySessionsRoot();

let bootFlags: DurableEntryFlags;
let printArgs: DurablePrintArgs | null = null;
if (entry.path === "print") {
	printArgs = entry.printArgs;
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

// --- startup extensions ------------------------------------------------------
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

const sessionFlags = {
	cwd,
	...(bootFlags.model === undefined
		? {}
		: { model: { ...(bootFlags.provider ? { provider: bootFlags.provider } : {}), model: bootFlags.model } }),
	// Only a filtered boot set asks upstream to skip settings packages; the
	// default with nothing disabled and --with-extensions leave it on.
	...(skipUpstreamExtensions ? { noExtensions: true } : {}),
	// The /sessions picker ships with the entry itself; explicit CLI paths
	// (and even --no-extensions) keep it loaded.
	//
	// Fork layer: resolve next to THIS module. Under `node --import source-resolver`
	// (the local launcher) the module is main.ts next to these .ts files; in the
	// released bundle it is durable-tui-runtime.js and the extensions are emitted
	// as sibling .js. Try the sibling of the running file first, then both
	// extensions, so one build artifact serves both layouts.
	extraExtensions: [
		...bootFlags.extraExtensions,
		...packageBootSources,
		resolveSiblingExtension("./sessions-extension"),
		resolveSiblingExtension("./extensions-manager"),
		resolveSiblingExtension("./activity-panel"),
		resolveSiblingExtension("./session-guard"),
	],
};
const tui = await createDurableTuiSession({
	...sessionFlags,
	continueSession: bootFlags.continueSession,
	...(bootFlags.sessionId === undefined ? {} : { sessionId: bootFlags.sessionId }),
});
// The /extensions command (jiti module) reaches back for append-only extension
// loading through this seam — objects cannot travel via process.env.
(globalThis as { __durableTui?: unknown }).__durableTui = {
	session: tui.session,
	appliedExtensionPaths: new Set(appliedExtensionSources),
};
setThemeJsonValidator(validateThemeJson);
initTheme(tui.services.settingsManager.getTheme(), true);
setCapabilityOverrides(tui.services.settingsManager.getTerminalCapabilityOverrides());
for (const diagnostic of tui.services.diagnostics) {
	if (diagnostic.type !== "info") console.error(`[durable-tui] ${diagnostic.type}: ${diagnostic.message}`);
}

// The real runtime factory: /new and the /sessions picker switch durable
// sessions through it (v0.4). The stock stable-session paths (/resume over
// JSONL, cross-store /fork and import) refuse with a clear error instead of
// silently creating an unrelated durable session.
// currentLocationId tracks the LIVE session across switches so the exit hint
// resumes what the user was last in, not the boot-time session.
let currentLocationId = tui.locationId;
// InteractiveMode's quit path ends in process.exit(0), so a finally block
// would never run. Node runs synchronous "exit" listeners on process.exit —
// that's our only reliable hook for the resume hint. Print mode keeps stdout
// for the response only.
if (printArgs === null) {
	process.on("exit", () => {
		printResumeHint(currentLocationId);
	});
}
const runtimeFactory: CreateAgentSessionRuntimeFactory = async (options) => {
	const reason = options.sessionStartEvent?.reason;
	if (reason === "resume") {
		const file = options.sessionManager.getSessionFile();
		const id = durableIdFromCarrierPath(file ?? "", options.cwd);
		if (id === undefined) {
			throw new Error(
				"durable-tui: switching to non-durable sessions is not supported here — use /sessions to pick a durable session",
			);
		}
		const next = await createDurableTuiSession({ ...sessionFlags, continueSession: false, sessionId: id });
		currentLocationId = next.locationId;
		return toRuntimeResult(next);
	}
	if (reason === "fork") {
		throw new Error("durable-tui: cross-store fork is not supported yet (planned)");
	}
	// "new": a fresh durable session directory.
	const next = await createDurableTuiSession({ ...sessionFlags, continueSession: false });
	currentLocationId = next.locationId;
	return toRuntimeResult(next);
};
const runtime = new AgentSessionRuntime(tui.session, tui.services, runtimeFactory);
if (printArgs !== null) {
	process.exitCode = await runDurablePrintMode(runtime, printArgs.options);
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
		);
		await interactiveMode.run();
	} finally {
		await tui.close();
		stopThemeWatcher();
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
