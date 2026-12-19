/**
 * Prompt-section gate for the durable discovery extensions (0.16.0): the durable `codemode`
 * extension renders its `<codemode>` section unconditionally (packages/durable/src/codemode/
 * codemode.ts `createCodemodeExtension`), but the text only means anything while the `codemode`
 * tool is offered to the model ("In scripts, the tools you are offered resolve to text..."). The
 * fork registers the extension unconditionally (discovery-tools.ts / durable-agent-session.ts) and
 * keeps the tool default-OFF via the provision `{ remove: [codemode, tool_search] }`, so with no
 * MCP server needing it the section still landed in the system prompt (0.15.0 had none).
 *
 * The gate is applied where the extension is built (discovery-tools.ts), not as a separate
 * installed extension: it rides the `codemode` extension's own selection, so resumed sessions
 * created before the gate get it too. The wrapper spreads the wrapped section — `key` and `tag`
 * carry over, and an active run renders through the original render unchanged, byte for byte;
 * the harness omits a section whose render returns undefined
 * (packages/durable/src/harness/prompt.ts `renderSections`).
 */
import type { Extension, PromptSection, ToolRegistration } from "@earendil-works/pi-durable";

/**
 * Wrap one prompt section: render passes through unchanged while `toolName` is among the request's
 * offered tools (`input.agent.tools`), and returns undefined otherwise so the harness omits the
 * section entirely.
 */
export function omitSectionUnlessToolOffered<Tool extends ToolRegistration>(
	section: PromptSection<Tool>,
	toolName: string,
): PromptSection<Tool> {
	return {
		...section,
		render: (input, context) =>
			input.agent.tools.some((tool) => tool.name === toolName) ? section.render(input, context) : undefined,
	};
}

/**
 * Gate every section of `extension` whose key is `sectionKey` on the tool named `toolName` being
 * offered to the model. Sections with other keys pass through untouched.
 */
export function gateSectionsOnOfferedTool<Tool extends ToolRegistration>(
	extension: Extension<Tool>,
	sectionKey: string,
	toolName: string,
): Extension<Tool> {
	return {
		...extension,
		sections: extension.sections?.map((section) =>
			section.key === sectionKey ? omitSectionUnlessToolOffered(section, toolName) : section,
		),
	};
}
