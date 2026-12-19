import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { resolveExtensionBootMode } from "../src/experimental/durable-tui/extensions-manager.ts";
import {
	type DurablePrintArgs,
	parsePrintArgs,
	printEntryFlags,
	resolveEntryDecision,
	resolveSiblingExtensionPath,
	runDurablePrintMode,
} from "../src/experimental/durable-tui/print-mode-entry.ts";

async function parsePrint(argv: readonly string[]): Promise<DurablePrintArgs> {
	const parsed = await parsePrintArgs(argv);
	expect(parsed?.kind).toBe("print");
	if (parsed === null || parsed.kind !== "print") throw new Error("expected print-mode arguments");
	return parsed;
}

type FakeSession = {
	sessionManager: { getHeader: () => object | undefined };
	agent: { subscribe: ReturnType<typeof vi.fn> };
	state: { messages: AssistantMessage[] };
	bindExtensions: ReturnType<typeof vi.fn>;
	subscribe: ReturnType<typeof vi.fn>;
	prompt: ReturnType<typeof vi.fn>;
	navigateTree: ReturnType<typeof vi.fn>;
	reload: ReturnType<typeof vi.fn>;
	waitForIdle: ReturnType<typeof vi.fn>;
};

type FakeRuntimeHost = {
	session: FakeSession;
	newSession: ReturnType<typeof vi.fn>;
	fork: ReturnType<typeof vi.fn>;
	switchSession: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
	setRebindSession: ReturnType<typeof vi.fn>;
};

function createAssistantMessage(options?: {
	text?: string;
	stopReason?: AssistantMessage["stopReason"];
	errorMessage?: string;
}): AssistantMessage {
	return {
		role: "assistant",
		content: options?.text ? [{ type: "text", text: options.text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options?.stopReason ?? "stop",
		errorMessage: options?.errorMessage,
		timestamp: Date.now(),
	};
}

function createRuntimeHost(assistantMessage: AssistantMessage = createAssistantMessage()): FakeRuntimeHost {
	const session: FakeSession = {
		sessionManager: { getHeader: () => undefined },
		agent: { subscribe: vi.fn(() => () => {}) },
		state: { messages: [assistantMessage] },
		bindExtensions: vi.fn(async () => {}),
		subscribe: vi.fn(() => () => {}),
		prompt: vi.fn(async () => {}),
		navigateTree: vi.fn(async () => ({ cancelled: false })),
		reload: vi.fn(async () => {}),
		waitForIdle: vi.fn(async () => {}),
	};
	return {
		session,
		newSession: vi.fn(async () => undefined),
		fork: vi.fn(async () => ({ cancelled: false })),
		switchSession: vi.fn(async () => undefined),
		dispose: vi.fn(async () => {}),
		setRebindSession: vi.fn(),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("parsePrintArgs", () => {
	it("returns null for interactive invocations", async () => {
		expect(await parsePrintArgs([])).toBeNull();
		expect(await parsePrintArgs(["list files"])).toBeNull();
		expect(await parsePrintArgs(["--mode", "text", "hi"])).toBeNull();
		expect(await parsePrintArgs(["--help"])).toBeNull();
		expect(await parsePrintArgs(["--continue", "--model", "sonnet"])).toBeNull();
	});

	it("treats --mode rpc after -- as prompt text on the print path", async () => {
		const result = await parsePrint(["-p", "--", "--mode", "rpc"]);
		expect(result.options).toEqual({ mode: "text", initialMessage: "--mode", messages: ["rpc"] });
		expect(result.parsed.mode).toBeUndefined();
	});

	it("returns null for --mode rpc after -- without -p", async () => {
		expect(await parsePrintArgs(["--", "--mode", "rpc"])).toBeNull();
	});

	it("returns null for --version so the version output wins over print flags", async () => {
		expect(await parsePrintArgs(["--version"])).toBeNull();
		expect(await parsePrintArgs(["--version", "-p", "hi"])).toBeNull();
		expect(await parsePrintArgs(["--mode", "json", "-v", "hi"])).toBeNull();
	});

	it("parses -p with a single prompt in text mode", async () => {
		const result = await parsePrint(["-p", "List files"]);
		expect(result?.options).toEqual({ mode: "text", initialMessage: "List files", messages: [] });
		expect(result?.parsed.print).toBe(true);
		expect(result?.parsed.messages).toEqual(["List files"]);
	});

	it("parses -p with no prompt", async () => {
		const result = await parsePrint(["-p"]);
		expect(result?.options).toEqual({ mode: "text", messages: [] });
		expect(result?.parsed.print).toBe(true);
	});

	it("turns extra messages into follow-ups without mutating parsed.messages", async () => {
		const result = await parsePrint(["--print", "first", "second", "third"]);
		expect(result?.options).toEqual({
			mode: "text",
			initialMessage: "first",
			messages: ["second", "third"],
		});
		expect(result?.parsed.messages).toEqual(["first", "second", "third"]);
	});

	it("accepts --mode json without -p", async () => {
		const result = await parsePrint(["--mode", "json", "hello"]);
		expect(result?.options).toEqual({ mode: "json", initialMessage: "hello", messages: [] });
		expect(result?.parsed.mode).toBe("json");
	});

	it("uses --mode json together with -p and reads dash-prefixed prompts after --", async () => {
		const result = await parsePrint(["-p", "--mode", "json", "--", "- Summarize this"]);
		expect(result?.options).toEqual({ mode: "json", initialMessage: "- Summarize this", messages: [] });
	});

	it("keeps upstream session and resource flags in parsed", async () => {
		const result = await parsePrint([
			"-p",
			"--provider",
			"openai",
			"--model",
			"gpt-4o-mini",
			"--thinking",
			"high",
			"--no-extensions",
			"-e",
			"./ext.ts",
			"--session",
			"sess-1",
			"solve it",
		]);
		expect(result?.options).toEqual({ mode: "text", initialMessage: "solve it", messages: [] });
		expect(result?.parsed.provider).toBe("openai");
		expect(result?.parsed.model).toBe("gpt-4o-mini");
		expect(result?.parsed.thinking).toBe("high");
		expect(result?.parsed.noExtensions).toBe(true);
		expect(result?.parsed.extensions).toEqual(["./ext.ts"]);
		expect(result?.parsed.session).toBe("sess-1");
	});

	it("exposes upstream diagnostics", async () => {
		const result = await parsePrint(["-p", "--thinking", "bogus", "hi"]);
		expect(result?.parsed.diagnostics).toEqual([
			{
				type: "warning",
				message: 'Invalid thinking level "bogus". Valid values: off, minimal, low, medium, high, xhigh, max',
			},
		]);
	});

	it("prepends @file contents to the initial message", async () => {
		const dir = await mkdtemp(join(tmpdir(), "durable-tui-print-"));
		try {
			const file = join(dir, "note.txt");
			await writeFile(file, "file body", "utf8");
			const result = await parsePrint(["-p", `@${file}`, "question"]);
			expect(result?.options).toEqual({
				mode: "text",
				initialMessage: `<file name="${file}">\nfile body\n</file>\nquestion`,
				messages: [],
			});
			expect(result?.parsed.fileArgs).toEqual([file]);
			expect(result?.parsed.messages).toEqual(["question"]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("resolveEntryDecision", () => {
	it("stays on the interactive path when parsePrintArgs returns null", () => {
		expect(resolveEntryDecision(null)).toEqual({ path: "interactive" });
	});

	it("routes to print with boot flags mapped from upstream flags", async () => {
		const printArgs = await parsePrint([
			"-p",
			"--mode",
			"json",
			"--provider",
			"openai",
			"--model",
			"gpt-4o-mini",
			"--no-extensions",
			"-e",
			"./ext.ts",
			"--continue",
			"--session",
			"sess-1",
			"hi",
		]);
		const decision = resolveEntryDecision(printArgs);
		expect(decision).toEqual({
			path: "print",
			printArgs,
			flags: {
				continueSession: true,
				sessionId: "sess-1",
				provider: "openai",
				model: "gpt-4o-mini",
				noExtensions: true,
				withExtensions: false,
				extraExtensions: ["./ext.ts"],
				systemPrompt: undefined,
				appendSystemPrompt: [],
			},
		});
	});

	it("defaults print boot flags to the enabled package set", async () => {
		const decision = resolveEntryDecision(await parsePrint(["-p", "hi"]));
		expect(decision.path).toBe("print");
		if (decision.path !== "print") return;
		expect(decision.flags).toEqual({
			continueSession: false,
			sessionId: undefined,
			provider: undefined,
			model: undefined,
			noExtensions: false,
			withExtensions: false,
			extraExtensions: [],
			systemPrompt: undefined,
			appendSystemPrompt: [],
		});
	});
});

describe("printEntryFlags", () => {
	it("falls back to --session-id when --session is absent", async () => {
		const printArgs = await parsePrint(["-p", "--session-id", "sess-2", "hi"]);
		expect(printArgs).not.toBeNull();
		if (printArgs === null) return;
		expect(printEntryFlags(printArgs.parsed, printArgs.withExtensions).sessionId).toBe("sess-2");
	});

	it("maps --with-extensions without swallowing the prompt", async () => {
		const printArgs = await parsePrint(["-p", "--with-extensions", "hi"]);
		expect(printArgs?.withExtensions).toBe(true);
		expect(printArgs?.options).toEqual({ mode: "text", initialMessage: "hi", messages: [] });
		expect(printArgs?.parsed.unknownFlags.has("with-extensions")).toBe(false);
		const decision = resolveEntryDecision(printArgs);
		expect(decision.path).toBe("print");
		if (decision.path !== "print") return;
		expect(decision.flags.noExtensions).toBe(false);
		expect(decision.flags.withExtensions).toBe(true);
		expect(resolveExtensionBootMode(decision.flags)).toBe("all");
	});

	it("lets --no-extensions win over --with-extensions like the interactive path", async () => {
		const printArgs = await parsePrint(["-p", "--with-extensions", "--no-extensions", "hi"]);
		const decision = resolveEntryDecision(printArgs);
		expect(decision.path).toBe("print");
		if (decision.path !== "print") return;
		expect(decision.flags.noExtensions).toBe(true);
		expect(decision.flags.withExtensions).toBe(true);
		expect(resolveExtensionBootMode(decision.flags)).toBe("none");
	});

	it("leaves --with-extensions after -- as a prompt", async () => {
		const printArgs = await parsePrint(["-p", "--", "--with-extensions"]);
		expect(printArgs?.withExtensions).toBe(false);
		expect(printArgs?.options).toEqual({ mode: "text", initialMessage: "--with-extensions", messages: [] });
	});

	it("carries --system-prompt and repeatable --append-system-prompt into the boot flags", async () => {
		const printArgs = await parsePrint([
			"-p",
			"--system-prompt",
			"custom prompt",
			"--append-system-prompt",
			"first",
			"--append-system-prompt",
			"second",
			"hi",
		]);
		expect(printArgs).not.toBeNull();
		if (printArgs === null) return;
		const flags = printEntryFlags(printArgs.parsed, printArgs.withExtensions);
		expect(flags.systemPrompt).toBe("custom prompt");
		expect(flags.appendSystemPrompt).toEqual(["first", "second"]);
	});

	it("defaults the system prompt flags to unset", async () => {
		const printArgs = await parsePrint(["-p", "hi"]);
		expect(printArgs).not.toBeNull();
		if (printArgs === null) return;
		const flags = printEntryFlags(printArgs.parsed, printArgs.withExtensions);
		expect(flags.systemPrompt).toBeUndefined();
		expect(flags.appendSystemPrompt).toEqual([]);
	});
});

describe("resolveSiblingExtensionPath", () => {
	it("decodes spaces and non-ASCII characters in the module path", async () => {
		const dir = await mkdtemp(join(tmpdir(), "durable tui 测试-"));
		try {
			const moduleUrl = pathToFileURL(join(dir, "main.ts")).href;
			expect(moduleUrl).not.toContain("测试");
			expect(moduleUrl).toContain("%E6%B5%8B%E8%AF%95");
			const tsPath = join(dir, "sessions-extension.ts");
			await writeFile(tsPath, "export {};\n", "utf8");
			expect(resolveSiblingExtensionPath("./sessions-extension", moduleUrl)).toBe(tsPath);

			const jsPath = join(dir, "other-extension.js");
			await writeFile(jsPath, "export {};\n", "utf8");
			expect(resolveSiblingExtensionPath("./other-extension", moduleUrl)).toBe(jsPath);

			expect(() => resolveSiblingExtensionPath("./missing", moduleUrl)).toThrow(
				"durable-tui: cannot locate the bundled extension ./missing.{ts,js}",
			);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("runDurablePrintMode", () => {
	it("forwards text-mode options to runPrintMode and returns its exit code", async () => {
		const runtimeHost = createRuntimeHost();
		const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "abc" }];

		const exitCode = await runDurablePrintMode(runtimeHost as unknown as AgentSessionRuntime, {
			mode: "text",
			initialMessage: "Say done",
			initialImages: images,
			messages: ["next"],
		});

		expect(exitCode).toBe(0);
		expect(runtimeHost.session.prompt).toHaveBeenNthCalledWith(1, "Say done", { images });
		expect(runtimeHost.session.prompt).toHaveBeenNthCalledWith(2, "next");
		expect(runtimeHost.session.bindExtensions).toHaveBeenCalledWith(expect.objectContaining({ mode: "print" }));
		expect(runtimeHost.dispose).toHaveBeenCalledTimes(1);
	});

	it("forwards json mode to runPrintMode", async () => {
		const runtimeHost = createRuntimeHost();

		const exitCode = await runDurablePrintMode(runtimeHost as unknown as AgentSessionRuntime, {
			mode: "json",
			messages: ["hello"],
		});

		expect(exitCode).toBe(0);
		expect(runtimeHost.session.prompt).toHaveBeenCalledWith("hello");
		expect(runtimeHost.session.bindExtensions).toHaveBeenCalledWith(expect.objectContaining({ mode: "json" }));
	});

	it("returns runPrintMode's non-zero exit code on assistant error", async () => {
		const runtimeHost = createRuntimeHost(
			createAssistantMessage({ stopReason: "error", errorMessage: "provider failure" }),
		);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runDurablePrintMode(runtimeHost as unknown as AgentSessionRuntime, { mode: "text" });

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("provider failure");
	});

	it("prints a rejected prompt error to stderr and returns exit code 1", async () => {
		const runtimeHost = createRuntimeHost();
		const message =
			"No API key found for the selected model.\n\nUse /login to log into a provider via OAuth or API key.";
		runtimeHost.session.prompt.mockRejectedValueOnce(new Error(message));
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runDurablePrintMode(runtimeHost as unknown as AgentSessionRuntime, {
			mode: "text",
			initialMessage: "Reply with exactly GATES-PRINT-OK",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith(message);
	});

	it("maps an unexpected rejection to exit code 1", async () => {
		const runtimeHost = createRuntimeHost();
		runtimeHost.dispose.mockRejectedValueOnce(new Error("dispose failed"));
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const sigtermListeners = new Set(process.listeners("SIGTERM"));
		const sighupListeners = new Set(process.listeners("SIGHUP"));

		try {
			const exitCode = await runDurablePrintMode(runtimeHost as unknown as AgentSessionRuntime, {
				mode: "text",
			});

			expect(exitCode).toBe(1);
			expect(errorSpy).toHaveBeenCalledWith("durable-tui: print mode failed: dispose failed");
		} finally {
			// runPrintMode skips signal cleanup when disposal throws.
			for (const listener of process.listeners("SIGTERM")) {
				if (!sigtermListeners.has(listener)) process.off("SIGTERM", listener);
			}
			for (const listener of process.listeners("SIGHUP")) {
				if (!sighupListeners.has(listener)) process.off("SIGHUP", listener);
			}
		}
	});
});
