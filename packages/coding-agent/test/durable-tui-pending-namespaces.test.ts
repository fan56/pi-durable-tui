// durable-tui: pending-namespace sync (ticket 020 A-WP5b / G5b). Covers the
// inline factory (reads `pi.getPendingNamespaces()` inside the runtime, C-3),
// the shared holder (D-5a mapping, change dedupe, `ready`-settle propagation),
// and the tool bridge's `namespaces` declaration (pending: true until the
// namespace's `<name>__` tools show up; N-10: the failure path clears the
// pending declaration on the bridge reinstall instead of waiting out
// durable's one-minute cap).

import type { Extension, Registry, ToolNamespace } from "@earendil-works/pi-durable";
import { describe, expect, test, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import type { ExtensionAPI, PendingNamespace, ToolDefinition } from "../src/core/extensions/types.ts";
import {
	createPendingNamespaceHolder,
	createPendingNamespaceSync,
	PENDING_NAMESPACE_FACTORY_NAME,
	type PendingNamespaceInfo,
} from "../src/experimental/durable-tui/pending-namespaces.ts";
import { createStableToolBridge } from "../src/experimental/durable-tui/tool-bridge.ts";

/** A mutable stand-in for the runtime's private pending table. */
function fakePendingTable(entries: PendingNamespace[] = []): {
	table: PendingNamespace[];
	add(namespace: { name: string; description?: string }): PendingNamespace;
	settle(name: string, error?: Error): Promise<void>;
} {
	const table = entries;
	const settles = new Map<string, { resolve(): void; reject(reason: unknown): void }>();
	return {
		table,
		add(namespace) {
			const entry: PendingNamespace = {
				namespace,
				ready: new Promise<void>((resolve, reject) => {
					settles.set(namespace.name, { resolve, reject });
				}),
			};
			table.push(entry);
			return entry;
		},
		async settle(name, error) {
			const index = table.findIndex((candidate) => candidate.namespace.name === name);
			if (index < 0) throw new Error(`no pending namespace ${name}`);
			const settle = settles.get(name);
			if (settle === undefined) throw new Error(`no settle handle for ${name}`);
			table.splice(index, 1);
			if (error === undefined) settle.resolve();
			else settle.reject(error);
		},
	};
}

type RecordedHandler = () => void;

/** Minimal ExtensionAPI exposing only what the factory touches. */
function fakePi(
	table: PendingNamespace[],
	options: { active?: boolean } = {},
): {
	pi: ExtensionAPI;
	handlersFor(event: string): readonly RecordedHandler[];
} {
	const handlers = new Map<string, RecordedHandler[]>();
	const active = options.active ?? true;
	const pi = {
		getPendingNamespaces(): PendingNamespace[] {
			if (!active) throw new Error("this extension runtime is no longer active");
			return [...table];
		},
		on(event: string, handler: RecordedHandler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	};
	return {
		pi: pi as unknown as ExtensionAPI,
		handlersFor: (event: string) => handlers.get(event) ?? [],
	};
}

/** Let `ready` continuations (microtasks) and the timer queue run. */
function flush(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("pending-namespace inline factory", () => {
	test("is a non-builtin named inline extension (loads unconditionally, hidden)", () => {
		const extension = createPendingNamespaceSync(createPendingNamespaceHolder());
		expect(extension.name).toBe(PENDING_NAMESPACE_FACTORY_NAME);
		expect(extension.hidden).toBe(true);
		expect(extension.builtin).toBeUndefined();
		expect(typeof extension.factory).toBe("function");
	});

	test("pushes the pending table into the holder at construction, D-5a-mapped", () => {
		const holder = createPendingNamespaceHolder();
		const table = fakePendingTable();
		table.add({ name: "mcp__docs" });
		table.add({ name: "mcp__search", description: "the search server" });
		createPendingNamespaceSync(holder).factory(fakePi(table.table).pi);
		expect(holder.current()).toEqual([
			{ name: "mcp__docs", description: "" },
			{ name: "mcp__search", description: "the search server" },
		]);
	});

	test("the before_agent_start handler re-reads the table (upstream reads it at the same point)", () => {
		const holder = createPendingNamespaceHolder();
		const table = fakePendingTable();
		const { pi, handlersFor } = fakePi(table.table);
		createPendingNamespaceSync(holder).factory(pi);
		expect(holder.current()).toEqual([]);
		table.add({ name: "mcp__docs", description: "docs" });
		const handler = handlersFor("before_agent_start").at(-1);
		expect(handler).toBeDefined();
		handler?.();
		expect(holder.current()).toEqual([{ name: "mcp__docs", description: "docs" }]);
	});

	test("a ready settle mid-run pushes a fresh snapshot through onChange (tools arrived)", async () => {
		const onChange = vi.fn();
		const holder = createPendingNamespaceHolder({ onChange });
		const table = fakePendingTable();
		table.add({ name: "mcp__docs", description: "docs" });
		createPendingNamespaceSync(holder).factory(fakePi(table.table).pi);
		expect(holder.current()).toHaveLength(1);
		// Upstream deletes the table entry before `ready` settles.
		await table.settle("mcp__docs");
		await flush();
		expect(onChange).toHaveBeenCalled();
		expect(holder.current()).toEqual([]);
	});

	// The real order: the inline factory constructs while `builtin:mcp` has not
	// declared anything yet (its declarations happen in `session_start`), so a
	// construction-time-only continuation pass would never attach. The attach
	// must ride every table read (`before_agent_start` included).
	test("P1-3: continuations attach when the table fills after construction (real order)", async () => {
		const holder = createPendingNamespaceHolder();
		const table = fakePendingTable();
		const { pi, handlersFor } = fakePi(table.table);
		createPendingNamespaceSync(holder).factory(pi);
		expect(holder.current()).toEqual([]);
		// `builtin:mcp` declares pending in session_start, after construction.
		table.add({ name: "mcp__docs", description: "docs" });
		const handler = handlersFor("before_agent_start").at(-1);
		expect(handler).toBeDefined();
		handler?.();
		expect(holder.current()).toEqual([{ name: "mcp__docs", description: "docs" }]);
		// Mid-run success: the holder updates without another run.
		await table.settle("mcp__docs");
		await flush();
		expect(holder.current()).toEqual([]);
	});

	test("P1-3: a mid-run connection failure after a post-construction declare clears the snapshot", async () => {
		const holder = createPendingNamespaceHolder();
		const table = fakePendingTable();
		const { pi, handlersFor } = fakePi(table.table);
		createPendingNamespaceSync(holder).factory(pi);
		table.add({ name: "mcp__docs", description: "docs" });
		handlersFor("before_agent_start").at(-1)?.();
		expect(holder.current()).toEqual([{ name: "mcp__docs", description: "docs" }]);
		await table.settle("mcp__docs", new Error("connect ECONNREFUSED"));
		await flush();
		expect(holder.current()).toEqual([]);
	});

	test("P1-3: repeated runs attach one continuation per entry, never one per run", async () => {
		const holder = createPendingNamespaceHolder();
		const pushSpy = vi.spyOn(holder, "push");
		const table = fakePendingTable();
		table.add({ name: "mcp__docs", description: "docs" });
		const { pi, handlersFor } = fakePi(table.table);
		createPendingNamespaceSync(holder).factory(pi);
		const handler = handlersFor("before_agent_start").at(-1);
		handler?.();
		handler?.();
		handler?.();
		const pushesBeforeSettle = pushSpy.mock.calls.length;
		await table.settle("mcp__docs");
		await flush();
		// Exactly one settle continuation fired: three runs must not have
		// stacked three callbacks on the same entry (closure leak).
		expect(pushSpy.mock.calls.length - pushesBeforeSettle).toBe(1);
		expect(holder.current()).toEqual([]);
	});

	test("N-10: a failed connection settles `ready` and clears the pending declaration immediately", async () => {
		const onChange = vi.fn();
		const holder = createPendingNamespaceHolder({ onChange });
		const table = fakePendingTable();
		table.add({ name: "mcp__docs", description: "docs" });
		createPendingNamespaceSync(holder).factory(fakePi(table.table).pi);
		await table.settle("mcp__docs", new Error("connect ECONNREFUSED"));
		await flush();
		expect(holder.current()).toEqual([]);
		expect(onChange).toHaveBeenCalled();
	});

	test("a second construction over the same holder replaces, never duplicates (/reload)", () => {
		const holder = createPendingNamespaceHolder();
		const table = fakePendingTable();
		table.add({ name: "mcp__docs", description: "docs" });
		// Two runtimes (fresh /reload construction), same table content.
		createPendingNamespaceSync(holder).factory(fakePi(table.table).pi);
		expect(holder.current()).toHaveLength(1);
		createPendingNamespaceSync(holder).factory(fakePi(table.table).pi);
		expect(holder.current()).toEqual([{ name: "mcp__docs", description: "docs" }]);
	});

	test("a construction on an inactive (stale) runtime neither throws nor touches the holder", () => {
		const holder = createPendingNamespaceHolder();
		const table = fakePendingTable();
		table.add({ name: "mcp__docs", description: "docs" });
		createPendingNamespaceSync(holder).factory(fakePi(table.table).pi);
		// A `ready` continuation captured by the stale runtime: the active check
		// throws; the push swallows it.
		expect(() => createPendingNamespaceSync(holder).factory(fakePi([], { active: false }).pi)).not.toThrow();
		expect(holder.current()).toEqual([{ name: "mcp__docs", description: "docs" }]);
	});
});

describe("pending-namespace holder", () => {
	test("push fires onChange only on an actual change", () => {
		const onChange = vi.fn();
		const holder = createPendingNamespaceHolder({ onChange });
		const snapshot: PendingNamespaceInfo[] = [{ name: "mcp__docs", description: "" }];
		holder.push([]);
		expect(onChange).not.toHaveBeenCalled();
		holder.push(snapshot);
		expect(onChange).toHaveBeenCalledTimes(1);
		holder.push(snapshot);
		expect(onChange).toHaveBeenCalledTimes(1);
		expect(holder.current()).toEqual(snapshot);
	});
});

/** Stable-side tool info as the bridge reads it (`session.getAllTools()`). */
type BridgeTool = {
	name: string;
	description: string;
	exposure: "direct" | "codemode";
	namespace?: { name: string; description?: string };
};

function fakeDefinition(tool: BridgeTool): ToolDefinition {
	return {
		name: tool.name,
		description: tool.description,
		parameters: { type: "object", properties: {} },
		exposure: tool.exposure,
		async execute() {
			return { content: [] };
		},
	} as unknown as ToolDefinition;
}

function bridgeFixture(tools: readonly BridgeTool[], pending: readonly PendingNamespaceInfo[]) {
	const infos = tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		parameters: { type: "object", properties: {} },
		exposure: tool.exposure,
		sourceInfo: { path: "builtin:mcp" },
		...(tool.namespace === undefined ? {} : { namespace: tool.namespace }),
	}));
	const definitions = new Map(tools.map((tool) => [tool.name, fakeDefinition(tool)]));
	const session = {
		getAllTools: () => infos,
		getActiveToolNames: () => tools.map((tool) => tool.name),
		getToolDefinition: (name: string) => definitions.get(name),
		extensionRunner: { createToolContext: () => ({}) },
	} as unknown as AgentSession;
	let installed: Extension | undefined;
	const registry = {
		snapshot: () => ({
			installed: () => (installed === undefined ? [] : [installed]),
			tools: () =>
				installed === undefined ? [] : (installed.tools ?? []).map((tool) => ({ extension: installed, tool })),
		}),
		subscribe: () => () => {},
		install: (extension: Extension) => {
			installed = extension;
		},
		uninstall: () => {},
	} as unknown as Registry;
	const bridge = createStableToolBridge({
		session,
		registry,
		cwd: "/tmp/work",
		discoveryToolsAvailable: true,
		pendingNamespaces: () => pending,
	});
	bridge.sync();
	return { namespaces: (): readonly ToolNamespace[] | undefined => installed?.namespaces };
}

describe("tool bridge pending namespaces", () => {
	test("declares a pending namespace as pending: true on the bridge extension", () => {
		const { namespaces } = bridgeFixture([], [{ name: "mcp__docs", description: "docs" }]);
		expect(namespaces()).toEqual([{ name: "mcp__docs", description: "docs", pending: true }]);
	});

	test("no pending snapshot declares no namespaces (9-package default shape unchanged)", () => {
		const { namespaces } = bridgeFixture([], []);
		expect(namespaces()).toBeUndefined();
	});

	test("tools arrived: the namespace is no longer pending even when the snapshot is stale", () => {
		const { namespaces } = bridgeFixture(
			[
				{
					name: "mcp__docs__search",
					description: "search",
					exposure: "codemode",
					namespace: { name: "mcp__docs", description: "docs" },
				},
			],
			// Upstream deleted the table entry on settle, but a snapshot pushed
			// just before registration can still carry the namespace; tool
			// presence decides pending here.
			[{ name: "mcp__docs", description: "docs" }],
		);
		expect(namespaces()).toBeUndefined();
	});

	test("re-sync replaces the declaration in place, never duplicates (same-name reinstall)", () => {
		const session = {
			getAllTools: () => [],
			getActiveToolNames: () => [],
			getToolDefinition: () => undefined,
		} as unknown as AgentSession;
		const installed: Extension[] = [];
		const registry = {
			snapshot: () => ({ installed: () => installed, tools: () => [] }),
			subscribe: () => () => {},
			// The real registry's install() replaces a same-name extension in
			// place (durable/harness/registry.ts); mirror that here.
			install: (extension: Extension) => {
				const index = installed.findIndex((candidate) => candidate.name === extension.name);
				if (index < 0) installed.push(extension);
				else installed[index] = extension;
			},
			uninstall: () => {},
		} as unknown as Registry;
		const pending: PendingNamespaceInfo[] = [{ name: "mcp__docs", description: "docs" }];
		const bridge = createStableToolBridge({
			session,
			registry,
			cwd: "/tmp/work",
			discoveryToolsAvailable: true,
			pendingNamespaces: () => pending,
		});
		bridge.sync();
		bridge.sync();
		expect(installed).toHaveLength(1);
		expect(installed[0]?.namespaces).toEqual([{ name: "mcp__docs", description: "docs", pending: true }]);
	});
});
