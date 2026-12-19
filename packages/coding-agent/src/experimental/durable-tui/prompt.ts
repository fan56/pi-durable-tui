// durable-tui fork layer: moved verbatim from src/experimental/durable/ when
// upstream removed that directory (v1.3.0 line); only the durable-tui entry
// consumes it. Relative import depth is unchanged.
import { defineExtension, type PromptInput, section } from "@earendil-works/pi-durable";
import { getAgentDir } from "../../config.ts";
import { loadProjectContextFiles } from "../../core/resource-loader.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { loadSkills, type Skill } from "../../core/skills.ts";
import { buildSystemPromptSections, type SystemPromptModel } from "../../core/system-prompt.ts";
import { bashToolSystemPromptContribution } from "../../core/tools/bash.ts";
import { editToolSystemPromptContribution } from "../../core/tools/edit.ts";
import { readToolSystemPromptContribution } from "../../core/tools/read.ts";
import { writeToolSystemPromptContribution } from "../../core/tools/write.ts";

const CONTRIBUTIONS = {
	read: readToolSystemPromptContribution,
	bash: bashToolSystemPromptContribution,
	edit: editToolSystemPromptContribution,
	write: writeToolSystemPromptContribution,
};

/** pi's section order; `buildSystemPromptSections()` omits the ones without content. */
const KEYS = ["preamble", "tools", "rules", "docs", "addendum", "project_context", "skills", "model", "cwd"] as const;

/** Context files and skills one directory's prompt build renders. */
export interface PiPromptResources {
	readonly contextFiles: Array<{ path: string; content: string }>;
	readonly skills: Skill[];
}

/**
 * The prompt parts this layer does not own, read per render so model switches and file changes show up: SYSTEM.md,
 * APPEND_SYSTEM.md, and the model. The wiring passes the resource loader's getters, like upstream
 * `_rebuildSystemPrompt()` (core/agent-session.ts) does for its own builds. APPEND_SYSTEM.md arrives as one text,
 * its paragraphs already joined with "\n\n" the way upstream joins them.
 */
export interface SystemPromptSources {
	/** SYSTEM.md, as `resourceLoader.getSystemPrompt()`. */
	readonly getSystemPrompt?: () => string | undefined;
	/** APPEND_SYSTEM.md paragraphs joined with "\n\n", as upstream `_rebuildSystemPrompt()` builds it. */
	readonly getAppendSystemPrompt?: () => string | undefined;
	/** The model the prompt is sent to, as upstream `_promptModel()`. */
	readonly getModel?: () => SystemPromptModel | undefined;
}

/** Context files and skills pi's prompt renders for one directory. */
export function loadPiPromptResources(settings: SettingsManager, cwd: string, agentDir: string): PiPromptResources {
	return {
		contextFiles: loadProjectContextFiles({ cwd, agentDir }),
		skills: loadSkills({ cwd, agentDir, skillPaths: settings.getSkillPaths(), includeDefaults: true }).skills,
	};
}

/** The request's cwd: the environment's, else the agent's, else the session fallback. */
export function resolvePiPromptCwd(input: PromptInput, fallbackCwd: string): string {
	return input.env?.cwd ?? input.agent.cwd ?? fallbackCwd;
}

/** pi's four built-in tool prompt contributions for the request's selected tools. */
export function piPromptBuiltinContributions(selectedTools: readonly string[]): {
	snippets: Record<string, string>;
	guidelines: Record<string, string[]>;
} {
	const snippets: Record<string, string> = {};
	const guidelines: Record<string, string[]> = {};
	for (const name of selectedTools) {
		const contribution = CONTRIBUTIONS[name as keyof typeof CONTRIBUTIONS];
		if (contribution === undefined) continue;
		snippets[name] = contribution.snippet;
		guidelines[name] = [...contribution.guidelines];
	}
	return { snippets, guidelines };
}

/**
 * pi's system prompt sections for one request, through upstream `buildSystemPromptSections()`. The four built-in tools
 * contribute first; `extraSnippets` / `extraGuidelines` (the bridged tools) only fill names the built-ins did not
 * contribute, so the built-ins keep their exact output.
 */
export function buildPiPromptSections(
	input: PromptInput,
	options: {
		readonly fallbackCwd: string;
		readonly resources: PiPromptResources;
		/** Tool snippets beyond the four built-ins (the bridged tools), keyed by tool name. */
		readonly extraSnippets?: Record<string, string>;
		/** Guideline bullets beyond the four built-ins, keyed by tool name. */
		readonly extraGuidelines?: Record<string, string[]>;
		readonly sources?: SystemPromptSources;
	},
): Record<string, string> {
	const cwd = resolvePiPromptCwd(input, options.fallbackCwd);
	const selectedTools = input.agent.tools.map((tool) => tool.name);
	const { snippets, guidelines } = piPromptBuiltinContributions(selectedTools);
	for (const [name, snippet] of Object.entries(options.extraSnippets ?? {})) {
		if (snippets[name] === undefined) snippets[name] = snippet;
	}
	for (const [name, extra] of Object.entries(options.extraGuidelines ?? {})) {
		if (guidelines[name] === undefined) guidelines[name] = [...extra];
	}
	return buildSystemPromptSections({
		cwd,
		selectedTools,
		toolSnippets: snippets,
		toolGuidelines: guidelines,
		customPrompt: options.sources?.getSystemPrompt?.(),
		appendSystemPrompt: options.sources?.getAppendSystemPrompt?.(),
		model: options.sources?.getModel?.(),
		...options.resources,
	});
}

/**
 * pi's system prompt as one extension: the sections of `buildSystemPromptSections()` for the request's tools and the
 * conversation's directory. Context files and skills load once per directory, like pi at startup.
 */
export function createPiPrompt(settings: SettingsManager, fallbackCwd: string, sources?: SystemPromptSources) {
	const resources = new Map<string, PiPromptResources>();
	const load = (cwd: string): PiPromptResources => {
		let found = resources.get(cwd);
		if (found === undefined) {
			const agentDir = getAgentDir();
			found = loadPiPromptResources(settings, cwd, agentDir);
			resources.set(cwd, found);
		}
		return found;
	};
	// The sections of one request render from one build.
	const built = new WeakMap<PromptInput, Record<string, string>>();
	const build = (input: PromptInput): Record<string, string> => {
		let sections = built.get(input);
		if (sections === undefined) {
			sections = buildPiPromptSections(input, {
				fallbackCwd,
				resources: load(resolvePiPromptCwd(input, fallbackCwd)),
				sources,
			});
			built.set(input, sections);
		}
		return sections;
	};
	return defineExtension({
		name: "pi-prompt",
		// The built sections carry their own tags.
		sections: KEYS.map((key) => section(key, (input) => build(input)[key], { tag: false })),
	});
}
