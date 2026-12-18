import type { ConversationView, EntryRecord } from "@earendil-works/pi-durable";
import { describe, expect, test } from "vitest";
import { DurableEventAdapter } from "../src/experimental/durable-tui/event-adapter.ts";

type AnyEvent = Record<string, unknown> & { type: string };

/** A conversation view fixture: entries plus built-in documents keyed by kind. */
function view(entries: EntryRecord[], docs: Record<string, unknown> = {}): ConversationView {
	return { conversation: { id: "c1" }, entries, docs } as unknown as ConversationView;
}

/** The `pi.live` document fixture. */
function live(state: Record<string, unknown>): Record<string, unknown> {
	return { "pi.live": state };
}

const RUN = { taskId: "t1", inputs: [], turns: 0 };

function userMessage(text: string) {
	return { role: "user", content: [{ type: "text", text }], timestamp: "" };
}

function assistantEntry(id: string, message: unknown): EntryRecord {
	return { id, kind: "pi.assistant", model: [message] } as unknown as EntryRecord;
}

/** Translate successive views, collecting every emitted event in order. */
function translateViews(adapter: DurableEventAdapter, views: ConversationView[]) {
	const out: AnyEvent[] = [];
	for (const one of views) out.push(...(adapter.translate(one).events as AnyEvent[]));
	return out;
}

describe("DurableEventAdapter", () => {
	test("entries in the creation baseline are history, a live run is adopted", () => {
		const history = [
			assistantEntry("e0", { role: "assistant", content: [{ type: "text", text: "old" }], timestamp: "" }),
		];
		const adapter = new DurableEventAdapter(["e0"]);
		const step = adapter.translate(view(history, live({ run: { ...RUN } })));
		// Baseline entries are not replayed; the recovered run is announced so
		// abort/settle keeps working.
		expect(step.appendedEntries).toHaveLength(0);
		expect(step.events.map((event) => event.type)).toEqual(["agent_start"]);
	});

	test("a first-view user entry outside the baseline emits its paired events once", () => {
		const history = assistantEntry("e0", {
			role: "assistant",
			content: [{ type: "text", text: "old" }],
			timestamp: "",
		});
		const prompt = {
			id: "u1",
			kind: "pi.user",
			model: [{ role: "user", content: "prompted before first frame", timestamp: "" }],
		} as unknown as EntryRecord;
		const adapter = new DurableEventAdapter(["e0"]);
		const step = adapter.translate(view([history, prompt]));
		expect(step.appendedEntries.map((entry) => entry.id)).toEqual(["u1"]);
		const events = step.events as AnyEvent[];
		expect(events.map((event) => event.type)).toEqual(["message_start", "message_end"]);
		expect(events[0]!.message).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "prompted before first frame" }],
		});
		expect(events[1]!.message).toBe(events[0]!.message);
		// Rewritten views repeat the baseline entry and never replay the prompt.
		expect(adapter.translate(view([history, prompt])).events).toHaveLength(0);
	});

	test("a first view entirely inside the baseline emits nothing", () => {
		const history = [
			{
				id: "u0",
				kind: "pi.user",
				model: [{ role: "user", content: "old prompt", timestamp: "" }],
			} as unknown as EntryRecord,
			assistantEntry("e0", { role: "assistant", content: [{ type: "text", text: "old" }], timestamp: "" }),
		];
		const adapter = new DurableEventAdapter(["u0", "e0"]);
		const step = adapter.translate(view(history));
		expect(step.events).toHaveLength(0);
		expect(step.appendedEntries).toHaveLength(0);
	});

	test("a first-view assistant outside the baseline goes through recovered-run framing", () => {
		const old = assistantEntry("e0", { role: "assistant", content: [{ type: "text", text: "old" }], timestamp: "" });
		const answer = {
			id: "e1",
			kind: "pi.assistant",
			model: [{ role: "assistant", content: [{ type: "text", text: "recovered" }], timestamp: "" }],
		} as unknown as EntryRecord;
		const adapter = new DurableEventAdapter(["e0"]);
		const step = adapter.translate(view([old, answer], live({ run: { ...RUN } })));
		expect(step.appendedEntries.map((entry) => entry.id)).toEqual(["e1"]);
		expect(step.events.map((event) => event.type)).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_end",
		]);
		const end = adapter.translate(view([old, answer]));
		expect(end.events.map((event) => event.type)).toEqual(["turn_end", "agent_end"]);
		const agentEnd = end.events.at(-1)! as AnyEvent;
		expect((agentEnd.messages as AnyEvent[]).map((message) => message.role)).toEqual(["assistant"]);
	});

	test("a first view whose run ended before it arrived replays the completed run", () => {
		const prompt = {
			id: "u1",
			kind: "pi.user",
			model: [{ role: "user", content: "quick prompt", timestamp: "" }],
		} as unknown as EntryRecord;
		const callMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { cmd: "ls" } }],
			timestamp: "",
		};
		const call = assistantEntry("e1", callMessage);
		const resultMessage = {
			role: "toolResult",
			content: [{ type: "text", text: "done" }],
			toolCallId: "tc1",
			toolName: "bash",
			isError: false,
		};
		const result = { id: "e2", kind: "pi.tool-result", model: [resultMessage] } as unknown as EntryRecord;
		const answerMessage = { role: "assistant", content: [{ type: "text", text: "all done" }], timestamp: "" };
		const answer = assistantEntry("e3", answerMessage);
		const adapter = new DurableEventAdapter([]);
		const step = adapter.translate(view([prompt, call, result, answer]));
		expect(step.appendedEntries.map((entry) => entry.id)).toEqual(["u1", "e1", "e2", "e3"]);
		const events = step.events as AnyEvent[];
		expect(events.map((event) => event.type)).toEqual([
			"agent_start",
			"message_start",
			"message_end",
			"turn_start",
			"message_start",
			"message_end",
			"message_start",
			"message_end",
			"turn_end",
			"turn_start",
			"message_start",
			"message_end",
			"turn_end",
			"agent_end",
		]);
		const pairs = events.filter((event) => event.type === "message_start" || event.type === "message_end");
		expect(pairs).toHaveLength(8);
		for (let index = 0; index < pairs.length; index += 2) {
			expect(pairs[index]!.message).toBe(pairs[index + 1]!.message);
		}
		const tail = events.slice(-2);
		expect((tail[0]!.message as AnyEvent).role).toBe("assistant");
		expect((tail[1]!.messages as AnyEvent[]).map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		// A rewritten view repeats the same entries and emits nothing; a later
		// live run starts clean instead of closing the old turn message.
		expect(adapter.translate(view([prompt, call, result, answer])).events).toHaveLength(0);
		const restarted = adapter.translate(view([prompt, call, result, answer], live({ run: { ...RUN } })));
		expect(restarted.events.map((event) => event.type)).toEqual(["agent_start"]);
		const secondAnswer = assistantEntry("e4", {
			role: "assistant",
			content: [{ type: "text", text: "second answer" }],
			timestamp: "",
		});
		const liveStep = adapter.translate(view([prompt, call, result, answer, secondAnswer], live({ run: { ...RUN } })));
		expect(liveStep.events.map((event) => event.type)).toEqual(["turn_start", "message_start", "message_end"]);
		const end = adapter.translate(view([prompt, call, result, answer, secondAnswer]));
		expect(end.events.map((event) => event.type)).toEqual(["turn_end", "agent_end"]);
		expect((end.events[0] as AnyEvent).message).toMatchObject({ role: "assistant" });
		expect(((end.events[1] as AnyEvent).messages as AnyEvent[]).length).toBe(1);
	});

	test("snapshot watermark keeps compacted transcript entries silent when not in the snapshot set", () => {
		const compacted = {
			id: "3",
			kind: "pi.user",
			model: [{ role: "user", content: "summarized prompt", timestamp: "" }],
		} as unknown as EntryRecord;
		const adapter = new DurableEventAdapter(["11"], "11");
		const step = adapter.translate(view([compacted]));
		expect(step.events).toHaveLength(0);
		expect(step.appendedEntries).toHaveLength(0);
	});

	test("run and turn framing", () => {
		const adapter = new DurableEventAdapter();
		const answer = { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: "" };
		const events = translateViews(adapter, [
			view([]),
			view([], live({ run: { ...RUN } })),
			view(
				[assistantEntry("e1", answer)],
				live({
					run: { ...RUN },
					generation: {
						attempt: 1,
						message: { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: "" },
					},
				}),
			),
			view([assistantEntry("e1", answer)], live({ run: { ...RUN } })),
			view([assistantEntry("e1", answer)]),
		]);
		expect(events.map((event) => event.type)).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_update",
			"message_update",
			"message_end",
			"turn_end",
			"agent_end",
		]);
		// agent_end carries the run's accumulated messages.
		const agentEnd = events.at(-1)!;
		expect(agentEnd.messages).toHaveLength(1);
	});

	test("folds streamed assistant deltas into message_start/update/end", () => {
		const adapter = new DurableEventAdapter();
		const finalMessage = {
			role: "assistant",
			content: [{ type: "text", text: "hello world" }],
			usage: { input: 1, output: 2 },
			timestamp: "",
		};
		const events = translateViews(adapter, [
			view([]),
			view(
				[],
				live({
					run: { ...RUN },
					generation: { attempt: 1, message: { role: "assistant", content: [], timestamp: "" } },
				}),
			),
			view(
				[],
				live({
					run: { ...RUN },
					generation: {
						attempt: 1,
						usage: { input: 0, output: 0 },
						message: { role: "assistant", content: [{ type: "text", text: "hello world" }], timestamp: "" },
					},
				}),
			),
			view([assistantEntry("e1", finalMessage)], live({ run: { ...RUN } })),
			view([assistantEntry("e1", finalMessage)]),
		]);
		expect(events.map((event) => event.type)).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_update",
			"message_update",
			"message_update",
			"message_end",
			"turn_end",
			"agent_end",
		]);
		// The streamed partial is one live object mutated by the deltas; the
		// final message_end carries the durable entry's message.
		const update = events[4]!.message as { content: { type: string; text: string }[] };
		expect(update.content[0]!.text).toBe("hello world");
		const end = events[6]!.message as { content: { type: string; text: string }[] };
		expect(end.content[0]!.text).toBe("hello world");
		const delta = events[4]!.assistantMessageEvent as { type: string; delta: string };
		expect(delta.type).toBe("text_delta");
		expect(delta.delta).toBe("hello world");
	});

	test("message_update events reconstruct faithful assistantMessageEvent types", () => {
		const adapter = new DurableEventAdapter();
		const message = (content: unknown[]) => ({ role: "assistant", content, timestamp: "" });
		const events = translateViews(adapter, [
			view([]),
			view([], live({ run: { ...RUN }, generation: { attempt: 1, message: message([]) } })),
			// Thinking streams, finishes, and a text block opens after it.
			view(
				[],
				live({
					run: { ...RUN },
					generation: {
						attempt: 1,
						message: message([
							{ type: "thinking", thinking: "hmm" },
							{ type: "text", text: "hi" },
						]),
					},
				}),
			),
		]);
		const updates = events.filter((event) => event.type === "message_update");
		const ameTypes = updates.map((event) => event.assistantMessageEvent).map((e) => (e as AnyEvent).type);
		// Each stored-partial step yields the stock streaming event types —
		// including the thinking_end inferred from the text block following it —
		// NOT a uniform "start" (which starved thinking widgets of deltas).
		expect(ameTypes).toEqual(["thinking_start", "thinking_delta", "thinking_end", "text_start", "text_delta"]);
		const delta = updates[1]!.assistantMessageEvent as AnyEvent;
		expect(delta.delta).toBe("hmm");
		const end = updates[2]!.assistantMessageEvent as AnyEvent;
		expect(end.content).toBe("hmm");
	});

	test("an assistant entry within a run synthesizes its message_start", () => {
		const adapter = new DurableEventAdapter();
		const message = { role: "assistant", content: [{ type: "text", text: "recovered" }], timestamp: "" };
		const events = translateViews(adapter, [
			view([]),
			view([], live({ run: { ...RUN } })),
			view([assistantEntry("e1", message)], live({ run: { ...RUN } })),
		]);
		expect(events.map((event) => event.type)).toEqual(["agent_start", "turn_start", "message_start", "message_end"]);
	});

	test("entries outside the baseline with no live run replay as a completed run", () => {
		const adapter = new DurableEventAdapter();
		const message = { role: "assistant", content: [{ type: "text", text: "finished run" }], timestamp: "" };
		const events = translateViews(adapter, [view([]), view([assistantEntry("e1", message)])]);
		expect(events.map((event) => event.type)).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_end",
			"turn_end",
			"agent_end",
		]);
	});

	test("tool execution events carry buffered output and the final result", () => {
		const adapter = new DurableEventAdapter();
		const resultMessage = {
			role: "toolResult",
			content: [{ type: "text", text: "done" }],
			toolCallId: "tc1",
			toolName: "bash",
			isError: false,
		};
		const answer = {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { cmd: "ls" } }],
			timestamp: "",
		};
		const slot = (status: string, output?: string) =>
			live({
				run: { ...RUN },
				tools: [{ callId: "tc1", name: "bash", status, ...(output === undefined ? {} : { output }) }],
			});
		const events = translateViews(adapter, [
			view([]),
			// The tool-calling answer lands while the run is live.
			view([assistantEntry("e1", answer)], live({ run: { ...RUN } })),
			view([assistantEntry("e1", answer)], slot("running")),
			view([assistantEntry("e1", answer)], slot("running", "a.txt\n")),
			view([assistantEntry("e1", answer)], slot("running", "a.txt\nb.txt\n")),
			// The result entry lands with the slot flipping done.
			view(
				[
					assistantEntry("e1", answer),
					{ id: "e2", kind: "pi.tool-result", model: [resultMessage] } as unknown as EntryRecord,
				],
				live({ run: { ...RUN }, tools: [{ callId: "tc1", name: "bash", status: "done", entry: "e2" }] }),
			),
		]);
		expect(events.map((event) => event.type)).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_end",
			"tool_execution_start",
			"tool_execution_update",
			"tool_execution_update",
			"message_end",
			"tool_execution_end",
		]);
		const start = events[4]!;
		expect(start.args).toEqual({ cmd: "ls" });
		const update = events[6]!.partialResult as { content: { text: string }[] };
		expect(update.content[0]!.text).toBe("a.txt\nb.txt\n");
		const end = events[8]!;
		expect(end.isError).toBe(false);
		const result = end.result as { content: { text: string }[] };
		expect(result.content[0]!.text).toBe("done");
	});

	test("new entries after the baseline are appendedEntries; system and compaction entries emit no agent events", () => {
		const adapter = new DurableEventAdapter(["e0"]);
		const baseline = [
			assistantEntry("e0", { role: "assistant", content: [{ type: "text", text: "old" }], timestamp: "" }),
		];
		const first = adapter.translate(view(baseline));
		expect(first.appendedEntries).toHaveLength(0);
		expect(first.events).toHaveLength(0);

		const system = {
			id: "s1",
			kind: "pi.system",
			model: [{ role: "system", content: "prompt" }],
		} as unknown as EntryRecord;
		const compaction = {
			id: "c1",
			kind: "pi.compaction",
			model: [{ role: "user", content: [{ type: "text", text: "<summary>earlier</summary>" }], timestamp: "" }],
			data: { reason: "threshold" },
		} as unknown as EntryRecord;
		const second = adapter.translate(view([...baseline, system, compaction, assistantEntry("e1", userMessage("q"))]));
		// Structural entries carry no agent events; non-message entries surface
		// through appendedEntries for the facade (compaction materialization).
		expect(second.events).toHaveLength(0);
		expect(second.appendedEntries.map((entry) => entry.id)).toEqual(["s1", "c1", "e1"]);
	});

	test("a fast tool settled in one view emits final toolcall_end arguments from the committed entry", () => {
		const adapter = new DurableEventAdapter();
		const partialArgs = { command: "echo V2" };
		const finalArgs = { command: "echo V2A-TOOL-OK" };
		const streamedPartial = {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: partialArgs }],
			timestamp: "",
		};
		const finalMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: finalArgs }],
			timestamp: "",
		};
		const resultMessage = {
			role: "toolResult",
			content: [{ type: "text", text: "V2A-TOOL-OK\n" }],
			toolCallId: "tc1",
			toolName: "bash",
			isError: false,
		};
		const resultEntry = { id: "e2", kind: "pi.tool-result", model: [resultMessage] } as unknown as EntryRecord;
		const events = translateViews(adapter, [
			view([]),
			view([], live({ run: { ...RUN }, generation: { attempt: 1, message: streamedPartial } })),
			// The assistant entry and the done slot arrive together: no separate
			// running view ever showed the final arguments.
			view(
				[assistantEntry("e1", finalMessage), resultEntry],
				live({ run: { ...RUN }, tools: [{ callId: "tc1", name: "bash", status: "done", entry: "e2" }] }),
			),
		]);
		const toolcallEnd = events.find(
			(event) =>
				event.type === "message_update" &&
				(event.assistantMessageEvent as AnyEvent | undefined)?.type === "toolcall_end",
		);
		expect(toolcallEnd).toBeDefined();
		const endMessage = toolcallEnd!.message as {
			content: Array<{ type?: string; arguments?: unknown }>;
		};
		expect(endMessage.content[0]!.arguments).toEqual(finalArgs);
		const start = events.find((event) => event.type === "tool_execution_start");
		expect(start!.args).toEqual(finalArgs);
	});

	test("a real compaction summary in a live run emits no message events", () => {
		const adapter = new DurableEventAdapter();
		adapter.translate(view([]));
		adapter.translate(view([], live({ run: { ...RUN } })));
		const compaction = {
			id: "c1",
			kind: "pi.compaction",
			model: [{ role: "user", content: [{ type: "text", text: "<summary>earlier</summary>" }], timestamp: "" }],
			data: { reason: "threshold" },
		} as unknown as EntryRecord;
		const step = adapter.translate(view([compaction], live({ run: { ...RUN } })));
		expect(step.events).toHaveLength(0);
		expect(step.appendedEntries.map((entry) => entry.id)).toEqual(["c1"]);
		const end = adapter.translate(view([compaction])).events as AnyEvent[];
		const agentEnd = end.at(-1)!;
		expect(agentEnd.type).toBe("agent_end");
		expect(agentEnd.messages).toEqual([]);
	});

	test("a pi.reset handoff user message is still mapped during a run", () => {
		const adapter = new DurableEventAdapter();
		adapter.translate(view([]));
		adapter.translate(view([], live({ run: { ...RUN } })));
		const reset = {
			id: "r1",
			kind: "pi.reset",
			model: [{ role: "user", content: "handoff note", timestamp: "" }],
		} as unknown as EntryRecord;
		const step = adapter.translate(view([reset], live({ run: { ...RUN } })));
		const types = (step.events as AnyEvent[]).map((event) => event.type);
		expect(types).toEqual(["message_start", "message_end"]);
		expect((step.events as AnyEvent[])[0]!.message).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "handoff note" }],
		});
	});

	test("string user content is normalized to text blocks", () => {
		const adapter = new DurableEventAdapter();
		const raw = { role: "user", content: "plain string input", timestamp: "" };
		const events = translateViews(adapter, [
			view([]),
			view([], live({ run: { ...RUN } })),
			view([{ id: "e1", kind: "pi.user", model: [raw] } as unknown as EntryRecord], live({ run: { ...RUN } })),
		]);
		expect(events.filter((event) => event.type === "message_end")).toHaveLength(1);
		const message = events.find((event) => event.type === "message_end")!.message as {
			content: { type: string; text: string }[];
		};
		expect(Array.isArray(message.content)).toBe(true);
		expect(message.content[0]).toEqual({ type: "text", text: "plain string input" });
	});

	test("a streaming partial that vanishes before its entry still ends the run cleanly", () => {
		const adapter = new DurableEventAdapter();
		const events = translateViews(adapter, [
			view([]),
			view(
				[],
				live({
					run: { ...RUN },
					generation: {
						attempt: 1,
						message: { role: "assistant", content: [{ type: "text", text: "par" }], timestamp: "" },
					},
				}),
			),
			// The partial left pi.live with no entry (fault): agent_end still comes.
			view([], live({ run: { ...RUN, turns: 1 } })),
			view([]),
		]);
		expect(events.at(-1)!.type).toBe("agent_end");
		expect((events.at(-1)!.messages as unknown[]).length).toBe(0);
	});

	test("a parked slot (running -> sleeping -> waiting -> done) stays in flight until done", () => {
		const adapter = new DurableEventAdapter();
		const resultMessage = {
			role: "toolResult",
			content: [{ type: "text", text: "done" }],
			toolCallId: "tc1",
			toolName: "bash",
			isError: false,
		};
		const answer = {
			role: "assistant",
			content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { cmd: "ls" } }],
			timestamp: "",
		};
		const resultEntry = { id: "e2", kind: "pi.tool-result", model: [resultMessage] } as unknown as EntryRecord;
		const slot = (status: string, extra: Record<string, unknown> = {}) =>
			live({
				run: { ...RUN },
				tools: [{ callId: "tc1", name: "bash", status, ...extra }],
			});
		const steps = [
			view([]),
			view([assistantEntry("e1", answer)], live({ run: { ...RUN } })),
			view([assistantEntry("e1", answer)], slot("running")),
			// Parking keeps the call in flight: no end event while sleeping/waiting.
			view([assistantEntry("e1", answer)], slot("sleeping")),
			view([assistantEntry("e1", answer)], slot("waiting")),
			view([assistantEntry("e1", answer), resultEntry], slot("done", { entry: "e2" })),
		];
		const perStep: AnyEvent[][] = [];
		for (const one of steps) perStep.push(adapter.translate(one).events as AnyEvent[]);
		const events = perStep.flat();
		expect(events.filter((event) => event.type === "tool_execution_start")).toHaveLength(1);
		const ends = events.filter((event) => event.type === "tool_execution_end");
		expect(ends).toHaveLength(1);
		// No end at the running/sleeping/waiting views; it lands only on done.
		for (const step of perStep.slice(0, -1)) {
			expect(step.filter((event) => event.type === "tool_execution_end")).toHaveLength(0);
		}
		expect(perStep.at(-1)!.filter((event) => event.type === "tool_execution_end")).toHaveLength(1);
		expect(ends[0]!.isError).toBe(false);
	});

	test("hidden tui.custom-message entries shape no events and do not disturb run bookkeeping", () => {
		const adapter = new DurableEventAdapter();
		const hidden = {
			id: "c1",
			kind: "tui.custom-message",
			data: { customType: "topic-memory", display: false },
			model: [{ role: "user", content: [{ type: "text", text: "secret context" }], timestamp: 1 }],
		} as unknown as EntryRecord;
		const answer = { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: "" };
		const baseline = adapter.translate(view([]));
		const started = adapter.translate(view([], live({ run: { ...RUN } })));
		const hiddenStep = adapter.translate(view([hidden], live({ run: { ...RUN } })));
		expect([baseline, started, hiddenStep].flatMap((step) => step.events).map((event) => event.type)).toEqual([
			"agent_start",
		]);
		// The hidden entry still surfaces to the facade for id mapping, but no bubble.
		expect(hiddenStep.appendedEntries.map((entry) => entry.id)).toEqual(["c1"]);

		const assistantStep = adapter.translate(view([hidden, assistantEntry("e1", answer)], live({ run: { ...RUN } })));
		expect(assistantStep.events.map((event) => event.type)).toEqual(["turn_start", "message_start", "message_end"]);
		const endStep = adapter.translate(view([hidden, assistantEntry("e1", answer)]));
		const agentEnd = endStep.events.at(-1)! as AnyEvent;
		expect(agentEnd.type).toBe("agent_end");
		expect((agentEnd.messages as { role: string }[]).map((message) => message.role)).toEqual(["assistant"]);
	});

	test("visible tui.custom-message entries enter the session as custom messages", () => {
		const adapter = new DurableEventAdapter();
		const visible = {
			id: "c1",
			kind: "tui.custom-message",
			data: { customType: "ext.note", display: true },
			model: [{ role: "user", content: [{ type: "text", text: "shown context" }], timestamp: 123 }],
		} as unknown as EntryRecord;
		adapter.translate(view([]));
		adapter.translate(view([], live({ run: { ...RUN } })));
		const stepEvents = adapter.translate(view([visible], live({ run: { ...RUN } }))).events as AnyEvent[];
		expect(stepEvents.map((event) => event.type)).toEqual(["message_start", "message_end"]);
		expect(stepEvents[0]!.message).toMatchObject({
			role: "custom",
			customType: "ext.note",
			content: [{ type: "text", text: "shown context" }],
			display: true,
			timestamp: 123,
		});
		expect(stepEvents[1]!.message).toBe(stepEvents[0]!.message);
		const agentEnd = adapter.translate(view([visible])).events.at(-1)! as AnyEvent;
		expect(agentEnd.type).toBe("agent_end");
		expect((agentEnd.messages as AnyEvent[]).map((message) => message.role)).toEqual(["custom"]);
	});

	test("user entries emit one paired message_start/message_end and rewritten views do not replay them", () => {
		const adapter = new DurableEventAdapter();
		const makeEntry = () =>
			({
				id: "u1",
				kind: "pi.user",
				model: [{ role: "user", content: "hello", timestamp: "" }],
			}) as unknown as EntryRecord;
		const events = translateViews(adapter, [
			view([]),
			view([], live({ run: { ...RUN } })),
			view([makeEntry()], live({ run: { ...RUN } })),
			// A rewritten view repeats the same entry id: no second start/end pair.
			view([makeEntry()], live({ run: { ...RUN } })),
			view([makeEntry()]),
		]);
		expect(events.map((event) => event.type)).toEqual(["agent_start", "message_start", "message_end", "agent_end"]);
		const start = events[1]!;
		const end = events[2]!;
		expect(start.message).toBe(end.message);
		expect(start.message).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "hello" }],
		});
	});

	test("a user entry that lands before the run is announced still emits its message pair once", () => {
		const adapter = new DurableEventAdapter();
		const makeEntry = () =>
			({
				id: "u1",
				kind: "pi.user",
				model: [{ role: "user", content: "e2e-kiwi-21", timestamp: "" }],
			}) as unknown as EntryRecord;
		const events = translateViews(adapter, [
			// Session startup baseline: nothing announced, no history.
			view([]),
			// The submission writes the user entry before the run appears in pi.live.
			view([makeEntry()]),
			// The run is announced in a later view; the entry is already seen.
			view([makeEntry()], live({ run: { ...RUN } })),
			// Rewritten and duplicate views repeat the entry without a replay.
			view([makeEntry()], live({ run: { ...RUN } })),
			view([makeEntry()]),
		]);
		const pairs = events.filter((event) => event.type === "message_start" || event.type === "message_end");
		expect(pairs.map((event) => event.type)).toEqual(["message_start", "message_end"]);
		expect(pairs[0]!.message).toBe(pairs[1]!.message);
		expect(pairs[0]!.message).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "e2e-kiwi-21" }],
		});
		// The run announced after the entry still carries it in agent_end.
		const agentEnd = events.at(-1)! as AnyEvent;
		expect(agentEnd.type).toBe("agent_end");
		const runMessages = agentEnd.messages as { role: string; content: unknown }[];
		expect(runMessages).toHaveLength(1);
		expect(runMessages[0]).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "e2e-kiwi-21" }],
		});
	});

	test("bootstrap keeps history user entries silent, with or without a recovered live run", () => {
		const historyUser = {
			id: "u0",
			kind: "pi.user",
			model: [{ role: "user", content: "old prompt", timestamp: "" }],
		} as unknown as EntryRecord;
		const idleAdapter = new DurableEventAdapter(["u0"]);
		expect(idleAdapter.translate(view([historyUser])).events).toHaveLength(0);
		const recoveredAdapter = new DurableEventAdapter(["u0"]);
		const recovered = recoveredAdapter.translate(view([historyUser], live({ run: { ...RUN } })));
		expect(recovered.events.map((event) => event.type)).toEqual(["agent_start"]);
	});

	test("a queued input placed mid-run emits one message pair and rewritten views do not replay it", () => {
		const adapter = new DurableEventAdapter();
		const placedEntry = {
			id: "u2",
			kind: "pi.user",
			model: [{ role: "user", content: "queued while busy", timestamp: "" }],
		} as unknown as EntryRecord;
		const placedRun = live({ run: { ...RUN, inputs: ["s2"], turns: 1 } });
		const events = translateViews(adapter, [
			view([]),
			view([], live({ run: { ...RUN } })),
			// Placement writes the queued input as a new user entry during the run.
			view([placedEntry], placedRun),
			view([placedEntry], placedRun),
		]);
		const pairs = events.filter((event) => event.type === "message_start" || event.type === "message_end");
		expect(pairs.map((event) => event.type)).toEqual(["message_start", "message_end"]);
		expect(pairs[0]!.message).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "queued while busy" }],
		});
		expect(events[0]!.type).toBe("agent_start");
	});

	test("emitted messages are mutable copies of deeply frozen durable records", () => {
		const deepFreeze = <T>(value: T): T => {
			if (value !== null && typeof value === "object") {
				for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
				Object.freeze(value);
			}
			return value;
		};
		const adapter = new DurableEventAdapter();
		const userEntry = deepFreeze({
			id: "u1",
			kind: "pi.user",
			model: [{ role: "user", content: [{ type: "text", text: "frozen" }], timestamp: "" }],
		}) as unknown as EntryRecord;
		const abortedEntry = deepFreeze({
			id: "a1",
			kind: "pi.assistant",
			model: [
				{
					role: "assistant",
					content: [{ type: "text", text: "cut" }],
					stopReason: "aborted",
					usage: { input: 1, output: 2 },
					timestamp: "",
				},
			],
		}) as unknown as EntryRecord;
		const events = translateViews(adapter, [
			view([]),
			view([], live({ run: { ...RUN } })),
			view([userEntry, abortedEntry], live({ run: { ...RUN } })),
		]);
		const messages = events
			.filter((event) => event.type === "message_start" || event.type === "message_end")
			.map((event) => event.message as Record<string, unknown> & { content: Record<string, unknown>[] });
		expect(messages).toHaveLength(4);
		for (const message of messages) {
			expect(Object.isFrozen(message)).toBe(false);
			expect(Array.isArray(message.content)).toBe(true);
			expect(Object.isFrozen(message.content)).toBe(false);
			expect(Object.isFrozen(message.content[0])).toBe(false);
			message.errorMessage = "Operation aborted";
			expect(message.errorMessage).toBe("Operation aborted");
		}
		const assistant = messages.find((message) => message.role === "assistant")!;
		expect(Object.isFrozen(assistant.usage)).toBe(false);
		expect(assistant.stopReason).toBe("aborted");
	});

	test("streaming partials and custom messages are mutable copies and carry details", () => {
		const deepFreeze = <T>(value: T): T => {
			if (value !== null && typeof value === "object") {
				for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
				Object.freeze(value);
			}
			return value;
		};
		const streamed = deepFreeze({
			role: "assistant",
			content: [{ type: "text", text: "stream" }],
			usage: { input: 1, output: 2 },
			timestamp: "",
		});
		const custom = deepFreeze({
			id: "c1",
			kind: "tui.custom-message",
			data: { customType: "ext.note", display: true, details: { count: 2, tags: ["a"] } },
			model: [{ role: "user", content: [{ type: "text", text: "shown" }], timestamp: 7 }],
		}) as unknown as EntryRecord;
		const adapter = new DurableEventAdapter();
		adapter.translate(view([]));
		const started = adapter.translate(
			view([], live({ run: { ...RUN }, generation: { attempt: 1, message: streamed } })),
		);
		const next = adapter.translate(
			view([custom], live({ run: { ...RUN }, generation: { attempt: 1, message: streamed } })),
		);
		const partial = (started.events as AnyEvent[]).find((event) => event.type === "message_start")!
			.message as AnyEvent;
		expect(Object.isFrozen(partial)).toBe(false);
		expect(Object.isFrozen(partial.content)).toBe(false);
		expect(Object.isFrozen((partial.content as AnyEvent[])[0])).toBe(false);
		expect(Object.isFrozen(partial.usage)).toBe(false);

		const customEvents = (next.events as AnyEvent[]).filter(
			(event) => event.type === "message_start" || event.type === "message_end",
		);
		expect(customEvents.map((event) => event.type)).toEqual(["message_start", "message_end"]);
		const message = customEvents[0]!.message as AnyEvent;
		expect(message).toMatchObject({
			role: "custom",
			customType: "ext.note",
			display: true,
			details: { count: 2, tags: ["a"] },
		});
		expect(Object.isFrozen(message)).toBe(false);
		expect(Object.isFrozen(message.content)).toBe(false);
		expect(Object.isFrozen((message.content as AnyEvent[])[0])).toBe(false);
		expect(Object.isFrozen(message.details)).toBe(false);
		expect(Object.isFrozen((message.details as AnyEvent).tags)).toBe(false);
	});
});
