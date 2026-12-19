// Integration layer for the `before_agent_start` `systemPrompt` override (ticket 020 §4.3,
// B-WP2b/B-WP3): a REAL durable Harness with the REAL coding registry (pi-prompt,
// pi-context-events, CodingTools, the facade's bridge prompt and override extensions) drives
// model requests through a faux provider that captures every outgoing request. The stable
// runner is patched the way a `before_agent_start` handler would behave: its shared options
// object gets `forceSystemPrompt` set (core/extensions/runner.ts:1472-1473), which is exactly
// what the facade's `runBeforeAgentStart` reads back as `outcome.systemPrompt`.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	createModels,
	type FauxProviderHandle,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import { describe, expect, test, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createDurableTuiSession } from "../src/experimental/durable-tui/durable-agent-session.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

const h = vi.hoisted(() => ({
	session: undefined as unknown,
	services: undefined as unknown,
	sessionFactory: undefined as unknown as (options: unknown) => Promise<AgentSession>,
	location: {
		cwd: "",
		directory: "",
		database: "",
		id: "location-1",
		created: true,
		release: vi.fn(async () => undefined),
	},
}));

vi.mock("../src/core/agent-session-services.ts", () => ({
	createAgentSessionServices: vi.fn(async () => h.services),
	createAgentSessionFromServices: vi.fn(async (options: unknown) => {
		const session = await h.sessionFactory(options);
		h.session = session;
		return { session, extensionsResult: {} };
	}),
}));
vi.mock("../src/experimental/durable-tui/session-location.ts", () => ({
	selectTuiSession: vi.fn(async () => h.location),
	selectTuiSessionById: vi.fn(async () => h.location),
}));
vi.mock("../src/experimental/durable-tui/session-meta.ts", () => ({
	readMeta: vi.fn(async () => ({})),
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
// The REAL createCodingRegistry / createHarnessSettings / ExecutionEnvs stay: the override
// extension must run against pi-context-events and the coding tools exactly as wired.
vi.mock("../src/experimental/durable-tui/harness-setup.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/experimental/durable-tui/harness-setup.ts")>();
	return {
		...actual,
		configureHarnessHttp: vi.fn(),
		findInitialAgentModel: vi.fn(async () => ({
			model: { provider: "faux", modelId: "faux-1" },
			thinkingLevel: undefined,
			fallbackMessage: undefined,
		})),
	};
});

/** The override text a before_agent_start handler returns for the first prompt only. */
const FORCED_PROMPT = "#forced integration prompt\n\nThe base prompt is replaced for this run.";

interface OverrideHarness {
	dir: string;
	faux: FauxProviderHandle;
	/** Every outgoing model request, captured as the messages the provider received. */
	requests: { role: string }[][];
	session: AgentSession;
	close(): Promise<void>;
}

/**
 * One shared real-harness fixture per test: temp session dir, faux provider, in-memory model
 * registry, and the durable facade session wired exactly as the first integration test below.
 */
async function setupOverrideHarness(): Promise<OverrideHarness> {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-override-integration-"));
	const sessionDir = join(dir, "session");
	mkdirSync(sessionDir, { recursive: true });
	writeFileSync(join(dir, "note.txt"), "integration note\n");
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const fauxModel = models.getModel("faux", "faux-1");
	if (fauxModel === undefined) throw new Error("faux model missing");
	const modelRuntime = getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory()));
	h.location = { ...h.location, cwd: dir, directory: sessionDir, database: join(sessionDir, "session.sqlite") };
	h.services = {
		cwd: dir,
		agentDir: sessionDir,
		modelRuntime: models,
		settingsManager: {
			getSkillPaths: () => [],
			getGlobalSettings: () => ({}),
			getHttpIdleTimeoutMs: () => 0,
			getProviderRetrySettings: () => ({}),
			getRetrySettings: () => ({ maxRetries: 0 }),
			getCompactionSettings: () => ({}),
			getSteeringMode: () => "one-at-a-time",
			getFollowUpMode: () => "one-at-a-time",
		},
		resourceLoader: {
			getSkills: () => ({ skills: [], diagnostics: [] }),
			getPrompts: () => ({ prompts: [], diagnostics: [] }),
			getSystemPrompt: () => undefined,
			getAppendSystemPrompt: () => [],
		},
		diagnostics: [],
	};
	h.sessionFactory = async (options: unknown) => {
		const { sessionManager } = options as { sessionManager: SessionManager };
		return new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				streamFn: streamSimple,
				initialState: {
					model: fauxModel,
					systemPrompt: "You are a helpful assistant.",
					tools: [],
					thinkingLevel: "off",
				},
			}),
			sessionManager,
			settingsManager: SettingsManager.inMemory(),
			cwd: dir,
			modelRuntime,
			resourceLoader: createTestResourceLoader(),
		});
	};
	const requests: { role: string }[][] = [];
	const created = await createDurableTuiSession({ cwd: dir, continueSession: false });
	return {
		dir,
		faux,
		requests,
		session: created.session as AgentSession,
		close: async () => {
			await created.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

/**
 * Make the next `count` before_agent_start dispatches return the override text, the way a
 * real handler would: the runner normalizes the shared options object (runner.ts:1444) and a
 * returned `systemPrompt` overwrites `forceSystemPrompt` (runner.ts:1472-1473).
 */
function overrideNextPrompts(session: AgentSession, count: number): void {
	const runner = session.extensionRunner;
	const realEmitBeforeAgentStart = runner.emitBeforeAgentStart.bind(runner);
	let overridesLeft = count;
	runner.emitBeforeAgentStart = async (trigger, options) => {
		const result = await realEmitBeforeAgentStart(trigger, options);
		if (overridesLeft > 0) {
			overridesLeft--;
			result.systemPromptOptions.forceSystemPrompt = FORCED_PROMPT;
		}
		return result;
	};
}

type CaptureStepOptions = {
	/** Answer text for a plain assistant turn (default "DONE"). */
	answer?: string;
	/** Respond with a read-tool call instead of text. */
	toolCall?: boolean;
	/** Hold the response until resolved; the request is captured before waiting. */
	gate?: Promise<void>;
};

/** A faux response step that captures the outgoing request, then answers. */
const captureStep =
	(harness: Pick<OverrideHarness, "requests">, options: CaptureStepOptions = {}): FauxResponseStep =>
	async (context) => {
		harness.requests.push([...context.messages]);
		if (options.gate !== undefined) await options.gate;
		if (options.toolCall === true) {
			return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], { stopReason: "toolUse" });
		}
		return fauxAssistantMessage(options.answer ?? "DONE");
	};

/** Content of the first system message of a captured request (the projected head when overridden). */
function firstSystemContent(request: readonly { role: string }[]): unknown {
	const system = request.find((message) => message.role === "system");
	return (system as { content?: unknown } | undefined)?.content;
}

/**
 * Bound an await that depends on the durable engine settling a submission. The settle is
 * expected within seconds; a deadline turns an engine-side stall into a named failure
 * instead of an opaque test timeout.
 */
function withDeadline<T>(promise: Promise<T>, label: string, ms = 20_000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise.finally(() => {
			if (timer !== undefined) clearTimeout(timer);
		}),
		new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
		}),
	]);
}

describe("durable-tui systemPrompt override on a real durable harness", () => {
	test("the override projects onto every request of its run, keeps the tools, runs after the context handler, and clears at the settle", async () => {
		const harness = await setupOverrideHarness();
		try {
			// Simulate the before_agent_start handler override for the FIRST prompt only.
			overrideNextPrompts(harness.session, 1);

			// Capture every outgoing request through the faux provider's response steps,
			// recording the dispatch order alongside the context handler below.
			const dispatchOrder: string[] = [];
			const toolCallRound: FauxResponseStep = async (context) => {
				harness.requests.push([...context.messages]);
				dispatchOrder.push("model-request");
				return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], { stopReason: "toolUse" });
			};
			const textRound =
				(text: string): FauxResponseStep =>
				async (context) => {
					harness.requests.push([...context.messages]);
					dispatchOrder.push("model-request");
					return fauxAssistantMessage(text);
				};
			harness.faux.setResponses([toolCallRound, textRound("SECOND"), textRound("SPARE")]);

			// Prove the context handler runs before the projection: register a context
			// handler on the stable runner surface `pi-context-events` dispatches, then
			// compare the dispatch order against the provider's request captures.
			const runner = harness.session.extensionRunner;
			const realHasHandlers = runner.hasHandlers.bind(runner);
			runner.hasHandlers = (eventType: string) => eventType === "context" || realHasHandlers(eventType);
			const realEmitContext = runner.emitContext.bind(runner);
			runner.emitContext = async (messages) => {
				dispatchOrder.push("context");
				return await realEmitContext(messages);
			};

			// Run 1: two model requests (assistant tool call -> tool result -> answer),
			// both under the override installed by this run's preparation.
			await harness.session.prompt("Read note.txt with the read tool, then summarize it.");
			// Run 2: a fresh prompt with no handler override; the run ended and cleared
			// the run 1 override.
			await harness.session.prompt("Just say SECOND.");

			expect(harness.requests.length).toBe(3);
			const [first, second, third] = harness.requests;

			// First request: exactly one system message, its content is the override
			// text, and it carries no sections (they are dropped with the base prompt).
			const firstSystems = first.filter((message) => message.role === "system");
			expect(firstSystems).toHaveLength(1);
			const firstHead = firstSystems[0] as unknown as {
				content: unknown;
				sections?: unknown;
				toolsAdded?: unknown[];
			};
			expect(firstHead.content).toBe(FORCED_PROMPT);
			expect(firstHead.sections).toBeUndefined();
			// The tool declarations from the durable system message survive the fold,
			// matching the uncovered baseline's declared tool count.
			const uncovered = getCurrentSystemMessage(third as never);
			const uncoveredCount = uncovered?.toolsAdded?.length ?? -1;
			expect(uncoveredCount).toBeGreaterThan(0);
			expect(firstHead.toolsAdded?.length).toBe(uncoveredCount);

			// Second request of the SAME run: still projected onto the override.
			const secondSystems = second.filter((message) => message.role === "system");
			expect(secondSystems).toHaveLength(1);
			expect((secondSystems[0] as unknown as { content: unknown }).content).toBe(FORCED_PROMPT);

			// After the run settled, the next prompt goes out with the plain prompt.
			const thirdSystems = third.filter((message) => message.role === "system");
			expect(thirdSystems.length).toBeGreaterThan(0);
			expect((thirdSystems[0] as unknown as { content: unknown }).content).not.toBe(FORCED_PROMPT);

			// The context handler ran before each request was sent; the projection
			// happens inside the same beforeRequest dispatch (install order puts it
			// after pi-context-events), so it always lands between the two.
			expect(dispatchOrder).toEqual([
				"context",
				"model-request",
				"context",
				"model-request",
				"context",
				"model-request",
			]);
		} finally {
			await harness.close();
		}
	}, 60_000);

	test("a prompt queued while a run streams must not drop that run's override: the run and its continuation chain stay overridden, later runs go plain", async () => {
		const harness = await setupOverrideHarness();
		// Run 1: request 1 is the tool-call round; request 2 is the final answer and is
		// held on a gate so the queued prompt deterministically lands while run 1 is
		// still streaming (the gate, not the request count, pins the live run: a warm
		// worker can have both requests in flight before the first poll).
		let releaseFinal: (() => void) | undefined;
		try {
			overrideNextPrompts(harness.session, 1);
			const finalGate = new Promise<void>((resolve) => {
				releaseFinal = resolve;
			});
			harness.faux.setResponses([
				captureStep(harness, { toolCall: true }),
				captureStep(harness, { answer: "DONE", gate: finalGate }),
				captureStep(harness, { answer: "QUEUED ANSWER" }),
				captureStep(harness, { answer: "FRESH" }),
				captureStep(harness, { answer: "SPARE" }),
			]);

			// Run 1 starts with the override (first before_agent_start dispatch). Wait
			// until its first request is in flight, i.e. the run is live.
			const run1 = harness.session.prompt("Read note.txt with the read tool, then summarize it.");
			{
				const deadline = Date.now() + 10_000;
				while (harness.requests.length < 1 && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
			}
			expect(harness.requests.length).toBeGreaterThanOrEqual(1);
			expect(harness.session.isStreaming).toBe(true);

			// Queue a second prompt while run 1 streams (the gate still holds run 1's
			// final answer, so the run cannot have ended). This takes the
			// preparation-less busy branch of the facade prompt path: no idle
			// preparation is claimed and no before_agent_start fires for it, so it must
			// not touch run 1's live override.
			await withDeadline(
				harness.session.prompt("queued while streaming", { streamingBehavior: "followUp" }),
				"queued prompt admission",
			);

			// Let run 1 finish; the queued follow-up then rides the agent_before_settle
			// continuation (one more model request) before the chain settles.
			releaseFinal?.();
			await withDeadline(run1, "run 1 settle (including its continuation chain)");

			expect(harness.requests.length).toBe(3);
			const [first, second, chained] = harness.requests;

			// Run 1's first request carries the override (rule 1).
			expect(firstSystemContent(first)).toBe(FORCED_PROMPT);
			// THE BUG: run 1's second request must still carry the override. The queued
			// prompt's preparation installed nothing (claimed === false), so its rule-3
			// cleanup has nothing of its own to drop and must not drop the live one.
			expect(firstSystemContent(second)).toBe(FORCED_PROMPT);
			// The continuation request is the same logical run's chain (ticket 020 §4.2
			// rule 2: the override lives until the run's settle, and the chain defers the
			// settle — the watch chain keeps `running` true across continuations). It
			// therefore carries run 1's override, matching the stable session where a
			// run's forced prompt covers its steering/follow-up turns.
			expect(firstSystemContent(chained)).toBe(FORCED_PROMPT);

			// After the chain settled, a fresh prompt must go out with the plain prompt.
			await withDeadline(harness.session.prompt("fresh prompt after settle"), "fresh prompt settle");
			expect(harness.requests.length).toBe(4);
			expect(firstSystemContent(harness.requests[3])).not.toBe(FORCED_PROMPT);
		} finally {
			// Release the gate first: a live run would wedge harness.close().
			releaseFinal?.();
			await harness.close();
		}
	}, 60_000);

	test("a single-request run without tool calls keeps its override and clears at the settle", async () => {
		const harness = await setupOverrideHarness();
		try {
			overrideNextPrompts(harness.session, 1);
			harness.faux.setResponses([
				captureStep(harness, { answer: "ONLY" }),
				captureStep(harness, { answer: "FRESH" }),
				captureStep(harness, { answer: "SPARE" }),
			]);

			await withDeadline(harness.session.prompt("one-shot run"), "run settle");
			expect(harness.requests.length).toBe(1);
			expect(firstSystemContent(harness.requests[0])).toBe(FORCED_PROMPT);

			// After the run settled, the next prompt goes out with the plain prompt.
			await withDeadline(harness.session.prompt("fresh after settle"), "fresh prompt settle");
			expect(harness.requests.length).toBe(2);
			expect(firstSystemContent(harness.requests[1])).not.toBe(FORCED_PROMPT);
		} finally {
			await harness.close();
		}
	}, 60_000);

	test("an abort mid-run drops the override: the aborted run's request had it, the next run does not", async () => {
		const harness = await setupOverrideHarness();
		let releaseHeld: (() => void) | undefined;
		try {
			overrideNextPrompts(harness.session, 1);
			// Hold run 1's answer on a gate so the abort lands while the run is live.
			const heldGate = new Promise<void>((resolve) => {
				releaseHeld = resolve;
			});
			harness.faux.setResponses([
				captureStep(harness, { answer: "HELD", gate: heldGate }),
				captureStep(harness, { answer: "FRESH" }),
				captureStep(harness, { answer: "SPARE" }),
			]);

			const run1 = harness.session.prompt("abort me");
			{
				const deadline = Date.now() + 10_000;
				while (harness.requests.length < 1 && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
			}
			expect(harness.requests.length).toBeGreaterThanOrEqual(1);
			expect(harness.session.isStreaming).toBe(true);

			// Abort is one of the run's ends (ticket 020 §4.2 rule 2): the live override
			// is dropped right away, before the run even finishes unwinding. The facade
			// clears it synchronously when abort() is called; the engine's unwind needs
			// the held response released first, so abort is awaited after the release.
			const aborting = harness.session.abort();
			releaseHeld?.();
			await withDeadline(aborting, "abort settle");
			await withDeadline(run1, "aborted run settle");

			expect(harness.requests.length).toBe(1);
			expect(firstSystemContent(harness.requests[0])).toBe(FORCED_PROMPT);

			// The next run must go out with the plain prompt.
			await withDeadline(harness.session.prompt("fresh after abort"), "fresh prompt settle");
			expect(harness.requests.length).toBe(2);
			expect(firstSystemContent(harness.requests[1])).not.toBe(FORCED_PROMPT);
		} finally {
			releaseHeld?.();
			await harness.close();
		}
	}, 60_000);

	test("a steer mid-run does not disturb the run's override, and the post-settle run goes plain", async () => {
		const harness = await setupOverrideHarness();
		let releaseDone: (() => void) | undefined;
		try {
			overrideNextPrompts(harness.session, 1);
			// Hold run 1's final answer on a gate so the steer lands mid-run.
			const doneGate = new Promise<void>((resolve) => {
				releaseDone = resolve;
			});
			harness.faux.setResponses([
				captureStep(harness, { toolCall: true }),
				captureStep(harness, { answer: "DONE", gate: doneGate }),
				captureStep(harness, { answer: "STEERED" }),
				captureStep(harness, { answer: "FRESH" }),
				captureStep(harness, { answer: "SPARE" }),
			]);

			const run1 = harness.session.prompt("Read note.txt with the read tool, then summarize it.");
			{
				const deadline = Date.now() + 10_000;
				while (harness.requests.length < 1 && Date.now() < deadline) {
					await new Promise((resolve) => setTimeout(resolve, 10));
				}
			}
			expect(harness.requests.length).toBeGreaterThanOrEqual(1);
			expect(harness.session.isStreaming).toBe(true);

			// The busy steer path resolves at admission and never touches the override.
			// Durable places a steer at the first boundary after admission: mid-run at a
			// postTools boundary (the steered text then rides the run's next request) or
			// at the final boundary (it starts one more turn). Both are legitimate, so
			// the request count is not asserted — what matters is that the steered text
			// reached the model and every request of the run kept the forced prompt.
			await withDeadline(harness.session.steer("steer mid-run"), "steer admission");
			releaseDone?.();
			await withDeadline(run1, "run settle (including the steered turn)");

			const runRequests = [...harness.requests];
			expect(runRequests.length).toBeGreaterThanOrEqual(2);
			const steeredUserTexts = runRequests.flatMap((request) =>
				request
					.filter((message) => message.role === "user")
					.map((message) => JSON.stringify((message as unknown as { content: unknown }).content)),
			);
			expect(steeredUserTexts.some((text) => text.includes("steer mid-run"))).toBe(true);
			for (const request of runRequests) {
				expect(firstSystemContent(request)).toBe(FORCED_PROMPT);
			}

			// After the run settled, the next prompt is plain.
			await withDeadline(harness.session.prompt("fresh after steer"), "fresh prompt settle");
			expect(harness.requests.length).toBe(runRequests.length + 1);
			expect(firstSystemContent(harness.requests[harness.requests.length - 1])).not.toBe(FORCED_PROMPT);
		} finally {
			releaseDone?.();
			await harness.close();
		}
	}, 60_000);
});
