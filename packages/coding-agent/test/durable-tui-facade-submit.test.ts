import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
	type DurableTuiSession,
} from "../src/experimental/durable-tui/durable-agent-session.ts";
import { findInitialAgentModel } from "../src/experimental/durable-tui/harness-setup.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

const h = vi.hoisted(() => ({
	session: undefined as unknown,
	services: undefined as unknown,
	registry: undefined as unknown,
	sessionFactory: undefined as unknown,
	harnessSettings: {} as Record<string, unknown>,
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
		createHarnessSettings: vi.fn(() => h.harnessSettings),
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

	test("a prompt committed before the first watch frame emits user events, persists in the branch, and compacts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-facade-first-frame-"));
		const sessionDir = join(dir, "session");
		mkdirSync(sessionDir, { recursive: true });
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		let reachedResolve!: () => void;
		const reached = new Promise<void>((resolve) => {
			reachedResolve = resolve;
		});
		let releaseResponse!: () => void;
		const released = new Promise<void>((resolve) => {
			releaseResponse = resolve;
		});
		const firstResponse: FauxResponseStep = async () => {
			reachedResolve();
			await released;
			return fauxAssistantMessage(`FIRST-REPLY ${"night train story ".repeat(40)}`);
		};
		faux.setResponses([firstResponse, () => fauxAssistantMessage("COMPACTION-SUMMARY")]);
		const fauxModel = models.getModel("faux", "faux-1");
		if (fauxModel === undefined) throw new Error("faux model missing");
		const modelRuntime = getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory()));
		h.location = { ...h.location, cwd: dir, directory: sessionDir, database: join(sessionDir, "session.sqlite") };
		h.registry = createRegistry();
		h.harnessSettings = {
			compaction: { enabled: true, keepRecentTokens: 50, reserveTokens: 500 },
			retry: { enabled: false, maxRetries: 0 },
		};
		const compactionSettings = { enabled: true, keepRecentTokens: 50, reserveTokens: 500 };
		h.services = {
			cwd: dir,
			agentDir: sessionDir,
			modelRuntime: models,
			settingsManager: {
				getRetrySettings: () => ({ maxRetries: 0 }),
				getCompactionSettings: () => compactionSettings,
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
		// Hold the watch's first listener delivery until the prompt is committed
		// and its run has reached the model, mimicking a late initial frame.
		let releaseWatch!: () => void;
		const watchGate = new Promise<void>((resolve) => {
			releaseWatch = resolve;
		});
		const realOpen = Harness.open;
		const openSpy = vi.spyOn(Harness, "open").mockImplementation(async (...args) => {
			const harness = await realOpen(...args);
			return new Proxy(harness, {
				get(target, prop, receiver) {
					if (prop === "root") {
						return async (...rootArgs: Parameters<typeof target.root>) => {
							const root = await target.root(...rootArgs);
							return new Proxy(root, {
								get(rootTarget, rootProp, rootReceiver) {
									if (rootProp === "watch") {
										return async (...watchArgs: Parameters<typeof rootTarget.watch>) => {
											const handle = await rootTarget.watch(...watchArgs);
											const wrapped: typeof handle = {
												start(listener) {
													void watchGate.then(() => handle.start(listener));
												},
												stop: () => handle.stop(),
												closed: handle.closed,
												get value() {
													return handle.value;
												},
											};
											return wrapped;
										};
									}
									const value = Reflect.get(rootTarget, rootProp, rootReceiver);
									return typeof value === "function" ? value.bind(rootTarget) : value;
								},
							});
						};
					}
					const value = Reflect.get(target, prop, receiver);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		});
		const created = await createDurableTuiSession({ cwd: dir, continueSession: false });
		const events: AgentSessionEvent[] = [];
		created.session.subscribe((event) => events.push(event));
		try {
			const promptPromise = created.session.prompt("Remember the codeword: e2e-kiwi-21. Reply ok.");
			await reached;
			releaseWatch();
			await vi.waitFor(() =>
				expect(events.some((event) => event.type === "message_start" && event.message.role === "user")).toBe(true),
			);
			expect(events.filter((event) => event.type === "message_start" && event.message.role === "user")).toHaveLength(
				1,
			);
			expect(events.filter((event) => event.type === "message_end" && event.message.role === "user")).toHaveLength(
				1,
			);

			releaseResponse();
			await promptPromise;

			const branch = created.session.sessionManager.getBranch();
			const userEntries = branch.filter((entry) => entry.type === "message" && entry.message.role === "user");
			expect(userEntries).toHaveLength(1);
			const userMessage = userEntries[0]?.type === "message" ? userEntries[0].message : undefined;
			expect(
				userMessage !== undefined && "content" in userMessage ? JSON.stringify(userMessage.content) : "",
			).toContain("e2e-kiwi-21");
			const result = await created.session.compact();
			expect(result.summary).toContain("COMPACTION-SUMMARY");
		} finally {
			openSpy.mockRestore();
			h.harnessSettings = {};
			await created.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a prompt whose run ends before the first watch frame settles without the timeout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-facade-ended-first-frame-"));
		const sessionDir = join(dir, "session");
		mkdirSync(sessionDir, { recursive: true });
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		let reachedResolve!: () => void;
		const reached = new Promise<void>((resolve) => {
			reachedResolve = resolve;
		});
		let releaseResponse!: () => void;
		const released = new Promise<void>((resolve) => {
			releaseResponse = resolve;
		});
		const firstResponse: FauxResponseStep = async () => {
			reachedResolve();
			await released;
			return fauxAssistantMessage("FAST-REPLY");
		};
		faux.setResponses([firstResponse]);
		const fauxModel = models.getModel("faux", "faux-1");
		if (fauxModel === undefined) throw new Error("faux model missing");
		const modelRuntime = getModelRuntime(await createInMemoryModelRegistry(AuthStorage.inMemory()));
		h.location = { ...h.location, cwd: dir, directory: sessionDir, database: join(sessionDir, "session.sqlite") };
		h.registry = createRegistry();
		h.harnessSettings = {};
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
		let capturedRoot: { waitForIdle(context: typeof BACKGROUND_CONTEXT): Promise<void> } | undefined;
		let releaseWatch!: () => void;
		const watchGate = new Promise<void>((resolve) => {
			releaseWatch = resolve;
		});
		const realOpen = Harness.open;
		const openSpy = vi.spyOn(Harness, "open").mockImplementation(async (...args) => {
			const harness = await realOpen(...args);
			return new Proxy(harness, {
				get(target, prop, receiver) {
					if (prop === "root") {
						return async (...rootArgs: Parameters<typeof target.root>) => {
							const root = await target.root(...rootArgs);
							capturedRoot = root;
							return new Proxy(root, {
								get(rootTarget, rootProp, rootReceiver) {
									if (rootProp === "watch") {
										return async (...watchArgs: Parameters<typeof rootTarget.watch>) => {
											const handle = await rootTarget.watch(...watchArgs);
											const wrapped: typeof handle = {
												start(listener) {
													void watchGate.then(() => handle.start(listener));
												},
												stop: () => handle.stop(),
												closed: handle.closed,
												get value() {
													return handle.value;
												},
											};
											return wrapped;
										};
									}
									const value = Reflect.get(rootTarget, rootProp, rootReceiver);
									return typeof value === "function" ? value.bind(rootTarget) : value;
								},
							});
						};
					}
					const value = Reflect.get(target, prop, receiver);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		});
		const created = await createDurableTuiSession({ cwd: dir, continueSession: false });
		const events: AgentSessionEvent[] = [];
		created.session.subscribe((event) => events.push(event));
		try {
			const startedAt = Date.now();
			const promptPromise = created.session.prompt("Reply with exactly FAST-REPLY");
			await reached;
			releaseResponse();
			// Let the durable run finish before the watcher ever delivers a view.
			await vi.waitFor(() => expect(capturedRoot).toBeDefined());
			await capturedRoot!.waitForIdle(BACKGROUND_CONTEXT);
			releaseWatch();
			await promptPromise;
			expect(Date.now() - startedAt).toBeLessThan(3000);
			const messages = created.session.state.messages;
			expect(messages.some((message) => message.role === "user")).toBe(true);
			const assistant = messages.find((message) => message.role === "assistant");
			expect(assistant?.role === "assistant" ? JSON.stringify(assistant.content) : "").toContain("FAST-REPLY");
			expect(events.filter((event) => event.type === "agent_end")).toHaveLength(1);
			const branch = created.session.sessionManager.getBranch();
			expect(branch.filter((entry) => entry.type === "message" && entry.message.role === "assistant")).toHaveLength(
				1,
			);
		} finally {
			openSpy.mockRestore();
			h.harnessSettings = {};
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

describe("durable-tui facade: busy custom messages stay out of queue mirrors", () => {
	test.each(["steer", "followUp"] as const)(
		"display:false sendMessage during a run leaves mirrors empty and does not continue at agent_end (%s)",
		async (behavior) => {
			let reachedResolve!: () => void;
			const reached = new Promise<void>((resolve) => {
				reachedResolve = resolve;
			});
			let release!: () => void;
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			let requests = 0;
			const extras: FauxResponseStep[] = Array.from({ length: 10 }, () => () => {
				requests++;
				return fauxAssistantMessage(`EXTRA-${requests}`);
			});
			const { created, session, dir } = await createFauxFacade([
				async (_request, options) => {
					requests++;
					reachedResolve();
					const signal = options?.signal;
					if (signal?.aborted) throw signal.reason;
					await Promise.race([
						released,
						new Promise<never>((_, reject) => {
							signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
						}),
					]);
					return fauxAssistantMessage("FIRST");
				},
				...extras,
			]);
			try {
				const emitError = vi.fn();
				const runner = session.extensionRunner as unknown as {
					hasHandlers: (eventType: string) => boolean;
					emitBoundary: (event: unknown, buildContext: unknown) => Promise<unknown>;
					emitError: (error: unknown) => void;
				};
				runner.hasHandlers = (eventType) => eventType === "agent_before_settle";
				runner.emitBoundary = async () => ({
					entries: [],
					continue: true,
					context: {
						contextEntries: [],
						contextMessages: [],
						llmMessages: [],
						pendingMessages: [],
						canContinue: false,
					},
					valid: true,
				});
				runner.emitError = emitError;

				const events: AgentSessionEvent[] = [];
				created.session.subscribe((event) => events.push(event));
				const promptPromise = created.session.prompt("start");
				await reached;
				await vi.waitFor(() => expect(created.session.isStreaming).toBe(true));

				const runtime = (
					session.extensionRunner as unknown as {
						runtime: { sendMessage: (message: unknown, options?: unknown) => void };
					}
				).runtime;
				runtime.sendMessage(
					{ customType: "orchestrator:handoff", content: "handoff", display: false },
					{ deliverAs: behavior },
				);
				await new Promise((resolve) => setTimeout(resolve, 50));
				expect(created.session.pendingMessageCount).toBe(0);
				expect(created.session.getSteeringMessages()).toEqual([]);
				expect(created.session.getFollowUpMessages()).toEqual([]);
				expect(emitError.mock.calls.some(([error]) => (error as { event?: string }).event === "send_message")).toBe(
					false,
				);

				release();
				await promptPromise;

				expect(created.session.pendingMessageCount).toBe(0);
				expect(created.session.getSteeringMessages()).toEqual([]);
				expect(created.session.getFollowUpMessages()).toEqual([]);
				expect(requests).toBe(2);
				expect(emitError).toHaveBeenCalledWith({
					extensionPath: "<boundary>",
					event: "agent_before_settle",
					error: "agent_before_settle requested continuation without runnable model context",
				});
				expect(events.filter((event) => event.type === "agent_settled")).toHaveLength(1);
			} finally {
				await created.close();
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);
});

async function createFauxFacade(
	responses: FauxResponseStep[],
): Promise<{ created: DurableTuiSession; session: AgentSession; dir: string; faux: ReturnType<typeof fauxProvider> }> {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-facade-mirror-"));
	const sessionDir = join(dir, "session");
	mkdirSync(sessionDir, { recursive: true });
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses(responses);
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
	return { created, session: h.session as AgentSession, dir, faux };
}

describe("durable-tui facade: queue mirror cleanup through the AgentSession event path", () => {
	test("user message_start clears the queue mirror, pending count, and emits queue_update", async () => {
		let reachedResolve!: () => void;
		const reached = new Promise<void>((resolve) => {
			reachedResolve = resolve;
		});
		const { created, session, dir } = await createFauxFacade([
			(_request, options) => {
				reachedResolve();
				return new Promise((_, reject) => {
					const signal = options?.signal;
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			},
		]);
		try {
			const events: AgentSessionEvent[] = [];
			created.session.subscribe((event) => events.push(event));
			const promptPromise = created.session.prompt("start");
			promptPromise.catch(() => undefined);
			await reached;
			await created.session.followUp("queued");
			expect(created.session.getFollowUpMessages()).toEqual(["queued"]);
			expect(created.session.pendingMessageCount).toBe(1);

			// Simulate the adapter's user message_start flowing through the real
			// AgentSession event handler (upstream dequeue path).
			const raw = session as unknown as { _handleAgentEvent: (event: unknown) => Promise<void> };
			await raw._handleAgentEvent({
				type: "message_start",
				message: {
					role: "user",
					content: [{ type: "text", text: "queued" }],
					timestamp: Date.now(),
				},
			});

			expect(created.session.getFollowUpMessages()).toEqual([]);
			expect(created.session.getSteeringMessages()).toEqual([]);
			expect(created.session.pendingMessageCount).toBe(0);
			expect(
				events.some(
					(event) => event.type === "queue_update" && event.steering.length === 0 && event.followUp.length === 0,
				),
			).toBe(true);

			await created.session.abort();
			await promptPromise.catch(() => undefined);
		} finally {
			await created.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a released queued input no longer continues an assistant-ending run without drafts", async () => {
		let reachedResolve!: () => void;
		const reached = new Promise<void>((resolve) => {
			reachedResolve = resolve;
		});
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		let extraRequests = 0;
		const { created, session, dir } = await createFauxFacade([
			async (_request, options) => {
				reachedResolve();
				const signal = options?.signal;
				if (signal?.aborted) throw signal.reason;
				await Promise.race([
					released,
					new Promise<never>((_, reject) => {
						signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
					}),
				]);
				return fauxAssistantMessage("FINAL");
			},
			() => {
				extraRequests++;
				return fauxAssistantMessage("EXTRA");
			},
		]);
		try {
			const events: AgentSessionEvent[] = [];
			created.session.subscribe((event) => events.push(event));
			const promptPromise = created.session.prompt("start");
			await reached;

			const raw = session as unknown as {
				_followUpMessages: string[];
				_handleAgentEvent: (event: unknown) => Promise<void>;
			};
			raw._followUpMessages.push("placed queued input");
			expect(created.session.pendingMessageCount).toBe(1);
			await raw._handleAgentEvent({
				type: "message_start",
				message: {
					role: "user",
					content: [{ type: "text", text: "placed queued input" }],
					timestamp: Date.now(),
				},
			});
			expect(created.session.getFollowUpMessages()).toEqual([]);
			expect(created.session.pendingMessageCount).toBe(0);

			const emitError = vi.fn();
			const runner = session.extensionRunner as unknown as {
				hasHandlers: (eventType: string) => boolean;
				emitBoundary: (event: unknown, buildContext: unknown) => Promise<unknown>;
				emitError: (error: unknown) => void;
			};
			runner.hasHandlers = (eventType) => eventType === "agent_before_settle";
			runner.emitBoundary = async () => ({
				entries: [],
				continue: true,
				context: {
					contextEntries: [],
					contextMessages: [],
					llmMessages: [],
					pendingMessages: [],
					canContinue: false,
				},
				valid: true,
			});
			runner.emitError = emitError;

			release();
			await promptPromise;
			await vi.waitFor(() =>
				expect(emitError).toHaveBeenCalledWith(
					expect.objectContaining({
						extensionPath: "<boundary>",
						event: "agent_before_settle",
						error: "agent_before_settle requested continuation without runnable model context",
					}),
				),
			);
			expect(extraRequests).toBe(0);
			expect(events.filter((event) => event.type === "agent_settled")).toHaveLength(1);
		} finally {
			await created.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("queued steer mirror stores expanded text and clears through the real adapter dequeue path", async () => {
		let reachedResolve!: () => void;
		const reached = new Promise<void>((resolve) => {
			reachedResolve = resolve;
		});
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { created, dir } = await createFauxFacade([
			async (_request, options) => {
				reachedResolve();
				const signal = options?.signal;
				if (signal?.aborted) throw signal.reason;
				await Promise.race([
					released,
					new Promise<never>((_, reject) => {
						signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
					}),
				]);
				return fauxAssistantMessage("FIRST");
			},
			() => fauxAssistantMessage("SECOND"),
		]);
		try {
			const skillPath = join(dir, "review.md");
			writeFileSync(skillPath, "Check the diff.\n");
			const resourceLoader = created.services.resourceLoader as unknown as {
				getSkills: () => { skills: unknown[]; diagnostics: unknown[] };
			};
			resourceLoader.getSkills = () => ({
				skills: [{ name: "review", filePath: skillPath, baseDir: dir }],
				diagnostics: [],
			});
			const events: AgentSessionEvent[] = [];
			created.session.subscribe((event) => events.push(event));
			const promptPromise = created.session.prompt("start");
			promptPromise.catch(() => undefined);
			await reached;
			await expect(created.session.steer("/skill:review queued")).resolves.toBe("queued");
			const mirror = created.session.getSteeringMessages();
			expect(mirror).toHaveLength(1);
			expect(mirror[0]).toContain('<skill name="review"');
			expect(mirror[0]).toContain("Check the diff.");
			expect(mirror[0]).toContain("queued");

			release();
			await vi.waitFor(() => expect(created.session.getSteeringMessages()).toEqual([]), { timeout: 3000 });
			expect(created.session.pendingMessageCount).toBe(0);
			expect(events.some((event) => event.type === "queue_update" && event.steering.length === 0)).toBe(true);
			await promptPromise.catch(() => undefined);
		} finally {
			await created.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
