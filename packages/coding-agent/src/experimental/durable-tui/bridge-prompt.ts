// durable-tui fork layer (wayfinder/tickets/020 §3.4 A2 / A-WP2a): the tools
// bridged from the stable session (pi-topic-memory, MCP servers, ...) reach
// requests through the tool bridge's durable extension, but their
// `promptSnippet` / `promptGuidelines` never reached the system prompt —
// `pi-prompt` only knows the four built-in contributions, while upstream
// `_rebuildSystemPrompt()` (core/agent-session.ts) feeds every registry
// tool's snippet and guidelines into `buildSystemPromptSections()`.
//
// This extension wraps `pi-prompt`'s `tools` and `rules` sections
// (`wrapSection`) and re-renders them through the same upstream builder with
// the bridged tools added, so the output is produced by the same function
// upstream uses — parity is constructed, not imitated by parsing rendered
// text. The wrappers spread the wrapped section, preserving its shape
// including `tag: false`; returning `{ key, render }` alone would re-tag the
// sections as `<tools>`/`<rules>` and change the prompt the model sees.
//
// Installed after `pi-prompt` by the facade (A-WP2b); the wrap targets the
// section keys `pi-prompt` owns (`tools`, `rules`), the coupling ticket 020
// §8 registers.

import { defineExtension, type Extension, type PromptInput, wrapSection } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME } from "@earendil-works/pi-durable/codemode";
import { TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import { getAgentDir } from "../../config.ts";
import type { AgentSession } from "../../core/agent-session.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { codemodeToolSystemPromptContribution } from "../../extensions/codemode/tool.ts";
import { createToolSearchToolDefinition } from "../../extensions/tool-search/tool.ts";
import {
	buildPiPromptSections,
	loadPiPromptResources,
	type PiPromptResources,
	resolvePiPromptCwd,
	type SystemPromptSources,
} from "./prompt.ts";

/** Section keys of `pi-prompt` this extension re-renders with the bridged tools added. */
const WRAPPED_KEYS = ["tools", "rules"] as const;

/** The extension whose `tools` / `rules` sections this wrap targets; the coupling ticket 020 §8 registers. */
const PI_PROMPT_EXTENSION_NAME = "pi-prompt";

/**
 * The fork's discovery tools' prompt contributions, taken verbatim from the
 * upstream tool definitions (`extensions/codemode/tool.ts`,
 * `extensions/tool-search/tool.ts`): `codemode` and `tool_search` are
 * registered only on the durable side (discovery-tools.ts), so the stable
 * session's registry cannot supply their snippets (P2-2). Rendered only while
 * the tool is in the request's active set.
 */
const DISCOVERY_PROMPT_CONTRIBUTIONS: ReadonlyMap<string, { snippet: string; guidelines: readonly string[] }> = new Map(
	[
		[
			CODEMODE_TOOL_NAME,
			{
				snippet: codemodeToolSystemPromptContribution.snippet,
				guidelines: [...codemodeToolSystemPromptContribution.guidelines],
			},
		],
		[
			TOOL_SEARCH_TOOL_NAME,
			// The upstream definition carries the literal; `?? ""` only satisfies
			// the optional typing.
			{ snippet: createToolSearchToolDefinition().promptSnippet ?? "", guidelines: [] },
		],
	],
);

export interface BridgePromptOptions {
	/** The facade's real AgentSession; bridged tools' `promptSnippet` / `promptGuidelines` come from its registry. */
	readonly session: AgentSession;
	/** Settings the skills load reads (`getSkillPaths`), the same one `pi-prompt` is built with. */
	readonly settings: SettingsManager;
	/** Stable session working directory fallback, the same one `pi-prompt` is built with. */
	readonly fallbackCwd: string;
	/** SYSTEM.md / APPEND_SYSTEM.md / model sources, the same values `pi-prompt` is wired with. */
	readonly sources?: SystemPromptSources;
}

/**
 * The system prompt extension that surfaces bridged tools' usage guidance: wraps `pi-prompt`'s `tools` and `rules`
 * sections and re-renders them through upstream `buildSystemPromptSections()` with every selected tool that carries a
 * `promptSnippet` (built-in or bridged) and its guidelines. Without bridged snippets the output is byte-identical to
 * `pi-prompt`'s.
 */
export function createBridgePromptExtension(options: BridgePromptOptions): Extension {
	const { session, settings, fallbackCwd, sources } = options;
	// Context files and skills load once per directory, like pi-prompt; the one extra load per directory is the cost
	// ticket 020 §3.4 accepts for keeping the extensions independent.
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
	// The wrapped sections of one request render from one build, like pi-prompt's.
	const built = new WeakMap<PromptInput, Record<string, string>>();
	const build = (input: PromptInput): Record<string, string> => {
		let sections = built.get(input);
		if (sections === undefined) {
			const extraSnippets: Record<string, string> = {};
			const extraGuidelines: Record<string, string[]> = {};
			for (const name of input.agent.tools.map((tool) => tool.name)) {
				// The durable-side discovery tools never reach the stable registry:
				// contribute their upstream texts while they are in the request's
				// active set (P2-2).
				const discovery = DISCOVERY_PROMPT_CONTRIBUTIONS.get(name);
				if (discovery !== undefined) {
					extraSnippets[name] = discovery.snippet;
					if (discovery.guidelines.length > 0) extraGuidelines[name] = [...discovery.guidelines];
					continue;
				}
				const definition = session.getToolDefinition(name);
				if (definition === undefined) continue;
				if (definition.promptSnippet !== undefined) extraSnippets[name] = definition.promptSnippet;
				if (definition.promptGuidelines !== undefined && definition.promptGuidelines.length > 0) {
					extraGuidelines[name] = [...definition.promptGuidelines];
				}
			}
			sections = buildPiPromptSections(input, {
				fallbackCwd,
				resources: load(resolvePiPromptCwd(input, fallbackCwd)),
				extraSnippets,
				extraGuidelines,
				sources,
			});
			built.set(input, sections);
		}
		return sections;
	};
	return defineExtension({
		name: "pi-bridge-prompt",
		wraps: WRAPPED_KEYS.map((key) =>
			wrapSection(key, (wrapped) => ({
				// Spread: keep the wrapped section's key and `tag: false` — a fresh `{ key, render }` would re-tag the
				// section and change the prompt structure the model sees.
				...wrapped,
				render: (input, context) => {
					// The wrap targets the section keys `pi-prompt` owns. With
					// `pi-prompt` no longer among the selected extensions (disabled),
					// nobody re-rendered those keys — pass the wrapped section's own
					// render through instead of substituting this build (P2-3).
					if (!input.agent.extensions.some((extension) => extension.name === PI_PROMPT_EXTENSION_NAME)) {
						return wrapped.render(input, context);
					}
					return build(input)[key];
				},
			})),
		),
	});
}
