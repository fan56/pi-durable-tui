// Fatal switch teardown finisher (fork layer): one synchronous finisher ends
// the process on the switch host's fatal error in every entry mode.
//
// Covers the review failure scenarios:
//   - the interactive mode registers the switch host handler in production and
//     reportFatalSwitchTeardown reaches the shared finisher (previously the
//     handler was only registered by tests, so the TUI stayed on the disposed
//     session and the exit code was silently dropped);
//   - the finish is synchronous and one-shot: terminal restore, fs.writeSync
//     guidance, best-effort cleanup, exit(1) — no second chain, no truncated
//     guidance, no crash-log entry;
//   - print/RPC entry points (the wrapped runtime switch methods) finish the
//     process instead of answering a protocol request over a disposed session,
//     while non-fatal errors keep propagating unchanged.

import { beforeEach, describe, expect, test, vi } from "vitest";
import {
	createFatalSwitchTeardownFinisher,
	type FatalSwitchTeardownFinisher,
	guardSessionSwitchMethods,
	installFatalSwitchTeardownFinisher,
	isFatalSwitchTeardownError,
	type SessionSwitchingRuntime,
} from "../src/experimental/durable-tui/fatal-switch-teardown.ts";
import { DurableTuiInteractiveMode } from "../src/experimental/durable-tui/main.ts";
import {
	FATAL_SWITCH_TEARDOWN_ERROR_CODE,
	FATAL_SWITCH_TEARDOWN_MARKER,
	fatalSwitchTeardownError,
	reportFatalSwitchTeardown,
} from "../src/experimental/durable-tui/session-switch-host.ts";

function makeFatalMessage(): string {
	return fatalSwitchTeardownError(
		"fork",
		new Error("switch failed"),
		{ locationId: "20260101t00-000000-00000000-0000-0000-0000-000000000000" } as Parameters<
			typeof fatalSwitchTeardownError
		>[2],
		new Error("restore failed"),
	).message;
}

function makeFatalError(): Error {
	const error = new Error(makeFatalMessage());
	return Object.assign(error, { code: FATAL_SWITCH_TEARDOWN_ERROR_CODE, locationId: "loc-1" });
}

const flushMacrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

describe("createFatalSwitchTeardownFinisher", () => {
	test("finishes synchronously in order: stop, guidance write, background cleanup, exit 1", () => {
		const events: string[] = [];
		const finisher = createFatalSwitchTeardownFinisher({
			fd: 1,
			stop: () => events.push("stop"),
			stopBackground: () => events.push("background"),
			writeSync: (fd, text) => events.push(`write:${fd}:${text}`),
			exit: (code) => events.push(`exit:${code}`),
		});
		const message = makeFatalMessage();
		finisher.finish(message);
		expect(events).toEqual(["stop", `write:1:${message}\n`, "background", "exit:1"]);
	});

	test("is one-shot: a second fatal report neither writes nor exits again", () => {
		const writeSync = vi.fn();
		const exit = vi.fn();
		const finisher = createFatalSwitchTeardownFinisher({ stop: vi.fn(), writeSync, exit });
		finisher.finish("first fatal");
		finisher.finish("second fatal");
		expect(writeSync).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(1);
	});

	test("falls back to the other fd when the primary write fails", () => {
		const writes: string[] = [];
		const finisher = createFatalSwitchTeardownFinisher({
			fd: 1,
			writeSync: (fd, text) => {
				if (fd === 1) throw new Error("EPIPE");
				writes.push(`${fd}:${text}`);
			},
			exit: vi.fn(),
		});
		finisher.finish("guidance");
		expect(writes).toEqual(["2:guidance\n"]);
	});

	test("print/RPC modes write the guidance to stderr (fd 2)", () => {
		const writeSync = vi.fn();
		const finisher = createFatalSwitchTeardownFinisher({ fd: 2, writeSync, exit: vi.fn() });
		finisher.finish("guidance");
		expect(writeSync).toHaveBeenCalledWith(2, "guidance\n");
	});

	test("swallows stop and background cleanup failures and still exits non-zero", () => {
		const exit = vi.fn();
		const finisher = createFatalSwitchTeardownFinisher({
			stop: () => {
				throw new Error("stop failed");
			},
			stopBackground: () => {
				throw new Error("background failed");
			},
			writeSync: vi.fn(),
			exit,
		});
		expect(() => finisher.finish("guidance")).not.toThrow();
		expect(exit).toHaveBeenCalledWith(1);
	});

	test("dispose marks the finisher spent without exiting", () => {
		const exit = vi.fn();
		const writeSync = vi.fn();
		const finisher = createFatalSwitchTeardownFinisher({ writeSync, exit });
		finisher.dispose();
		finisher.finish("late fatal report after a normal stop");
		expect(exit).not.toHaveBeenCalled();
		expect(writeSync).not.toHaveBeenCalled();
	});
});

describe("production fatal handler registration", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	test("reportFatalSwitchTeardown reaches the registered finisher with the guidance", async () => {
		const events: string[] = [];
		const finisher: FatalSwitchTeardownFinisher = createFatalSwitchTeardownFinisher({
			stop: () => events.push("stop"),
			stopBackground: () => events.push("background"),
			writeSync: (fd, text) => events.push(`write:${fd}:${text}`),
			exit: (code) => events.push(`exit:${code}`),
		});
		const unregister = installFatalSwitchTeardownFinisher(finisher.finish);
		const message = makeFatalMessage();
		try {
			reportFatalSwitchTeardown(message);
			await flushMacrotask();
		} finally {
			unregister();
		}
		expect(events).toEqual(["stop", `write:1:${message}\n`, "background", "exit:1"]);
	});

	test("after unregistering, the fatal report falls back to console.error and exit code 1", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const exitCodeBefore = process.exitCode;
		const finish = vi.fn();
		const unregister = installFatalSwitchTeardownFinisher(finish);
		unregister();
		try {
			reportFatalSwitchTeardown("durable-tui: fatal guidance");
			await flushMacrotask();
			expect(finish).not.toHaveBeenCalled();
			expect(consoleError).toHaveBeenCalledWith("durable-tui: fatal guidance");
			expect(process.exitCode).toBe(1);
		} finally {
			consoleError.mockRestore();
			process.exitCode = exitCodeBefore;
		}
	});
});

describe("guardSessionSwitchMethods", () => {
	const methodNames = ["switchSession", "newSession", "fork", "importFromJsonl"] as const;

	function makeRuntime(overrides: Record<string, unknown> = {}): SessionSwitchingRuntime {
		return {
			switchSession: vi.fn(async () => ({ cancelled: false })),
			newSession: vi.fn(async () => ({ cancelled: false })),
			fork: vi.fn(async () => ({ cancelled: false })),
			importFromJsonl: vi.fn(async () => ({ cancelled: false })),
			...overrides,
		} as unknown as SessionSwitchingRuntime;
	}

	/** Call a wrapped switch method through a deliberately argument-less view (the fakes ignore arguments). */
	const callMethod = (runtime: SessionSwitchingRuntime, name: (typeof methodNames)[number]): Promise<unknown> =>
		(runtime[name] as unknown as () => Promise<unknown>)();

	test.each(methodNames)("finishes the process when %s throws the fatal teardown error", async (name) => {
		const finish = vi.fn();
		const fatal = makeFatalError();
		const runtime = makeRuntime({ [name]: vi.fn(async () => Promise.reject(fatal)) });
		guardSessionSwitchMethods(runtime, finish);
		await expect(callMethod(runtime, name)).rejects.toBe(fatal);
		expect(finish).toHaveBeenCalledTimes(1);
		expect(finish).toHaveBeenCalledWith(fatal.message);
	});

	test.each(methodNames)("keeps non-fatal %s errors propagating without finishing", async (name) => {
		const finish = vi.fn();
		const failure = new Error("ordinary switch failure");
		const runtime = makeRuntime({ [name]: vi.fn(async () => Promise.reject(failure)) });
		guardSessionSwitchMethods(runtime, finish);
		await expect(callMethod(runtime, name)).rejects.toBe(failure);
		expect(finish).not.toHaveBeenCalled();
	});

	test.each(methodNames)("passes %s results through untouched", async (name) => {
		const finish = vi.fn();
		const runtime = makeRuntime();
		guardSessionSwitchMethods(runtime, finish);
		const result = await callMethod(runtime, name);
		expect(result).toEqual({ cancelled: false });
		expect(finish).not.toHaveBeenCalled();
	});
});

describe("isFatalSwitchTeardownError", () => {
	test("recognizes the switch host's fatal error by code", () => {
		expect(isFatalSwitchTeardownError(makeFatalError())).toBe(true);
	});

	test("does not treat ordinary errors as fatal", () => {
		expect(isFatalSwitchTeardownError(new Error("ordinary failure"))).toBe(false);
		expect(isFatalSwitchTeardownError(undefined)).toBe(false);
	});
});

describe("DurableTuiInteractiveMode fatal wiring", () => {
	test("showError routes the fatal teardown message to the shared finisher", () => {
		const finish = vi.fn();
		const self = { fatalFinisher: { finish } };
		const showError = Reflect.get(DurableTuiInteractiveMode.prototype, "showError") as (
			this: unknown,
			message: string,
		) => void;
		const message = makeFatalMessage();
		showError.call(self, message);
		expect(finish).toHaveBeenCalledTimes(1);
		expect(finish).toHaveBeenCalledWith(message);
	});

	test("stop unregisters the switch host's fatal handler", async () => {
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		const exitCodeBefore = process.exitCode;
		const unregister = installFatalSwitchTeardownFinisher(() => {
			throw new Error("handler must be unregistered by stop");
		});
		const self = {
			unregisterFatalTeardown: unregister,
			disposeActiveSelector: () => undefined,
			settingsManager: { getShowTerminalProgress: () => false, getFullscreenExitOutput: () => "transcript" },
			clearStatusIndicator: () => undefined,
			themeController: { disableAutoSync: () => undefined },
			clearExtensionTerminalInputListeners: () => undefined,
			footer: { dispose: () => undefined },
			footerDataProvider: { dispose: () => undefined },
			unsubscribe: undefined,
			isInitialized: false,
			unregisterSignalHandlers: () => undefined,
		};
		const stop = Reflect.get(DurableTuiInteractiveMode.prototype, "stop") as (this: unknown) => void;
		try {
			stop.call(self);
			reportFatalSwitchTeardown("durable-tui: fatal guidance after stop");
			await flushMacrotask();
			expect(consoleError).toHaveBeenCalledWith("durable-tui: fatal guidance after stop");
			expect(process.exitCode).toBe(1);
		} finally {
			consoleError.mockRestore();
			process.exitCode = exitCodeBefore;
		}
	});
});

// Marker import guard: the guidance text and the code stay coupled to the
// switch host's constants.
describe("guidance text contract", () => {
	test("the fatal message carries the marker, the recovery steps, and the error code", () => {
		const error = fatalSwitchTeardownError(
			"fork",
			new Error("switch failed"),
			{ locationId: "loc-1" } as Parameters<typeof fatalSwitchTeardownError>[2],
			new Error("restore failed"),
		);
		expect(error.message).toContain(FATAL_SWITCH_TEARDOWN_MARKER);
		expect(error.message).toContain("--session loc-1");
		expect(error.message).toContain("No data was lost");
		expect((error as Error & { code?: unknown }).code).toBe(FATAL_SWITCH_TEARDOWN_ERROR_CODE);
	});
});
