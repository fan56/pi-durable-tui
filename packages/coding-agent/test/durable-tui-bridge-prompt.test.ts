import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { Extension, PromptInput, PromptSection } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { ToolDefinition } from "../src/core/extensions/types.ts";
import type { SettingsManager } from "../src/core/settings-manager.ts";
import { buildSystemPromptSections } from "../src/core/system-prompt.ts";
import { createBridgePromptExtension } from "../src/experimental/durable-tui/bridge-prompt.ts";
import { createPiPrompt } from "../src/experimental/durable-tui/prompt.ts";

// Wrap the upstream builder so tests can observe the options prompt.ts and bridge-prompt.ts pass through; the mock
// delegates to the real implementation, so rendered output stays real.
vi.mock("../src/core/system-prompt.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/core/system-prompt.ts")>();
	return { ...actual, buildSystemPromptSections: vi.fn(actual.buildSystemPromptSections) };
});

const tempDirs: string[] = [];
let savedAgentDirEnv: string | undefined;

beforeEach(() => {
	// Keep context files and skills deterministic: point the agent dir at an empty temp directory.
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-bridge-prompt-"));
	tempDirs.push(dir);
	savedAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	vi.mocked(buildSystemPromptSections).mockClear();
});

afterEach(() => {
	if (savedAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDirEnv;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-bridge-prompt-cwd-"));
	tempDirs.push(dir);
	return dir;
}

function makeSettings(): SettingsManager {
	return { getSkillPaths: () => [] } as unknown as SettingsManager;
}

function makeDefinition(name: string, options: { snippet?: string; guidelines?: string[] } = {}): ToolDefinition {
	return {
		name,
		label: name,
		description: `${name} fixture`,
		parameters: {},
		...(options.snippet === undefined ? {} : { promptSnippet: options.snippet }),
		...(options.guidelines === undefined ? {} : { promptGuidelines: options.guidelines }),
	} as unknown as ToolDefinition;
}

/** Minimal stable session exposing only what the bridge prompt reads. */
function makeSession(definitions: readonly ToolDefinition[] = []): AgentSession {
	const map = new Map(definitions.map((definition) => [definition.name, definition]));
	return { getToolDefinition: (name: string) => map.get(name) } as unknown as AgentSession;
}

function makeInput(toolNames: readonly string[], options: { piPrompt?: boolean } = {}): PromptInput {
	return {
		conversationId: "conversation",
		agent: {
			thinkingLevel: "off",
			// The real flow selects `pi-prompt`; the P2-3 cases drop it.
			extensions: options.piPrompt === false ? [] : [{ name: "pi-prompt" }],
			tools: toolNames.map((name) => ({ name })),
			callable: [],
			deferred: [],
			sections: [],
		},
		env: undefined,
		shown: {},
		read: {},
	} as unknown as PromptInput;
}

/** Resolve `extension`'s section wraps over `base`'s sections the way durable's `resolveAgent()` applies them. */
function applySectionWraps(base: Extension, extension: Extension): Map<string, PromptSection> {
	const sections = new Map((base.sections ?? []).map((section) => [section.key, section]));
	for (const wrap of extension.wraps ?? []) {
		if (wrap.kind !== "section") continue;
		const target = sections.get(wrap.section);
		if (target !== undefined) sections.set(wrap.section, wrap.wrap(target));
	}
	return sections;
}

function renderSection(section: PromptSection, input: PromptInput): string | undefined {
	const rendered = section.render(input, {} as Context);
	return typeof rendered === "string" ? rendered : undefined;
}

function lastBuildOptions(): Parameters<typeof buildSystemPromptSections>[0] {
	const calls = vi.mocked(buildSystemPromptSections).mock.calls;
	expect(calls.length).toBeGreaterThan(0);
	return calls[calls.length - 1]![0];
}

describe("durable-tui bridge prompt", () => {
	test("without bridged snippets, wrapped tools and rules render byte-identical to pi-prompt with tag preserved", () => {
		const cwd = makeTempDir();
		const input = makeInput(["read", "bash", "edit", "write"]);
		const piPrompt = createPiPrompt(makeSettings(), cwd);
		const bridge = createBridgePromptExtension({
			session: makeSession(),
			settings: makeSettings(),
			fallbackCwd: cwd,
		});

		const base = new Map((piPrompt.sections ?? []).map((section) => [section.key, section]));
		const wrapped = applySectionWraps(piPrompt, bridge);
		const sanity = {
			tools: "Additional tools may be available.",
			rules: "Be concise in your responses",
		} as const;
		for (const key of ["tools", "rules"] as const) {
			const baseSection = base.get(key)!;
			const wrappedSection = wrapped.get(key)!;
			// The wrapper must not rename or re-tag the section.
			expect(wrappedSection.key).toBe(baseSection.key);
			expect(wrappedSection.tag).toBe(false);
			const baseText = renderSection(baseSection, input);
			const wrappedText = renderSection(wrappedSection, input);
			// Sanity: the sections are actually rendered, so the byte comparison below is not vacuous.
			expect(baseText).toContain(sanity[key]);
			expect(wrappedText).toContain(sanity[key]);
			expect(wrappedText).toBe(baseText);
		}
	});

	test("bridged promptSnippet and promptGuidelines appear in the tools and rules sections", () => {
		const cwd = makeTempDir();
		const input = makeInput(["read", "bash", "memory_save", "memory_search"]);
		const session = makeSession([
			makeDefinition("memory_save", {
				snippet: "save a topic memory for later",
				guidelines: ["Save a memory when the user states a lasting preference"],
			}),
			makeDefinition("memory_search", { snippet: "search saved topic memories" }),
		]);
		const piPrompt = createPiPrompt(makeSettings(), cwd);
		const bridge = createBridgePromptExtension({
			session,
			settings: makeSettings(),
			fallbackCwd: cwd,
		});

		const wrapped = applySectionWraps(piPrompt, bridge);
		const tools = renderSection(wrapped.get("tools")!, input);
		const rules = renderSection(wrapped.get("rules")!, input);

		expect(tools).toContain("- read: ");
		expect(tools).toContain("- bash: ");
		expect(tools).toContain("- memory_save: save a topic memory for later");
		expect(tools).toContain("- memory_search: search saved topic memories");
		expect(rules).toContain("- Save a memory when the user states a lasting preference");
		// The built-in rules stay, and a tool without guidelines contributes none.
		expect(rules).toContain("- Be concise in your responses");
		expect(rules).not.toContain("memory_search");
	});

	test("five bridged tools carrying only promptSnippet all surface, guidelines where present", () => {
		const cwd = makeTempDir();
		const names = ["memory_search", "memory_save", "memory_list", "memory_forget", "memory_stats"] as const;
		const input = makeInput(["read", "bash", ...names]);
		const session = makeSession(
			names.map((name, index) =>
				makeDefinition(name, {
					snippet: `${name} manages topic memories`,
					...(index % 2 === 0 ? { guidelines: [`Use ${name} for its one job`] } : {}),
				}),
			),
		);
		const piPrompt = createPiPrompt(makeSettings(), cwd);
		const bridge = createBridgePromptExtension({
			session,
			settings: makeSettings(),
			fallbackCwd: cwd,
		});

		const wrapped = applySectionWraps(piPrompt, bridge);
		const tools = renderSection(wrapped.get("tools")!, input);
		const rules = renderSection(wrapped.get("rules")!, input);

		for (const name of names) {
			expect(tools).toContain(`- ${name}: ${name} manages topic memories`);
		}
		for (const name of names.filter((_, index) => index % 2 === 0)) {
			expect(rules).toContain(`- Use ${name} for its one job`);
		}
		for (const name of names.filter((_, index) => index % 2 === 1)) {
			expect(rules).not.toContain(`Use ${name} for its one job`);
		}
	});

	test("customPrompt, appendSystemPrompt, and model pass through to the upstream builder", () => {
		const cwd = makeTempDir();
		const input = makeInput(["read", "bash"]);
		const model = { id: "model-id", name: "Model Name", provider: "provider" };
		const sources = {
			getSystemPrompt: () => "custom system prompt",
			getAppendSystemPrompt: () => "appended paragraph",
			getModel: () => model,
		};

		// pi-prompt passes the wired sources through.
		const piPrompt = createPiPrompt(makeSettings(), cwd, sources);
		renderSection(piPrompt.sections![0]!, input);
		expect(lastBuildOptions().customPrompt).toBe("custom system prompt");
		expect(lastBuildOptions().appendSystemPrompt).toBe("appended paragraph");
		expect(lastBuildOptions().model).toEqual(model);

		// bridge-prompt passes the same sources through its re-render.
		const bridge = createBridgePromptExtension({
			session: makeSession(),
			settings: makeSettings(),
			fallbackCwd: cwd,
			sources,
		});
		const piPromptPlain = createPiPrompt(makeSettings(), cwd);
		const wrapped = applySectionWraps(piPromptPlain, bridge);
		const tools = renderSection(wrapped.get("tools")!, input);
		expect(lastBuildOptions().customPrompt).toBe("custom system prompt");
		expect(lastBuildOptions().appendSystemPrompt).toBe("appended paragraph");
		expect(lastBuildOptions().model).toEqual(model);
		// A custom prompt replaces the default tools section, as upstream renders none.
		expect(tools).toBeUndefined();

		// Without sources, the builder sees none of them — today's behavior.
		const plain = createPiPrompt(makeSettings(), cwd);
		renderSection(plain.sections![0]!, input);
		const options = lastBuildOptions();
		expect(options.customPrompt).toBeUndefined();
		expect(options.appendSystemPrompt).toBeUndefined();
		expect(options.model).toBeUndefined();
	});

	test("P2-2: the durable-side codemode and tool_search snippets surface only while active", () => {
		const cwd = makeTempDir();
		const session = makeSession();
		const piPrompt = createPiPrompt(makeSettings(), cwd);
		const bridge = createBridgePromptExtension({ session, settings: makeSettings(), fallbackCwd: cwd });

		// Active: the discovery tools are in the request's active set (and not in
		// the stable session's registry — makeSession has no definitions).
		const active = makeInput(["read", "codemode", "tool_search"]);
		const wrappedActive = applySectionWraps(piPrompt, bridge);
		const toolsActive = renderSection(wrappedActive.get("tools")!, active);
		const rulesActive = renderSection(wrappedActive.get("rules")!, active);
		expect(toolsActive).toContain("- codemode: Run JavaScript that calls other tools");
		expect(toolsActive).toContain("- tool_search: Search for tools that are not loaded yet and load the matches");
		expect(rulesActive).toContain(
			"- Use codemode to batch independent tool calls (Promise.allSettled), chain them, or filter large output, instead of many separate calls.",
		);
		// tool_search carries no guidelines upstream.
		expect(rulesActive).not.toContain("tool_search");

		// Inactive: not in the active set, no contribution anywhere.
		const inactive = makeInput(["read", "bash"]);
		const toolsInactive = renderSection(wrappedActive.get("tools")!, inactive);
		expect(toolsInactive).not.toContain("- codemode:");
		expect(toolsInactive).not.toContain("- tool_search:");
	});

	test("P2-3: with pi-prompt no longer selected, the wrap passes the wrapped sections through", () => {
		const cwd = makeTempDir();
		const session = makeSession([makeDefinition("memory_save", { snippet: "save a topic memory for later" })]);
		const piPrompt = createPiPrompt(makeSettings(), cwd);
		const bridge = createBridgePromptExtension({ session, settings: makeSettings(), fallbackCwd: cwd });
		const wrapped = applySectionWraps(piPrompt, bridge);

		// pi-prompt disabled: its own render answers, so no bridged snippet is
		// substituted into a section nobody wrapped.
		const without = makeInput(["read", "memory_save"], { piPrompt: false });
		const toolsWithout = renderSection(wrapped.get("tools")!, without);
		const baseTools = renderSection(piPrompt.sections!.find((section) => section.key === "tools")!, without);
		expect(toolsWithout).toBe(baseTools);
		expect(toolsWithout).not.toContain("save a topic memory for later");

		// Contrast: with pi-prompt selected the same input gets the re-render.
		const withExtension = makeInput(["read", "memory_save"]);
		const toolsWith = renderSection(wrapped.get("tools")!, withExtension);
		expect(toolsWith).toContain("- memory_save: save a topic memory for later");
	});
});
