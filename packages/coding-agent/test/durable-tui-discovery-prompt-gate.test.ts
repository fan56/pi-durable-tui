import type { Context } from "@earendil-works/chord/context";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import type { PromptInput, PromptSection, ToolRegistration } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME, createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { describe, expect, test } from "vitest";
import {
	gateSectionsOnOfferedTool,
	omitSectionUnlessToolOffered,
} from "../src/experimental/durable-tui/discovery-prompt-gate.ts";
import { createDiscoveryTools } from "../src/experimental/durable-tui/discovery-tools.ts";

// The sandbox is only a stored launcher closure until a codemode run starts, so the reference
// extension builds without touching quickjs-wasi.
const UNGATED = createCodemodeExtension({ sandbox: {} as CodemodeSandboxBase });

const bashTool = {
	name: "bash",
	description: "Run a shell command.",
	parameters: { type: "object", properties: { command: { type: "string" } } },
	structuredOutputSchema: {
		type: "object",
		properties: { output: { type: "string" }, exitCode: { type: "number" } },
	},
} as unknown as ToolRegistration;

const readTool = {
	name: "read",
	description: "Read a file.",
	parameters: { type: "object", properties: { path: { type: "string" } } },
} as unknown as ToolRegistration;

const codemodeTool = {
	name: CODEMODE_TOOL_NAME,
	description: "Run JavaScript.",
	parameters: { type: "object", properties: { code: { type: "string" } } },
} as unknown as ToolRegistration;

/** Minimal request input: the section render reads `agent.tools`, `agent.callable`, `agent.extensions` only. */
function makeInput(offered: readonly ToolRegistration[], callable: readonly ToolRegistration[] = []): PromptInput {
	return {
		agent: {
			thinkingLevel: "off",
			extensions: [],
			tools: offered,
			callable,
			deferred: [],
			sections: [],
		},
	} as unknown as PromptInput;
}

function codemodeSectionOf(extension: { sections?: readonly PromptSection[] }): PromptSection | undefined {
	return extension.sections?.find((section) => section.key === CODEMODE_TOOL_NAME);
}

async function render(section: PromptSection, input: PromptInput): Promise<string | undefined> {
	return await section.render(input, {} as Context);
}

describe("discovery prompt gate", () => {
	test("createDiscoveryTools gates the codemode section: omitted while the tool is default-OFF", async () => {
		const { codemode } = createDiscoveryTools();
		const section = codemodeSectionOf(codemode);
		expect(section).toBeDefined();
		// The provision default (durable-agent-session.ts `{ remove: [codemode, tool_search] }`)
		// leaves codemode out of the offered set: the section must go entirely.
		const defaultOff = makeInput([bashTool, readTool], [bashTool, readTool]);
		expect(await render(section!, defaultOff)).toBeUndefined();
		// What the gate replaces: the durable extension rendered the section regardless, which is
		// the 0.16.0 symptom (a `<codemode>` paragraph about scripts with no codemode tool offered).
		expect(await render(codemodeSectionOf(UNGATED)!, defaultOff)).toContain(
			"In scripts, the tools you are offered resolve to text",
		);
	});

	test("with the tool offered, the gated section renders byte-identical to the durable extension's own", async () => {
		const { codemode } = createDiscoveryTools();
		const gated = codemodeSectionOf(codemode)!;
		const ungated = codemodeSectionOf(UNGATED)!;
		// key and tag carry over from the spread, so the harness wraps the text the same way.
		expect(gated.key).toBe(ungated.key);
		expect(gated.tag).toBe(ungated.tag);
		const active = makeInput([bashTool, readTool, codemodeTool], [bashTool, readTool]);
		expect(await render(gated, active)).toBe(await render(ungated, active));
		// A different request (different offered/callable sets) renders through too: the gate is a
		// pass-through while the tool is offered, not a cached text.
		const other = makeInput([codemodeTool], [readTool]);
		expect(await render(gated, other)).toBe(await render(ungated, other));
	});

	test("without any offered tools the gated section is omitted too", async () => {
		const { codemode } = createDiscoveryTools();
		const section = codemodeSectionOf(codemode)!;
		expect(await render(section, makeInput([], [bashTool]))).toBeUndefined();
	});

	test("tool_search registers no sections, so there is nothing to gate on the second discovery extension", () => {
		const { toolSearch } = createDiscoveryTools();
		expect(toolSearch.sections ?? []).toEqual([]);
	});

	test("gateSectionsOnOfferedTool only touches the section it names", () => {
		const untouched = { key: "other", render: () => "other text" };
		const target = { key: "codemode", render: () => "codemode text" };
		const gated = gateSectionsOnOfferedTool(
			{ name: "x", sections: [untouched, target] },
			"codemode",
			CODEMODE_TOOL_NAME,
		);
		expect(gated.sections?.[0]).toBe(untouched);
		expect(gated.sections?.[1]).not.toBe(target);
		// An extension without sections passes through unchanged in shape.
		const bare = gateSectionsOnOfferedTool({ name: "y" }, "codemode", CODEMODE_TOOL_NAME);
		expect(bare.sections).toBeUndefined();
	});

	test("omitSectionUnlessToolOffered matches the offered tool by name and passes the render through", async () => {
		const calls: readonly PromptInput[] = [];
		const base = {
			key: "codemode",
			render: (input: PromptInput) => {
				(calls as PromptInput[]).push(input);
				return "rendered";
			},
		};
		const gated = omitSectionUnlessToolOffered(base, CODEMODE_TOOL_NAME);
		const offered = makeInput([{ name: CODEMODE_TOOL_NAME } as unknown as ToolRegistration]);
		expect(await render(gated, offered)).toBe("rendered");
		expect(calls).toEqual([offered]);
		expect(await render(gated, makeInput([{ name: "bash" } as unknown as ToolRegistration]))).toBeUndefined();
		expect(calls).toEqual([offered]);
	});
});
