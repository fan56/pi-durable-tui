import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { restoreStdout } from "../src/core/output-guard.ts";
import {
	ensureDurableCloseOnDispose,
	parsePrintArgs,
	printEntryFlags,
	rejectRpcFileArgs,
	resolveEntryDecision,
	runDurableRpcMode,
} from "../src/experimental/durable-tui/print-mode-entry.ts";

function createFakeRuntimeHost(order: string[]) {
	const session = {
		subscribe: vi.fn(() => {
			order.push("subscribe");
			return () => {};
		}),
		agent: { subscribe: vi.fn(() => () => {}) },
		bindExtensions: vi.fn(async (_bindings: Record<string, unknown>) => {
			order.push("bindExtensions");
		}),
		isIdle: true,
	};
	const runtimeHost = {
		session,
		newSession: vi.fn(async () => undefined),
		fork: vi.fn(async () => ({ cancelled: false, selectedText: "" })),
		switchSession: vi.fn(async () => ({ cancelled: false })),
		dispose: vi.fn(async () => {
			order.push("dispose");
		}),
		takeUnreportedDiagnostics: vi.fn(() => []),
		setRebindSession: vi.fn(() => {
			order.push("setRebindSession");
		}),
	};
	return { runtimeHost, session };
}

afterEach(() => {
	vi.restoreAllMocks();
	restoreStdout();
});

describe("parsePrintArgs rpc mode", () => {
	it("recognizes --mode rpc without an interactive or print prompt", async () => {
		const result = await parsePrintArgs(["--mode", "rpc"]);
		expect(result?.kind).toBe("rpc");
		expect(result?.parsed.mode).toBe("rpc");
		expect(result?.withExtensions).toBe(false);
	});

	it("keeps upstream flags and --with-extensions out of unknownFlags", async () => {
		const result = await parsePrintArgs([
			"--mode",
			"rpc",
			"--provider",
			"openai",
			"--model",
			"gpt-4o-mini",
			"--session",
			"sess-1",
			"--with-extensions",
		]);
		expect(result?.kind).toBe("rpc");
		expect(result?.parsed.provider).toBe("openai");
		expect(result?.parsed.model).toBe("gpt-4o-mini");
		expect(result?.parsed.session).toBe("sess-1");
		expect(result?.parsed.unknownFlags.size).toBe(0);
		expect(result?.withExtensions).toBe(true);
	});

	it("prefers rpc over -p when both are present", async () => {
		const result = await parsePrintArgs(["-p", "--mode", "rpc", "hi"]);
		expect(result?.kind).toBe("rpc");
		expect(result?.parsed.print).toBe(true);
		expect(result?.parsed.messages).toEqual(["hi"]);
	});

	it("routes rpc decisions to the rpc entry with boot flags", async () => {
		const rpcArgs = await parsePrintArgs([
			"--mode",
			"rpc",
			"--continue",
			"--session",
			"sess-2",
			"--no-extensions",
			"--with-extensions",
			"-e",
			"./ext.ts",
		]);
		const decision = resolveEntryDecision(rpcArgs);
		expect(decision).toEqual({
			path: "rpc",
			rpcArgs,
			flags: {
				continueSession: true,
				sessionId: "sess-2",
				provider: undefined,
				model: undefined,
				noExtensions: true,
				withExtensions: true,
				extraExtensions: ["./ext.ts"],
				systemPrompt: undefined,
				appendSystemPrompt: [],
			},
		});
	});

	it("maps rpc boot flags with printEntryFlags", async () => {
		const rpcArgs = await parsePrintArgs(["--mode", "rpc", "--session-id", "sess-3", "--model", "sonnet"]);
		expect(rpcArgs?.kind).toBe("rpc");
		if (rpcArgs === undefined || rpcArgs === null) return;
		expect(printEntryFlags(rpcArgs.parsed, rpcArgs.withExtensions)).toEqual({
			continueSession: false,
			sessionId: "sess-3",
			provider: undefined,
			model: "sonnet",
			noExtensions: false,
			withExtensions: false,
			extraExtensions: [],
			systemPrompt: undefined,
			appendSystemPrompt: [],
		});
	});

	it("preserves @file arguments in the rpc parse for the entry guard", async () => {
		const rpcArgs = await parsePrintArgs(["--mode", "rpc", "@photo.png"]);
		expect(rpcArgs?.kind).toBe("rpc");
		expect(rpcArgs?.parsed.fileArgs).toEqual(["photo.png"]);
	});

	it("keeps plain @ mentions in the message text instead of fileArgs", async () => {
		const rpcArgs = await parsePrintArgs(["--mode", "rpc", "hello @bob not a file"]);
		expect(rpcArgs?.kind).toBe("rpc");
		expect(rpcArgs?.parsed.fileArgs).toEqual([]);
		expect(rpcArgs?.parsed.messages).toEqual(["hello @bob not a file"]);
	});
});

describe("rejectRpcFileArgs", () => {
	it("exits 1 with the upstream message when rpc mode gets @file arguments", async () => {
		const decision = resolveEntryDecision(await parsePrintArgs(["--mode", "rpc", "@photo.png"]));
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			throw new Error(`exit:${code}`);
		}) as never);

		expect(() => rejectRpcFileArgs(decision)).toThrow("exit:1");
		expect(exitSpy).toHaveBeenCalledWith(1);
		expect(errorSpy).toHaveBeenCalledWith(
			expect.stringContaining("Error: @file arguments are not supported in RPC mode"),
		);
	});

	it("keeps rpc mode running without @file arguments", async () => {
		const decision = resolveEntryDecision(await parsePrintArgs(["--mode", "rpc"]));
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

		expect(() => rejectRpcFileArgs(decision)).not.toThrow();
		expect(exitSpy).not.toHaveBeenCalled();
		expect(errorSpy).not.toHaveBeenCalled();
	});

	it("leaves print mode alone: @file content is accepted there", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-rpc-entry-"));
		try {
			const filePath = join(dir, "note.txt");
			writeFileSync(filePath, "file body");
			const decision = resolveEntryDecision(await parsePrintArgs(["-p", `@${filePath}`]));
			expect(decision.path).toBe("print");
			const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
			const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

			expect(() => rejectRpcFileArgs(decision)).not.toThrow();
			expect(exitSpy).not.toHaveBeenCalled();
			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does nothing for the interactive path", () => {
		const decision = resolveEntryDecision(null);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

		expect(() => rejectRpcFileArgs(decision)).not.toThrow();
		expect(exitSpy).not.toHaveBeenCalled();
		expect(errorSpy).not.toHaveBeenCalled();
	});
});

describe("runDurableRpcMode", () => {
	it("delegates to upstream rpc mode: binds the RPC UI context, serves, then disposes on stdin EOF", async () => {
		const order: string[] = [];
		const { runtimeHost, session } = createFakeRuntimeHost(order);
		const stdinEnd = new Set(process.stdin.listeners("end"));
		const stdinData = new Set(process.stdin.listeners("data"));
		const sigterm = new Set(process.listeners("SIGTERM"));
		const sighup = new Set(process.listeners("SIGHUP"));
		const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			order.push(`exit:${code ?? 0}`);
		}) as never);
		vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			void runDurableRpcMode(runtimeHost as unknown as AgentSessionRuntime);
			await vi.waitFor(() => expect(session.bindExtensions).toHaveBeenCalledTimes(1));
			const bindings = session.bindExtensions.mock.calls[0]?.[0] as {
				mode?: string;
				uiContext?: Record<string, unknown>;
				commandContextActions?: Record<string, unknown>;
			};
			expect(bindings.mode).toBe("rpc");
			expect(bindings.uiContext).toEqual(
				expect.objectContaining({
					select: expect.any(Function),
					confirm: expect.any(Function),
					input: expect.any(Function),
					notify: expect.any(Function),
				}),
			);
			expect(bindings.commandContextActions).toEqual(
				expect.objectContaining({
					newSession: expect.any(Function),
					fork: expect.any(Function),
					switchSession: expect.any(Function),
				}),
			);
			expect(order.slice(0, 3)).toEqual(["setRebindSession", "subscribe", "bindExtensions"]);

			await vi.waitFor(() => expect(process.stdin.listenerCount("end")).toBeGreaterThan(stdinEnd.size));
			process.stdin.emit("end");
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
			expect(order).toEqual(["setRebindSession", "subscribe", "bindExtensions", "dispose", "exit:0"]);
		} finally {
			for (const listener of process.stdin.listeners("end")) {
				if (!stdinEnd.has(listener)) process.stdin.off("end", listener as (...args: unknown[]) => void);
			}
			for (const listener of process.stdin.listeners("data")) {
				if (!stdinData.has(listener)) process.stdin.off("data", listener as (...args: unknown[]) => void);
			}
			for (const listener of process.listeners("SIGTERM")) {
				if (!sigterm.has(listener)) process.off("SIGTERM", listener as (...args: unknown[]) => void);
			}
			for (const listener of process.listeners("SIGHUP")) {
				if (!sighup.has(listener)) process.off("SIGHUP", listener as (...args: unknown[]) => void);
			}
		}
	});

	it("reports a startup failure to stderr, disposes the runtime host, and returns exit code 1", async () => {
		const dispose = vi.fn(async () => {});
		const runtimeHost = {
			session: {
				subscribe: vi.fn(() => {
					throw new Error("rpc startup boom");
				}),
				agent: { subscribe: vi.fn(() => () => {}) },
				bindExtensions: vi.fn(async () => {}),
			},
			dispose,
			setRebindSession: vi.fn(),
		};
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runDurableRpcMode(runtimeHost as unknown as AgentSessionRuntime);

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("durable-tui: rpc mode failed: rpc startup boom");
		expect(dispose).toHaveBeenCalledTimes(1);
	});
});

describe("ensureDurableCloseOnDispose", () => {
	it("holds dispose open until the durable facade's async close completes", async () => {
		let releaseClose: (() => void) | undefined;
		const closeFinished = vi.fn();
		const close = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					releaseClose = () => {
						closeFinished();
						resolve();
					};
				}),
		);
		(globalThis as { __durableTui?: unknown }).__durableTui = { current: { close } };
		try {
			const dispose = vi.fn(async () => {});
			const runtimeHost = { dispose } as unknown as AgentSessionRuntime;
			ensureDurableCloseOnDispose(runtimeHost);

			const pending = runtimeHost.dispose();
			let settled = false;
			void pending.then(
				() => {
					settled = true;
				},
				() => {
					settled = true;
				},
			);
			// Upstream dispose resolved, the durable close (watch.stop,
			// harness.close, envs.cleanup stand-ins) is still running: the
			// wrapped dispose must not have settled yet, or upstream's
			// process.exit right after dispose would cut the close off.
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(close).toHaveBeenCalledTimes(1);
			expect(settled).toBe(false);

			releaseClose?.();
			await pending;
			expect(settled).toBe(true);
			expect(closeFinished).toHaveBeenCalledTimes(1);
		} finally {
			delete (globalThis as { __durableTui?: unknown }).__durableTui;
		}
	});

	it("runs the close after upstream dispose and survives a missing seam", async () => {
		const order: string[] = [];
		const close = vi.fn(async () => {
			order.push("close");
		});
		(globalThis as { __durableTui?: unknown }).__durableTui = { current: { close } };
		const dispose = vi.fn(async () => {
			order.push("dispose");
		});
		try {
			const runtimeHost = { dispose } as unknown as AgentSessionRuntime;
			ensureDurableCloseOnDispose(runtimeHost);
			await runtimeHost.dispose();
			expect(order).toEqual(["dispose", "close"]);

			delete (globalThis as { __durableTui?: unknown }).__durableTui;
			const bareHost = { dispose: vi.fn(async () => {}) } as unknown as AgentSessionRuntime;
			ensureDurableCloseOnDispose(bareHost);
			await expect(bareHost.dispose()).resolves.toBeUndefined();
		} finally {
			delete (globalThis as { __durableTui?: unknown }).__durableTui;
		}
	});
});
