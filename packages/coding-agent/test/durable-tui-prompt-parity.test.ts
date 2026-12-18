import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { BeforeAgentStartTrigger } from "../src/core/extensions/runner.ts";
import type { PromptTemplate } from "../src/core/prompt-templates.ts";
import type { Skill } from "../src/core/skills.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import { normalizeBuildSystemPromptOptions } from "../src/core/system-prompt.ts";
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

		test("flags a handler systemPrompt override as ignored", async () => {
			const { runner } = makeRunner([], "replacement prompt");

			expect(
				await runBeforeAgentStart(runner, {
					trigger: "prompt",
					prompt: "hello",
					systemPromptOptions: { cwd: "/tmp" },
				}),
			).toEqual({ messages: [], systemPromptIgnored: true });
		});

		test("does not flag a base systemPrompt override that handlers left untouched", async () => {
			const { runner } = makeRunner([], "same base prompt");

			expect(
				await runBeforeAgentStart(runner, {
					trigger: "prompt",
					prompt: "hello",
					systemPromptOptions: { cwd: "/tmp", forceSystemPrompt: "same base prompt" },
				}),
			).toEqual({ messages: [], systemPromptIgnored: false });
		});
	});
});
