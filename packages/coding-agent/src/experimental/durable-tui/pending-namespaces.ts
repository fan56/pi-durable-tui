// durable-tui: pending-namespace sync from the stable extension runtime into
// the durable tool bridge (ticket 020 G5b / A-WP5b, second tier).
//
// The stable runtime's pending-namespace table (`pi.registerPendingNamespace`,
// fed by `builtin:mcp` while an MCP server is connecting) is private: the only
// reader is `pi.getPendingNamespaces()`, callable inside an extension handler
// (core/extensions/loader.ts:467-470; ticket 020 C-3). The durable side needs
// the same fact as a declarative `pending: true` on the bridge extension's
// `namespaces` (durable ToolNamespace), so a codemode script may call a
// `<namespace>__<tool>` tool before the server's tools arrive: durable parks
// the call while the namespace is pending and runs it once the tools land
// (durable/harness/tool.ts; the wait is capped at a minute there).
//
// Mechanism: a stateless inline extension factory — the same
// `resourceLoaderOptions.extensionFactories` pass that carries `builtin:mcp`
// (A-WP0) — reads the table and pushes `{ name, description }` into a shared
// holder; the facade hands the holder's snapshot to the tool bridge and
// re-syncs the bridge whenever the snapshot changes. Non-builtin inline
// factories load unconditionally, including under `--no-extensions`, and are
// re-constructed on every `/reload` (core/resource-loader.ts:755, 831,
// 1187-1205), so the factory keeps no state: every construction just pushes a
// fresh snapshot and registers its handlers into the (new) runtime.
//
// Read points match upstream's own consumers: once when the factory loads,
// again on every `before_agent_start` (ext/mcp/index.ts:1271 reads the same
// table there to render the connecting-server list). Each read also attaches
// one continuation per pending entry's `ready` promise, so a namespace that
// settles mid-run — tools registered, or the connection failed — pushes a
// fresh snapshot immediately instead of waiting for the next run. Upstream
// deletes the table entry on settle (loader.ts:458-469, resolve or reject),
// so the failure path clears the pending declaration too and a parked script
// call wakes on the bridge's reinstall instead of running out durable's
// one-minute cap. What is lost versus upstream: the reject *reason* (durable
// reports a generic unavailable message) — registered as a known difference.

import type { ExtensionAPI, ExtensionFactory, InlineExtension, PendingNamespace } from "../../core/extensions/types.ts";

/** The extension name of the fork's inline pending-sync factory (`<inline:...>`). */
export const PENDING_NAMESPACE_FACTORY_NAME = "durable-pending-namespaces";

/** The named (non-bare-function) variant of `InlineExtension` — what a non-builtin factory is. */
export type NamedInlineExtension = Exclude<InlineExtension, ExtensionFactory>;

/** One still-pending namespace, D-5a-mapped for durable's `ToolNamespace`. */
export interface PendingNamespaceInfo {
	readonly name: string;
	readonly description: string;
}

/** Latest-snapshot holder shared by the inline factory and the facade. */
export interface PendingNamespaceHolder {
	/** The most recent snapshot, in table order. Empty until something pushed. */
	current(): readonly PendingNamespaceInfo[];
	/** Replace the snapshot; `onChange` fires only when it actually changed. */
	push(next: readonly PendingNamespaceInfo[]): void;
}

export interface PendingNamespaceHolderOptions {
	/** Called on every actual snapshot change (factory push or `ready` settle). */
	readonly onChange?: () => void;
}

export function createPendingNamespaceHolder(options: PendingNamespaceHolderOptions = {}): PendingNamespaceHolder {
	let snapshot: readonly PendingNamespaceInfo[] = [];
	return {
		current() {
			return snapshot;
		},
		push(next) {
			if (sameNamespaces(snapshot, next)) return;
			snapshot = [...next];
			options.onChange?.();
		},
	};
}

/**
 * The fork's inline factory: reads `pi.getPendingNamespaces()` where the
 * runtime allows it and pushes the D-5a mapping into `holder`. Stateless —
 * re-constructing it (each `/reload`) pushes over the previous snapshot and
 * registers handlers only into the runtime being built; a continuation
 * captured by an older, inactive runtime hits `getPendingNamespaces()`'s
 * active check, which the push swallows. Change notification lives on the
 * holder (`createPendingNamespaceHolder({ onChange })`).
 */
export function createPendingNamespaceSync(holder: PendingNamespaceHolder): NamedInlineExtension {
	// The runtime this sync instance was built for. A settled `ready` captured
	// by an older runtime (/reload replaced it) must not push through the
	// holder; its read would hit the active check anyway, and the callback
	// check here keeps that from even building a stale snapshot.
	let runtime: ExtensionAPI | undefined;
	// The active check turns every stale-runtime read into a throw; sync must
	// stay silent there. A settled `ready` also resolves for late continuations
	// attached before settle, so each attachment fires at most once.
	const push = (pi: ExtensionAPI, attached: Set<PendingNamespace>): void => {
		let entries: readonly PendingNamespace[];
		try {
			entries = pi.getPendingNamespaces();
		} catch {
			return; // the runtime that built this factory is no longer active (/reload)
		}
		// One continuation per still-pending entry, attached wherever the table
		// is read: the real flow declares pending in `session_start`, AFTER the
		// inline factories constructed with an empty table, so construction-time
		// attachment alone never sees an entry. Dedupe per entry object: a
		// long-lived entry (a server that stays connecting across runs) gets one
		// continuation, not one per run.
		for (const entry of entries) {
			if (attached.has(entry)) continue;
			attached.add(entry);
			void entry.ready.then(
				() => {
					if (runtime !== pi) return;
					push(pi, attached);
				},
				() => {
					if (runtime !== pi) return;
					push(pi, attached);
				},
			);
		}
		holder.push(
			entries.map((entry) => ({
				name: entry.namespace.name,
				// Durable requires a description; core leaves it optional (D-5a).
				description: entry.namespace.description ?? "",
			})),
		);
	};
	const factory = (pi: ExtensionAPI): void => {
		runtime = pi;
		const attached = new Set<PendingNamespace>();
		push(pi, attached);
		// Refresh per run, where upstream's own consumers read the table; the
		// same read attaches continuations for entries the table gained mid-run.
		pi.on("before_agent_start", () => {
			push(pi, attached);
		});
	};
	return {
		name: PENDING_NAMESPACE_FACTORY_NAME,
		factory,
		// Fork plumbing, not a user extension: keep it off the startup list.
		hidden: true,
	};
}

/** Change detection for `push`: namespaces are identified by name+description. */
function sameNamespaces(a: readonly PendingNamespaceInfo[], b: readonly PendingNamespaceInfo[]): boolean {
	if (a.length !== b.length) return false;
	return a.every((entry, index) => entry.name === b[index]?.name && entry.description === b[index]?.description);
}
