import type { JsonValue } from "@earendil-works/chord/json";
import type {
	Extension,
	JsonObject,
	Registry,
	TaskId,
	ToolExecutionApi,
	ToolExecutionResult,
	ToolHookCall,
} from "@earendil-works/pi-durable";
import { describe, expect, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { createExtensionRuntime } from "../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/runner.ts";
import type { ExtensionActions, ExtensionContextActions, ExtensionToolContext } from "../src/core/extensions/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import type { SeamToolCall } from "../src/experimental/durable-tui/durable-runtime-seam.ts";
import { createStableToolBridge, type StableToolBridgeHooks } from "../src/experimental/durable-tui/tool-bridge.ts";
import { createInMemoryModelRegistry } from "./model-runtime-test-utils.ts";

type FakeTool = {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	readonly exposure?: "direct" | "model-only" | "codemode" | "deferred" | "hidden";
	readonly sourcePath?: string;
	readonly namespace?: {
		readonly name: string;
		readonly aliases?: readonly string[];
		readonly description?: string;
		readonly instructions?: string;
	};
	readonly reachesTools?: () => "all";
	readonly execute: (...args: unknown[]) => Promise<unknown>;
};

type ToolHooks = {
	beforeTool(
		call: ToolHookCall,
		api: unknown,
		context: { abortSignal?: AbortSignal },
	): Promise<{ arguments?: JsonObject; block?: string } | undefined>;
	afterTool(
		call: ToolHookCall,
		result: ToolExecutionResult,
		api: unknown,
		context: unknown,
	): Promise<ToolExecutionResult | undefined>;
};

/** Minimal stable session exposing only what the bridge reads. */
function fakeSession(tools: readonly FakeTool[] = []) {
	const definitions = new Map(tools.map((tool) => [tool.name, tool]));
	const infos = tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: tool.parameters,
		exposure: tool.exposure ?? "direct",
		sourceInfo: { path: tool.sourcePath ?? "extensions/test-extension.ts" },
		...(tool.namespace === undefined ? {} : { namespace: tool.namespace }),
		...(tool.reachesTools === undefined ? {} : { reachesTools: tool.reachesTools }),
	}));
	const emitToolCall = vi.fn(
		async (_event: unknown): Promise<{ block?: boolean; reason?: string } | undefined> => undefined,
	);
	const session = {
		getAllTools: () => infos,
		getActiveToolNames: () => tools.map((tool) => tool.name),
		getToolDefinition: (name: string) => definitions.get(name),
		extensionRunner: {
			emitToolCall,
			createToolContext: () => ({}) as unknown as ExtensionToolContext,
		},
		sessionManager: {},
		model: undefined,
		getContextUsage: () => undefined,
		abort: () => {},
	};
	return { session: session as unknown as AgentSession, emitToolCall };
}

/** Minimal durable registry capturing the bridge extension installed by sync(). */
function fakeRegistry() {
	let installed: Extension | undefined;
	const registry = {
		snapshot: () => ({
			installed: () => (installed === undefined ? [] : [installed]),
			extension: (name: string) => (installed?.name === name ? installed : undefined),
			tools: () => {
				const extension = installed;
				if (extension === undefined) return [];
				return (extension.tools ?? []).map((tool) => ({ extension, tool }));
			},
			sections: () => [],
			tasks: () => [],
			task: () => undefined,
		}),
		subscribe: () => () => {},
		install: (extension: Extension) => {
			installed = extension;
		},
		uninstall: () => {},
	};
	return { registry: registry as unknown as Registry, installed: () => installed };
}

function hooksOf(extension: Extension): ToolHooks {
	const registration = extension.hooks?.[0];
	if (registration === undefined || registration.task !== "pi.tool") throw new Error("pi.tool hook missing");
	return registration.handlers as unknown as ToolHooks;
}

function setupBridge(
	tools: readonly FakeTool[] = [],
	hooks?: StableToolBridgeHooks,
	bridgeOptions: { discoveryToolsAvailable?: boolean } = {},
) {
	const { session, emitToolCall } = fakeSession(tools);
	const { registry, installed } = fakeRegistry();
	const bridge = createStableToolBridge({
		session,
		registry,
		cwd: "/tmp/work",
		...(hooks === undefined ? {} : { hooks }),
		...(bridgeOptions.discoveryToolsAvailable === undefined ? {} : bridgeOptions),
	});
	bridge.sync();
	const extension = installed();
	if (extension === undefined) throw new Error("bridge extension was not installed");
	return { bridge, extension, runnerEmitToolCall: emitToolCall, hooks: () => hooksOf(extension) };
}

async function executeTool(
	extension: Extension,
	name: string,
	args: Record<string, unknown> = {},
	signal?: AbortSignal,
) {
	const registration = extension.tools?.find((tool) => tool.name === name);
	if (registration === undefined) throw new Error(`bridged tool ${name} missing`);
	const api = {
		callId: "call-1",
		output: vi.fn(),
		details: vi.fn(async () => {}),
	} as unknown as ToolExecutionApi<JsonValue>;
	return registration.execute(args, api, (signal === undefined ? {} : { abortSignal: signal }) as never);
}

function callFixture(overrides: Partial<ToolHookCall> = {}): ToolHookCall {
	return {
		type: "toolCall",
		id: "call-1",
		name: "echo",
		arguments: { text: "hi" },
		...overrides,
	};
}

describe("tool bridge beforeTool hooks", () => {
	test("blocks when emitToolCall returns a block", async () => {
		const emitToolCall = vi.fn(
			async (_call: SeamToolCall): Promise<{ arguments?: JsonObject; block?: string }> => ({
				block: "blocked by seam",
			}),
		);
		const emitToolResult = vi.fn(async (_call: SeamToolCall, result: ToolExecutionResult) => result);
		const { hooks } = setupBridge([], { emitToolCall, emitToolResult });

		const outcome = await hooks().beforeTool(callFixture(), undefined, {});

		expect(outcome).toEqual({ block: "blocked by seam" });
		expect(emitToolCall).toHaveBeenCalledTimes(1);
	});

	test("passes a mutable copy of arguments and returns rewritten arguments", async () => {
		const emitToolCall = vi.fn(async (call: SeamToolCall): Promise<{ arguments?: JsonObject }> => {
			call.input.text = "rewritten";
			return { arguments: call.input as unknown as JsonObject };
		});
		const emitToolResult = vi.fn(async (_call: SeamToolCall, result: ToolExecutionResult) => result);
		const { hooks } = setupBridge([], { emitToolCall, emitToolResult });
		const call = callFixture({
			parent: { taskId: "task-1" as unknown as TaskId, callId: "parent-1" },
		});

		const outcome = await hooks().beforeTool(call, undefined, {});

		expect(outcome).toEqual({ arguments: { text: "rewritten" } });
		// The callback sees the resolved call fields and a copy it may mutate.
		const seamCall = emitToolCall.mock.calls[0]![0];
		expect(seamCall).toMatchObject({
			toolCallId: "call-1",
			toolName: "echo",
			parentToolCallId: "parent-1",
		});
		expect(seamCall.input).toEqual({ text: "rewritten" });
		expect(seamCall.input).not.toBe(call.arguments);
		expect(call.arguments).toEqual({ text: "hi" });
	});

	test("passes through when emitToolCall leaves the call unchanged", async () => {
		const emitToolCall = vi.fn(async (_call: SeamToolCall): Promise<{ arguments?: JsonObject }> => ({}));
		const emitToolResult = vi.fn(async (_call: SeamToolCall, result: ToolExecutionResult) => result);
		const { hooks } = setupBridge([], { emitToolCall, emitToolResult });

		const outcome = await hooks().beforeTool(callFixture(), undefined, {});

		expect(outcome).toBeUndefined();
		expect(emitToolCall).toHaveBeenCalledTimes(1);
	});
});

describe("tool bridge afterTool hook", () => {
	test("maps the call payload and returns the replacement result", async () => {
		const emitToolCall = vi.fn(async (_call: SeamToolCall): Promise<{ arguments?: JsonObject }> => ({}));
		const emitToolResult = vi.fn(
			async (_call: SeamToolCall, result: ToolExecutionResult): Promise<ToolExecutionResult> => ({
				...result,
				output: [{ type: "text", text: "redacted" }],
				details: { redacted: true },
				isError: true,
			}),
		);
		const { hooks } = setupBridge([], { emitToolCall, emitToolResult });
		const call = callFixture({
			id: "call-2",
			name: "mcp__echo",
			arguments: { text: "secret" },
			parent: { taskId: "task-2" as unknown as TaskId, callId: "parent-2" },
		});
		const result: ToolExecutionResult = {
			output: [{ type: "text", text: "secret" }],
			details: { original: true },
			isError: false,
			diagnostics: [{ severity: "info", message: "kept" }],
		};

		const replaced = await hooks().afterTool(call, result, undefined, undefined);

		expect(emitToolResult).toHaveBeenCalledTimes(1);
		const [seamCall, passedResult] = emitToolResult.mock.calls[0]!;
		expect(seamCall).toEqual({
			toolCallId: "call-2",
			toolName: "mcp__echo",
			input: { text: "secret" },
			parentToolCallId: "parent-2",
		});
		expect(seamCall.input).not.toBe(call.arguments);
		expect(seamCall.input).toEqual(call.arguments);
		expect(passedResult).toBe(result);
		expect(replaced).toMatchObject({
			output: [{ type: "text", text: "redacted" }],
			details: { redacted: true },
			isError: true,
		});
		expect(replaced?.diagnostics).toEqual(result.diagnostics);
	});

	test("hands emitToolResult a mutable copy of deeply frozen call arguments", async () => {
		const deepFreeze = (value: unknown): void => {
			if (value === null || typeof value !== "object") return;
			for (const child of Object.values(value)) deepFreeze(child);
			Object.freeze(value);
		};
		const frozenArguments: JsonObject = { text: "secret", nested: { count: 1 }, list: ["item"] };
		deepFreeze(frozenArguments);
		const emitToolCall = vi.fn(async (_call: SeamToolCall): Promise<{ arguments?: JsonObject }> => ({}));
		const emitToolResult = vi.fn(async (call: SeamToolCall, result: ToolExecutionResult) => {
			expect(Object.isFrozen(call.input)).toBe(false);
			call.input.text = "mutated";
			return result;
		});
		const { hooks } = setupBridge([], { emitToolCall, emitToolResult });
		const call = callFixture({ arguments: frozenArguments });
		const result: ToolExecutionResult = { output: [{ type: "text", text: "ok" }], isError: false };

		await hooks().afterTool(call, result, undefined, undefined);

		expect(emitToolResult).toHaveBeenCalledTimes(1);
		const seamCall = emitToolResult.mock.calls[0]![0];
		expect(Object.isFrozen(seamCall.input)).toBe(false);
		expect(seamCall.input).toEqual({ text: "mutated", nested: { count: 1 }, list: ["item"] });
		expect(seamCall.input).not.toBe(frozenArguments);
		expect(frozenArguments).toEqual({ text: "secret", nested: { count: 1 }, list: ["item"] });
		expect(result).toEqual({ output: [{ type: "text", text: "ok" }], isError: false });
	});

	test("leaves structuredOutput untouched when the tool declares no schema", async () => {
		const emitToolCall = vi.fn(async (_call: SeamToolCall): Promise<{ arguments?: JsonObject }> => ({}));
		const emitToolResult = vi.fn(
			async (_call: SeamToolCall, result: ToolExecutionResult): Promise<ToolExecutionResult> => ({
				...result,
				output: [{ type: "text", text: "replaced" }],
				structuredOutput: { leaked: true },
			}),
		);
		const { hooks, extension } = setupBridge(
			[
				{
					name: "mcp__plain",
					description: "no schema",
					parameters: { type: "object" },
					execute: async () => ({ content: [] }),
				},
			],
			{ emitToolCall, emitToolResult },
		);
		expect(extension.tools?.[0]?.structuredOutputSchema).toBeUndefined();
		const result: ToolExecutionResult = { output: [{ type: "text", text: "original" }], isError: false };

		const replaced = await hooks().afterTool(callFixture({ name: "mcp__plain" }), result, undefined, undefined);

		expect(replaced).toMatchObject({ output: [{ type: "text", text: "replaced" }], isError: false });
		expect(replaced?.structuredOutput).toBeUndefined();
		expect(replaced !== undefined && "structuredOutput" in replaced).toBe(false);
	});
});

describe("tool bridge without hooks", () => {
	test("keeps direct runner tool_call forwarding and passes results through", async () => {
		const { runnerEmitToolCall, hooks } = setupBridge([
			{
				name: "echo",
				description: "echo",
				parameters: { type: "object" },
				execute: async () => ({ content: [] }),
			},
		]);
		const result: ToolExecutionResult = { output: [{ type: "text", text: "ok" }], isError: false };

		runnerEmitToolCall.mockResolvedValueOnce({ block: true, reason: "no" });
		expect(await hooks().beforeTool(callFixture(), undefined, {})).toEqual({ block: "no" });
		expect(runnerEmitToolCall).toHaveBeenCalledWith({
			type: "tool_call",
			toolCallId: "call-1",
			toolName: "echo",
			input: { text: "hi" },
		});

		runnerEmitToolCall.mockResolvedValueOnce(undefined);
		expect(await hooks().beforeTool(callFixture(), undefined, {})).toBeUndefined();
		// The stable-known tool-name gate still applies on the legacy path.
		expect(await hooks().beforeTool(callFixture({ name: "unknown" }), undefined, {})).toBeUndefined();
		expect(runnerEmitToolCall).toHaveBeenCalledTimes(2);

		expect(await hooks().afterTool(callFixture(), result, undefined, undefined)).toBeUndefined();
	});
});

describe("tool bridge adapted execute", () => {
	test("turns a park returned by a bridged tool into an explicit error result", async () => {
		const park = { kind: "sleep", until: 123 };
		const { extension } = setupBridge([
			{
				name: "park_tool",
				description: "returns a park",
				parameters: { type: "object" },
				execute: async () => park,
			},
		]);
		const registration = extension.tools?.[0];
		if (registration === undefined) throw new Error("bridged tool missing");
		const output = vi.fn();
		const details = vi.fn(async () => {});
		const api = { callId: "call-1", output, details } as unknown as ToolExecutionApi<JsonValue>;

		const outcome = await registration.execute({}, api, {} as never);

		expect(outcome).toMatchObject({
			isError: true,
			output: [{ type: "text" }],
		});
		const text = (outcome as ToolExecutionResult).output?.[0];
		expect(text?.type).toBe("text");
		expect(text?.type === "text" ? text.text : "").toContain("park_tool");
		expect(text?.type === "text" ? text.text : "").toContain("kind sleep");
		expect(output).not.toHaveBeenCalled();
		expect(details).not.toHaveBeenCalled();
	});

	test("passes the complete ExtensionToolContext from the stable extension runner", async () => {
		const sessionManager = SessionManager.inMemory("/tmp/work");
		const modelRegistry = await createInMemoryModelRegistry(AuthStorage.inMemory());
		const runtime = createExtensionRuntime();
		const runner = new ExtensionRunner([], runtime, "/tmp/work", sessionManager, modelRegistry);
		const model = { id: "test-model", provider: "test" } as unknown as NonNullable<ExtensionToolContext["model"]>;
		const scopedModels = [{ model }] as unknown as ReturnType<ExtensionContextActions["getScopedModels"]>;
		const abortController = new AbortController();
		const extensionActions: ExtensionActions = {
			sendMessage: () => {},
			sendUserMessage: () => {},
			appendEntry: () => {},
			appendUsage: () => {},
			setSessionName: () => {},
			getSessionName: () => undefined,
			setLabel: () => {},
			getActiveTools: () => [],
			getAllTools: () => [],
			getSettings: () => ({}),
			setActiveTools: () => {},
			refreshTools: () => {},
			getCommands: () => [],
			setModel: async () => false,
			getThinkingLevel: () => "medium",
			setThinkingLevel: () => {},
		};
		const contextActions: ExtensionContextActions = {
			getModel: () => model,
			getScopedModels: () => scopedModels,
			isIdle: () => true,
			isProjectTrusted: () => true,
			getSignal: () => abortController.signal,
			abort: () => {},
			hasPendingMessages: () => false,
			shutdown: () => {},
			getContextUsage: () => ({ tokens: 1, contextWindow: 100, percent: 1 }),
			compact: () => {},
			getSystemPrompt: () => "system",
			getCallableTools: () => [],
		};
		runner.bindCore(extensionActions, contextActions);
		const createToolContext = vi.spyOn(runner, "createToolContext");
		let received: ExtensionToolContext | undefined;
		const tool: FakeTool = {
			name: "ctx_probe",
			description: "probe",
			parameters: { type: "object" },
			execute: async (...args: unknown[]) => {
				received = args[4] as ExtensionToolContext;
				return { content: [{ type: "text", text: "ok" }] };
			},
		};
		const { registry, installed } = fakeRegistry();
		const bridge = createStableToolBridge({
			session: {
				getAllTools: () => [
					{
						name: tool.name,
						description: tool.description,
						parameters: tool.parameters,
						exposure: "direct",
						sourceInfo: { path: "extensions/probe.ts" },
					},
				],
				getToolDefinition: () => tool,
				extensionRunner: runner,
				sessionManager,
				model,
				getContextUsage: () => undefined,
				abort: () => {},
			} as unknown as AgentSession,
			registry,
			cwd: "/tmp/work",
		});
		bridge.sync();
		const extension = installed();
		if (extension === undefined) throw new Error("bridge extension was not installed");
		const signal = new AbortController().signal;

		const outcome = await executeTool(extension, "ctx_probe", {}, signal);

		expect(outcome).toMatchObject({ output: [{ type: "text", text: "ok" }] });
		expect(createToolContext).toHaveBeenCalledWith("call-1", signal);
		if (received === undefined) throw new Error("tool context missing");
		const ctx = received;
		const requiredKeys = [
			"ui",
			"mode",
			"hasUI",
			"cwd",
			"sessionManager",
			"modelRegistry",
			"model",
			"scopedModels",
			"thinkingLevel",
			"isIdle",
			"isProjectTrusted",
			"signal",
			"abort",
			"hasPendingMessages",
			"shutdown",
			"getContextUsage",
			"compact",
			"getSystemPrompt",
			"tools",
			"executeTool",
		] as const;
		for (const key of requiredKeys) {
			expect(ctx[key]).toBeDefined();
		}
		expect(ctx.cwd).toBe("/tmp/work");
		expect(ctx.mode).toBe("print");
		expect(ctx.hasUI).toBe(false);
		expect(ctx.sessionManager).toBe(sessionManager);
		expect(ctx.modelRegistry).toBe(modelRegistry);
		expect(typeof ctx.modelRegistry.find).toBe("function");
		expect(ctx.modelRegistry.find("missing", "missing")).toBeUndefined();
		expect(ctx.model).toBe(model);
		expect(ctx.scopedModels).toBe(scopedModels);
		expect(ctx.thinkingLevel).toBe("medium");
		expect(ctx.isIdle()).toBe(true);
		expect(ctx.isProjectTrusted()).toBe(true);
		expect(ctx.signal).toBe(abortController.signal);
		expect(ctx.hasPendingMessages()).toBe(false);
		expect(ctx.getContextUsage()).toEqual({ tokens: 1, contextWindow: 100, percent: 1 });
		expect(ctx.getSystemPrompt()).toBe("system");
		expect(ctx.tools).toEqual([]);
		expect(typeof ctx.abort).toBe("function");
		expect(typeof ctx.shutdown).toBe("function");
		expect(typeof ctx.compact).toBe("function");
		expect(typeof ctx.executeTool).toBe("function");
	});
});

describe("tool bridge exposure handling", () => {
	test("mirrors direct tools as usual without printing a notice", () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { extension, bridge } = setupBridge([
				{
					name: "echo",
					description: "echo",
					parameters: { type: "object" },
					exposure: "direct",
					execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
				},
			]);

			expect(extension.tools?.map((tool) => tool.name)).toEqual(["echo"]);
			expect(bridge.knownToolNames.has("echo")).toBe(true);
			// Default durable callers: neither side restricted.
			expect(extension.tools?.[0]?.callers).toBeUndefined();
			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("maps model-only tools to callers [model] without a degraded notice", () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { extension, bridge } = setupBridge([
				{
					name: "orchestrator_handoff",
					description: "hand off to an orchestrator",
					parameters: { type: "object" },
					exposure: "model-only",
					execute: async () => ({ content: [] }),
				},
			]);

			// Exact mapping: declared to the model (callers includes "model"),
			// never callable from scripts (no "tools" caller). Not degradation.
			expect(extension.tools?.map((tool) => tool.name)).toEqual(["orchestrator_handoff"]);
			expect(extension.tools?.[0]?.callers).toEqual(["model"]);
			expect(extension.tools?.[0]?.deferred).toBeUndefined();
			expect(bridge.knownToolNames.has("orchestrator_handoff")).toBe(true);
			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("without the discovery tools, mirrors codemode tools as degraded-direct and keeps them callable", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { extension, bridge } = setupBridge(
				[
					{
						name: "mcp__echo-test__add",
						description: "codemode MCP tool",
						parameters: { type: "object" },
						exposure: "codemode",
						execute: async (_callId, args) => ({
							content: [{ type: "text", text: JSON.stringify(args) }],
						}),
					},
				],
				undefined,
				{ discoveryToolsAvailable: false },
			);

			expect(extension.tools?.map((tool) => tool.name)).toEqual(["mcp__echo-test__add"]);
			expect(bridge.knownToolNames.has("mcp__echo-test__add")).toBe(true);
			// The degraded mirror registers like a direct tool: no callers restriction.
			expect(extension.tools?.[0]?.callers).toBeUndefined();
			const outcome = await executeTool(extension, "mcp__echo-test__add", { a: 17, b: 26 });
			expect(outcome).toMatchObject({ output: [{ type: "text", text: '{"a":17,"b":26}' }] });
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("with the discovery tools, registers codemode tools as callers [tools] — never the model face", () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { extension, bridge } = setupBridge(
				[
					{
						name: "mcp__echo-test__add",
						description: "codemode MCP tool",
						parameters: { type: "object" },
						exposure: "codemode",
						execute: async () => ({ content: [] }),
					},
				],
				undefined,
				{ discoveryToolsAvailable: true },
			);

			expect(extension.tools?.map((tool) => tool.name)).toEqual(["mcp__echo-test__add"]);
			// callers ["tools"]: durable's agent resolution (harness/agent.ts) keeps
			// the tool in `callable` and out of `tools` — the model is never
			// offered it; codemode scripts call it.
			expect(extension.tools?.[0]?.callers).toEqual(["tools"]);
			expect(extension.tools?.[0]?.deferred).toBeUndefined();
			expect(extension.tools?.[0]?.namespace).toBeUndefined();
			expect(bridge.knownToolNames.has("mcp__echo-test__add")).toBe(true);
			expect(bridge.mirroredToolNames.has("mcp__echo-test__add")).toBe(true);
			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("with the discovery tools, writes the namespace onto the registration per D-5a", () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { extension } = setupBridge(
				[
					{
						name: "mcp__docs__search",
						description: "codemode MCP tool",
						parameters: { type: "object" },
						exposure: "codemode",
						namespace: { name: "mcp__docs", aliases: ["docs"], instructions: "Search the docs." },
						execute: async () => ({ content: [] }),
					},
					{
						name: "mcp__wiki__read",
						description: "codemode MCP tool",
						parameters: { type: "object" },
						exposure: "codemode",
						namespace: { name: "mcp__wiki" },
						execute: async () => ({ content: [] }),
					},
				],
				undefined,
				{ discoveryToolsAvailable: true },
			);

			// aliases dropped, instructions verbatim; a missing description becomes "".
			const docsNamespace = extension.tools?.[0]?.namespace;
			expect(docsNamespace).toEqual({
				name: "mcp__docs",
				description: "",
				instructions: "Search the docs.",
			});
			expect(docsNamespace === undefined || !("aliases" in docsNamespace)).toBe(true);
			expect(extension.tools?.[1]?.namespace).toEqual({ name: "mcp__wiki", description: "" });
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("with the discovery tools, registers deferred tools as deferred: true", () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { extension, bridge } = setupBridge(
				[
					{
						name: "mcp__server__deferred_tool",
						description: "deferred tool",
						parameters: { type: "object" },
						exposure: "deferred",
						namespace: { name: "mcp__server", description: "A server" },
						execute: async () => ({ content: [] }),
					},
				],
				undefined,
				{ discoveryToolsAvailable: true },
			);

			// Default callers (scripts can call it any time), not offered to the
			// model until tool_search loads it.
			expect(extension.tools?.[0]?.deferred).toBe(true);
			expect(extension.tools?.[0]?.callers).toBeUndefined();
			expect(extension.tools?.[0]?.namespace).toEqual({ name: "mcp__server", description: "A server" });
			expect(bridge.mirroredToolNames.has("mcp__server__deferred_tool")).toBe(true);
			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("with the discovery tools, precise codemode/deferred mappings print no notice", () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { bridge } = setupBridge(
				[
					{
						name: "mcp__server__codemode_tool",
						description: "codemode tool",
						parameters: { type: "object" },
						exposure: "codemode",
						execute: async () => ({ content: [] }),
					},
					{
						name: "mcp__server__deferred_tool",
						description: "deferred tool",
						parameters: { type: "object" },
						exposure: "deferred",
						execute: async () => ({ content: [] }),
					},
					{
						name: "orchestrator_handoff",
						description: "model-only tool",
						parameters: { type: "object" },
						exposure: "model-only",
						execute: async () => ({ content: [] }),
					},
				],
				undefined,
				{ discoveryToolsAvailable: true },
			);
			bridge.sync();

			// Nothing degraded: no notice, even across a second sync.
			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("prints one degraded-mapping notice counting only codemode/deferred tools", () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { extension, bridge } = setupBridge([
				{
					name: "mcp__server__codemode_tool",
					description: "codemode tool",
					parameters: { type: "object" },
					exposure: "codemode",
					execute: async () => ({ content: [] }),
				},
				{
					name: "mcp__server__deferred_tool",
					description: "deferred tool",
					parameters: { type: "object" },
					exposure: "deferred",
					execute: async () => ({ content: [] }),
				},
				{
					name: "orchestrator_handoff",
					description: "model-only tool",
					parameters: { type: "object" },
					exposure: "model-only",
					execute: async () => ({ content: [] }),
				},
				{
					name: "mcp__server__direct_tool",
					description: "direct tool",
					parameters: { type: "object" },
					exposure: "direct",
					execute: async () => ({ content: [] }),
				},
			]);
			bridge.sync();

			// The latch holds across syncs: exactly one notice per bridge.
			expect(errorSpy).toHaveBeenCalledTimes(1);
			const line = errorSpy.mock.calls[0]?.map(String).join(" ") ?? "";
			// The count covers only the degraded mirrors (codemode/deferred);
			// model-only maps precisely and is not degradation.
			expect(line).toContain("2 tool(s) as direct");
			expect(line).toContain("mcp__server__codemode_tool (codemode)");
			expect(line).toContain("mcp__server__deferred_tool (deferred)");
			expect(line).toContain("degraded");
			expect(line).not.toContain("orchestrator_handoff");
			// Model-only still maps exactly amid degraded mirrors.
			const handoff = extension.tools?.find((tool) => tool.name === "orchestrator_handoff");
			expect(handoff?.callers).toEqual(["model"]);
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("does not mirror hidden-exposure tools", () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { extension, bridge } = setupBridge([
				{
					name: "mcp__server__hidden_tool",
					description: "disabled/demoted tool",
					parameters: { type: "object" },
					exposure: "hidden",
					execute: async () => ({ content: [] }),
				},
				{
					name: "mcp__server__codemode_tool",
					description: "codemode tool",
					parameters: { type: "object" },
					exposure: "codemode",
					execute: async () => ({ content: [] }),
				},
			]);

			// Hidden stays out of the model-visible surface entirely.
			expect(extension.tools?.map((tool) => tool.name)).toEqual(["mcp__server__codemode_tool"]);
			expect(bridge.knownToolNames.has("mcp__server__hidden_tool")).toBe(false);
			// The notice counts only the codemode mirror, naming it with its exposure.
			expect(errorSpy).toHaveBeenCalledTimes(1);
			const line = errorSpy.mock.calls[0]?.map(String).join(" ") ?? "";
			expect(line).toContain("1 tool(s) as direct");
			expect(line).toContain("mcp__server__codemode_tool (codemode)");
			expect(line).not.toContain("hidden_tool (");
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("mirrors nothing and stays silent when only hidden tools exist", () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			const { extension, bridge } = setupBridge([
				{
					name: "mcp__server__hidden_tool",
					description: "disabled/demoted tool",
					parameters: { type: "object" },
					exposure: "hidden",
					execute: async () => ({ content: [] }),
				},
			]);

			expect(extension.tools).toEqual([]);
			expect(bridge.knownToolNames.size).toBe(0);
			expect(errorSpy).not.toHaveBeenCalled();
		} finally {
			errorSpy.mockRestore();
		}
	});

	test("keeps the identity fields the tool-surface proxy merges metadata onto", () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// durable-agent-session.ts's getAllTools proxy re-attaches the stable
			// session's exposure/namespace/reachesTools to each mirrored
			// registration by name; the bridge must therefore keep mirroring every
			// non-hidden tool with name/description/parameters intact, whatever
			// its exposure.
			const { extension, bridge } = setupBridge([
				{
					name: "mcp__server__codemode_tool",
					description: "codemode tool",
					parameters: { type: "object", properties: { a: { type: "number" } } },
					exposure: "codemode",
					namespace: { name: "mcp__server" },
					execute: async () => ({ content: [] }),
				},
				{
					name: "orchestrator_handoff",
					description: "model-only tool",
					parameters: { type: "object" },
					exposure: "model-only",
					execute: async () => ({ content: [] }),
				},
				{
					name: "mcp__server__deferred_tool",
					description: "deferred tool",
					parameters: { type: "object" },
					exposure: "deferred",
					reachesTools: () => "all",
					execute: async () => ({ content: [] }),
				},
			]);

			expect(extension.tools?.map((tool) => [tool.name, tool.description, tool.parameters])).toEqual([
				["mcp__server__codemode_tool", "codemode tool", { type: "object", properties: { a: { type: "number" } } }],
				["orchestrator_handoff", "model-only tool", { type: "object" }],
				["mcp__server__deferred_tool", "deferred tool", { type: "object" }],
			]);
			for (const name of ["mcp__server__codemode_tool", "orchestrator_handoff", "mcp__server__deferred_tool"]) {
				expect(bridge.knownToolNames.has(name)).toBe(true);
			}
		} finally {
			errorSpy.mockRestore();
		}
	});
});
