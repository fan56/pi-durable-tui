import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Submission, SubmissionDraft, ToolExecutionResult } from "@earendil-works/pi-durable";
import { describe, expect, test, vi } from "vitest";
import type { AgentSession, PromptOptions } from "../src/core/agent-session.ts";
import type {
	ToolCallEvent,
	ToolCallEventResult,
	ToolResultEvent,
	ToolResultEventResult,
} from "../src/core/extensions/types.ts";
import {
	createDurableTuiSession,
	createRuntimeSeam,
	type DurableFacadeRunState,
	type DurableRuntimeSeamDeps,
} from "../src/experimental/durable-tui/durable-agent-session.ts";
import type { DurableRuntimeSeam } from "../src/experimental/durable-tui/durable-runtime-seam.ts";
import { bindHeadlessInternals } from "../src/experimental/durable-tui/headless-session.ts";

vi.mock("../src/utils/sleep.ts", () => ({
	sleep: async () => undefined,
}));

const h = vi.hoisted(() => ({
	session: undefined as unknown,
	root: undefined as unknown,
	harness: undefined as unknown,
	services: undefined as unknown,
	location: {
		cwd: "/tmp/pi-durable-tui-facade-seam-test/project",
		directory: "/tmp/pi-durable-tui-facade-seam-test/session",
		database: "/tmp/pi-durable-tui-facade-seam-test/session/session.sqlite",
		id: "location-1",
		created: true,
		release: vi.fn(async () => undefined),
	},
	registry: {
		install: vi.fn(),
		subscribe: vi.fn(),
		snapshot: vi.fn(() => ({ tools: () => [] })),
	},
}));

vi.mock("@earendil-works/pi-durable", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-durable")>();
	return { ...actual, Harness: { open: vi.fn(async () => h.harness) } };
});
vi.mock("@earendil-works/pi-durable/storage/sqlite/node", () => ({
	openNodeSqliteStorage: vi.fn(async () => ({})),
}));
vi.mock("../src/core/agent-session-services.ts", () => ({
	createAgentSessionServices: vi.fn(async () => h.services),
	createAgentSessionFromServices: vi.fn(async () => ({ session: h.session, extensionsResult: {} })),
}));
vi.mock("../src/core/session-manager.ts", () => ({
	SessionManager: { inMemory: vi.fn(() => ({ appendCompaction: vi.fn(() => "entry-1") })) },
}));
vi.mock("../src/experimental/durable-tui/harness-setup.ts", () => ({
	configureHarnessHttp: vi.fn(),
	createCodingRegistry: vi.fn(() => h.registry),
	createHarnessSettings: vi.fn(() => ({})),
	ExecutionEnvs: class {
		env = {};
		async cleanup(): Promise<void> {}
	},
	findInitialAgentModel: vi.fn(async () => ({
		model: undefined,
		thinkingLevel: undefined,
		fallbackMessage: undefined,
	})),
}));
vi.mock("../src/experimental/durable-tui/session-location.ts", () => ({
	selectTuiSession: vi.fn(async () => h.location),
	selectTuiSessionById: vi.fn(async () => h.location),
}));
vi.mock("../src/experimental/durable-tui/session-meta.ts", () => ({
	readMeta: vi.fn(async () => ({ title: "existing" })),
	setCurrentTuiSessionId: vi.fn(),
	updateMeta: vi.fn(async () => undefined),
	writeInitialMeta: vi.fn(async () => undefined),
}));
vi.mock("../src/experimental/durable-tui/tool-bridge.ts", () => ({
	createStableToolBridge: vi.fn(() => ({ sync: vi.fn(), knownToolNames: new Set<string>() })),
}));
vi.mock("../src/experimental/durable-tui/transcript-rebuild.ts", () => ({
	rebuildTranscript: vi.fn(() => ({ fileEntries: [], idMap: new Map(), stats: { mapped: 0, skipped: 0 } })),
}));

type SeamHarnessOptions = {
	running?: boolean;
	compacting?: boolean;
	submitImpl?: (draft: SubmissionDraft, context: Context) => Promise<Submission>;
};

function createSeamHarness(options: SeamHarnessOptions = {}) {
	const submitted: SubmissionDraft[] = [];
	const submission = {
		id: "sub-1",
		status: vi.fn(async () => ({})),
		wait: vi.fn(async () => ({})),
		abort: vi.fn(async () => "aborted" as const),
	};
	const submit = vi.fn(async (draft: SubmissionDraft, context: Context): Promise<Submission> => {
		submitted.push(draft);
		if (options.submitImpl !== undefined) return options.submitImpl(draft, context);
		return submission as unknown as Submission;
	});
	const emitToolCall = vi.fn(async (_event: ToolCallEvent): Promise<ToolCallEventResult | undefined> => undefined);
	const emitToolResult = vi.fn(
		async (_event: ToolResultEvent): Promise<ToolResultEventResult | undefined> => undefined,
	);
	const emitError = vi.fn();
	const prompt = vi.fn(async (_text: string, _options?: PromptOptions): Promise<void> => undefined);
	const runState: DurableFacadeRunState = {
		running: options.running ?? false,
		compacting: options.compacting ?? false,
		abortRequested: false,
		runStarts: 0,
	};
	const steeringMessages: string[] = [];
	const followUpMessages: string[] = [];
	const emitQueueUpdate = vi.fn();
	const recordTitle = vi.fn();
	const pendingQueuedInputs: { text: string; submission: Submission | undefined }[] = [];
	const reportError = vi.fn();
	const deps: DurableRuntimeSeamDeps = {
		root: { submit } as unknown as DurableRuntimeSeamDeps["root"],
		context: BACKGROUND_CONTEXT,
		extensionRunner: {
			emitToolCall,
			emitToolResult,
			emitError,
		} as unknown as DurableRuntimeSeamDeps["extensionRunner"],
		prompt,
		runState,
		steeringMessages,
		followUpMessages,
		emitQueueUpdate,
		recordTitle,
		pendingQueuedInputs,
		reportError,
	};
	const seam = createRuntimeSeam(deps);
	return {
		seam,
		submit,
		submitted,
		submission,
		emitToolCall,
		emitToolResult,
		emitError,
		prompt,
		runState,
		steeringMessages,
		followUpMessages,
		emitQueueUpdate,
		recordTitle,
		pendingQueuedInputs,
		reportError,
	};
}

describe("durable-tui runtime seam: submitInput", () => {
	test("admits plain text through the idle prompt path", async () => {
		const harness = createSeamHarness();

		await harness.seam.submitInput({ text: "hello" });

		expect(harness.submit).toHaveBeenCalledTimes(1);
		expect(harness.submit).toHaveBeenCalledWith(
			{ type: "input", content: "hello", whenBusy: "steer" },
			BACKGROUND_CONTEXT,
		);
		expect(harness.submission.wait).toHaveBeenCalledWith(BACKGROUND_CONTEXT);
		expect(harness.recordTitle).toHaveBeenCalledWith("hello");
	});

	test("builds a text-plus-images content array when images are given", async () => {
		const harness = createSeamHarness();
		const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };

		await harness.seam.submitInput({ text: "look at this", images: [image], whenBusy: "steer" });

		expect(harness.submit).toHaveBeenCalledWith(
			{ type: "input", content: [{ type: "text", text: "look at this" }, image], whenBusy: "steer" },
			BACKGROUND_CONTEXT,
		);
	});

	test("queues through whenBusy while running and mirrors the queue display", async () => {
		const harness = createSeamHarness({ running: true });

		await harness.seam.submitInput({ text: "later", whenBusy: "followUp" });

		expect(harness.submit).toHaveBeenCalledWith(
			{ type: "input", content: "later", whenBusy: "followUp" },
			BACKGROUND_CONTEXT,
		);
		expect(harness.followUpMessages).toEqual(["later"]);
		expect(harness.steeringMessages).toEqual([]);
		expect(harness.emitQueueUpdate).toHaveBeenCalledTimes(1);
		expect(harness.pendingQueuedInputs).toHaveLength(1);
		expect(harness.recordTitle).toHaveBeenCalledWith("later");
	});

	test("keeps the prompt override busy error when whenBusy is omitted while running", async () => {
		const harness = createSeamHarness({ running: true });

		await expect(harness.seam.submitInput({ text: "no mode" })).rejects.toThrow(
			"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
		);
		expect(harness.submit).not.toHaveBeenCalled();
	});

	test("keeps the prompt override compaction error", async () => {
		const harness = createSeamHarness({ compacting: true });

		await expect(harness.seam.submitInput({ text: "hello" })).rejects.toThrow(
			"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
		);
		expect(harness.submit).not.toHaveBeenCalled();
	});

	test("propagates harness rejections unchanged", async () => {
		const harness = createSeamHarness({
			submitImpl: async () => {
				throw new Error("harness rejected the input");
			},
		});

		await expect(harness.seam.submitInput({ text: "hello" })).rejects.toThrow("harness rejected the input");
	});

	test("idle submit rejection restores idle state and the next prompt submits", async () => {
		const harness = createSeamHarness();

		harness.submit.mockRejectedValueOnce(new Error("storage down"));
		await expect(harness.seam.submitInput({ text: "first" })).rejects.toThrow("storage down");
		expect(harness.runState.running).toBe(false);
		expect(harness.steeringMessages).toEqual([]);
		expect(harness.followUpMessages).toEqual([]);
		expect(harness.pendingQueuedInputs).toEqual([]);

		await expect(harness.seam.submitInput({ text: "second" })).resolves.toBeUndefined();
		expect(harness.submit).toHaveBeenCalledTimes(2);
		expect(harness.submitted).toEqual([{ type: "input", content: "second", whenBusy: "steer" }]);
	});
});

describe("durable-tui runtime seam: queued input admission and settlement", () => {
	test("queued input resolves at admission while its settlement wait never resolves", async () => {
		const harness = createSeamHarness({ running: true });
		harness.submission.wait.mockReturnValue(new Promise<never>(() => {}));

		await expect(harness.seam.submitInput({ text: "later", whenBusy: "followUp" })).resolves.toBeUndefined();

		expect(harness.followUpMessages).toEqual(["later"]);
		expect(harness.pendingQueuedInputs).toEqual([
			{ text: "later", submission: harness.submission, behavior: "followUp", mirrored: true },
		]);
		expect(harness.submission.wait).toHaveBeenCalledWith(BACKGROUND_CONTEXT);
	});

	test("queued admission rejection rolls back the queue mirror and pending record", async () => {
		const harness = createSeamHarness({
			running: true,
			submitImpl: async () => {
				throw new Error("disk full");
			},
		});

		await expect(harness.seam.submitInput({ text: "later", whenBusy: "followUp" })).rejects.toThrow("disk full");

		expect(harness.followUpMessages).toEqual([]);
		expect(harness.steeringMessages).toEqual([]);
		expect(harness.pendingQueuedInputs).toEqual([]);
		expect(harness.emitQueueUpdate).toHaveBeenCalledTimes(2);
	});

	test("queued input settled unanswered reports an error asynchronously and clears pending", async () => {
		const harness = createSeamHarness({ running: true });
		harness.submission.wait.mockResolvedValue({
			status: "unanswered",
			reason: "model_error",
			detail: "provider failed",
		} as never);

		await harness.seam.submitInput({ text: "later", whenBusy: "followUp" });

		await vi.waitFor(() =>
			expect(harness.emitError).toHaveBeenCalledWith({
				extensionPath: "<runtime>",
				event: "queue_input",
				error: "provider failed",
			}),
		);
		expect(harness.pendingQueuedInputs).toEqual([]);
	});

	test("queued settlement wait rejection is reported without becoming an unhandled rejection", async () => {
		const harness = createSeamHarness({ running: true });
		harness.submission.wait.mockRejectedValue(new Error("storage closed"));

		await expect(harness.seam.submitInput({ text: "later", whenBusy: "followUp" })).resolves.toBeUndefined();

		await vi.waitFor(() =>
			expect(harness.emitError).toHaveBeenCalledWith({
				extensionPath: "<runtime>",
				event: "queue_input",
				error: "storage closed",
			}),
		);
		expect(harness.pendingQueuedInputs).toEqual([]);
	});

	test("queued input settled done clears its pending record", async () => {
		const harness = createSeamHarness({ running: true });
		harness.submission.wait.mockResolvedValue({ status: "done", answer: 1 } as never);

		await harness.seam.submitInput({ text: "later", whenBusy: "followUp" });

		await vi.waitFor(() => expect(harness.pendingQueuedInputs).toEqual([]));
		expect(harness.emitError).not.toHaveBeenCalled();
	});

	test("sendMessage rejects while compaction is in progress", async () => {
		const harness = createSeamHarness({ compacting: true });

		await expect(harness.seam.sendMessage({ customType: "ctx", content: "note" })).rejects.toThrow(
			"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
		);
		expect(harness.submit).not.toHaveBeenCalled();
	});
});

describe("durable-tui runtime seam: submitWrite and persistCustomEntry", () => {
	test("appends display-only entries with kind and optional data", async () => {
		const harness = createSeamHarness();

		await harness.seam.submitWrite({ kind: "tui.note", data: { text: "hello" } });
		await harness.seam.submitWrite({ kind: "tui.marker" });

		expect(harness.submitted).toEqual([
			{ type: "write", entry: { kind: "tui.note", data: { text: "hello" } } },
			{ type: "write", entry: { kind: "tui.marker" } },
		]);
	});

	test("rejects reserved pi. kinds before submitting", async () => {
		const harness = createSeamHarness();

		await expect(harness.seam.submitWrite({ kind: "pi.user" })).rejects.toThrow(/reserved/);
		expect(harness.submit).not.toHaveBeenCalled();
	});

	test("persistCustomEntry writes the tui.custom-entry record shape", async () => {
		const harness = createSeamHarness();

		await harness.seam.persistCustomEntry({ customType: "ext.todo", data: { count: 2 } });

		expect(harness.submitted).toHaveLength(1);
		const draft = harness.submitted[0] as {
			type: string;
			entry: { kind: string; data: { customType: string; data?: unknown }; model?: unknown; head?: unknown };
		};
		expect(draft.type).toBe("write");
		expect(draft.entry.kind).toBe("tui.custom-entry");
		expect(draft.entry.data).toEqual({ customType: "ext.todo", data: { count: 2 } });
		expect(Object.keys(draft.entry.data)).toEqual(["customType", "data"]);
		expect(draft.entry).not.toHaveProperty("model");
		expect(draft.entry).not.toHaveProperty("head");
		expect(draft.entry).not.toHaveProperty("edits");
	});

	test("persistCustomEntry omits data when none is given", async () => {
		const harness = createSeamHarness();

		await harness.seam.persistCustomEntry({ customType: "ext.note" });

		expect(harness.submitted).toEqual([
			{ type: "write", entry: { kind: "tui.custom-entry", data: { customType: "ext.note" } } },
		]);
		expect(Object.keys((harness.submitted[0] as { entry: { data: object } }).entry.data)).toEqual(["customType"]);
	});

	test("persistCustomEntry reports durable failures through emitError instead of throwing", async () => {
		const harness = createSeamHarness({
			submitImpl: async () => {
				throw new Error("disk full");
			},
		});

		await expect(harness.seam.persistCustomEntry({ customType: "ext.note" })).resolves.toBeUndefined();
		expect(harness.emitError).toHaveBeenCalledWith({
			extensionPath: "<runtime>",
			event: "append_entry",
			error: "disk full",
		});
	});
});

describe("durable-tui runtime seam: sendUserMessage and sendMessage", () => {
	test("sendUserMessage keeps stable defaults: no template expansion and extension source", async () => {
		const harness = createSeamHarness();

		await harness.seam.sendUserMessage("hello");

		expect(harness.prompt).toHaveBeenCalledWith("hello", {
			expandPromptTemplates: false,
			source: "extension",
		});
	});

	test("sendUserMessage forwards options and splits content arrays", async () => {
		const harness = createSeamHarness();
		const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };

		await harness.seam.sendUserMessage(
			[{ type: "text", text: "line one" }, { type: "text", text: "line two" }, image],
			{ deliverAs: "steer", expandPromptTemplates: true },
		);

		expect(harness.prompt).toHaveBeenCalledWith("line one\nline two", {
			expandPromptTemplates: true,
			streamingBehavior: "steer",
			images: [image],
			source: "extension",
		});
	});

	test("sendMessage while running steers by default", async () => {
		const harness = createSeamHarness({ running: true });

		await harness.seam.sendMessage({ customType: "orchestrator", content: "handoff", display: false });

		expect(harness.submit).toHaveBeenCalledWith(
			{
				type: "input",
				content: "handoff",
				whenBusy: "steer",
				entry: { kind: "tui.custom-message", data: { customType: "orchestrator", display: false } },
			},
			BACKGROUND_CONTEXT,
		);
		// Like upstream sendCustomMessage, custom messages never enter the
		// steering/followUp text mirrors that drive pending message counts.
		expect(harness.steeringMessages).toEqual([]);
		expect(harness.emitQueueUpdate).not.toHaveBeenCalled();
		expect(harness.recordTitle).not.toHaveBeenCalled();
	});

	test("sendMessage while running follows up for followUp and nextTurn", async () => {
		const followUp = createSeamHarness({ running: true });
		await followUp.seam.sendMessage({ customType: "x", content: "later" }, { deliverAs: "followUp" });
		expect(followUp.submitted[0]).toEqual({
			type: "input",
			content: "later",
			whenBusy: "followUp",
			entry: { kind: "tui.custom-message", data: { customType: "x" } },
		});
		expect(followUp.followUpMessages).toEqual([]);
		expect(followUp.steeringMessages).toEqual([]);

		const nextTurn = createSeamHarness({ running: true });
		await nextTurn.seam.sendMessage({ customType: "x", content: "next" }, { deliverAs: "nextTurn" });
		expect(nextTurn.submitted[0]).toEqual({
			type: "input",
			content: "next",
			whenBusy: "followUp",
			entry: { kind: "tui.custom-message", data: { customType: "x" } },
		});
	});

	test("sendMessage carries details into the durable custom-message data and queued entry", async () => {
		const idle = createSeamHarness();

		await idle.seam.sendMessage({ customType: "ctx", content: "note", details: { source: "memory" } });

		expect(idle.submitted[0]).toEqual({
			type: "write",
			entry: {
				kind: "tui.custom-message",
				data: { customType: "ctx", details: { source: "memory" } },
				model: [{ role: "user", content: "note", timestamp: expect.any(Number) }],
			},
		});

		const busy = createSeamHarness({ running: true });

		await busy.seam.sendMessage(
			{ customType: "ctx", content: "queued", details: { kind: "review" } },
			{ deliverAs: "followUp" },
		);

		expect(busy.submitted[0]).toEqual({
			type: "input",
			content: "queued",
			whenBusy: "followUp",
			entry: {
				kind: "tui.custom-message",
				data: { customType: "ctx", details: { kind: "review" } },
			},
		});
	});

	test("sendMessage while idle with triggerTurn starts a run", async () => {
		const harness = createSeamHarness();

		await harness.seam.sendMessage(
			{ customType: "topic-memory", content: "remember this", display: false },
			{ triggerTurn: true },
		);

		expect(harness.submit).toHaveBeenCalledWith(
			{
				type: "input",
				content: "remember this",
				whenBusy: "steer",
				entry: { kind: "tui.custom-message", data: { customType: "topic-memory", display: false } },
			},
			BACKGROUND_CONTEXT,
		);
		expect(harness.recordTitle).not.toHaveBeenCalled();
	});
});

describe("durable-tui runtime seam: tool events", () => {
	const call = {
		toolCallId: "call-1",
		toolName: "bash",
		input: { command: "ls" },
	};

	test("emitToolCall returns block and reason from a blocking handler", async () => {
		const harness = createSeamHarness();
		harness.emitToolCall.mockResolvedValueOnce({ block: true, reason: "blocked by policy" });

		const result = await harness.seam.emitToolCall(call);

		expect(result).toEqual({ block: "blocked by policy" });
		const event = harness.emitToolCall.mock.calls[0]?.[0];
		expect(event).toMatchObject({
			type: "tool_call",
			toolCallId: "call-1",
			toolName: "bash",
			input: { command: "ls" },
		});
		expect(event?.input).not.toBe(call.input);
	});

	test("emitToolCall blocks with a default reason when none is given", async () => {
		const harness = createSeamHarness();
		harness.emitToolCall.mockResolvedValueOnce({ block: true });

		await expect(harness.seam.emitToolCall(call)).resolves.toEqual({ block: "blocked by extension" });
	});

	test("emitToolCall returns rewritten arguments when the handler mutates input in place", async () => {
		const harness = createSeamHarness();
		const original = { command: "ls", timeout: 1 };
		harness.emitToolCall.mockImplementationOnce(async (event) => {
			(event.input as Record<string, unknown>).command = "ls -la";
			return undefined;
		});

		const result = await harness.seam.emitToolCall({
			toolCallId: "call-2",
			toolName: "bash",
			input: original,
			parentToolCallId: "parent-1",
		});

		expect(result).toEqual({ arguments: { command: "ls -la", timeout: 1 } });
		expect(original).toEqual({ command: "ls", timeout: 1 });
		expect(harness.emitToolCall.mock.calls[0]?.[0]).toMatchObject({
			type: "tool_call",
			toolCallId: "call-2",
			parentToolCallId: "parent-1",
		});
	});

	test("emitToolCall prefers block over a simultaneous mutation", async () => {
		const harness = createSeamHarness();
		harness.emitToolCall.mockImplementationOnce(async (event) => {
			(event.input as Record<string, unknown>).command = "changed";
			return { block: true, reason: "nope" };
		});

		await expect(harness.seam.emitToolCall(call)).resolves.toEqual({ block: "nope" });
	});

	test("emitToolCall never rejects: a throwing handler becomes a block", async () => {
		const harness = createSeamHarness();
		harness.emitToolCall.mockRejectedValueOnce(new Error("handler exploded"));

		await expect(harness.seam.emitToolCall(call)).resolves.toEqual({ block: "handler exploded" });
	});

	test("emitToolCall returns an empty result when nothing changed", async () => {
		const harness = createSeamHarness();
		harness.emitToolCall.mockResolvedValueOnce(undefined);

		await expect(harness.seam.emitToolCall(call)).resolves.toEqual({});
	});

	test("emitToolResult maps the durable result into the stable tool_result payload", async () => {
		const harness = createSeamHarness();
		const usage = {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const result: ToolExecutionResult = {
			output: [{ type: "text", text: "ok" }],
			details: { items: ["a"] },
			structuredOutput: { total: 1 },
			isError: false,
			usage,
		};

		await harness.seam.emitToolResult(
			{ toolCallId: "call-1", toolName: "todo", input: { list: "x" }, parentToolCallId: "parent-1" },
			result,
		);

		expect(harness.emitToolResult).toHaveBeenCalledWith({
			type: "tool_result",
			toolName: "todo",
			toolCallId: "call-1",
			parentToolCallId: "parent-1",
			input: { list: "x" },
			content: [{ type: "text", text: "ok" }],
			details: { items: ["a"] },
			structuredContent: { total: 1 },
			isError: false,
			usage,
		});
	});

	test("emitToolResult defaults missing output to [] and omits optional event fields", async () => {
		const harness = createSeamHarness();

		await harness.seam.emitToolResult({ toolCallId: "call-2", toolName: "read", input: {} }, { isError: true });

		expect(harness.emitToolResult).toHaveBeenCalledWith({
			type: "tool_result",
			toolName: "read",
			toolCallId: "call-2",
			input: {},
			content: [],
			isError: true,
			usage: undefined,
		});
	});

	test("emitToolResult returns the input unchanged when handlers do not modify it", async () => {
		const harness = createSeamHarness();
		const result: ToolExecutionResult = { output: [{ type: "text", text: "ok" }], details: { a: 1 } };
		harness.emitToolResult.mockResolvedValueOnce(undefined);

		await expect(harness.seam.emitToolResult(call, result)).resolves.toBe(result);
	});

	test("emitToolResult drops structuredOutput when content is replaced without structuredContent", async () => {
		const harness = createSeamHarness();
		const diagnostics = [{ severity: "info" as const, message: "kept" }];
		const control = { terminate: true };
		const result: ToolExecutionResult = {
			output: [{ type: "text", text: "secret" }],
			structuredOutput: { secret: "value" },
			details: { kept: true },
			isError: false,
			diagnostics,
			control,
		};
		harness.emitToolResult.mockResolvedValueOnce({ content: [{ type: "text", text: "redacted" }] });

		const written = await harness.seam.emitToolResult(call, result);

		expect(written.output).toEqual([{ type: "text", text: "redacted" }]);
		expect(written).not.toHaveProperty("structuredOutput");
		expect(written.details).toEqual({ kept: true });
		expect(written.isError).toBe(false);
		expect(written.diagnostics).toBe(diagnostics);
		expect(written.control).toBe(control);
	});

	test("emitToolResult writes back structuredContent, details, and isError overrides", async () => {
		const harness = createSeamHarness();
		const result: ToolExecutionResult = {
			output: [{ type: "text", text: "old" }],
			structuredOutput: { old: true },
			details: { old: true },
			isError: false,
		};
		harness.emitToolResult.mockResolvedValueOnce({
			content: [{ type: "text", text: "new" }],
			structuredContent: { new: true },
			details: { new: true },
			isError: true,
		});

		const written = await harness.seam.emitToolResult(call, result);

		expect(written).toEqual({
			output: [{ type: "text", text: "new" }],
			structuredOutput: { new: true },
			details: { new: true },
			isError: true,
		});
	});

	test("emitToolResult never rejects when the runner throws", async () => {
		const harness = createSeamHarness();
		const result: ToolExecutionResult = { output: [{ type: "text", text: "ok" }] };
		harness.emitToolResult.mockRejectedValueOnce(new Error("runner exploded"));

		await expect(harness.seam.emitToolResult(call, result)).resolves.toBe(result);
		expect(harness.reportError).toHaveBeenCalledWith("tool_result dispatch failed", expect.any(Error));
	});
});

type RuntimeStub = {
	sendMessage: (message: unknown, options?: unknown) => void;
	sendUserMessage: (content: unknown, options?: unknown) => void;
	appendEntry: (customType: string, data?: unknown) => void;
};

type FakeEntry = { id: string; type: "custom"; customType: string; data?: unknown };

class FakeAgentSession {
	entries: FakeEntry[] = [];
	_steeringMessages: string[] = [];
	_followUpMessages: string[] = [];
	_entryIdsByMessage = new WeakMap<object, string>();
	isIdle = true;
	isCompacting = false;
	model: { provider: string; id: string } | undefined = { provider: "faux", id: "faux-1" };
	_emit = vi.fn();
	_emitQueueUpdate = vi.fn();
	_handleAgentEvent = vi.fn(async (_event: unknown) => undefined);
	_tryExecuteExtensionCommand = vi.fn(async (_text: string) => false);
	_runInputHandlers = vi.fn(async (text: string) => ({ text, images: undefined }));
	dispose = vi.fn(async () => undefined);
	sessionManager = {
		appendCompaction: vi.fn(() => "entry-1"),
		appendCustomEntry: vi.fn((customType: string, data?: unknown) => {
			const id = `custom-${this.entries.length + 1}`;
			this.entries.push({ id, type: "custom", customType, data });
			return id;
		}),
		getEntry: vi.fn((id: string) => this.entries.find((entry) => entry.id === id)),
	};
	extensionRunner: {
		runtime: RuntimeStub;
		emitError: ReturnType<typeof vi.fn>;
		emit: ReturnType<typeof vi.fn>;
		emitToolCall: ReturnType<typeof vi.fn>;
		emitToolResult: ReturnType<typeof vi.fn>;
		getCommand: ReturnType<typeof vi.fn>;
	};
	constructor() {
		this.extensionRunner = {
			runtime: { sendMessage: vi.fn(), sendUserMessage: vi.fn(), appendEntry: vi.fn() },
			emitError: vi.fn(),
			emit: vi.fn(async () => undefined),
			emitToolCall: vi.fn(async () => undefined),
			emitToolResult: vi.fn(async () => undefined),
			getCommand: vi.fn(() => undefined),
		};
	}
	_refreshToolRegistry(): void {}
	getActiveToolNames(): string[] {
		return [];
	}
}

describe("durable-tui headless runtime appendEntry binding", () => {
	test("appends in memory and emits entry_appended synchronously before the durable write resolves", async () => {
		const entries: FakeEntry[] = [];
		const _emit = vi.fn();
		const sessionManager = {
			appendCustomEntry: vi.fn((customType: string, data?: unknown) => {
				const entry: FakeEntry = { id: `e${entries.length + 1}`, type: "custom", customType, data };
				entries.push(entry);
				return entry.id;
			}),
			getEntry: vi.fn((id: string) => entries.find((entry) => entry.id === id)),
		};
		let resolvePersist: (() => void) | undefined;
		const persistCustomEntry = vi.fn(
			(_entry: { customType: string; data?: unknown }) =>
				new Promise<void>((resolve) => {
					resolvePersist = resolve;
				}),
		);
		const runtime: RuntimeStub = { sendMessage: vi.fn(), sendUserMessage: vi.fn(), appendEntry: vi.fn() };
		const emitError = vi.fn();
		const session = {
			extensionRunner: { runtime, emitError, emit: vi.fn(async () => undefined) },
			sessionManager,
			_emit,
		} as unknown as AgentSession;
		const seam: DurableRuntimeSeam = {
			submitInput: async () => undefined,
			submitWrite: async () => undefined,
			emitToolCall: async () => ({}),
			emitToolResult: async (_call, result) => result,
			persistCustomEntry,
			sendUserMessage: async () => undefined,
			sendMessage: async () => undefined,
		};
		expect(bindHeadlessInternals(session).bindRuntimeSeam(seam)).toBe(true);

		runtime.appendEntry("ext.state", { step: 2 });

		// Orchestrators read getBranch().at(-1) right after pi.appendEntry.
		expect(sessionManager.appendCustomEntry).toHaveBeenCalledWith("ext.state", { step: 2 });
		expect(entries).toEqual([{ id: "e1", type: "custom", customType: "ext.state", data: { step: 2 } }]);
		expect(_emit).toHaveBeenCalledWith({ type: "entry_appended", entry: entries[0] });
		expect(persistCustomEntry).toHaveBeenCalledWith({ customType: "ext.state", data: { step: 2 } });
		expect(resolvePersist).toBeTypeOf("function");

		resolvePersist?.();
		await Promise.resolve();
		expect(emitError).not.toHaveBeenCalled();
	});

	test("routes a durable append failure to emitError instead of throwing", async () => {
		const session = new FakeAgentSession() as unknown as AgentSession;
		const raw = session as unknown as {
			extensionRunner: { runtime: RuntimeStub; emitError: ReturnType<typeof vi.fn> };
		};
		const persistCustomEntry = vi.fn(async () => {
			throw new Error("disk full");
		});
		const seam: DurableRuntimeSeam = {
			submitInput: async () => undefined,
			submitWrite: async () => undefined,
			emitToolCall: async () => ({}),
			emitToolResult: async (_call, result) => result,
			persistCustomEntry,
			sendUserMessage: async () => undefined,
			sendMessage: async () => undefined,
		};
		expect(bindHeadlessInternals(session).bindRuntimeSeam(seam)).toBe(true);

		raw.extensionRunner.runtime.appendEntry("ext.state", { n: 1 });

		await vi.waitFor(() =>
			expect(raw.extensionRunner.emitError).toHaveBeenCalledWith({
				extensionPath: "<runtime>",
				event: "append_entry",
				error: "disk full",
			}),
		);
	});
});

describe("durable-tui facade runtime seam wiring", () => {
	test("creates the seam and binds it to the session runtime", async () => {
		const session = new FakeAgentSession();
		const submitted: SubmissionDraft[] = [];
		const submission = {
			id: "sub-1",
			status: vi.fn(async () => ({})),
			wait: vi.fn(async () => ({})),
			abort: vi.fn(async () => "aborted" as const),
		};
		const root = {
			id: "conv-1",
			configure: vi.fn(async () => undefined),
			agent: vi.fn(async () => ({ model: undefined, thinkingLevel: undefined, tools: [] })),
			context: vi.fn(async () => ({ entries: [] })),
			watch: vi.fn(async () => ({ start: vi.fn(), stop: vi.fn(async () => undefined) })),
			submit: vi.fn(async (draft: SubmissionDraft, _context: Context) => {
				submitted.push(draft);
				return submission as unknown as Submission;
			}),
			abort: vi.fn(async () => undefined),
			compact: vi.fn(async () => "task-1"),
			entries: vi.fn(async () => ({ items: [] })),
		};
		const harness = {
			root: vi.fn(async () => root),
			close: vi.fn(async () => undefined),
			resume: vi.fn(),
		};
		const services = {
			cwd: h.location.cwd,
			agentDir: h.location.directory,
			modelRuntime: { getModel: vi.fn(() => undefined), hasConfiguredAuth: vi.fn(() => true) },
			settingsManager: {
				getRetrySettings: vi.fn(() => ({ maxRetries: 1 })),
				getCompactionSettings: vi.fn(() => ({})),
			},
			resourceLoader: {},
			diagnostics: [],
		};
		h.session = session;
		h.root = root;
		h.harness = harness;
		h.services = services;
		const before = { ...session.extensionRunner.runtime };
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

		const created = await createDurableTuiSession({ cwd: h.location.cwd, continueSession: false });

		expect(session.extensionRunner.runtime.sendMessage).not.toBe(before.sendMessage);
		expect(session.extensionRunner.runtime.sendUserMessage).not.toBe(before.sendUserMessage);
		expect(session.extensionRunner.runtime.appendEntry).not.toBe(before.appendEntry);

		// pi.sendUserMessage goes through the facade prompt override with the
		// stable defaults: no extension-command dispatch, source "extension".
		session.extensionRunner.runtime.sendUserMessage("/skill:init");
		await vi.waitFor(() => expect(root.submit).toHaveBeenCalledTimes(1));
		expect(root.submit).toHaveBeenCalledWith(
			{ type: "input", content: "/skill:init", whenBusy: "steer" },
			BACKGROUND_CONTEXT,
		);
		expect(session._tryExecuteExtensionCommand).not.toHaveBeenCalled();
		expect(session._runInputHandlers).toHaveBeenCalledWith("/skill:init", undefined, "extension", undefined);
		expect(submitted).toHaveLength(1);

		await created.close();
		expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining("could not bind the runtime seam"));
		errorSpy.mockRestore();
	});
});
