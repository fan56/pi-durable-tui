import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message, SystemMessage, UserMessage } from "@earendil-works/pi-ai";
import type { Extension } from "@earendil-works/pi-durable";
import { describe, expect, test, vi } from "vitest";
import type { SettingsManager } from "../src/core/settings-manager.ts";
import {
	type ContextEventsRunner,
	createContextEventsExtension,
} from "../src/experimental/durable-tui/context-events.ts";
import { createCodingRegistry } from "../src/experimental/durable-tui/harness-setup.ts";

type BeforeRequestHandler = (request: {
	readonly messages: readonly Message[];
}) => Promise<{ readonly messages: readonly Message[] } | undefined>;

function beforeRequestHandler(extension: Extension): BeforeRequestHandler {
	const handler = (extension.hooks?.[0]?.handlers as { beforeRequest?: BeforeRequestHandler } | undefined)
		?.beforeRequest;
	if (handler === undefined) throw new Error("extension has no beforeRequest handler");
	return handler;
}

const systemMessage: SystemMessage = { role: "system", content: "<base>base</base>", timestamp: 1 };
const userMessage: UserMessage = { role: "user", content: "hello", timestamp: 2 };

describe("durable-tui context events", () => {
	test("writes back messages rewritten by a context handler", async () => {
		const input: Message[] = [systemMessage, userMessage];
		const rewritten: Message[] = [systemMessage, { ...userMessage, content: "rewritten" }];
		const emitContext = vi.fn(async (_messages: AgentMessage[]) => rewritten);
		const runner: ContextEventsRunner = {
			hasHandlers: (event) => event === "context",
			emitContext,
			emitError: vi.fn(),
		};
		const handler = beforeRequestHandler(createContextEventsExtension(() => runner));

		const result = await handler({ messages: input });

		expect(emitContext).toHaveBeenCalledTimes(1);
		expect(emitContext).toHaveBeenCalledWith(input);
		expect(result?.messages).toBe(rewritten);
		expect(result?.messages?.[1]).toEqual({ ...userMessage, content: "rewritten" });
	});

	test("writes back a system prompt returned by a context_with_system handler", async () => {
		const initialSystem: SystemMessage = {
			role: "system",
			content: "",
			sections: { persona: "<persona>executor</persona>" },
			timestamp: 1,
		};
		const rewrittenSystem: SystemMessage = {
			role: "system",
			content: "",
			sections: { persona: "<persona>planner</persona>" },
			timestamp: 1,
		};
		const input: Message[] = [initialSystem, userMessage];
		const rewritten: Message[] = [rewrittenSystem, userMessage];
		const runner: ContextEventsRunner = {
			hasHandlers: (event) => event === "context_with_system",
			emitContext: vi.fn(async () => rewritten),
			emitError: vi.fn(),
		};
		const handler = beforeRequestHandler(createContextEventsExtension(() => runner));

		const result = await handler({ messages: input });

		const first = result?.messages?.[0];
		expect(first).toBe(rewrittenSystem);
		expect(first?.role).toBe("system");
		expect(first?.role === "system" ? first.sections : undefined).toEqual({
			persona: "<persona>planner</persona>",
		});
		expect(result?.messages?.[1]).toBe(userMessage);
	});

	test("passes the request through untouched when no context handler is registered", async () => {
		const input: Message[] = [systemMessage, userMessage];
		const emitContext = vi.fn(async (_messages: AgentMessage[]) => []);
		const emitError = vi.fn();
		const hasHandlers = vi.fn(() => false);
		const runner: ContextEventsRunner = { hasHandlers, emitContext, emitError };
		const handler = beforeRequestHandler(createContextEventsExtension(() => runner));

		const result = await handler({ messages: input });

		expect(result).toBeUndefined();
		expect(emitContext).not.toHaveBeenCalled();
		expect(emitError).not.toHaveBeenCalled();
		expect(hasHandlers).toHaveBeenCalledWith("context");
		expect(hasHandlers).toHaveBeenCalledWith("context_with_system");
		expect(input[0]).toBe(systemMessage);
		expect(input[1]).toBe(userMessage);
	});

	test("passes through when no runner is wired yet", async () => {
		const input: Message[] = [systemMessage, userMessage];
		const handler = beforeRequestHandler(createContextEventsExtension(() => undefined));

		await expect(handler({ messages: input })).resolves.toBeUndefined();
		expect(input[0]).toBe(systemMessage);
		expect(input[1]).toBe(userMessage);
	});

	test("reports a throwing handler through emitError without failing the request", async () => {
		const input: Message[] = [systemMessage, userMessage];
		const failure = new Error("handler exploded");
		const emitError = vi.fn();
		const runner: ContextEventsRunner = {
			hasHandlers: () => true,
			emitContext: vi.fn(async () => {
				throw failure;
			}),
			emitError,
		};
		const handler = beforeRequestHandler(createContextEventsExtension(() => runner));

		await expect(handler({ messages: input })).resolves.toBeUndefined();
		expect(emitError).toHaveBeenCalledTimes(1);
		expect(emitError).toHaveBeenCalledWith({
			extensionPath: "<durable-tui>",
			event: "context",
			error: "handler exploded",
			stack: failure.stack,
		});
		expect(input[0]).toBe(systemMessage);
		expect(input[1]).toBe(userMessage);
	});

	test("createCodingRegistry installs the context events extension", () => {
		const runner: ContextEventsRunner = {
			hasHandlers: () => false,
			emitContext: vi.fn(async () => []),
			emitError: vi.fn(),
		};
		const registry = createCodingRegistry({} as unknown as SettingsManager, "/tmp/durable-tui-context-events", {
			contextEventsRunner: () => runner,
		});

		const installed = registry.snapshot().extension("pi-context-events");
		expect(installed?.hooks?.[0]?.task).toBe("pi.generation");
	});
});
