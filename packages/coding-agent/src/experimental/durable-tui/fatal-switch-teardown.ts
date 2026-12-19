// durable-tui: the shared synchronous finisher for fatal switch teardowns
// (a switch failed after teardown AND restoring the previous session failed
// too — session-switch-host.ts raises it). Every entry mode ends the process
// through this one finisher:
//   - interactive: the TUI registers it (setFatalSwitchTeardownHandler) and
//     its showError override reaches it when upstream handleFatalRuntimeError
//     surfaces the fatal message;
//   - print/RPC: main.ts registers it and wraps the runtime's switch methods
//     so a fatal error thrown by the factory never turns into a protocol
//     response over a disposed session.
// The finisher is deliberately synchronous: restore the terminal, write the
// guidance with fs.writeSync (an async write could be truncated by the
// process.exit that must follow), then exit non-zero. Exiting inside showError
// also keeps upstream's post-showError work (recordCrash, a second stop, its
// own exit) from ever running, so this exit is not logged as a crash.

import { writeSync } from "node:fs";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { FATAL_SWITCH_TEARDOWN_ERROR_CODE, setFatalSwitchTeardownHandler } from "./session-switch-host.ts";

/** Exit code used for every fatal switch-teardown exit. */
export const FATAL_SWITCH_TEARDOWN_EXIT_CODE = 1;

/**
 * True when an error is the switch host's fatal teardown error, recognized by
 * its `code` (the message text alone is not a reliable identifier, and the
 * factory always raises it with the code attached).
 */
export function isFatalSwitchTeardownError(error: unknown): boolean {
	if (error instanceof Error && (error as { readonly code?: unknown }).code === FATAL_SWITCH_TEARDOWN_ERROR_CODE) {
		return true;
	}
	return false;
}

/** Message text for the guidance write: the switch host's self-describing message. */
export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export interface FatalSwitchTeardownFinisherOptions {
	/**
	 * fd for the guidance write: stdout (1) for the interactive TUI, stderr (2)
	 * for print/RPC where the protocol owns stdout.
	 */
	fd?: number;
	/** Restore the terminal (interactive TUI stop path); must be synchronous. */
	stop?: () => void;
	/** Best-effort background cleanup (theme watcher); must be synchronous. */
	stopBackground?: () => void;
	/** Synchronous fd write; injectable for tests. */
	writeSync?: (fd: number, text: string) => void;
	/** Process exit; injectable for tests. */
	exit?: (code: number) => void;
}

export interface FatalSwitchTeardownFinisher {
	/** Finish the process once; later calls are no-ops. */
	finish: (message: string) => void;
	/** Mark the finisher spent without exiting (idempotent; used on normal stops). */
	dispose: () => void;
}

/**
 * Build the one-shot fatal exit: restore the terminal first (stop() is
 * synchronous), write the guidance with fs.writeSync on the configured fd
 * (falling back to the other fd when the first write fails, e.g. EPIPE), do
 * the best-effort background cleanup, then exit(1). The one-shot flag keeps
 * concurrent entries (showError and the deferred reportFatalSwitchTeardown
 * handler) from racing into a double exit.
 */
export function createFatalSwitchTeardownFinisher(
	options: FatalSwitchTeardownFinisherOptions = {},
): FatalSwitchTeardownFinisher {
	let spent = false;
	const write =
		options.writeSync ??
		((fd: number, text: string): void => {
			writeSync(fd, text);
		});
	const exit =
		options.exit ??
		((code: number): void => {
			process.exit(code);
		});
	const primaryFd = options.fd ?? 1;
	const finish = (message: string): void => {
		if (spent) return;
		spent = true;
		try {
			options.stop?.();
		} catch (stopError) {
			console.error("[durable-tui] fatal teardown terminal restore failed:", stopError);
		}
		const text = `${message}\n`;
		const fallbackFd = primaryFd === 1 ? 2 : 1;
		try {
			write(primaryFd, text);
		} catch {
			try {
				write(fallbackFd, text);
			} catch {
				// Nothing is left to write on; still exit non-zero below.
			}
		}
		try {
			options.stopBackground?.();
		} catch (backgroundError) {
			console.error("[durable-tui] fatal teardown background cleanup failed:", backgroundError);
		}
		exit(FATAL_SWITCH_TEARDOWN_EXIT_CODE);
	};
	return {
		finish,
		dispose: (): void => {
			spent = true;
		},
	};
}

/**
 * Register the fatal finisher as the switch host's teardown handler (the
 * session guard's reportFatalSwitchTeardown path). Returns the unregister
 * closure the caller must invoke on teardown to avoid a stale handler.
 */
export function installFatalSwitchTeardownFinisher(finish: (message: string) => void): () => void {
	setFatalSwitchTeardownHandler(finish);
	return () => {
		setFatalSwitchTeardownHandler(undefined);
	};
}

/** The runtime's session-switching methods that can raise a fatal teardown. */
export interface SessionSwitchingRuntime {
	switchSession: AgentSessionRuntime["switchSession"];
	newSession: AgentSessionRuntime["newSession"];
	fork: AgentSessionRuntime["fork"];
	importFromJsonl: AgentSessionRuntime["importFromJsonl"];
}

/**
 * Wrap the runtime's switch methods so a fatal switch teardown is finished
 * centrally in every mode (interactive, print, RPC): /tree's guard, /fork,
 * /clone, /new, ctx.fork, ctx.clone, /resume's missing-cwd retry, and RPC's
 * new_session/switch/fork commands all funnel through these methods. A fatal
 * error reaches the finisher (which exits); everything else — including the
 * factory's successful fallback restore — propagates exactly as before.
 */
export function guardSessionSwitchMethods<T extends SessionSwitchingRuntime>(
	runtime: T,
	finish: (message: string) => void,
): void {
	runtime.switchSession = guardSwitchMethod(runtime.switchSession.bind(runtime), finish);
	runtime.newSession = guardSwitchMethod(runtime.newSession.bind(runtime), finish);
	runtime.fork = guardSwitchMethod(runtime.fork.bind(runtime), finish);
	runtime.importFromJsonl = guardSwitchMethod(runtime.importFromJsonl.bind(runtime), finish);
}

function guardSwitchMethod<A extends unknown[], R>(
	method: (...args: A) => Promise<R>,
	finish: (message: string) => void,
): (...args: A) => Promise<R> {
	return async (...args: A): Promise<R> => {
		try {
			return await method(...args);
		} catch (error) {
			if (isFatalSwitchTeardownError(error)) {
				finish(messageOf(error));
			}
			throw error;
		}
	};
}
