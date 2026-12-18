import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext, ToolRendererResolver } from "../src/core/extensions/types.ts";
import activityPanelExtension from "../src/experimental/durable-tui/activity-panel.ts";
import { DurableEventAdapter } from "../src/experimental/durable-tui/event-adapter.ts";

type Handler<E> = (event: E, ctx: ExtensionContext) => unknown;
type AnyHandler = Handler<never>;
type WidgetFactory = (tui: unknown, theme: unknown) => { render: (width: number) => string[] };
type CommandLike = { name: string; sourceInfo: { path: string } };
type CommandHandler = (args: string, ctx: ExtensionContext) => Promise<void>;

/** Fire a captured handler with an event literal (typed loosely on purpose:
 * the panel only reads a few fields off each event). */
function fire(handler: AnyHandler | undefined, event: unknown, ctx: ExtensionContext): unknown {
	return (handler as (event: unknown, ctx: ExtensionContext) => unknown)(event, ctx);
}

const THEME = {
	bg: (_key: string, s: string) => s,
	fg: (_key: string, s: string) => s,
	italic: (s: string) => s,
	bold: (s: string) => s,
};

const THINK_PANEL_COMMAND: CommandLike = {
	name: "think-panel",
	sourceInfo: { path: "/home/user/repo/pi-think-panel/extensions/pi-think-panel.ts" },
};

const CONFIG_NAME = "durable-tui-activity.json";

function configPath(): string {
	return join(process.env.PI_CODING_AGENT_DIR!, CONFIG_NAME);
}

/** Spin up the panel with a fake api whose getSettings() returns `settings`,
 * capture the widget factory, command handler, and hidden-thinking-label calls. */
function harness(settings: Record<string, unknown>, options: { commands?: CommandLike[] } = {}) {
	const handlers = new Map<string, AnyHandler>();
	const registeredCommands = new Map<string, CommandHandler>();
	const getSettings = vi.fn(() => settings);
	const getCommands = vi.fn(() => options.commands ?? []);
	const toolRenderers: ToolRendererResolver[] = [];
	const notify = vi.fn();
	const api = {
		on: (event: string, handler: Handler<never>) => {
			handlers.set(event, handler);
			return () => handlers.delete(event);
		},
		registerToolRenderer: (resolver: ToolRendererResolver) => {
			toolRenderers.push(resolver);
		},
		registerCommand: (name: string, command: { handler: CommandHandler }) => {
			registeredCommands.set(name, command.handler);
		},
		getSettings,
		getCommands,
	} as unknown as ExtensionAPI;
	activityPanelExtension(api);

	const hiddenLabels: (string | undefined)[] = [];
	let widget: WidgetFactory | undefined;
	const ctx = {
		mode: "tui",
		cwd: "/tmp/pi-durable-tui-activity-test/project",
		ui: {
			setWidget: (_key: string, factory: WidgetFactory) => {
				widget = factory;
			},
			setHiddenThinkingLabel: (label?: string) => {
				hiddenLabels.push(label);
			},
			notify,
		},
	} as unknown as ExtensionContext;

	handlers.get("session_start")!({ type: "session_start" } as never, ctx);

	const render = (width: number): string[] => widget!(undefined, THEME).render(width);
	const update = (type: string, thinking: string) => {
		fire(
			handlers.get("message_update"),
			{
				assistantMessageEvent: { type },
				message: { content: [{ type: "thinking", thinking }] },
			},
			ctx,
		);
	};
	const runCommand = (args: string): Promise<void> => registeredCommands.get("activity")!(args, ctx);
	return {
		ctx,
		handlers,
		getSettings,
		getCommands,
		hiddenLabels,
		notify,
		render,
		update,
		runCommand,
		toolRenderers,
	};
}

describe("durable-tui activity panel thinking yield", () => {
	beforeEach(() => {
		// keep the panel config (rows/enabled/thinking) away from the developer machine
		process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-activity-test-"));
	});

	afterEach(() => {
		delete process.env.PI_CODING_AGENT_DIR;
	});

	test("hideThinkingBlock false: panel yields the viewport while thinking, keeps it for tools", () => {
		const { handlers, hiddenLabels, render, ctx } = harness({});

		// settings unset → effective hideThinkingBlock:false → transcript owns thinking
		expect(hiddenLabels).toContain("");
		expect(render(40)).toEqual([]); // idle

		const thinkStart = handlers.get("message_update");
		fire(
			thinkStart,
			{
				assistantMessageEvent: { type: "thinking_start" },
				message: { content: [{ type: "thinking", thinking: "deep thought" }] },
			},
			ctx,
		);

		// yield: zero rows during thinking (no 🧠 band next to the native block)
		expect(render(40)).toEqual([]);

		fire(
			handlers.get("tool_execution_start"),
			{ type: "tool_execution_start", toolName: "bash", args: { command: "ls" } },
			ctx,
		);

		// tool phases keep the panel regardless of the setting
		const toolBand = render(40);
		expect(toolBand.length).toBe(7);
		expect(toolBand[0]).toContain("🔧 bash · ls");
	});

	test("hideThinkingBlock true: panel owns thinking with the 🧠 band at fixed height", () => {
		const { render, update } = harness({ hideThinkingBlock: true });

		update("thinking_start", "deep thought");

		const band = render(40);
		expect(band.length).toBe(7); // fixed geometry while visible
		expect(band[0]).toContain("🧠");
		expect(band[0]).toContain("deep thought");
		for (const rowText of band) expect(rowText.length).toBeGreaterThan(0);
	});

	test("the setting is re-read on phase entry, not per streamed chunk", () => {
		const { getSettings, render, update } = harness({ hideThinkingBlock: false });

		update("thinking_start", "chunk 1"); // phase entry → refresh
		const afterEntry = getSettings.mock.calls.length;
		expect(afterEntry).toBeGreaterThanOrEqual(1);

		update("thinking_delta", "chunk 2"); // same phase → no re-read
		update("thinking_delta", "chunk 3");
		expect(getSettings.mock.calls.length).toBe(afterEntry);
		expect(render(40)).toEqual([]); // still yielded
	});

	test("priority 1: /activity off disables the panel even with explicit think=activity and a detected think panel", async () => {
		const { handlers, render, update, runCommand, ctx } = harness(
			{ hideThinkingBlock: true },
			{ commands: [THINK_PANEL_COMMAND] },
		);

		await runCommand("think activity");
		update("thinking_start", "deep thought");
		expect(render(40).length).toBe(7);

		await runCommand("off");
		update("thinking_delta", "more thought");
		expect(render(40)).toEqual([]);

		fire(
			handlers.get("tool_execution_start"),
			{ type: "tool_execution_start", toolName: "bash", args: { command: "ls" } },
			ctx,
		);
		expect(render(40)).toEqual([]);
	});

	test("priority 2: explicit /activity think activity forces the panel over detected pi-think-panel", async () => {
		const { hiddenLabels, render, update, runCommand } = harness(
			{ hideThinkingBlock: false },
			{ commands: [THINK_PANEL_COMMAND] },
		);

		await runCommand("think activity");
		update("thinking_start", "deep thought");

		const band = render(40);
		expect(band.length).toBe(7);
		expect(band[0]).toContain("🧠");
		expect(band[0]).toContain("deep thought");
		expect(hiddenLabels.at(-1)).toBe("");
		const saved = JSON.parse(readFileSync(configPath(), "utf8")) as { thinking?: unknown };
		expect(saved.thinking).toBe("activity");
	});

	test("priority 2: explicit /activity think off forces tool-only without pi-think-panel", async () => {
		const { handlers, hiddenLabels, render, update, runCommand, ctx } = harness({ hideThinkingBlock: true });

		update("thinking_start", "deep thought");
		expect(render(40).length).toBe(7); // auto fallback owns thinking

		hiddenLabels.length = 0;
		await runCommand("think off");
		expect(hiddenLabels.at(-1)).toBeUndefined();
		expect(render(40)).toEqual([]);

		fire(
			handlers.get("tool_execution_start"),
			{ type: "tool_execution_start", toolName: "bash", args: { command: "ls" } },
			ctx,
		);
		const toolBand = render(40);
		expect(toolBand.length).toBe(7);
		expect(toolBand[0]).toContain("🔧 bash · ls");
	});

	test("priority 3: auto detection of pi-think-panel makes the panel tool-only", () => {
		const { handlers, hiddenLabels, render, update, ctx } = harness(
			{ hideThinkingBlock: true },
			{ commands: [THINK_PANEL_COMMAND] },
		);

		// tool-only leaves the transcript's hidden-thinking placeholder to the stock behavior
		expect(hiddenLabels.every((label) => label === undefined)).toBe(true);

		update("thinking_start", "deep thought");
		expect(render(40)).toEqual([]);
		update("thinking_delta", "more thought");
		expect(render(40)).toEqual([]);

		fire(
			handlers.get("tool_execution_start"),
			{ type: "tool_execution_start", toolName: "bash", args: { command: "ls" } },
			ctx,
		);
		const toolBand = render(40);
		expect(toolBand.length).toBe(7);
		expect(toolBand[0]).toContain("🔧 bash · ls");

		fire(
			handlers.get("tool_execution_update"),
			{ type: "tool_execution_update", partialResult: { content: [{ type: "text", text: "file.txt" }] } },
			ctx,
		);
		expect(render(40)[1]).toContain("file.txt");

		fire(
			handlers.get("tool_execution_end"),
			{
				type: "tool_execution_end",
				result: { content: [{ type: "text", text: "file.txt" }] },
				isError: false,
			},
			ctx,
		);
		const doneBand = render(40);
		expect(doneBand.length).toBe(7);
		expect(doneBand[0]).toContain("✓ bash · ls");
	});

	test("priority 4: auto fallback without pi-think-panel keeps the panel owning thinking", () => {
		const { hiddenLabels, render, update } = harness(
			{ hideThinkingBlock: true },
			{ commands: [{ name: "other", sourceInfo: { path: "/home/user/repo/other-panel/extensions/index.ts" } }] },
		);

		expect(hiddenLabels).toContain("");
		update("thinking_start", "deep thought");

		const band = render(40);
		expect(band.length).toBe(7);
		expect(band[0]).toContain("🧠 deep thought");
	});

	test("auto detection is refreshed on every session_start", () => {
		const commands: CommandLike[] = [];
		const { handlers, render, update, ctx } = harness({ hideThinkingBlock: true }, { commands });

		update("thinking_start", "deep thought");
		expect(render(40).length).toBe(7);

		commands.push(THINK_PANEL_COMMAND);
		handlers.get("session_start")!({ type: "session_start" } as never, ctx);
		update("thinking_start", "deep thought");
		expect(render(40)).toEqual([]);
	});

	test("/activity think persists the chosen setting", async () => {
		const { render, update, runCommand } = harness({ hideThinkingBlock: true }, { commands: [THINK_PANEL_COMMAND] });

		await runCommand("think auto");
		expect((JSON.parse(readFileSync(configPath(), "utf8")) as { thinking?: unknown }).thinking).toBe("auto");

		update("thinking_start", "deep thought");
		expect(render(40)).toEqual([]);

		await runCommand("think activity");
		expect((JSON.parse(readFileSync(configPath(), "utf8")) as { thinking?: unknown }).thinking).toBe("activity");
		update("thinking_delta", "more thought");
		expect(render(40).length).toBe(7);
	});

	test("transcript audit line keeps the full args of a fast tool settled in one view", () => {
		const { toolRenderers } = harness({ hideThinkingBlock: true });
		const renderers = toolRenderers[0]!("bash", () => undefined);
		expect(renderers).toBeDefined();

		const adapter = new DurableEventAdapter();
		const makeView = (entries: unknown[], docs: Record<string, unknown> = {}) =>
			({ conversation: { id: "c1" }, entries, docs }) as unknown as Parameters<DurableEventAdapter["translate"]>[0];
		const run = { taskId: "t1", inputs: [], turns: 0 };
		const partialMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "echo V2" } }],
			timestamp: "",
		};
		const finalMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "echo V2A-TOOL-OK" } }],
			timestamp: "",
		};
		const resultMessage = {
			role: "toolResult",
			content: [{ type: "text", text: "V2A-TOOL-OK\n" }],
			toolCallId: "tc1",
			toolName: "bash",
			isError: false,
		};
		const events = [
			...adapter.translate(makeView([])).events,
			...adapter.translate(
				makeView([], {
					"pi.live": { run, generation: { attempt: 1, message: partialMessage } },
				}),
			).events,
			...adapter.translate(
				makeView(
					[
						{ id: "e1", kind: "pi.assistant", model: [finalMessage] },
						{ id: "e2", kind: "pi.tool-result", model: [resultMessage] },
					],
					{
						"pi.live": {
							run,
							tools: [{ callId: "tc1", name: "bash", status: "done", entry: "e2" }],
						},
					},
				),
			).events,
		];

		// Mirror how ToolExecutionComponent takes new toolCall args from
		// message_update; tool_execution_start only seeds a missing component.
		let componentArgs: unknown;
		let componentCreated = false;
		let auditLine = "";
		for (const event of events as Array<Record<string, unknown>>) {
			if (event.type === "message_update") {
				const message = event.message as { content?: Array<{ type?: string; arguments?: unknown }> } | undefined;
				for (const content of message?.content ?? []) {
					if (content.type !== "toolCall") continue;
					componentArgs = content.arguments;
					componentCreated = true;
				}
			} else if (event.type === "tool_execution_start") {
				if (!componentCreated) {
					componentArgs = event.args;
					componentCreated = true;
				}
			} else if (event.type === "tool_execution_end") {
				const component = renderers!.renderResult!(
					event.result as never,
					{ expanded: false, isPartial: false },
					THEME as never,
					{ args: componentArgs } as never,
				);
				auditLine = component.render(120).join("\n");
			}
		}
		expect(auditLine).toContain("✓ bash · echo V2A-TOOL-OK");
	});

	test("config file: missing thinking field defaults to auto and thinking=off forces tool-only", async () => {
		writeFileSync(configPath(), JSON.stringify({ rows: 7, enabled: true }));
		const first = harness({ hideThinkingBlock: true }, { commands: [THINK_PANEL_COMMAND] });
		await new Promise((resolve) => setTimeout(resolve, 20));
		await first.runCommand("status");
		const status = first.notify.mock.calls.at(-1)?.[0];
		expect(typeof status).toBe("string");
		expect(status as string).toContain("思考属主 auto");

		writeFileSync(configPath(), JSON.stringify({ rows: 7, enabled: true, thinking: "off" }));
		const second = harness({ hideThinkingBlock: true });
		await vi.waitFor(() => expect(second.hiddenLabels.at(-1)).toBeUndefined());
		second.update("thinking_start", "deep thought");
		expect(second.render(40)).toEqual([]);
	});
});
