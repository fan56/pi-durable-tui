import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Agent } from "@earendil-works/pi-agent-core";
import { createModels, type FauxResponseStep, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { createRegistry, Harness, type Submission } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { describe, expect, test, vi } from "vitest";
import { AgentSession, type AgentSessionEvent } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import {
	createDurableTuiSession,
	createRuntimeSeam,
	type DurableFacadeRunState,
	type DurableRuntimeSeamDeps,
} from "../src/experimental/durable-tui/durable-agent-session.ts";
import { findInitialAgentModel } from "../src/experimental/durable-tui/harness-setup.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

const h = vi.hoisted(() => ({
	session: undefined as unknown,
	services: undefined as unknown,
	registry: undefined as unknown,
	sessionFactory: undefined as unknown,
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
		const factory = h.sessionFactory as (options: unknown) => Promise<AgentSession>;
		const session = await factory(options);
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
vi.mock("../src/experimental/durable-tui/harness-setup.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/experimental/durable-tui/harness-setup.ts")>();
	return {
		...actual,
		configureHarnessHttp: vi.fn(),
		createCodingRegistry: vi.fn(() => h.registry),
		createHarnessSettings: vi.fn(() => ({})),
		findInitialAgentModel: vi.fn(async () => ({
			model: { provider: "faux", modelId: "faux-1" },
			thinkingLevel: undefined,
			fallbackMessage: undefined,
		})),
	};
});

describe("durable-tui runtime seam: real durable queued input", () => {
	test("queued input returns at admission, settles only when the run ends, and cleans pending", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-facade-submit-"));
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const harness = await Harness.open(
			await openNodeSqliteStorage(join(dir, "session.sqlite")),
			{ models, registry: createRegistry() },
			BACKGROUND_CONTEXT,
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT, {
				agent: { model: { provider: "faux", modelId: "faux-1" } },
			});
			let reached!: () => void;
			const reachedPromise = new Promise<void>((resolve) => {
				reached = resolve;
			});
			const hold: FauxResponseStep = (_request, options) =>
				new Promise((_, reject) => {
					reached();
					const signal = options?.signal;
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			faux.setResponses([hold]);

			const started = await root.submit({ type: "input", content: "start", whenBusy: "steer" }, BACKGROUND_CONTEXT);
			await reachedPromise;

			const runState: DurableFacadeRunState = {
				running: true,
				compacting: false,
				abortRequested: false,
				runStarts: 1,
			};
			const pendingQueuedInputs: { text: string; submission: Submission | undefined }[] = [];
			const emitError = vi.fn();
			const seam = createRuntimeSeam({
				root,
				context: BACKGROUND_CONTEXT,
				extensionRunner: {
					emitToolCall: async (_event: unknown) => undefined,
					emitToolResult: async (_event: unknown, result: unknown) => result,
					emitError,
				} as unknown as DurableRuntimeSeamDeps["extensionRunner"],
				prompt: async () => undefined,
				runState,
				steeringMessages: [],
				followUpMessages: [],
				emitQueueUpdate: vi.fn(),
				recordTitle: vi.fn(),
				pendingQueuedInputs,
				reportError: vi.fn(),
			});

			const result = await Promise.race([
				seam.submitInput({ text: "queued", whenBusy: "followUp" }).then(() => "returned"),
				new Promise<string>((resolve) => {
					setTimeout(() => resolve("blocked"), 500);
				}),
			]);
			expect(result).toBe("returned");
			expect(pendingQueuedInputs).toHaveLength(1);
			const queuedSubmission = pendingQueuedInputs[0]?.submission;
			expect(queuedSubmission).toBeDefined();
			if (queuedSubmission === undefined) throw new Error("queued submission missing");

			// The queued input stays unsettled while the run is active.
			let queuedSettled = false;
			void queuedSubmission.wait(BACKGROUND_CONTEXT).then(
				() => {
					queuedSettled = true;
				},
				() => {
					queuedSettled = true;
				},
			);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(queuedSettled).toBe(false);

			await root.abort(BACKGROUND_CONTEXT);
			await queuedSubmission.wait(BACKGROUND_CONTEXT);
			await started.wait(BACKGROUND_CONTEXT);
			await vi.waitFor(() => expect(pendingQueuedInputs).toEqual([]));
			// Aborting a run withdraws the queued input as "aborted" without an error.
			expect(emitError).not.toHaveBeenCalled();
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("surfaces a durable no_model failure as a prompt error", async () => {
		const submission = {
			id: "sub-no-model",
			status: vi.fn(),
			wait: vi.fn(async () => ({ status: "unanswered", reason: "no_model" })),
			abort: vi.fn(async () => "settled" as const),
		};
		const root = { submit: vi.fn(async () => submission) };
		const runState: DurableFacadeRunState = {
			running: false,
			compacting: false,
			abortRequested: false,
			runStarts: 0,
		};
		const seam = createRuntimeSeam({
			root: root as unknown as DurableRuntimeSeamDeps["root"],
			context: BACKGROUND_CONTEXT,
			extensionRunner: {
				emitToolCall: async () => undefined,
				emitToolResult: async (_event: unknown, result: unknown) => result,
				emitError: vi.fn(),
			} as unknown as DurableRuntimeSeamDeps["extensionRunner"],
			prompt: async () => undefined,
			runState,
			steeringMessages: [],
			followUpMessages: [],
			emitQueueUpdate: vi.fn(),
			recordTitle: vi.fn(),
			pendingQueuedInputs: [],
			reportError: vi.fn(),
		});

		await expect(seam.submitInput({ text: "hello" })).rejects.toThrow(
			/No model selected\.\n\nUse \/login to log into a provider/,
		);
		expect(runState.running).toBe(false);
	});
});

describe("durable-tui facade prompt with a real durable harness", () => {
	test("prompt resolves after the final view is ingested: assistant message visible and agent_end emitted", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-facade-prompt-real-"));
		const sessionDir = join(dir, "session");
		mkdirSync(sessionDir, { recursive: true });
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([fauxAssistantMessage("PRINT-OK")]);
		const fauxModel = models.getModel("faux", "faux-1");
		if (fauxModel === undefined) throw new Error("faux model missing");
		const modelRuntime = getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory()));
		h.location = { ...h.location, cwd: dir, directory: sessionDir, database: join(sessionDir, "session.sqlite") };
		h.registry = createRegistry();
		h.services = {
			cwd: dir,
			agentDir: sessionDir,
			modelRuntime: models,
			settingsManager: {
				getRetrySettings: () => ({ maxRetries: 0 }),
				getCompactionSettings: () => ({}),
				getSteeringMode: () => "one-at-a-time",
				getFollowUpMode: () => "one-at-a-time",
			},
			resourceLoader: {
				getSkills: () => ({ skills: [], diagnostics: [] }),
				getPrompts: () => ({ prompts: [], diagnostics: [] }),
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
		const created = await createDurableTuiSession({ cwd: dir, continueSession: false });
		const events: AgentSessionEvent[] = [];
		created.session.subscribe((event) => events.push(event));
		try {
			await created.session.prompt("Reply with exactly PRINT-OK");

			const last = created.session.state.messages.at(-1);
			expect(last?.role).toBe("assistant");
			expect(last?.role === "assistant" ? JSON.stringify(last.content) : "").toContain("PRINT-OK");
			expect(events.some((event) => event.type === "agent_end")).toBe(true);
		} finally {
			await created.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("prompt rejects with login guidance when no model is configured", async () => {
		vi.mocked(findInitialAgentModel).mockResolvedValueOnce({
			model: undefined,
			thinkingLevel: undefined,
			fallbackMessage: undefined,
		});
		const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-facade-no-model-"));
		const sessionDir = join(dir, "session");
		mkdirSync(sessionDir, { recursive: true });
		const models = createModels();
		const modelRuntime = getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory()));
		h.location = { ...h.location, cwd: dir, directory: sessionDir, database: join(sessionDir, "session.sqlite") };
		h.registry = createRegistry();
		h.services = {
			cwd: dir,
			agentDir: sessionDir,
			modelRuntime: models,
			settingsManager: {
				getRetrySettings: () => ({ maxRetries: 0 }),
				getCompactionSettings: () => ({}),
				getSteeringMode: () => "one-at-a-time",
				getFollowUpMode: () => "one-at-a-time",
			},
			resourceLoader: {
				getSkills: () => ({ skills: [], diagnostics: [] }),
				getPrompts: () => ({ prompts: [], diagnostics: [] }),
			},
			diagnostics: [],
		};
		h.sessionFactory = async (options: unknown) => {
			const { sessionManager } = options as { sessionManager: SessionManager };
			return new AgentSession({
				agent: new Agent({
					getApiKey: () => undefined,
					streamFn: streamSimple,
					initialState: {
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
		const created = await createDurableTuiSession({ cwd: dir, continueSession: false });
		try {
			await expect(created.session.prompt("Reply with exactly GATES-PRINT-OK")).rejects.toThrow(
				"No API key found for the selected model.\n\nUse /login to log into a provider via OAuth or API key.",
			);
		} finally {
			await created.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
