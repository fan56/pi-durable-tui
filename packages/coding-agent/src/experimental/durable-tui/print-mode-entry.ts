// Non-interactive entry for durable-tui: parse upstream print/rpc-mode
// arguments and run them through upstream runPrintMode / runRpcMode on the
// durable AgentSessionRuntime.
//
// Wiring in packages/coding-agent/src/experimental/durable-tui/main.ts:
// - Before parsing interactive flags (`parseArgs(process.argv.slice(2))`),
//   call `const entry = resolveEntryDecision(await parsePrintArgs(process.argv.slice(2)))`.
// - When `entry.path === "print"` or `"rpc"`, skip the interactive arg parser
//   and build the durable session/runtime from `entry.flags` with the same
//   session/extension mapping as the interactive path.
// - After `const runtime = new AgentSessionRuntime(...)` and before
//   `new InteractiveMode(...)`, run
//   `process.exitCode = await runDurablePrintMode(runtime, entry.printArgs.options);`
//   or `process.exitCode = await runDurableRpcMode(runtime);`, followed by
//   `await tui.close(); stopThemeWatcher();` and skip InteractiveMode.
// - runPrintMode disposes runtimeHost itself in its finally; runRpcMode binds
//   the RPC ExtensionUIContext on the session and disposes runtimeHost on
//   shutdown (stdin EOF or signal).

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import { type Args, parseArgs } from "../../cli/args.ts";
import { processFileArguments } from "../../cli/file-processor.ts";
import { buildInitialMessage } from "../../cli/initial-message.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { type PrintModeOptions, runPrintMode } from "../../modes/print-mode.ts";
import { runRpcMode } from "../../modes/rpc/rpc-mode.ts";
import type { DurableTuiSeam } from "./session-import-types.ts";

/** Structured result of a print-mode argv parse. */
export interface DurablePrintArgs {
	kind: "print";
	/** Options ready for runPrintMode on the durable runtime. */
	options: PrintModeOptions;
	/** Upstream parse result for session and runtime setup flags. */
	parsed: Args;
	/** True when --with-extensions was passed; upstream parseArgs does not know it. */
	withExtensions: boolean;
}

/** Structured result of an rpc-mode argv parse. */
export interface DurableRpcArgs {
	kind: "rpc";
	/** Upstream parse result for session and runtime setup flags. */
	parsed: Args;
	/** True when --with-extensions was passed; upstream parseArgs does not know it. */
	withExtensions: boolean;
}

/** Non-interactive invocation parsed from argv. */
export type DurableEntryArgs = DurablePrintArgs | DurableRpcArgs;

/** Session and extension boot flags shared by the interactive and print paths. */
export interface DurableEntryFlags {
	continueSession: boolean;
	sessionId: string | undefined;
	provider: string | undefined;
	model: string | undefined;
	noExtensions: boolean;
	withExtensions: boolean;
	extraExtensions: string[];
	systemPrompt: string | undefined;
	appendSystemPrompt: string[];
}

/** Which entry path main.ts takes for the current argv. */
export type DurableEntryDecision =
	| { path: "interactive" }
	| { path: "print"; printArgs: DurablePrintArgs; flags: DurableEntryFlags }
	| { path: "rpc"; rpcArgs: DurableRpcArgs; flags: DurableEntryFlags };

/** Chooses a non-interactive entry only when parseArgs found print/rpc arguments. */
export function resolveEntryDecision(entryArgs: DurableEntryArgs | null): DurableEntryDecision {
	if (entryArgs === null) return { path: "interactive" };
	const flags = printEntryFlags(entryArgs.parsed, entryArgs.withExtensions);
	if (entryArgs.kind === "rpc") return { path: "rpc", rpcArgs: entryArgs, flags };
	return { path: "print", printArgs: entryArgs, flags };
}

/**
 * Upstream main.ts rejects @file arguments for RPC mode before any boot;
 * mirror the check here (same message and exit code) so the durable entry
 * errors the same way instead of silently dropping the files. Print mode
 * accepts @file content, so the guard is rpc-only.
 */
export function rejectRpcFileArgs(decision: DurableEntryDecision): void {
	if (decision.path !== "rpc" || decision.rpcArgs.parsed.fileArgs.length === 0) return;
	console.error(chalk.red("Error: @file arguments are not supported in RPC mode"));
	process.exit(1);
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
		systemPrompt: parsed.systemPrompt,
		appendSystemPrompt: parsed.appendSystemPrompt ?? [],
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
 * Parse argv for print mode (`-p`, `--print`, or `--mode json`) or rpc mode
 * (`--mode rpc`, which wins over -p like upstream resolveAppMode).
 * Returns null for interactive and --version invocations.
 */
export async function parsePrintArgs(argv: readonly string[]): Promise<DurableEntryArgs | null> {
	const split = splitWithExtensions(argv);
	const parsed = parseArgs(split.argv);
	if (parsed.version) return null;
	if (parsed.mode === "rpc") {
		return { kind: "rpc", parsed, withExtensions: split.withExtensions };
	}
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
		kind: "print",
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

/**
 * Wrap `runtimeHost.dispose` so it also awaits the durable facade's async
 * close (watch.stop, harness.close, envs.cleanup). Upstream runRpcMode's
 * shutdown() calls `await runtimeHost.dispose()` and then `process.exit()`,
 * so the session dispose override's fire-and-forget `void closeDurable()`
 * would be cut off mid-flight. The facade close is idempotent (memoized
 * promise), so awaiting it here only waits for what dispose already started.
 */
export function ensureDurableCloseOnDispose(runtimeHost: AgentSessionRuntime): void {
	const upstreamDispose = runtimeHost.dispose.bind(runtimeHost);
	runtimeHost.dispose = async (): Promise<void> => {
		await upstreamDispose();
		const current = (globalThis as { __durableTui?: Partial<DurableTuiSeam> }).__durableTui?.current;
		if (current !== undefined) await current.close();
	};
}

/**
 * Run upstream RPC mode on the durable runtime. Upstream runRpcMode binds the
 * RPC ExtensionUIContext (mode "rpc") on the session, serves JSONL stdin/stdout,
 * and disposes runtimeHost on stdin EOF or a shutdown signal. Unexpected
 * startup errors map to exit code 1 after best-effort disposal.
 */
export async function runDurableRpcMode(runtimeHost: AgentSessionRuntime): Promise<number> {
	ensureDurableCloseOnDispose(runtimeHost);
	try {
		return await runRpcMode(runtimeHost);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`durable-tui: rpc mode failed: ${message}`);
		try {
			await runtimeHost.dispose();
		} catch (disposeError: unknown) {
			const disposeMessage = disposeError instanceof Error ? disposeError.message : String(disposeError);
			console.error(`durable-tui: rpc mode dispose failed: ${disposeMessage}`);
		}
		return 1;
	}
}
