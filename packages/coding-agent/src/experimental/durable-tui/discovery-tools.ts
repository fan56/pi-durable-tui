/**
 * Discovery tools for the durable-tui fork (ticket 020, 1.5-tier A-WP3): the durable `codemode` and
 * `tool_search` extensions, built here with the same QuickJS sandbox the upstream codemode executor
 * builds (`CodemodeSandbox`, the wasm from `quickjs-wasi`, the codemode worker).
 *
 * Nothing wires these yet. The wiring consumes `createDiscoveryTools()` and the metadata below: both
 * tools are model-only, and their `reachesTools` values must match the upstream tool definitions
 * verbatim, so the MCP extension waits or proceeds exactly as it does upstream.
 *
 * The sandbox is cheap to construct and lazy where it matters: `new CodemodeSandbox()` only stores a
 * launcher closure; the QuickJS wasm compiles on the first run (the memoized getter below), and the
 * worker thread starts with it. In an unbundled runtime `getCodemodeWorkerSpecifier()` returns
 * undefined and pi-codemode starts its own worker; in a bundled-node runtime it reads
 * `dist/bundle/chunks/codemode-worker.js` into a data: URL, which the getter defers to first-run time.
 */

import type { CodemodeSandboxOptions, CodemodeWasmModule } from "@earendil-works/pi-codemode";
import { CodemodeSandbox, loadQuickJSWasm } from "@earendil-works/pi-codemode";
import type { CodemodeSandboxBase } from "@earendil-works/pi-codemode/portable";
import type { Extension } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME, createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { getCodemodeWorkerSpecifier, getQuickJSWasmPath } from "../../config.ts";
import { gateSectionsOnOfferedTool } from "./discovery-prompt-gate.ts";

/**
 * Upstream contract (`packages/coding-agent/src/extensions/codemode/tool.ts`): a codemode call names
 * no tools — the script waits for pending namespaces itself.
 */
export const CODEMODE_REACHES_TOOLS = (): readonly string[] => [];

/**
 * Upstream contract (`packages/coding-agent/src/extensions/tool-search/tool.ts`): a tool_search call
 * may reach any tool, so a late-registering extension must finish registering before it runs.
 */
export const TOOL_SEARCH_REACHES_TOOLS = (): "all" => "all";

/** Both discovery tools are model-only: scripts have their own surfaces and must not reach them. */
export const DISCOVERY_TOOL_EXPOSURE = "model-only" as const;

/** The VM memory cap upstream's codemode executor passes (`extensions/codemode/execute.ts`). */
const SANDBOX_MEMORY_LIMIT_BYTES = 256 * 1024 * 1024;

export type DiscoveryToolsOptions = {
	/** Estimated tokens of the codemode section's inline tool declarations. Default: durable's own. */
	readonly inlineBudget?: number;
	/** Whether scripts get `models.*` (catalog, classify, generateImages). Default true. */
	readonly models?: boolean;
};

export type DiscoveryTools = {
	/**
	 * The durable `codemode` extension: the `codemode` tool (`callers: ["model"]`), the `codemode`
	 * prompt section, and — unless `models: false` — the internal `pi.codemode.models.*` tools
	 * (`callers: ["tools"]`), which are script-only and never offered to the model.
	 */
	readonly codemode: Extension;
	/** The durable `tool_search` extension: the `tool_search` tool (`callers: ["model"]`). */
	readonly toolSearch: Extension;
	/** The sandbox backing the codemode tool. wasm and worker initialize on the first run. */
	readonly sandbox: CodemodeSandboxBase;
};

/**
 * Memoize a wasm load, but never memoize a rejection (P2-6): a single transient
 * load failure must not report the same error for the rest of the session, so
 * a failed load is dropped and the next read retries.
 */
export function createWasmLoader(load: () => Promise<CodemodeWasmModule>): () => Promise<CodemodeWasmModule> {
	let wasm: Promise<CodemodeWasmModule> | undefined;
	return () => {
		wasm ??= load().catch((error: unknown) => {
			wasm = undefined;
			throw error;
		});
		return wasm;
	};
}

/** Build the durable discovery extensions with their QuickJS sandbox. */
export function createDiscoveryTools(options: DiscoveryToolsOptions = {}): DiscoveryTools {
	// Memoized in a getter so building the factory neither compiles the wasm nor resolves the worker
	// entry: both are read inside pi-codemode's launcher, when a run actually starts.
	const loadWasm = createWasmLoader(() => loadQuickJSWasm(getQuickJSWasmPath()));
	const sandboxOptions: CodemodeSandboxOptions = {
		memoryLimitBytes: SANDBOX_MEMORY_LIMIT_BYTES,
		get wasm() {
			return loadWasm();
		},
		get workerUrl() {
			return getCodemodeWorkerSpecifier();
		},
	};
	const sandbox = new CodemodeSandbox(sandboxOptions);
	return {
		// The durable extension's section key and tool name are both `codemode`
		// (packages/durable/src/codemode/codemode.ts `section("codemode", ...)`): the gate
		// keeps the `<codemode>` section out of the system prompt while the tool sits in
		// the provision's default-OFF remove list, and renders byte-identically while it
		// is offered (see discovery-prompt-gate.ts).
		codemode: gateSectionsOnOfferedTool(
			createCodemodeExtension({
				sandbox,
				inlineBudget: options.inlineBudget,
				models: options.models,
			}),
			CODEMODE_TOOL_NAME,
			CODEMODE_TOOL_NAME,
		),
		toolSearch: createToolSearchExtension(),
		sandbox,
	};
}
