// durable-tui prompt parity helpers (WP2b): pure functions the facade prompt path calls to
// match upstream pi's prompt preprocessing and `before_agent_start` dispatch.
//
// Caller usage (durable-agent-session.ts):
// - After input handlers and extension-command dispatch, run
//   `expandSkillCommand(skills, text)` then `expandPromptTemplate(templates, text)` when
//   `expandPromptTemplates` is not false; use the returned text as the input to submit.
// - Before submitting an idle input that starts a durable run, call
//   `runBeforeAgentStart(runner, { trigger, prompt, images, systemPromptOptions })`; write
//   each returned message as a pre-context custom message before the user input. When
//   `outcome.systemPrompt` is set, install it as this run's system prompt override (ticket 020
//   §4.2; the wiring lands with B-WP2b). Until that wiring exists, `systemPromptIgnored` keeps
//   reporting that the override is not applied for this run.

import { readFileSync } from "node:fs";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { BeforeAgentStartTrigger } from "../../core/extensions/runner.ts";
import type { BeforeAgentStartEventResult } from "../../core/extensions/types.ts";
import {
	expandPromptTemplate as expandUpstreamPromptTemplate,
	type PromptTemplate,
} from "../../core/prompt-templates.ts";
import type { Skill } from "../../core/skills.ts";
import type { BuildSystemPromptOptions, NormalizedBuildSystemPromptOptions } from "../../core/system-prompt.ts";
import { stripFrontmatter } from "../../utils/frontmatter.ts";

/** Custom message a `before_agent_start` handler returns to inject before the run. */
export type BeforeAgentStartMessage = NonNullable<BeforeAgentStartEventResult["message"]>;

/** The facade entry point that produced the input. */
export type PromptTrigger = "prompt" | "steer" | "followUp";

/** Minimal structural surface of `ExtensionRunner` used here, so tests can pass a fake. */
export interface BeforeAgentStartRunner {
	emitBeforeAgentStart(
		trigger: BeforeAgentStartTrigger,
		systemPromptOptions: BuildSystemPromptOptions,
	): Promise<{
		messages: readonly BeforeAgentStartMessage[];
		systemPromptOptions: NormalizedBuildSystemPromptOptions;
	}>;
}

/** Input to `runBeforeAgentStart`: the expanded prompt and the base system prompt options. */
export interface BeforeAgentStartRequest {
	trigger: PromptTrigger;
	prompt: string;
	images?: ImageContent[];
	systemPromptOptions: BuildSystemPromptOptions;
}

/** Outcome of `before_agent_start`: injected messages in handler order, the handler system prompt
 * override (ticket 020 §4.2), and whether that override is still dropped by the facade. */
export interface BeforeAgentStartOutcome {
	messages: BeforeAgentStartMessage[];
	/** Override text the handlers produced, matching upstream's `forceSystemPrompt` after the
	 * dispatch merged every handler's returned `systemPrompt`. Omitted when no handler overrode
	 * the base prompt. */
	systemPrompt?: string;
	/** Transitional (ticket 020 §4.2): kept while the facade still drops the override; removed
	 * once B-WP2b wires `systemPrompt` through. */
	systemPromptIgnored: boolean;
}

/**
 * Expand `/skill:<name> [args]` into the skill's prompt block plus the remaining args.
 * Unknown skills, other text, and file read errors return the input unchanged.
 */
export function expandSkillCommand(
	skills: readonly Skill[],
	text: string,
	onError?: (extensionPath: string, error: string) => void,
): string {
	if (!text.startsWith("/skill:")) return text;

	const spaceIndex = text.indexOf(" ");
	const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
	const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

	const skill = skills.find((candidate) => candidate.name === skillName);
	if (skill === undefined) return text;

	try {
		const content = readFileSync(skill.filePath, "utf-8");
		const body = stripFrontmatter(content).trim();
		const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
		return args ? `${skillBlock}\n\n${args}` : skillBlock;
	} catch (error) {
		onError?.(skill.filePath, error instanceof Error ? error.message : String(error));
		return text;
	}
}

/**
 * Expand `/template args` with the matched prompt template, as upstream `expandPromptTemplate` does.
 * Returns the input unchanged when it is not a slash command or no template matches.
 */
export function expandPromptTemplate(templates: readonly PromptTemplate[], text: string): string {
	return expandUpstreamPromptTemplate(text, [...templates]);
}

/**
 * Emit `before_agent_start` for a user-sourced input and report what durable can apply.
 * prompt/steer/followUp all map to upstream's `{ messageType: "user", prompt, images }` trigger.
 */
export async function runBeforeAgentStart(
	runner: BeforeAgentStartRunner,
	event: BeforeAgentStartRequest,
): Promise<BeforeAgentStartOutcome> {
	const trigger = toUserTrigger(event);
	const result = await runner.emitBeforeAgentStart(trigger, event.systemPromptOptions);
	const handlerPrompt = result.systemPromptOptions.forceSystemPrompt;
	// Merge rule, confirmed against upstream `emitBeforeAgentStart`
	// (core/extensions/runner.ts:1444-1489): all handlers share one normalized options object
	// (runner.ts:1444), every returned `systemPrompt` overwrites
	// `currentOptions.forceSystemPrompt` (runner.ts:1472-1473), so the surviving override text is
	// the last one a handler returned. Later handlers observe earlier overrides because
	// `event.systemPrompt` re-renders `buildSystemPrompt(currentOptions)` at read time
	// (runner.ts:1462-1463; a forced prompt is returned verbatim, core/system-prompt.ts:223) and
	// `event.systemPromptOptions` is that same shared object (runner.ts:1465). Upstream's run
	// keeps the final merged options (core/agent-session.ts:2104), so the effective override text
	// is the final `forceSystemPrompt`. Expose it only when a handler actually overrode the
	// input's base value; an untouched base prompt is pass-through, not a handler override.
	const handlerOverrode = handlerPrompt !== undefined && handlerPrompt !== event.systemPromptOptions.forceSystemPrompt;
	return {
		messages: [...result.messages],
		...(handlerOverrode ? { systemPrompt: handlerPrompt } : {}),
		systemPromptIgnored: handlerOverrode,
	};
}

/** Map a facade trigger to the upstream user-message trigger shape. */
function toUserTrigger(event: BeforeAgentStartRequest): BeforeAgentStartTrigger {
	switch (event.trigger) {
		case "prompt":
		case "steer":
		case "followUp":
			return {
				messageType: "user",
				prompt: event.prompt,
				...(event.images === undefined ? {} : { images: event.images }),
			};
	}
}
