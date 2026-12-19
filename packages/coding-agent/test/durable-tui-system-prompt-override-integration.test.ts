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

describe("durable-tui systemPrompt override on a real durable harness", () => {
	test("the override projects onto every request of its run, keeps the tools, runs after the context handler, and clears at the settle", async () => {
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

		// Capture every outgoing request through the faux provider's response steps.
		const requests: { role: string }[][] = [];
		const dispatchOrder: string[] = [];
		const toolCallRound: FauxResponseStep = async (context) => {
			requests.push([...context.messages]);
			dispatchOrder.push("model-request");
			return fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })], { stopReason: "toolUse" });
		};
		const textRound =
			(text: string): FauxResponseStep =>
			async (context) => {
				requests.push([...context.messages]);
				dispatchOrder.push("model-request");
				return fauxAssistantMessage(text);
			};
		faux.setResponses([toolCallRound, textRound("DONE"), textRound("SECOND")]);

		const created = await createDurableTuiSession({ cwd: dir, continueSession: false });
		try {
			// Simulate the before_agent_start handler override for the FIRST prompt only:
			// the real runner normalizes the shared options object (runner.ts:1444) and a
			// returned `systemPrompt` overwrites `forceSystemPrompt` (runner.ts:1472-1473).
			const runner = created.session.extensionRunner;
			const realEmitBeforeAgentStart = runner.emitBeforeAgentStart.bind(runner);
			let overridesLeft = 1;
			runner.emitBeforeAgentStart = async (trigger, options) => {
				const result = await realEmitBeforeAgentStart(trigger, options);
				if (overridesLeft > 0) {
					overridesLeft--;
					result.systemPromptOptions.forceSystemPrompt = FORCED_PROMPT;
				}
				return result;
			};
			// Prove the context handler runs before the projection: register a context
			// handler on the stable runner surface `pi-context-events` dispatches, then
			// compare the dispatch order against the provider's request captures.
			const realHasHandlers = runner.hasHandlers.bind(runner);
			runner.hasHandlers = (eventType: string) => eventType === "context" || realHasHandlers(eventType);
			const realEmitContext = runner.emitContext.bind(runner);
			runner.emitContext = async (messages) => {
				dispatchOrder.push("context");
				return await realEmitContext(messages);
			};

			// Run 1: two model requests (assistant tool call -> tool result -> answer),
			// both under the override installed by this run's preparation.
			await created.session.prompt("Read note.txt with the read tool, then summarize it.");
			// Run 2: a fresh prompt with no handler override; the run ended and cleared
			// the run 1 override.
			await created.session.prompt("Just say SECOND.");

			expect(requests.length).toBe(3);
			const [first, second, third] = requests;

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
			await created.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
