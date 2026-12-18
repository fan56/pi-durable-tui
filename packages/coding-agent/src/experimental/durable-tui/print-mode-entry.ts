// Print-mode entry for durable-tui: parse upstream print-mode arguments and
// run one non-interactive turn through upstream runPrintMode on the durable
// AgentSessionRuntime.
//
// Wiring in packages/coding-agent/src/experimental/durable-tui/main.ts:
// - Before parsing interactive flags (`parseArgs(process.argv.slice(2))`),
//   call `const printArgs = await parsePrintArgs(process.argv.slice(2));`.
// - When `printArgs !== null`, skip the interactive arg parser and build the
//   durable session/runtime from `printArgs.parsed` with the same sessionFlags
//   mapping (provider/model, noExtensions, extensions, continue,
//   session/sessionId), then construct `runtime` as usual.
// - After `const runtime = new AgentSessionRuntime(...)` and before
//   `new InteractiveMode(...)`, run
//   `process.exitCode = await runDurablePrintMode(runtime, printArgs.options);`
//   followed by `await tui.close(); stopThemeWatcher();` and skip
//   InteractiveMode. runPrintMode disposes runtimeHost itself in its finally.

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
}

/**
 * Parse argv for print mode (`-p`, `--print`, or `--mode json`).
 * Returns null for interactive and rpc invocations so the caller keeps its
 * own flag handling.
 */
export async function parsePrintArgs(argv: readonly string[]): Promise<DurablePrintArgs | null> {
	const parsed = parseArgs([...argv]);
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
