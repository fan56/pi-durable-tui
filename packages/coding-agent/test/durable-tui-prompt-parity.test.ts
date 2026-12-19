import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { BeforeAgentStartTrigger } from "../src/core/extensions/runner.ts";
import type { PromptTemplate } from "../src/core/prompt-templates.ts";
import type { Skill } from "../src/core/skills.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import { buildSystemPrompt, normalizeBuildSystemPromptOptions } from "../src/core/system-prompt.ts";
import {
	type BeforeAgentStartMessage,
	type BeforeAgentStartRunner,
	expandPromptTemplate,
	expandSkillCommand,
	runBeforeAgentStart,
} from "../src/experimental/durable-tui/prompt-parity.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-prompt-parity-"));
	tempDirs.push(dir);
	return dir;
}

function makeSkill(dir: string, name: string, fileContents: string): Skill {
	const filePath = join(dir, `${name}.md`);
	writeFileSync(filePath, fileContents);
	return {
		name,
		description: "fixture skill",
		filePath,
		baseDir: dir,
		sourceInfo: createSyntheticSourceInfo(filePath, { source: "local", baseDir: dir }),
		disableModelInvocation: false,
	};
}

function makeTemplate(name: string, content: string): PromptTemplate {
	return {
		name,
		description: "fixture template",
		content,
		sourceInfo: createSyntheticSourceInfo(`/tmp/${name}.md`, { source: "local" }),
		filePath: `/tmp/${name}.md`,
	};
}

function makeRunner(
	messages: BeforeAgentStartMessage[] = [],
	forceSystemPrompt?: string,
): {
	runner: BeforeAgentStartRunner;
	calls: { trigger: BeforeAgentStartTrigger; options: ReturnType<typeof normalizeBuildSystemPromptOptions> }[];
} {
	const calls: {
		trigger: BeforeAgentStartTrigger;
		options: ReturnType<typeof normalizeBuildSystemPromptOptions>;
	}[] = [];
	const runner: BeforeAgentStartRunner = {
		emitBeforeAgentStart: async (trigger, systemPromptOptions) => {
			const options = normalizeBuildSystemPromptOptions(systemPromptOptions);
			if (forceSystemPrompt !== undefined) options.forceSystemPrompt = forceSystemPrompt;
			calls.push({ trigger, options });
			return { messages, systemPromptOptions: options };
		},
	};
	return { runner, calls };
}

/** Result a fake `before_agent_start` handler returns, in the `BeforeAgentStartEventResult` shape. */
type FakeHandlerResult = { systemPrompt?: string };

/** Event surface the fake dispatch loop gives its handlers, mirroring upstream's. */
type FakeHandlerEvent = {
	systemPrompt: string;
	systemPromptOptions: ReturnType<typeof normalizeBuildSystemPromptOptions>;
};

/**
 * Fake runner that dispatches handlers the way upstream `emitBeforeAgentStart` does
 * (core/extensions/runner.ts:1444-1489): all handlers share one normalized options object,
 * `event.systemPrompt` re-renders `buildSystemPrompt(currentOptions)` at read time, a returned
 * `systemPrompt` overwrites `currentOptions.forceSystemPrompt`, and a throwing handler is
 * recorded and skipped without stopping the remaining handlers (upstream reports it via
 * `emitError`, runner.ts:1478-1487).
 */
function makeUpstreamDispatchRunner(
	handlers: readonly ((event: FakeHandlerEvent) => Promise<FakeHandlerResult | undefined>)[],
): { runner: BeforeAgentStartRunner; handlerErrors: unknown[] } {
	const handlerErrors: unknown[] = [];
	const runner: BeforeAgentStartRunner = {
		emitBeforeAgentStart: async (_trigger, systemPromptOptions) => {
			const currentOptions = normalizeBuildSystemPromptOptions(systemPromptOptions);
			const renderCurrentSystemPrompt = (): string => buildSystemPrompt(currentOptions);
			for (const handler of handlers) {
				try {
					const event: FakeHandlerEvent = {
						get systemPrompt() {
							return renderCurrentSystemPrompt();
						},
						systemPromptOptions: currentOptions,
					};
					const result = await handler(event);
					if (result?.systemPrompt !== undefined) currentOptions.forceSystemPrompt = result.systemPrompt;
				} catch (error) {
					handlerErrors.push(error);
				}
			}
			return { messages: [], systemPromptOptions: currentOptions };
		},
	};
	return { runner, handlerErrors };
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

describe("durable-tui prompt parity", () => {
	describe("expandSkillCommand", () => {
		test("expands /skill:name into the skill block plus remaining args", () => {
			const dir = makeTempDir();
			const skill = makeSkill(dir, "review", "---\ndescription: fixture\n---\nCheck the diff.");
			const text = expandSkillCommand([skill], "/skill:review src/app.ts\nverbose");

			expect(text).toBe(
				`<skill name="review" location="${skill.filePath}">\nReferences are relative to ${dir}.\n\nCheck the diff.\n</skill>\n\nsrc/app.ts\nverbose`,
			);
		});

		test("omits trailing args when the command has none", () => {
			const dir = makeTempDir();
			const skill = makeSkill(dir, "review", "Check the diff.");

			expect(expandSkillCommand([skill], "/skill:review")).toBe(
				`<skill name="review" location="${skill.filePath}">\nReferences are relative to ${dir}.\n\nCheck the diff.\n</skill>`,
			);
		});

		test("leaves unknown skills unchanged", () => {
			const dir = makeTempDir();
			const skill = makeSkill(dir, "review", "Check the diff.");

			expect(expandSkillCommand([skill], "/skill:missing arg")).toBe("/skill:missing arg");
		});

		test("leaves non-skill text unchanged", () => {
			expect(expandSkillCommand([], "/review src/app.ts")).toBe("/review src/app.ts");
			expect(expandSkillCommand([], "plain prompt")).toBe("plain prompt");
		});

		test("reports read failures and returns the original text", () => {
			const onError = vi.fn();
			const skill: Skill = {
				name: "broken",
				description: "missing file",
				filePath: "/tmp/pi-durable-tui-prompt-parity-missing/broken.md",
				baseDir: "/tmp/pi-durable-tui-prompt-parity-missing",
				sourceInfo: createSyntheticSourceInfo("/tmp/pi-durable-tui-prompt-parity-missing/broken.md", {
					source: "local",
				}),
				disableModelInvocation: false,
			};

			expect(expandSkillCommand([skill], "/skill:broken arg", onError)).toBe("/skill:broken arg");
			expect(onError).toHaveBeenCalledWith(skill.filePath, expect.any(String));
		});
	});

	describe("expandPromptTemplate", () => {
		test("expands a matching template with parsed arguments", () => {
			const templates = [makeTemplate("deploy", "Deploy $1 then $ARGUMENTS")];

			expect(expandPromptTemplate(templates, "/deploy alpha beta")).toBe("Deploy alpha then alpha beta");
		});

		test("leaves unknown templates and plain text unchanged", () => {
			const templates = [makeTemplate("deploy", "Deploy $1")];

			expect(expandPromptTemplate(templates, "/other arg")).toBe("/other arg");
			expect(expandPromptTemplate(templates, "no slash")).toBe("no slash");
		});
	});

	describe("runBeforeAgentStart", () => {
		test.each(["prompt", "steer", "followUp"] as const)(
			"maps %s to the upstream user trigger and keeps images",
			async (trigger) => {
				const images = [{ type: "image" as const, mimeType: "image/png", data: "ZmFrZQ==" }];
				const { runner, calls } = makeRunner();

				await runBeforeAgentStart(runner, {
					trigger,
					prompt: "hello",
					images,
					systemPromptOptions: { cwd: "/tmp" },
				});

				expect(calls).toHaveLength(1);
				expect(calls[0]?.trigger).toEqual({ messageType: "user", prompt: "hello", images });
			},
		);

		test("returns every message handlers injected, in order, with their fields intact", async () => {
			const messages: BeforeAgentStartMessage[] = [
				{
					customType: "topic-memory",
					content: "remember this",
					display: false,
					details: { source: "memory" },
				},
				{
					customType: "ctx.extra",
					content: [{ type: "text", text: "extra context" }],
					display: true,
				},
			];
			const { runner } = makeRunner(messages);

			expect(
				await runBeforeAgentStart(runner, {
					trigger: "prompt",
					prompt: "hello",
					systemPromptOptions: { cwd: "/tmp" },
				}),
			).toEqual({ messages, systemPromptIgnored: false });
		});

		test("reports no messages and no ignored prompt when handlers return nothing", async () => {
			const { runner } = makeRunner();

			expect(
				await runBeforeAgentStart(runner, {
					trigger: "prompt",
					prompt: "hello",
					systemPromptOptions: { cwd: "/tmp" },
				}),
			).toEqual({ messages: [], systemPromptIgnored: false });
		});

		test("exposes a handler systemPrompt override as the outcome's override text", async () => {
			const { runner } = makeRunner([], "replacement prompt");

			expect(
				await runBeforeAgentStart(runner, {
					trigger: "prompt",
					prompt: "hello",
					systemPromptOptions: { cwd: "/tmp" },
				}),
			).toEqual({ messages: [], systemPrompt: "replacement prompt", systemPromptIgnored: true });
		});

		test("omits systemPrompt when handlers leave the base prompt untouched", async () => {
			const { runner } = makeRunner([], "same base prompt");

			const outcome = await runBeforeAgentStart(runner, {
				trigger: "prompt",
				prompt: "hello",
				systemPromptOptions: { cwd: "/tmp", forceSystemPrompt: "same base prompt" },
			});

			expect(outcome).toEqual({ messages: [], systemPromptIgnored: false });
			expect("systemPrompt" in outcome).toBe(false);
		});

		test("merges multiple handler overrides like upstream: last one wins and later handlers see earlier ones", async () => {
			const seenBySecondHandler: string[] = [];
			const { runner } = makeUpstreamDispatchRunner([
				async () => ({ systemPrompt: "first override" }),
				async (event) => {
					seenBySecondHandler.push(event.systemPrompt, event.systemPromptOptions.forceSystemPrompt ?? "");
					return { systemPrompt: "second override" };
				},
			]);

			const outcome = await runBeforeAgentStart(runner, {
				trigger: "prompt",
				prompt: "hello",
				systemPromptOptions: { cwd: "/tmp" },
			});

			// The second handler sees the first handler's override both through the
			// `event.systemPrompt` getter and the shared options object (runner.ts:1462-1465).
			expect(seenBySecondHandler).toEqual(["first override", "first override"]);
			// The last returned `systemPrompt` survives the merge (runner.ts:1472-1473).
			expect(outcome.systemPrompt).toBe("second override");
			expect(outcome.systemPromptIgnored).toBe(true);
		});

		test("a throwing handler is reported and skipped without stopping later handlers, like upstream", async () => {
			const { runner, handlerErrors } = makeUpstreamDispatchRunner([
				async () => {
					throw new Error("handler exploded");
				},
				async () => ({ systemPrompt: "after error" }),
			]);

			const outcome = await runBeforeAgentStart(runner, {
				trigger: "prompt",
				prompt: "hello",
				systemPromptOptions: { cwd: "/tmp" },
			});

			expect(handlerErrors).toHaveLength(1);
			expect(handlerErrors[0]).toBeInstanceOf(Error);
			// Upstream keeps the later handlers' effects after reporting the error
			// (runner.ts:1478-1487), so the dispatch resolves and the override still lands.
			expect(outcome.systemPrompt).toBe("after error");
			expect(outcome.systemPromptIgnored).toBe(true);
		});
	});
});
