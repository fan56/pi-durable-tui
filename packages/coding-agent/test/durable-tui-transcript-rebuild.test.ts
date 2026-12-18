import type { EntryRecord } from "@earendil-works/pi-durable";
import { describe, expect, test } from "vitest";
import {
	buildContextEntries,
	CURRENT_SESSION_VERSION,
	type SessionEntry,
	SessionManager,
	sessionEntryToContextMessages,
} from "../src/core/session-manager.ts";
import { rebuildTranscript, unwrapCompactionSummary } from "../src/experimental/durable-tui/transcript-rebuild.ts";

/** Minimal durable EntryRecord fixture (loose fields on purpose: the branded
 * id/message types are upstream-internal; only rebuildTranscript's runtime
 * shape matters here). */
function entry(fields: object): EntryRecord {
	return { conversationId: "conv-1", ...fields } as unknown as EntryRecord;
}

function userMessage(text: string) {
	return { role: "user", content: [{ type: "text", text }], timestamp: "2026-10-08T00:00:00.000Z" };
}

function assistantMessage(text: string) {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		usage: { input: 10, output: 5 },
		timestamp: "2026-10-08T00:00:01.000Z",
	};
}

describe("unwrapCompactionSummary", () => {
	test("strips the durable summary envelope", () => {
		const wrapped =
			"The conversation history before this point was compacted into the following summary:\n\n<summary>\nKey points.\n</summary>";
		expect(unwrapCompactionSummary(wrapped)).toBe("Key points.");
	});

	test("passes through text without the envelope", () => {
		expect(unwrapCompactionSummary("plain")).toBe("plain");
	});
});

describe("rebuildTranscript", () => {
	test("maps the conversation kinds onto a linear SessionEntry chain", () => {
		const entries = [
			entry({ id: "e1", kind: "pi.system", model: [{ role: "system", content: [], timestamp: "" }] }),
			entry({ id: "e2", kind: "pi.user", model: [userMessage("hello")] }),
			entry({ id: "e3", kind: "pi.assistant", model: [assistantMessage("hi there")] }),
			entry({
				id: "e4",
				kind: "pi.tool-result",
				model: [{ role: "toolResult", content: [], toolCallId: "tc1", toolName: "bash", isError: false }],
			}),
			entry({ id: "e5", kind: "pi.reset" }),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);

		// Only the bare pi.reset has no stable counterpart.
		expect(rebuilt.stats).toEqual({ mapped: 4, skipped: 1 });
		expect(rebuilt.fileEntries).toHaveLength(5); // header + 4

		const [header, ...chain] = rebuilt.fileEntries as unknown as [
			Record<string, unknown>,
			...Record<string, unknown>[],
		];
		expect(header.type).toBe("session");
		expect(header.id).toBe("conv-1");
		expect(header.cwd).toBe("/tmp/lab");

		expect(chain.map((item) => item.type)).toEqual(["message", "message", "message", "message"]);
		expect(chain[0]!.parentId).toBe(null);
		expect(chain[1]!.parentId).toBe(chain[0]!.id);
		expect(chain[2]!.parentId).toBe(chain[1]!.id);
		expect(chain[3]!.parentId).toBe(chain[2]!.id);
		expect((chain[0]!.message as { role: string }).role).toBe("system");
		// Entry ids are reused so durable head references stay valid.
		expect(rebuilt.idMap.get("e2")).toBe("e2");
	});

	test("maps a compaction entry with unwrapped summary and head reference", () => {
		const entries = [
			entry({ id: "e1", kind: "pi.user", model: [userMessage("old")] }),
			entry({
				id: "e2",
				kind: "pi.compaction",
				head: "e1",
				data: { reason: "threshold" },
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "<summary>\nThe summary.\n</summary>" }],
						timestamp: "",
					},
				],
			}),
			entry({ id: "e3", kind: "pi.user", model: [userMessage("after")] }),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		const compaction = rebuilt.fileEntries.find((item) => (item as { type?: string }).type === "compaction") as {
			summary: string;
			firstKeptEntryId: string;
			tokensBefore: number;
		};
		expect(compaction.summary).toBe("The summary.");
		expect(compaction.firstKeptEntryId).toBe("e1");
		expect(compaction.tokensBefore).toBe(0);
	});

	test("maps pi.system entries to role system message entries in transcript order", () => {
		const toolsAdded = [
			{ name: "bash", description: "Run a command", parameters: { type: "object", properties: {} } },
		];
		const entries = [
			entry({
				id: "e1",
				kind: "pi.system",
				model: [
					{
						role: "system",
						content: "",
						sections: { tools: "<tools>\nbash\n</tools>" },
						toolsAdded,
						timestamp: 1000,
					},
				],
			}),
			entry({ id: "e2", kind: "pi.user", model: [userMessage("hello")] }),
			entry({
				id: "e3",
				kind: "pi.system",
				model: [{ role: "system", content: "", toolsRemoved: [{ name: "bash" }], timestamp: 2000 }],
			}),
			entry({ id: "e4", kind: "pi.assistant", model: [assistantMessage("hi there")] }),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		expect(rebuilt.stats).toEqual({ mapped: 4, skipped: 0 });
		const chain = rebuilt.fileEntries.slice(1) as unknown as { id: string; parentId: string | null }[];
		expect(chain.map((item) => item.id)).toEqual(["e1", "e2", "e3", "e4"]);
		expect(chain.map((item) => item.parentId)).toEqual([null, "e1", "e2", "e3"]);

		const manager = SessionManager.inMemory("/tmp/lab", {}, rebuilt.fileEntries);
		const branch = manager.getBranch();
		expect(branch.map((item) => item.type)).toEqual(["message", "message", "message", "message"]);
		const roles = branch.map((item) => (item.type === "message" ? item.message.role : ""));
		expect(roles).toEqual(["system", "user", "system", "assistant"]);

		const first = branch[0]!.type === "message" ? branch[0]!.message : undefined;
		if (first?.role !== "system") throw new Error("expected a system message");
		const original = entries[0]!.model?.[0] as { toolsAdded: unknown[] };
		expect(first).toMatchObject({ role: "system", content: "", sections: { tools: "<tools>\nbash\n</tools>" } });
		expect(first.toolsAdded).toEqual(toolsAdded);
		// Rebuilt messages are mutable copies, not references to durable entries.
		expect(first.toolsAdded).not.toBe(original.toolsAdded);
		expect(first.toolsAdded?.[0]).not.toBe(original.toolsAdded[0]);

		const second = branch[2]!.type === "message" ? branch[2]!.message : undefined;
		if (second?.role !== "system") throw new Error("expected a system message");
		expect(second.toolsRemoved).toEqual([{ name: "bash" }]);
	});

	test("drops malformed pi.system entries", () => {
		const entries = [
			entry({ id: "e1", kind: "pi.system" }),
			entry({ id: "e2", kind: "pi.system", model: [userMessage("not a system message")] }),
			entry({ id: "e3", kind: "pi.system", model: [{ role: "system", content: "", timestamp: 1 }] }),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		expect(rebuilt.stats).toEqual({ mapped: 1, skipped: 2 });
		expect((rebuilt.fileEntries[1] as unknown as { id: string }).id).toBe("e3");
	});

	test("maps pi.system entries on a compacted session and excludes retained system messages from context", () => {
		const entries = [
			entry({ id: "e1", kind: "pi.user", model: [userMessage("old")] }),
			entry({
				id: "e2",
				kind: "pi.system",
				model: [{ role: "system", content: "", sections: { retained: "old" }, timestamp: 1000 }],
			}),
			entry({
				id: "e3",
				kind: "pi.compaction",
				head: "e1",
				data: { reason: "threshold" },
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "<summary>\nThe summary.\n</summary>" }],
						timestamp: "",
					},
				],
			}),
			entry({
				id: "e4",
				kind: "pi.system",
				model: [
					{
						role: "system",
						content: "",
						sections: { retained: null, fresh: "new" },
						toolsAdded: [
							{ name: "bash", description: "Run a command", parameters: { type: "object", properties: {} } },
						],
						timestamp: 2000,
					},
				],
			}),
			entry({ id: "e5", kind: "pi.user", model: [userMessage("after")] }),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		expect(rebuilt.stats).toEqual({ mapped: 5, skipped: 0 });

		const chain = rebuilt.fileEntries.slice(1) as unknown as SessionEntry[];
		expect(chain.map((item) => item.type)).toEqual(["message", "message", "compaction", "message", "message"]);
		expect(chain.map((item) => item.id)).toEqual(["e1", "e2", "e3", "e4", "e5"]);
		const systemSections = chain
			.filter((item) => item.type === "message" && item.message.role === "system")
			.map((item) =>
				item.type === "message" && item.message.role === "system" ? item.message.sections : undefined,
			);
		expect(systemSections).toEqual([{ retained: "old" }, { retained: null, fresh: "new" }]);

		// The retained system entry stays on the rebuilt chain but is dropped from
		// the compaction-aware context; the post-compaction system entry stays.
		const context = buildContextEntries(chain);
		expect(context.map((item) => (item.type === "message" ? item.message.role : item.type))).toEqual([
			"compaction",
			"user",
			"system",
			"user",
		]);
		const fresh = context.find((item) => item.type === "message" && item.message.role === "system");
		expect(fresh?.type === "message" && fresh.message.role === "system" ? fresh.message.sections : undefined).toEqual(
			{
				retained: null,
				fresh: "new",
			},
		);
	});

	test("output feeds SessionManager.inMemory and reads back through getBranch", () => {
		const entries = [
			entry({ id: "e1", kind: "pi.user", model: [userMessage("one")] }),
			entry({ id: "e2", kind: "pi.assistant", model: [assistantMessage("two")] }),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		const manager = SessionManager.inMemory("/tmp/lab", {}, rebuilt.fileEntries);
		expect(manager.getSessionId()).toBe("conv-1");
		const branch = manager.getBranch();
		expect(branch).toHaveLength(2);
		expect((branch[0] as { message: { content: { text: string }[] } }).message.content[0]!.text).toBe("one");
		expect((branch[1] as { message: { content: { text: string }[] } }).message.content[0]!.text).toBe("two");
	});

	test("pi.reset with a handoff message is kept as a user message", () => {
		const entries = [entry({ id: "e1", kind: "pi.reset", model: [userMessage("handoff text")] })];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		expect(rebuilt.stats.mapped).toBe(1);
		expect(rebuilt.fileEntries[1]!.type).toBe("message");
	});

	test("replays tui.custom-entry records as custom entries in transcript order", () => {
		const entries = [
			entry({ id: "e1", kind: "pi.user", model: [userMessage("hello")] }),
			entry({ id: "e2", kind: "tui.custom-entry", data: { customType: "ext.todo", data: { count: 2 } } }),
			entry({ id: "e3", kind: "pi.assistant", model: [assistantMessage("hi there")] }),
			entry({ id: "e4", kind: "tui.custom-entry", data: { customType: "ext.note" } }),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		expect(rebuilt.stats).toEqual({ mapped: 4, skipped: 0 });

		const chain = rebuilt.fileEntries.slice(1) as unknown as Record<string, unknown>[];
		expect(chain.map((item) => item.id)).toEqual(["e1", "e2", "e3", "e4"]);
		expect(chain[1]).toMatchObject({
			type: "custom",
			customType: "ext.todo",
			data: { count: 2 },
			id: "e2",
			parentId: "e1",
		});
		expect(chain[3]).toMatchObject({ type: "custom", customType: "ext.note", id: "e4", parentId: "e3" });
		expect(chain[3]!.data).toBeUndefined();

		const manager = SessionManager.inMemory("/tmp/lab", {}, rebuilt.fileEntries);
		const branch = manager.getBranch();
		expect(branch.map((item) => item.type)).toEqual(["message", "custom", "message", "custom"]);
		const custom = branch.filter((item) => item.type === "custom");
		expect(custom.map((item) => (item.type === "custom" ? item.customType : ""))).toEqual(["ext.todo", "ext.note"]);
	});

	test("drops unknown kinds and malformed tui.custom-entry payloads", () => {
		const entries = [
			entry({ id: "e1", kind: "tui.unknown", data: { customType: "x" } }),
			entry({ id: "e2", kind: "tui.custom-entry", data: { data: 1 } }),
			entry({ id: "e3", kind: "tui.custom-entry" }),
			entry({ id: "e4", kind: "tui.custom-entry", data: { customType: "ok" } }),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		expect(rebuilt.stats).toEqual({ mapped: 1, skipped: 3 });
		expect((rebuilt.fileEntries[1] as unknown as { id: string }).id).toBe("e4");
	});

	test("replays tui.custom-message records as custom_message entries in transcript order", () => {
		const entries = [
			entry({ id: "e1", kind: "pi.user", model: [userMessage("hello")] }),
			entry({
				id: "e2",
				kind: "tui.custom-message",
				data: { customType: "topic-memory", display: false },
				model: [userMessage("hidden context")],
			}),
			entry({ id: "e3", kind: "pi.assistant", model: [assistantMessage("hi there")] }),
			entry({
				id: "e4",
				kind: "tui.custom-message",
				data: { customType: "ext.note", display: true },
				model: [{ role: "user", content: "visible note", timestamp: 1 }],
			}),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		expect(rebuilt.stats).toEqual({ mapped: 4, skipped: 0 });
		const chain = rebuilt.fileEntries.slice(1) as unknown as Record<string, unknown>[];
		expect(chain.map((item) => item.id)).toEqual(["e1", "e2", "e3", "e4"]);
		expect(chain[1]).toMatchObject({
			type: "custom_message",
			customType: "topic-memory",
			content: [{ type: "text", text: "hidden context" }],
			display: false,
			id: "e2",
			parentId: "e1",
		});
		expect(chain[3]).toMatchObject({
			type: "custom_message",
			customType: "ext.note",
			content: "visible note",
			display: true,
			id: "e4",
			parentId: "e3",
		});

		const manager = SessionManager.inMemory("/tmp/lab", {}, rebuilt.fileEntries);
		const branch = manager.getBranch();
		expect(branch.map((item) => item.type)).toEqual(["message", "custom_message", "message", "custom_message"]);
		const custom = branch.filter((item) => item.type === "custom_message");
		expect(custom.map((item) => (item.type === "custom_message" ? [item.customType, item.display] : []))).toEqual([
			["topic-memory", false],
			["ext.note", true],
		]);
		// Hidden custom messages still enter model context as custom-role messages.
		const context = custom.map((item) => sessionEntryToContextMessages(item)[0]);
		expect(context[0]).toMatchObject({ role: "custom", customType: "topic-memory", display: false });
		expect(context[1]).toMatchObject({ role: "custom", customType: "ext.note", display: true });
	});

	test("drops malformed tui.custom-message payloads", () => {
		const entries = [
			entry({ id: "e1", kind: "tui.custom-message", data: { customType: "ext.x", display: true } }),
			entry({ id: "e2", kind: "tui.custom-message", data: { display: false }, model: [userMessage("x")] }),
			entry({
				id: "e3",
				kind: "tui.custom-message",
				data: { customType: "ext.ok", display: false },
				model: [userMessage("ok")],
			}),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		expect(rebuilt.stats).toEqual({ mapped: 1, skipped: 2 });
		expect((rebuilt.fileEntries[1] as unknown as { id: string }).id).toBe("e3");
	});

	test("repeated rebuild keeps custom_message entries without duplicating them", () => {
		const entries = [
			entry({ id: "e1", kind: "pi.user", model: [userMessage("hello")] }),
			entry({
				id: "e2",
				kind: "tui.custom-message",
				data: { customType: "ext.note", display: true },
				model: [userMessage("note")],
			}),
		];
		const first = rebuildTranscript("conv-1", "/tmp/lab", entries);
		const second = rebuildTranscript("conv-1", "/tmp/lab", entries);
		const idsOf = (rebuilt: ReturnType<typeof rebuildTranscript>) =>
			(rebuilt.fileEntries.slice(1) as unknown as { id: string }[]).map((item) => item.id);
		expect(idsOf(first)).toEqual(["e1", "e2"]);
		expect(idsOf(second)).toEqual(idsOf(first));
		const manager = SessionManager.inMemory("/tmp/lab", {}, second.fileEntries);
		const branch = manager.getBranch();
		expect(branch).toHaveLength(2);
		expect(branch.filter((item) => item.type === "custom_message")).toHaveLength(1);
	});

	test("repeated rebuild does not duplicate entries", () => {
		const entries = [
			entry({ id: "e1", kind: "pi.user", model: [userMessage("hello")] }),
			entry({ id: "e2", kind: "tui.custom-entry", data: { customType: "mark", data: 1 } }),
		];
		const first = rebuildTranscript("conv-1", "/tmp/lab", entries);
		const second = rebuildTranscript("conv-1", "/tmp/lab", entries);
		const idsOf = (rebuilt: ReturnType<typeof rebuildTranscript>) =>
			(rebuilt.fileEntries.slice(1) as unknown as { id: string }[]).map((item) => item.id);
		expect(idsOf(first)).toEqual(["e1", "e2"]);
		expect(idsOf(second)).toEqual(idsOf(first));

		const manager = SessionManager.inMemory("/tmp/lab", {}, second.fileEntries);
		const branch = manager.getBranch();
		expect(branch).toHaveLength(2);
		expect(branch.filter((item) => item.type === "custom")).toHaveLength(1);
	});

	test("carries tui.custom-message details into custom_message entries", () => {
		const entries = [
			entry({
				id: "e1",
				kind: "tui.custom-message",
				data: { customType: "ext.note", display: true, details: { count: 2, tags: ["a"] } },
				model: [userMessage("note")],
			}),
			entry({
				id: "e2",
				kind: "tui.custom-message",
				data: { customType: "ext.hidden", display: false },
				model: [userMessage("hidden")],
			}),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		const chain = rebuilt.fileEntries.slice(1) as unknown as Record<string, unknown>[];
		expect(chain[0]).toMatchObject({
			type: "custom_message",
			customType: "ext.note",
			details: { count: 2, tags: ["a"] },
		});
		expect(chain[1]!.details).toBeUndefined();
	});

	test("a rebuilt compacted transcript survives SessionManager.inMemory without reissuing ids", () => {
		const entries = [
			entry({
				id: "c1",
				kind: "pi.compaction",
				head: "e2",
				data: { reason: "threshold" },
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "<summary>\nThe summary.\n</summary>" }],
						timestamp: "",
					},
				],
			}),
			entry({ id: "e2", kind: "pi.user", model: [userMessage("kept")] }),
			entry({ id: "e3", kind: "pi.assistant", model: [assistantMessage("after")] }),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		const header = rebuilt.fileEntries[0] as { version?: number };
		expect(header.version).toBe(CURRENT_SESSION_VERSION);

		const manager = SessionManager.inMemory("/tmp/lab", {}, rebuilt.fileEntries);
		const branch = manager.getBranch();
		expect(branch.map((item) => item.id)).toEqual(["c1", "e2", "e3"]);
		const compaction = branch.find((item) => item.type === "compaction");
		if (compaction?.type !== "compaction") throw new Error("expected a compaction entry");
		expect(compaction.firstKeptEntryId).toBe("e2");
		// The retained segment start resolves on the loaded chain (not dangling).
		expect(manager.getEntry(compaction.firstKeptEntryId)?.type).toBe("message");
		expect(buildContextEntries(manager.getEntries()).map((item) => item.id)).toEqual(["c1", "e2", "e3"]);
	});

	test("rewrites a compaction head that names an entry skipped by mapping", () => {
		const entries = [
			entry({
				id: "c1",
				kind: "pi.compaction",
				head: "r1",
				data: { reason: "threshold" },
				model: [
					{
						role: "user",
						content: [{ type: "text", text: "<summary>\nThe summary.\n</summary>" }],
						timestamp: "",
					},
				],
			}),
			entry({ id: "r1", kind: "pi.reset" }),
			entry({ id: "e2", kind: "pi.user", model: [userMessage("kept")] }),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		const compaction = rebuilt.fileEntries.find((item) => (item as { type?: string }).type === "compaction") as {
			firstKeptEntryId: string;
		};
		expect(compaction.firstKeptEntryId).toBe("e2");
		const manager = SessionManager.inMemory("/tmp/lab", {}, rebuilt.fileEntries);
		expect(manager.getEntry("e2")?.type).toBe("message");
	});

	test("rebuilt messages and metadata are mutable copies of frozen durable entries", () => {
		const deepFreeze = <T>(value: T): T => {
			if (value !== null && typeof value === "object") {
				for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
				Object.freeze(value);
			}
			return value;
		};
		const entries = [
			deepFreeze(
				entry({
					id: "e0",
					kind: "pi.system",
					model: [{ role: "system", content: [{ type: "text", text: "sys" }], timestamp: 1 }],
				}),
			),
			deepFreeze(entry({ id: "e1", kind: "pi.user", model: [userMessage("hello")] })),
			deepFreeze(entry({ id: "e2", kind: "pi.assistant", model: [assistantMessage("hi")] })),
			deepFreeze(
				entry({ id: "e3", kind: "tui.custom-entry", data: { customType: "ext.todo", data: { count: 2 } } }),
			),
			deepFreeze(
				entry({
					id: "e4",
					kind: "tui.custom-message",
					data: { customType: "ext.note", display: true, details: { count: 2 } },
					model: [userMessage("note")],
				}),
			),
		];
		const rebuilt = rebuildTranscript("conv-1", "/tmp/lab", entries);
		const chain = rebuilt.fileEntries.slice(1) as unknown as Record<string, unknown>[];
		for (const item of chain) {
			expect(Object.isFrozen(item)).toBe(false);
			if (item.type === "message") {
				const message = item.message as Record<string, unknown> & { content: Record<string, unknown>[] };
				expect(Object.isFrozen(message)).toBe(false);
				expect(Object.isFrozen(message.content)).toBe(false);
				expect(Object.isFrozen(message.content[0])).toBe(false);
				message.errorMessage = "Operation aborted";
				expect(message.errorMessage).toBe("Operation aborted");
			}
			if (item.type === "custom") {
				expect(Object.isFrozen(item.data)).toBe(false);
				(item.data as { count: number }).count = 3;
				expect((item.data as { count: number }).count).toBe(3);
			}
			if (item.type === "custom_message") {
				expect(Object.isFrozen(item.content)).toBe(false);
				expect(Object.isFrozen((item.content as Record<string, unknown>[])[0])).toBe(false);
				expect(Object.isFrozen(item.details)).toBe(false);
				((item.content as Record<string, unknown>[])[0] as { text: string }).text = "changed";
				(item.details as { count: number }).count = 3;
				expect((item.details as { count: number }).count).toBe(3);
			}
		}
	});
});
