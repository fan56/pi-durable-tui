import type { EntryRecord } from "@earendil-works/pi-durable";
import { describe, expect, test } from "vitest";
import { createPlanFork, type ForkPlanDeps, planFork } from "../src/experimental/durable-tui/session-fork-plan.ts";
import type {
	ForkPlan,
	ImportEntry,
	ImportPlan,
	SkipReason,
} from "../src/experimental/durable-tui/session-import-types.ts";

/** Minimal durable EntryRecord fixture (loose fields on purpose: the branded
 * id/message types are upstream-internal; only the runtime shape matters). */
function entry(fields: object): EntryRecord {
	return { conversationId: 1, ...fields } as unknown as EntryRecord;
}

function userMessage(text: string, timestamp = 1000) {
	return { role: "user", content: [{ type: "text", text }], timestamp };
}

function assistantMessage(text: string, timestamp = 1001) {
	return { role: "assistant", content: [{ type: "text", text }], timestamp };
}

function systemMessage(text = "", timestamp = 1002) {
	return { role: "system", content: text, timestamp };
}

function wrappedSummary(text: string): string {
	return `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${text}\n</summary>`;
}

function expectNoSkips(skipped: Record<SkipReason, number>): void {
	for (const [reason, count] of Object.entries(skipped)) expect(count, reason).toBe(0);
}

function makeDeps(overrides: Partial<ForkPlanDeps> = {}): ForkPlanDeps {
	return {
		source: { id: "parent-location", cwd: "/work/project", createdAt: "2026-12-19T00:00:00.000Z" },
		title: "Parent title",
		hashContent: (input) =>
			`hash:${input.source.id}:${input.entries.length}:${input.keptCount}:${input.compaction === undefined ? "none" : "compaction"}`,
		...overrides,
	};
}

function expectPlan(result: ReturnType<typeof planFork>): ForkPlan {
	if (!result.ok) throw new Error(`expected a plan, got ${result.error.code}: ${result.error.message}`);
	return result.plan;
}

function kinds(entries: readonly ImportEntry[]): string[] {
	return entries.map((item) => item.kind);
}

describe("planFork", () => {
	test("keeps the compaction marker and retained segment when forking before the first post-compaction user message", () => {
		const view = [
			entry({
				id: 10,
				kind: "pi.compaction",
				head: 5,
				model: [userMessage(wrappedSummary("Key points."), 5000)],
				data: { reason: "manual" },
			}),
			entry({ id: 5, kind: "pi.user", model: [userMessage("old question", 100)] }),
			entry({ id: 6, kind: "pi.assistant", model: [assistantMessage("old answer", 101)] }),
			entry({ id: 8, kind: "pi.user", model: [userMessage("retained question", 102)] }),
			entry({ id: 11, kind: "pi.user", model: [userMessage("after compaction", 200)] }),
			entry({ id: 12, kind: "pi.assistant", model: [assistantMessage("after answer", 201)] }),
		];

		const plan = expectPlan(planFork(view, "11", "before", makeDeps()));

		expect(plan.parent).toEqual({ id: "parent-location", entryId: "11", position: "before" });
		expect(plan.source).toEqual({
			id: "parent-location",
			cwd: "/work/project",
			createdAt: "2026-12-19T00:00:00.000Z",
		});
		expect(plan.title).toBe("Parent title");
		expect(plan.compaction).toEqual({ summary: "Key points.", timestamp: 5000, firstKeptIndex: 0 });
		expect(plan.keptCount).toBe(3);
		expect(kinds(plan.entries)).toEqual(["pi.user", "pi.assistant", "pi.user"]);
		expect(plan.entries.map((item) => (item.model?.[0] as { content: { text: string }[] }).content[0]!.text)).toEqual(
			["old question", "old answer", "retained question"],
		);
		expect(plan.empty).toBe(false);
		expectNoSkips(plan.skipped);
	});

	test("anchors the compaction head at the first mapped kept entry when the marker head was dropped", () => {
		const view = [
			entry({
				id: 10,
				kind: "pi.compaction",
				head: 5,
				model: [userMessage(wrappedSummary("Key points."), 5000)],
				data: { reason: "manual" },
			}),
			entry({ id: 5, kind: "ext.some-future-entry", model: [userMessage("dropped", 99)] }),
			entry({ id: 6, kind: "pi.user", model: [userMessage("retained question", 102)] }),
			entry({ id: 7, kind: "pi.assistant", model: [assistantMessage("retained answer", 103)] }),
			entry({ id: 11, kind: "pi.user", model: [userMessage("after compaction", 200)] }),
		];

		const plan = expectPlan(planFork(view, "11", "at", makeDeps()));
		expect(plan.compaction).toEqual({ summary: "Key points.", timestamp: 5000, firstKeptIndex: 0 });
		expect(plan.keptCount).toBe(2);
		expect(kinds(plan.entries)).toEqual(["pi.user", "pi.assistant", "pi.user"]);
		expect(plan.entries.map((item) => (item.model?.[0] as { content: { text: string }[] }).content[0]!.text)).toEqual(
			["retained question", "retained answer", "after compaction"],
		);
		expect(plan.skipped.unknownKind).toBe(1);
	});

	test("at the post-compaction leaf includes retained and later entries but counts only the retained segment", () => {
		const view = [
			entry({
				id: 10,
				kind: "pi.compaction",
				head: 5,
				model: [userMessage(wrappedSummary("Key points."), 5000)],
				data: { reason: "manual" },
			}),
			entry({ id: 5, kind: "pi.user", model: [userMessage("old question", 100)] }),
			entry({ id: 6, kind: "pi.assistant", model: [assistantMessage("old answer", 101)] }),
			entry({ id: 8, kind: "pi.user", model: [userMessage("retained question", 102)] }),
			entry({ id: 11, kind: "pi.user", model: [userMessage("after compaction", 200)] }),
			entry({ id: 12, kind: "pi.assistant", model: [assistantMessage("after answer", 201)] }),
		];

		const plan = expectPlan(planFork(view, "12", "at", makeDeps()));
		expect(plan.parent).toEqual({ id: "parent-location", entryId: "12", position: "at" });
		expect(plan.compaction?.summary).toBe("Key points.");
		expect(plan.compaction?.firstKeptIndex).toBe(0);
		expect(plan.keptCount).toBe(3);
		expect(kinds(plan.entries)).toEqual(["pi.user", "pi.assistant", "pi.user", "pi.user", "pi.assistant"]);
		expect(plan.empty).toBe(false);
	});

	test("forking inside the retained segment trims it to the entries before the cut", () => {
		const view = [
			entry({
				id: 10,
				kind: "pi.compaction",
				head: 5,
				model: [userMessage(wrappedSummary("Key points."), 5000)],
				data: { reason: "manual" },
			}),
			entry({ id: 5, kind: "pi.user", model: [userMessage("old question", 100)] }),
			entry({ id: 6, kind: "pi.assistant", model: [assistantMessage("old answer", 101)] }),
			entry({ id: 8, kind: "pi.user", model: [userMessage("retained question", 102)] }),
		];

		const beforeRetained = expectPlan(planFork(view, "8", "before", makeDeps()));
		expect(beforeRetained.compaction).toEqual({ summary: "Key points.", timestamp: 5000, firstKeptIndex: 0 });
		expect(beforeRetained.keptCount).toBe(2);
		expect(kinds(beforeRetained.entries)).toEqual(["pi.user", "pi.assistant"]);

		// Before the first kept entry only the compaction summary remains.
		const beforeFirstKept = expectPlan(planFork(view, "5", "before", makeDeps()));
		expect(beforeFirstKept.compaction).toEqual({ summary: "Key points.", timestamp: 5000 });
		expect(beforeFirstKept.compaction && "firstKeptIndex" in beforeFirstKept.compaction).toBe(false);
		expect(beforeFirstKept.entries).toEqual([]);
		expect(beforeFirstKept.keptCount).toBe(0);
		expect(beforeFirstKept.empty).toBe(false);
	});

	test("at a leaf entry without compaction keeps the whole slice in order", () => {
		const view = [
			entry({ id: 1, kind: "pi.user", model: [userMessage("hello", 1)] }),
			entry({ id: 2, kind: "pi.assistant", model: [assistantMessage("hi there", 2)] }),
		];

		const plan = expectPlan(planFork(view, "2", "at", makeDeps()));
		expect(plan.parent).toEqual({ id: "parent-location", entryId: "2", position: "at" });
		expect(plan.entries).toEqual([
			{ kind: "pi.user", model: [userMessage("hello", 1)] },
			{ kind: "pi.assistant", model: [assistantMessage("hi there", 2)] },
		]);
		expect(plan.keptCount).toBe(2);
		expect(plan.compaction).toBeUndefined();
		expect(plan.empty).toBe(false);
		expectNoSkips(plan.skipped);
	});

	test("rewrites edits target ids to slice indices and drops edits whose target is outside the slice", () => {
		const replacement = [userMessage("replaced", 3)];
		const view = [
			entry({ id: 1, kind: "pi.user", model: [userMessage("hello", 1)] }),
			entry({ id: 2, kind: "pi.system", model: [systemMessage("", 2)] }),
			entry({ id: 3, kind: "pi.user", model: [userMessage("again", 4)] }),
			entry({
				id: 4,
				kind: "pi.system",
				model: [systemMessage("", 5)],
				edits: [
					{ target: 2, action: "omit" },
					{ target: 1, action: "replace", messages: replacement },
					{ target: 99, action: "omit" },
				],
			}),
		];

		const plan = expectPlan(planFork(view, "4", "at", makeDeps()));
		expect(kinds(plan.entries)).toEqual(["pi.user", "pi.system", "pi.user", "pi.system"]);
		expect(plan.entries[3]?.edits).toEqual([
			{ action: "omit", targetIndex: 1 },
			{ action: "replace", targetIndex: 0, messages: replacement },
		]);
		expect(plan.entries.slice(0, 3).every((item) => item.edits === undefined)).toBe(true);
		expect(plan.skipped.contextEditOmitted).toBe(1);
	});

	test("drops unknown or extension-defined durable kinds and counts them", () => {
		const view = [
			entry({ id: 1, kind: "pi.user", model: [userMessage("hello", 1)] }),
			entry({ id: 2, kind: "ext.some-future-entry", model: [userMessage("future", 2)] }),
			entry({ id: 3, kind: "pi.assistant", model: [assistantMessage("hi", 3)] }),
		];

		const plan = expectPlan(planFork(view, "3", "at", makeDeps()));
		expect(kinds(plan.entries)).toEqual(["pi.user", "pi.assistant"]);
		expect(plan.skipped.unknownKind).toBe(1);
	});

	test("maps tool diagnostics and the durable-tui custom kinds through", () => {
		const diagnostics = [{ severity: "warn", message: "truncated", code: "truncated-output" }];
		const view = [
			entry({
				id: 1,
				kind: "tui.custom-message",
				model: [userMessage("custom text", 1)],
				data: { customType: "note", display: false },
			}),
			entry({ id: 2, kind: "tui.custom-entry", data: { customType: "state", data: { count: 2 } } }),
			entry({
				id: 3,
				kind: "pi.tool-result",
				model: [
					{ role: "toolResult", content: [], toolCallId: "tc1", toolName: "bash", isError: false, timestamp: 2 },
				],
				data: { diagnostics },
			}),
		];

		const plan = expectPlan(planFork(view, "3", "at", makeDeps()));
		expect(kinds(plan.entries)).toEqual(["tui.custom-message", "tui.custom-entry", "pi.tool-result"]);
		expect(plan.entries[0]).toEqual({
			kind: "tui.custom-message",
			model: [userMessage("custom text", 1)],
			data: { customType: "note", display: false },
		});
		expect(plan.entries[1]).toEqual({
			kind: "tui.custom-entry",
			data: { customType: "state", data: { count: 2 } },
		});
		const toolResult = plan.entries[2];
		expect(toolResult?.kind).toBe("pi.tool-result");
		if (toolResult?.kind === "pi.tool-result") expect(toolResult.data).toEqual({ diagnostics });
		expectNoSkips(plan.skipped);
	});

	test("before the first user message yields an empty slice plan", () => {
		const view = [
			entry({ id: 1, kind: "pi.user", model: [userMessage("first", 1)] }),
			entry({ id: 2, kind: "pi.assistant", model: [assistantMessage("reply", 2)] }),
		];

		const plan = expectPlan(planFork(view, "1", "before", makeDeps()));
		expect(plan.entries).toEqual([]);
		expect(plan.keptCount).toBe(0);
		expect(plan.compaction).toBeUndefined();
		expect(plan.empty).toBe(true);
		expect(plan.parent).toEqual({ id: "parent-location", entryId: "1", position: "before" });
		expectNoSkips(plan.skipped);
	});

	test("keeps a leading pi.reset marker with head self and the entries after it", () => {
		const handoff = userMessage("handoff text", 10);
		const view = [
			entry({ id: 20, kind: "pi.reset", head: 20, model: [handoff] }),
			entry({ id: 21, kind: "pi.user", model: [userMessage("fresh question", 11)] }),
			entry({ id: 22, kind: "pi.assistant", model: [assistantMessage("reply", 12)] }),
		];

		const plan = expectPlan(planFork(view, "22", "at", makeDeps()));
		expect(kinds(plan.entries)).toEqual(["pi.reset", "pi.user", "pi.assistant"]);
		expect(plan.entries[0]).toEqual({ kind: "pi.reset", head: "self", model: [handoff] });
		expect(plan.keptCount).toBe(3);
		expect(plan.compaction).toBeUndefined();
		expect(plan.empty).toBe(false);

		const resetOnly = expectPlan(planFork(view, "21", "before", makeDeps()));
		expect(resetOnly.entries).toEqual([{ kind: "pi.reset", head: "self", model: [handoff] }]);
	});

	test("maps a plain pi.reset without a handoff message", () => {
		const view = [entry({ id: 30, kind: "pi.reset", head: 30 })];
		const plan = expectPlan(planFork(view, "30", "at", makeDeps()));
		expect(plan.entries).toEqual([{ kind: "pi.reset", head: "self" }]);
		expect(plan.entries[0] && "model" in plan.entries[0]!).toBe(false);
	});

	test("returns structured errors for a missing cut entry and for before on a non-user entry", () => {
		const view = [
			entry({ id: 1, kind: "pi.user", model: [userMessage("hello", 1)] }),
			entry({ id: 2, kind: "pi.assistant", model: [assistantMessage("hi", 2)] }),
		];

		const missing = planFork(view, "999", "at", makeDeps());
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.error.code).toBe("entryNotFound");

		const beforeAssistant = planFork(view, "2", "before", makeDeps());
		expect(beforeAssistant.ok).toBe(false);
		if (!beforeAssistant.ok) {
			expect(beforeAssistant.error.code).toBe("beforeNotUserMessage");
			expect(beforeAssistant.error.message).toContain("2");
		}
	});

	test("computes contentHash through the injected hash function from the slice fields", () => {
		const calls: ImportPlan[] = [];
		const deps = makeDeps({
			hashContent: (input) => {
				calls.push(input);
				return "hash-1";
			},
		});
		const view = [
			entry({ id: 1, kind: "pi.user", model: [userMessage("hello", 1)] }),
			entry({ id: 2, kind: "pi.assistant", model: [assistantMessage("hi", 2)] }),
		];

		const plan = expectPlan(planFork(view, "2", "at", deps));
		expect(plan.contentHash).toBe("hash-1");
		expect(calls).toHaveLength(1);
		expect(calls[0]).toEqual({
			contentHash: "",
			source: {
				id: "parent-location",
				cwd: "/work/project",
				createdAt: "2026-12-19T00:00:00.000Z",
			},
			title: "Parent title",
			entries: plan.entries,
			keptCount: 2,
			skipped: plan.skipped,
			empty: false,
		});
		expect(calls[0] && "compaction" in calls[0]).toBe(false);
	});

	test("createPlanFork binds deps to the throwing PlanForkFn contract", () => {
		const planForkFn = createPlanFork(makeDeps());
		const view = [
			entry({ id: 1, kind: "pi.user", model: [userMessage("hello", 1)] }),
			entry({ id: 2, kind: "pi.assistant", model: [assistantMessage("hi", 2)] }),
		];
		expect(planForkFn(view, "1", "at").parent).toEqual({
			id: "parent-location",
			entryId: "1",
			position: "at",
		});
		expect(() => planForkFn(view, "2", "before")).toThrow(/beforeNotUserMessage/);
		expect(() => planForkFn(view, "999", "at")).toThrow(/entryNotFound/);
	});
});
