// Print-mode entry for durable-tui: parse upstream print-mode arguments and
// run one non-interactive turn through upstream runPrintMode on the durable
// AgentSessionRuntime.
//
// Wiring in packages/coding-agent/src/experimental/durable-tui/main.ts:
// - Before parsing interactive flags (`parseArgs(process.argv.slice(2))`),
//   call `const entry = resolveEntryDecision(await parsePrintArgs(process.argv.slice(2)))`.
// - When `entry.path === "print"`, skip the interactive arg parser and build the
//   durable session/runtime from `entry.printArgs.parsed` via `entry.flags` with
//   the same session/extension mapping as the interactive path, then construct
//   `runtime` as usual.
// - After `const runtime = new AgentSessionRuntime(...)` and before
//   `new InteractiveMode(...)`, run
//   `process.exitCode = await runDurablePrintMode(runtime, entry.printArgs.options);`
//   followed by `await tui.close(); stopThemeWatcher();` and skip
//   InteractiveMode. runPrintMode disposes runtimeHost itself in its finally.

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type Args, parseArgs } from "../../cli/args.ts";
import { processFileArguments } from "../../cli/file-processor.ts";
import { buildInitialMessage } from "../../cli/initial-message.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { type PrintModeOptions, runPrintMode } from "../../modes/print-mode.ts";

/** Structured result of a print-mode argv parse. */
export interface DurablePrintArgs {
	/** Options ready for runPrintMode on the durable runtime. */
	options: PrintModeOptions;
	/** Upstream parse result for session and runtime setup flags. */
	parsed: Args;
	/** True when --with-extensions was passed; upstream parseArgs does not know it. */
	withExtensions: boolean;
}

/** Session and extension boot flags shared by the interactive and print paths. */
export interface DurableEntryFlags {
	continueSession: boolean;
	sessionId: string | undefined;
	provider: string | undefined;
	model: string | undefined;
	noExtensions: boolean;
	withExtensions: boolean;
	extraExtensions: string[];
}

/** Which entry path main.ts takes for the current argv. */
export type DurableEntryDecision =
	| { path: "interactive" }
	| { path: "print"; printArgs: DurablePrintArgs; flags: DurableEntryFlags };

/** Chooses print mode only when parsePrintArgs found print-mode arguments. */
export function resolveEntryDecision(printArgs: DurablePrintArgs | null): DurableEntryDecision {
	if (printArgs === null) return { path: "interactive" };
	return { path: "print", printArgs, flags: printEntryFlags(printArgs.parsed, printArgs.withExtensions) };
}

/** Maps upstream parsed flags to the durable session's boot flags. */
export function printEntryFlags(parsed: Args, withExtensions: boolean): DurableEntryFlags {
	return {
		continueSession: parsed.continue === true,
		sessionId: parsed.session ?? parsed.sessionId,
		provider: parsed.provider,
		model: parsed.model,
		noExtensions: parsed.noExtensions === true,
		withExtensions,
		extraExtensions: parsed.extensions ?? [],
	};
}

/**
 * Resolve a sibling extension beside the running entry module, trying `.ts`
 * then `.js`. fileURLToPath decodes spaces and non-ASCII characters in the
 * install path.
 */
export function resolveSiblingExtensionPath(
	relativeBase: string,
	moduleUrl: string | URL,
	exists: (path: string) => boolean = existsSync,
): string {
	for (const extension of [".ts", ".js"]) {
		const candidate = fileURLToPath(new URL(`${relativeBase}${extension}`, moduleUrl));
		if (exists(candidate)) return candidate;
	}
	throw new Error(`durable-tui: cannot locate the bundled extension ${relativeBase}.{ts,js}`);
}

/** Pull --with-extensions out of argv before upstream parsing; stop at `--`. */
function splitWithExtensions(argv: readonly string[]): { argv: string[]; withExtensions: boolean } {
	const remaining: string[] = [];
	let withExtensions = false;
	let afterDoubleDash = false;
	for (const arg of argv) {
		if (!afterDoubleDash && arg === "--") afterDoubleDash = true;
		if (!afterDoubleDash && arg === "--with-extensions") {
			withExtensions = true;
			continue;
		}
		remaining.push(arg);
	}
	return { argv: remaining, withExtensions };
}

/**
 * Parse argv for print mode (`-p`, `--print`, or `--mode json`).
 * Returns null for interactive and rpc invocations so the caller keeps its
 * own flag handling.
 */
export async function parsePrintArgs(argv: readonly string[]): Promise<DurablePrintArgs | null> {
	const split = splitWithExtensions(argv);
	const parsed = parseArgs(split.argv);
	if (parsed.version) return null;
	if (parsed.mode === "rpc") return null;
	if (!parsed.print && parsed.mode !== "json") return null;

	let fileText: string | undefined;
	let fileImages: PrintModeOptions["initialImages"];
	if (parsed.fileArgs.length > 0) {
		const processed = await processFileArguments(parsed.fileArgs, { autoResizeImages: false });
		fileText = processed.text;
		fileImages = processed.images;
	}
	// buildInitialMessage shifts parsed.messages; give it a copy so the
	// caller's parsed flags keep every message.
	const messageInput: Args = { ...parsed, messages: [...parsed.messages] };
	const { initialMessage, initialImages } = buildInitialMessage({
		parsed: messageInput,
		...(fileText === undefined ? {} : { fileText }),
		...(fileImages === undefined ? {} : { fileImages }),
	});
	return {
		options: {
			mode: parsed.mode === "json" ? "json" : "text",
			...(initialMessage === undefined ? {} : { initialMessage }),
			messages: messageInput.messages,
			...(initialImages === undefined ? {} : { initialImages }),
		},
		parsed,
		withExtensions: split.withExtensions,
	};
}

/**
 * Run upstream print mode on the durable runtime and always resolve to an
 * exit code; unexpected errors (for example a disposal failure) map to 1.
 */
export async function runDurablePrintMode(
	runtimeHost: AgentSessionRuntime,
	options: PrintModeOptions,
): Promise<number> {
	try {
		return await runPrintMode(runtimeHost, options);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`durable-tui: print mode failed: ${message}`);
		return 1;
	}
}
