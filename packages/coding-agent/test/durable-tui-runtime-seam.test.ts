import { describe, expect, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { DurableRuntimeSeam } from "../src/experimental/durable-tui/durable-runtime-seam.ts";
import { bindHeadlessInternals } from "../src/experimental/durable-tui/headless-session.ts";

type RuntimeStub = {
	sendMessage: (...args: unknown[]) => void;
	sendUserMessage: (...args: unknown[]) => void;
	appendEntry: (...args: unknown[]) => void;
};

/** Minimal session exposing only the private runtime shape bindRuntimeSeam touches. */
function fakeSession(runtime: Partial<RuntimeStub> | undefined) {
	const fullRuntime: RuntimeStub = {
		sendMessage: vi.fn(),
		sendUserMessage: vi.fn(),
		appendEntry: vi.fn(),
		...runtime,
	};
	const emitError = vi.fn();
	const session = {
		extensionRunner: { runtime: runtime === undefined ? undefined : fullRuntime, emitError },
	} as unknown as AgentSession;
	return { session, runtime: fullRuntime, emitError };
}

function createSeam() {
	const sendMessage = vi.fn(async (..._args: unknown[]) => undefined);
	const sendUserMessage = vi.fn(async (..._args: unknown[]) => undefined);
	const persistCustomEntry = vi.fn(async (_entry: unknown) => undefined);
	const seam: DurableRuntimeSeam = {
		submitInput: async () => {},
		submitWrite: async () => {},
		emitToolCall: async () => ({}),
		emitToolResult: async (_call, result) => result,
		persistCustomEntry,
		sendUserMessage,
		sendMessage,
	};
	return { seam, sendMessage, sendUserMessage, persistCustomEntry };
}

describe("bindRuntimeSeam", () => {
	test("routes pi.sendMessage through seam.sendMessage with message and options", () => {
		const { session, runtime } = fakeSession({});
		const seam = createSeam();
		expect(bindHeadlessInternals(session).bindRuntimeSeam(seam.seam)).toBe(true);

		const message = { customType: "topic-memory", content: "hello", display: false, details: { k: 1 } };
		const options = { triggerTurn: true, deliverAs: "steer" as const };
		runtime.sendMessage(message, options);

		expect(seam.sendMessage).toHaveBeenCalledTimes(1);
		expect(seam.sendMessage).toHaveBeenCalledWith(message, options);
	});

	test("routes pi.sendUserMessage through seam.sendUserMessage with content and options", () => {
		const { session, runtime } = fakeSession({});
		const seam = createSeam();
		expect(bindHeadlessInternals(session).bindRuntimeSeam(seam.seam)).toBe(true);

		const content = [
			{ type: "text" as const, text: "hi" },
			{ type: "image" as const, data: "AAAA", mimeType: "image/png" },
		];
		const options = { deliverAs: "followUp" as const, expandPromptTemplates: true };
		runtime.sendUserMessage(content, options);

		expect(seam.sendUserMessage).toHaveBeenCalledTimes(1);
		expect(seam.sendUserMessage).toHaveBeenCalledWith(content, options);
	});

	test("routes pi.appendEntry through seam.persistCustomEntry", () => {
		const { session, runtime } = fakeSession({});
		const seam = createSeam();
		expect(bindHeadlessInternals(session).bindRuntimeSeam(seam.seam)).toBe(true);

		runtime.appendEntry("my-type", { n: 1 });

		expect(seam.persistCustomEntry).toHaveBeenCalledTimes(1);
		expect(seam.persistCustomEntry).toHaveBeenCalledWith({ customType: "my-type", data: { n: 1 } });
	});

	test("reports async seam rejections through runner.emitError instead of throwing", async () => {
		const { session, runtime, emitError } = fakeSession({});
		const seam = createSeam();
		seam.sendMessage.mockRejectedValueOnce(new Error("busy"));
		seam.sendUserMessage.mockRejectedValueOnce(new Error("rejected"));
		seam.persistCustomEntry.mockRejectedValueOnce(new Error("write failed"));
		expect(bindHeadlessInternals(session).bindRuntimeSeam(seam.seam)).toBe(true);

		runtime.sendMessage({ customType: "x", content: "y" });
		runtime.sendUserMessage("hi");
		runtime.appendEntry("x");

		await vi.waitFor(() => expect(emitError).toHaveBeenCalledTimes(3));
		expect(emitError).toHaveBeenCalledWith({
			extensionPath: "<runtime>",
			event: "send_message",
			error: "busy",
		});
		expect(emitError).toHaveBeenCalledWith({
			extensionPath: "<runtime>",
			event: "send_user_message",
			error: "rejected",
		});
		expect(emitError).toHaveBeenCalledWith({
			extensionPath: "<runtime>",
			event: "append_entry",
			error: "write failed",
		});
	});
});

describe("bindRuntimeSeam without a seam", () => {
	test("makes pi.sendMessage, pi.sendUserMessage, and pi.appendEntry throw actionable errors", () => {
		const { session, runtime } = fakeSession({});
		expect(bindHeadlessInternals(session).bindRuntimeSeam(undefined)).toBe(true);

		expect(() => runtime.sendMessage({ customType: "x", content: "y" })).toThrow(
			/pi\.sendMessage is unavailable.*DurableAgentSession/,
		);
		expect(() => runtime.sendUserMessage("hi")).toThrow(/pi\.sendUserMessage is unavailable.*DurableAgentSession/);
		expect(() => runtime.appendEntry("x")).toThrow(/pi\.appendEntry is unavailable.*DurableAgentSession/);
	});

	test("returns false when any runtime entry is missing", () => {
		const missingAppend = fakeSession({ appendEntry: undefined });
		const missingRuntime = fakeSession(undefined);

		expect(bindHeadlessInternals(missingAppend.session).bindRuntimeSeam(createSeam().seam)).toBe(false);
		expect(bindHeadlessInternals(missingRuntime.session).bindRuntimeSeam(createSeam().seam)).toBe(false);
	});
});
