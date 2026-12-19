import type { AssistantMessage, Message, SystemMessage, Tool, UserMessage } from "@earendil-works/pi-ai";
import type { Extension, HookRegistration } from "@earendil-works/pi-durable";
import { describe, expect, test, vi } from "vitest";
import {
	createSystemPromptOverrideExtension,
	createSystemPromptOverrideHolder,
	projectForcedSystemPrompt,
	type SystemPromptOverrideErrorReporter,
} from "../src/experimental/durable-tui/system-prompt-override.ts";

type BeforeRequestHandler = (request: {
	readonly messages: readonly Message[];
}) => Promise<{ readonly messages: readonly Message[] } | undefined>;

function beforeRequestHandler(extension: Extension): BeforeRequestHandler {
	const handler = (extension.hooks?.[0]?.handlers as { beforeRequest?: BeforeRequestHandler } | undefined)
		?.beforeRequest;
	if (handler === undefined) throw new Error("extension has no beforeRequest handler");
	return handler;
}

const tool = (name: string): Tool => ({ name, description: `${name} description`, parameters: {} });

const systemMessage: SystemMessage = {
	role: "system",
	content: "<base>base</base>",
	sections: { persona: "<persona>executor</persona>" },
	toolsAdded: [tool("read"), tool("bash")],
	timestamp: 1,
};
const userMessage: UserMessage = { role: "user", content: "hello", timestamp: 2 };

describe("projectForcedSystemPrompt", () => {
	test("folds the system message into a head that keeps the current tool declarations", () => {
		const assistantMessage: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "mock",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 3,
		};
		const input: Message[] = [systemMessage, userMessage, assistantMessage];

		const result = projectForcedSystemPrompt(input, "#forced");

		expect(result).toHaveLength(3);
		const head = result[0];
		expect(head.role).toBe("system");
		expect(head.role === "system" ? head.content : undefined).toBe("#forced");
		// toolsAdded is carried over verbatim: same tool count, same tools. The
		// sections of the original system message are dropped with its content.
		expect(head.role === "system" ? head.toolsAdded : undefined).toEqual(systemMessage.toolsAdded);
		expect(head.role === "system" ? head.toolsAdded?.length : undefined).toBe(2);
		expect(head.role === "system" ? head.sections : undefined).toBeUndefined();
		// Non-system messages are kept one by one, by reference.
		expect(result[1]).toBe(userMessage);
		expect(result[2]).toBe(assistantMessage);
		// The head takes the first system message's timestamp, like upstream.
		expect(head.role === "system" ? head.timestamp : undefined).toBe(1);
	});

	test("leaves the input untouched", () => {
		const input: Message[] = [systemMessage, userMessage];
		const snapshot = structuredClone(input);

		const result = projectForcedSystemPrompt(input, "#forced");

		expect(input).toEqual(snapshot);
		expect(input[0]).toBe(systemMessage);
		expect(input[1]).toBe(userMessage);
		expect(result).not.toBe(input);
	});

	test("projects even without a system message: head without tools, timestamp now", () => {
		// Upstream behavior (core/agent-session.ts:1940-1945): the head is built
		// regardless; `getCurrentSystemMessage` returns undefined for a transcript
		// with no system message, so the head carries no toolsAdded and falls back
		// to Date.now() for its timestamp. The forced prompt is sent, the request
		// declares no tools. Unreachable in a real session (there is always a base
		// system message), pinned here as the upstream-verified behavior.
		const input: Message[] = [userMessage];
		const before = Date.now();

		const result = projectForcedSystemPrompt(input, "#forced");

		expect(result).toHaveLength(2);
		const head = result[0];
		expect(head.role).toBe("system");
		expect(head.role === "system" ? head.content : undefined).toBe("#forced");
		expect(head.role === "system" ? head.toolsAdded : undefined).toBeUndefined();
		expect(head.role === "system" ? head.timestamp : undefined).toBeGreaterThanOrEqual(before);
		expect(result[1]).toBe(userMessage);
	});
});

describe("createSystemPromptOverrideHolder", () => {
	test("clear only takes effect for the matching token", () => {
		const holder = createSystemPromptOverrideHolder();
		const tokenA = {};
		const tokenB = {};

		holder.set(tokenA, "#a");
		expect(holder.get()).toBe("#a");
		expect(holder.clear(tokenB)).toBe(false);
		expect(holder.get()).toBe("#a");
		expect(holder.clear(tokenA)).toBe(true);
		expect(holder.get()).toBeUndefined();
	});

	test("an old run's clear cannot drop a newer run's override", () => {
		const holder = createSystemPromptOverrideHolder();
		const oldRun = {};
		const newRun = {};

		holder.set(oldRun, "#old");
		holder.set(newRun, "#new");
		expect(holder.clear(oldRun)).toBe(false);
		expect(holder.get()).toBe("#new");
		expect(holder.clear(newRun)).toBe(true);
		expect(holder.get()).toBeUndefined();
	});
});

describe("createSystemPromptOverrideExtension", () => {
	test("registers only the generation beforeRequest hook, no beforeCompact", () => {
		const extension = createSystemPromptOverrideExtension(() => undefined);

		expect(extension.name).toBe("pi-system-prompt-override");
		expect(extension.hooks).toHaveLength(1);
		const registration = extension.hooks?.[0] as HookRegistration;
		expect(registration.task).toBe("pi.generation");
		expect(Object.keys(registration.handlers)).toEqual(["beforeRequest"]);
	});

	test("dispatches like durable's hooks.each: beforeRequest projects, beforeCompact has no handler", async () => {
		// Minimal stand-in for the only dispatch point
		// (packages/durable/src/harness/generation.ts:311-314): each(hookName, run)
		// invokes the hookName handler of every registration on the generation task.
		const extension = createSystemPromptOverrideExtension(() => "#forced");
		const registrations = extension.hooks ?? [];
		const dispatched: string[] = [];
		const each = async (hookName: string, payload: unknown): Promise<unknown> => {
			dispatched.push(hookName);
			let current = payload;
			for (const registration of registrations) {
				if (registration.task !== "pi.generation") continue;
				const handler = (
					registration.handlers as Record<string, ((request: unknown) => Promise<unknown>) | undefined>
				)[hookName];
				const replaced = await handler?.(current);
				if (replaced !== undefined) current = replaced;
			}
			return current;
		};

		const input: Message[] = [systemMessage, userMessage];
		const request = (await each("beforeRequest", { messages: input })) as { messages: readonly Message[] };
		expect(request.messages[0].role).toBe("system");
		expect(request.messages[0].role === "system" ? request.messages[0].content : undefined).toBe("#forced");
		expect(request.messages[1]).toBe(userMessage);

		// Compaction dispatches beforeCompact, not beforeRequest
		// (packages/durable/src/harness/compaction.ts:146); the extension registers
		// no handler for it, so a compact-shaped payload would pass through.
		const compactPayload = { kind: "compact" };
		const untouched = await each("beforeCompact", compactPayload);
		expect(untouched).toBe(compactPayload);
		expect(dispatched).toEqual(["beforeRequest", "beforeCompact"]);
	});

	test("passes the request through by reference when there is no override text", async () => {
		// The hook returns undefined, so durable keeps its own messages reference:
		// the dispatch site only replaces messages when the hook result is defined
		// (packages/durable/src/harness/generation.ts:312-314). Nothing is copied.
		const holder = createSystemPromptOverrideHolder();
		const handler = beforeRequestHandler(createSystemPromptOverrideExtension(() => holder.get()));
		const input: Message[] = [systemMessage, userMessage];

		const result = await handler({ messages: input });

		expect(result).toBeUndefined();
		expect(input[0]).toBe(systemMessage);
		expect(input[1]).toBe(userMessage);
	});

	test("applies the holder's override text to the request", async () => {
		const holder = createSystemPromptOverrideHolder();
		const handler = beforeRequestHandler(createSystemPromptOverrideExtension(() => holder.get()));
		const input: Message[] = [systemMessage, userMessage];

		expect(await handler({ messages: input })).toBeUndefined();
		holder.set({}, "#forced");
		const result = await handler({ messages: input });

		const head = result?.messages?.[0];
		expect(head?.role).toBe("system");
		expect(head?.role === "system" ? head.content : undefined).toBe("#forced");
		expect(head?.role === "system" ? head.toolsAdded : undefined).toEqual(systemMessage.toolsAdded);
		expect(result?.messages).toHaveLength(2);
		expect(result?.messages?.[1]).toBe(userMessage);
	});

	test("a throwing handler does not fail the run and is reported", async () => {
		const onError = vi.fn<SystemPromptOverrideErrorReporter>();
		const handler = beforeRequestHandler(
			createSystemPromptOverrideExtension(() => {
				throw new Error("getter exploded");
			}, onError),
		);
		const input: Message[] = [systemMessage, userMessage];

		// Resolves instead of throwing: the request passes through, the run goes on.
		await expect(handler({ messages: input })).resolves.toBeUndefined();
		expect(onError).toHaveBeenCalledTimes(1);
		const reported = onError.mock.calls[0]?.[0];
		expect(reported?.extensionPath).toBe("<durable-tui>");
		expect(reported?.event).toBe("beforeRequest");
		expect(reported?.error).toBe("getter exploded");
		expect(reported?.stack).toBeDefined();
		expect(input[0]).toBe(systemMessage);
		expect(input[1]).toBe(userMessage);
	});

	test("a throwing handler without a reporter still passes through", async () => {
		const handler = beforeRequestHandler(
			createSystemPromptOverrideExtension(() => {
				throw new Error("getter exploded");
			}),
		);
		const input: Message[] = [systemMessage, userMessage];

		await expect(handler({ messages: input })).resolves.toBeUndefined();
		expect(input[0]).toBe(systemMessage);
	});
});
