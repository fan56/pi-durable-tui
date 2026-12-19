// durable-tui: the extension tool bridge (v0.2). Stable extensions register
// tools through `pi.registerTool`, which lands them in the AgentSession's own
// tool registry — invisible to the durable engine, whose requests offer tools
// from the durable Registry only. This bridge mirrors every bridged stable
// tool into a single durable extension ("pi-bridge-stable-tools") via
// same-name reinstall, adapting the execute signatures. That is what lets
// stable's built-in MCP integration (v1.1.0, src/extensions/mcp) run
// unmodified on the durable backend — the user's v0.2 direction: reuse stable
// MCP, support only pi-powerline-footer otherwise.
//
// Exposure mapping (ticket 020, tiers one and two; A-WP5a): `model-only` tools
// mirror with `callers: ["model"]` — declared to the model exactly as upstream,
// never callable from scripts, no degradation. With the discovery tools
// available (the `discoveryToolsAvailable` option; the facade installs the
// durable codemode/tool_search extensions), `codemode` tools mirror with
// `callers: ["tools"]` and `deferred` tools with `deferred: true`, both plus
// their namespace (D-5a) — the model is never offered them; codemode scripts
// call the former through its namespace, tool_search loads the latter. Without
// the discovery tools the two degrade to a plain direct mirror (they would
// otherwise be unreachable), and one degraded-mapping notice is printed to
// stderr per bridge, counting only the degraded mirrors and naming each with
// its exposure. `hidden` tools are skipped — hidden means disabled/demoted and
// must stay unreachable in durable too.
//
// Mirrored surface: tools from `builtin:mcp` (however it was loaded) and
// file-loaded extensions, except `hidden` exposure. Excluded: stable base tools
// (their durable counterparts live in CodingTools; a same-name mirror would
// shadow them because later installs win) and other builtin extensions
// (codemode, tool-search, llama.cpp need the full stable ExtensionToolContext,
// which the bridge does not provide).
//
// Also bridged: stable `tool_call` and `tool_result` extension events through
// the optional `hooks` option (the DurableRuntimeSeam methods). `beforeTool`
// hands `emitToolCall` a mutable copy of the call arguments and forwards its
// returned `{ arguments }` or `{ block }` back to durable; `afterTool` hands
// `emitToolResult` a mutable copy of the call arguments and the result and
// returns the replacement result
// (`output` / `details` / `isError`). Callers wire this as
//
//   createStableToolBridge({
//     session, registry, cwd,
//     hooks: {
//       emitToolCall: seam.emitToolCall.bind(seam),
//       emitToolResult: seam.emitToolResult.bind(seam),
//     },
//   })
//
// Omitting `hooks` keeps the legacy behavior: `beforeTool` forwards
// `tool_call` directly through `session.extensionRunner` (block only, gated to
// stable-known tools) and `afterTool` passes every result through untouched.

import type { JsonValue } from "@earendil-works/chord/json";
import type { JsonObject, ToolExecutionApi, ToolExecutionResult, ToolHookCall } from "@earendil-works/pi-durable";
import { defineExtension, type Extension, type Registry, type ToolRegistration } from "@earendil-works/pi-durable";
import type { AgentSession } from "../../core/agent-session.ts";
import type { ExtensionToolContext, ToolCallEvent, ToolDefinition } from "../../core/extensions/types.ts";
import { BUILTIN_PATH_PREFIX } from "../../core/source-info.ts";
import type { DurableRuntimeSeam, SeamToolCall } from "./durable-runtime-seam.ts";
import { type ExposureFields, mapToolExposure } from "./exposure-mapping.ts";
import type { PendingNamespaceInfo } from "./pending-namespaces.ts";

const BRIDGE_EXTENSION_NAME = "pi-bridge-stable-tools";
/** Builtin extensions whose tools run fine on the minimal bridge context. */
const BRIDGED_BUILTIN_EXTENSIONS = new Set(["builtin:mcp"]);

/** Tool hook callbacks exposed by the `DurableRuntimeSeam` facade. */
export type StableToolBridgeHooks = Pick<DurableRuntimeSeam, "emitToolCall" | "emitToolResult">;

export interface StableToolBridgeOptions {
	/** The facade's real AgentSession (tool source of truth on the stable side). */
	session: AgentSession;
	/** The durable registry the mirrored extension installs into. */
	registry: Registry;
	/** Stable session working directory (must match the session's own cwd). */
	cwd: string;
	/** Seam tool-hook callbacks; omit for the legacy direct-emission path. */
	hooks?: StableToolBridgeHooks;
	/**
	 * Whether the durable discovery tools (`codemode`, `tool_search`) are
	 * installed in the registry. `true` mirrors `codemode` exposures as
	 * `callers: ["tools"]` and `deferred` as `deferred: true` (both plus their
	 * namespace, ticket 020 A-WP5a); `false` (default) degrades both to a plain
	 * direct mirror with a stderr notice — without the discovery tools they
	 * would otherwise be unreachable. Passed in by the host rather than derived
	 * here: the bridge must not depend on the facade.
	 */
	discoveryToolsAvailable?: boolean;
	/**
	 * The stable side's still-pending namespaces (ticket 020 A-WP5b, G5b), as
	 * read from `pi.getPendingNamespaces()` inside the runtime (C-3) by the
	 * fork's pending-sync factory (pending-namespaces.ts). Each sync declares
	 * every snapshot entry whose `<name>__` tools are not in the stable tool
	 * set yet as `{ name, description, pending: true }` on the bridge
	 * extension's `namespaces`, so durable's codemode lists the namespace as
	 * connecting and a script may call `<name>__<tool>` before the tools
	 * arrive — durable parks the call while the namespace stays pending and
	 * re-resolves on the reinstall that clears the flag (its wait is capped at
	 * a minute, durable/harness/tool.ts). Omit for no pending declarations.
	 */
	pendingNamespaces?: () => readonly PendingNamespaceInfo[];
}

export interface StableToolBridge {
	/** Re-read the stable tool set and reinstall the mirrored extension. */
	sync(): void;
	/** Stable-known tool names at the last sync (used to gate tool_call forwarding). */
	readonly knownToolNames: ReadonlySet<string>;
	/**
	 * Names actually mirrored into the durable registry at the last sync —
	 * every non-hidden bridged tool that survived the bridge/occupancy/definition
	 * filters, whatever its exposure. The facade's configured tool surface uses
	 * this to keep model-face-absent tools (codemode `callers: ["tools"]`,
	 * deferred until tool_search loads them) visible, as upstream
	 * `pi.getAllTools()` reports configured tools, active or not.
	 */
	readonly mirroredToolNames: ReadonlySet<string>;
}

/** Race a hook call against durable's abort signal, as the legacy path did. */
function withAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	if (signal === undefined) return promise;
	const aborted = new Promise<never>((_, reject) => {
		if (signal.aborted) reject(signal.reason ?? new Error("aborted"));
		else signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
	});
	return Promise.race([promise, aborted]);
}

export function createStableToolBridge(options: StableToolBridgeOptions): StableToolBridge {
	const { session, registry, hooks } = options;
	const discoveryToolsAvailable = options.discoveryToolsAvailable ?? false;
	let knownToolNames = new Set<string>();
	let mirroredToolNames = new Set<string>();
	let warnedDegraded = false;

	// Upstream stable wraps extension tools with the runner's createToolContext();
	// reuse it so bridged tools see the full ExtensionToolContext (modelRegistry,
	// ui/mode, thinking level, nested tool calls, ...) instead of a partial subset.
	const buildToolContext = (toolCallId: string, signal: AbortSignal | undefined): ExtensionToolContext =>
		session.extensionRunner.createToolContext(toolCallId, signal);

	const toolHooks = {
		beforeTool: async (
			call: ToolHookCall,
			_api: unknown,
			context: { abortSignal?: AbortSignal },
		): Promise<{ arguments?: JsonObject; block?: string } | undefined> => {
			const signal = context.abortSignal;
			if (hooks !== undefined) {
				const seamCall: SeamToolCall = {
					toolCallId: call.id,
					toolName: call.name,
					input: structuredClone(call.arguments),
					...(call.parent === undefined ? {} : { parentToolCallId: call.parent.callId }),
				};
				// Seam emitToolCall catches handler throws into a block; the abort
				// race keeps durable-side Esc from hanging on waiting handlers.
				const decision = await withAbort(hooks.emitToolCall(seamCall), signal);
				if (decision.block !== undefined) return { block: decision.block };
				if (decision.arguments !== undefined) return { arguments: decision.arguments };
				return undefined;
			}
			// Durable's own tools (read/bash/...) never reach stable handlers;
			// allowlist-style extensions would otherwise block everything.
			if (!knownToolNames.has(call.name)) return undefined;
			// Fail-closed: a throwing handler blocks the call (both hosts treat
			// hook throws as block). The abort race keeps durable-side Esc from
			// hanging on handlers that wait on the (never-firing) stable signal.
			const result = (await withAbort(
				session.extensionRunner.emitToolCall({
					type: "tool_call",
					toolCallId: call.id,
					toolName: call.name,
					input: call.arguments,
				} as ToolCallEvent),
				signal,
			)) as { block?: boolean; reason?: string } | undefined;
			if (result?.block) return { block: result.reason ?? "blocked by extension" };
			return undefined;
		},
		afterTool: async (
			call: ToolHookCall,
			result: ToolExecutionResult,
			_api: unknown,
			_context: unknown,
		): Promise<ToolExecutionResult | undefined> => {
			if (hooks === undefined) return undefined;
			const seamCall: SeamToolCall = {
				toolCallId: call.id,
				toolName: call.name,
				// Durable freezes context entries, so handlers get a mutable copy.
				// Known difference from stable: durable's afterTool receives the raw model arguments, not rewritten/validated.
				input: structuredClone(call.arguments),
				...(call.parent === undefined ? {} : { parentToolCallId: call.parent.callId }),
			};
			const replaced = await hooks.emitToolResult(seamCall, result);
			const entry = registry
				.snapshot()
				.tools()
				.find((each) => each.extension.name === BRIDGE_EXTENSION_NAME && each.tool.name === call.name);
			if (
				entry?.tool.structuredOutputSchema !== undefined ||
				replaced.structuredOutput === result.structuredOutput
			) {
				return replaced;
			}
			// Bridged tools declare no structuredOutputSchema; the harness drops
			// structuredOutput and reports an extension error. Ignore any
			// structuredContent write-back unless the tool declares the schema.
			if (result.structuredOutput === undefined) {
				const { structuredOutput: _dropped, ...rest } = replaced;
				return rest;
			}
			return { ...replaced, structuredOutput: result.structuredOutput };
		},
	};

	const bridge: Extension = defineExtension({
		name: BRIDGE_EXTENSION_NAME,
		tools: [],
		hooks: [{ task: "pi.tool", handlers: toolHooks }],
	});

	const adapt = (definition: ToolDefinition, fields: ExposureFields): ToolRegistration => ({
		name: definition.name,
		description: definition.description,
		parameters: definition.parameters,
		// Extension tools have side effects we cannot classify; never replay.
		replay: "unsafe",
		// Exposure-derived registration fields (ticket 020 A-WP5a): `callers`
		// for model-only and codemode, `deferred` for deferred, the D-5a
		// namespace for codemode/deferred, empty for direct and the degraded
		// mirrors.
		...fields,
		...(definition.prepareArguments
			? { prepareArguments: (args: unknown) => definition.prepareArguments!(args) }
			: {}),
		async execute(args, api: ToolExecutionApi<JsonValue>, context): Promise<ToolExecutionResult<JsonValue>> {
			const onUpdate = (partial: { content?: { type: string; text?: string }[]; details?: unknown }) => {
				for (const block of partial.content ?? []) {
					if (block.type === "text" && block.text !== undefined) {
						// Late updates after the task settled throw synchronously;
						// stable tolerates them, so drop instead of exploding into
						// the extension's own callback.
						try {
							api.output(block.text);
						} catch {
							/* settled */
						}
					}
				}
				if (partial.details !== undefined) {
					void api.details(toJson(partial.details), context).catch(() => undefined);
				}
			};
			try {
				const returned: unknown = await definition.execute(
					api.callId,
					args as never,
					context.abortSignal,
					onUpdate as never,
					buildToolContext(api.callId, context.abortSignal),
				);
				// Durable and stable share the discriminator: a defined `kind` is
				// a ToolPark. Bridged stable tools cannot park, so never read its
				// fields as a result.
				if (isParkResult(returned)) return parkFailure(definition.name, returned.kind);
				const result = returned as Awaited<ReturnType<ToolDefinition["execute"]>>;
				// durable 1.2.0 renamed the model-facing channel: stable's `content`
				// becomes durable `output` (structuredOutput stays unset — these
				// mirrored tools declare no schema).
				return {
					output: result.content as ToolExecutionResult<JsonValue>["output"],
					...(result.isError === undefined || result.isError === false ? {} : { isError: true }),
					...(result.details === undefined ? {} : { details: toJson(result.details) }),
					...(result.usage === undefined ? {} : { usage: result.usage }),
					...(result.terminate === true ? { control: { terminate: true } as const } : {}),
				};
			} catch (error) {
				// Stable's contract is "never rejects for tool failures" — the
				// error comes back as an in-band result. Keep durable's task
				// COMPLETED instead of failed; only a real abort rethrows so the
				// durable abort path stays intact.
				if (context.abortSignal?.aborted) throw error;
				const message = error instanceof Error ? error.message : String(error);
				return { output: [{ type: "text", text: `Tool error: ${message}` }], isError: true };
			}
		},
	});

	const shouldBridge = (name: string, path: string): boolean => {
		// Stable base tools (read/bash/...) would collide with durable
		// CodingTools by name; later installs win, so never mirror them.
		if (path === `${BUILTIN_PATH_PREFIX}${name}`) return false;
		// Other builtin extensions need the full stable tool context.
		if (path.startsWith(BUILTIN_PATH_PREFIX) && !BRIDGED_BUILTIN_EXTENSIONS.has(path)) return false;
		return true;
	};

	return {
		get knownToolNames(): ReadonlySet<string> {
			return knownToolNames;
		},
		get mirroredToolNames(): ReadonlySet<string> {
			return mirroredToolNames;
		},
		sync(): void {
			try {
				// Mirror configured tools through the exposure mapping (exposure-mapping.ts):
				// model-only maps precisely to `callers: ["model"]`; with the discovery
				// tools available codemode maps to `callers: ["tools"]` and deferred to
				// `deferred: true` (both plus their namespace), otherwise both degrade
				// to a documented direct mirror. Hidden means disabled/demoted and must
				// stay unreachable.
				const infos = session.getAllTools();
				// Never shadow a tool another durable extension already owns.
				const occupied = new Set(
					registry
						.snapshot()
						.tools()
						.filter((entry) => entry.extension.name !== BRIDGE_EXTENSION_NAME)
						.map((entry) => entry.tool.name),
				);
				const tools: ToolRegistration[] = [];
				knownToolNames = new Set();
				mirroredToolNames = new Set();
				// Degraded mirrors, named with their exposure for the notice. Only
				// codemode/deferred without the discovery tools degrade — their
				// precise mappings and model-only are not degradation. Counted only
				// where the tool is actually mirrored (after the bridge/occupancy/
				// definition filters).
				const degraded: string[] = [];
				for (const info of infos) {
					const mapping = mapToolExposure(info, { discoveryToolsAvailable });
					if (mapping.kind === "excluded") continue;
					const name = info.name;
					knownToolNames.add(name);
					if (!shouldBridge(name, info.sourceInfo.path)) continue;
					if (occupied.has(name)) continue;
					const definition = session.getToolDefinition(name);
					if (definition === undefined) continue;
					if (mapping.kind === "degraded") degraded.push(`${name} (${mapping.exposure})`);
					mirroredToolNames.add(name);
					tools.push(adapt(definition, mapping.fields));
				}
				// Still-pending namespaces (A-WP5b), dropped once their tools show
				// up: the holder's snapshot can trail the table by a tick, but a
				// settled namespace's `<name>__` tools are registered before its
				// `ready` resolves, so tool presence decides pending here.
				const namespaces = (options.pendingNamespaces?.() ?? [])
					.filter((pending) => !infos.some((info) => info.name.startsWith(`${pending.name}__`)))
					.map((pending) => ({ name: pending.name, description: pending.description, pending: true }));
				registry.install({
					...bridge,
					tools,
					...(namespaces.length > 0 ? { namespaces } : {}),
				});
				if (degraded.length > 0 && !warnedDegraded) {
					warnedDegraded = true;
					console.error(
						`[durable-tui] tool bridge mirrored ${degraded.length} tool(s) as direct (degraded mapping: ${degraded.join(", ")}; on-demand codemode/tool-search loading is unavailable)`,
					);
				}
			} catch (error) {
				console.error("[durable-tui] tool bridge sync failed:", error);
			}
		},
	};
}

/** Whether an execute return carries the park discriminator (`kind !== undefined`). */
function isParkResult(value: unknown): value is { readonly kind: unknown } {
	return typeof value === "object" && value !== null && "kind" in value && value.kind !== undefined;
}

/** Explicit error result for a bridged tool that returned a park (never expected). */
function parkFailure(name: string, kind: unknown): ToolExecutionResult<JsonValue> {
	return {
		output: [
			{
				type: "text",
				text: `Tool error: bridged extension tool ${name} returned a park (kind ${String(kind)}); mirrored tools cannot park`,
			},
		],
		isError: true,
	};
}

/** Coerce an arbitrary stable tool details value into a JsonValue. */
function toJson(value: unknown): JsonValue {
	if (value === undefined) return null;
	try {
		if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
			return value;
		}
		const parsed: unknown = JSON.parse(JSON.stringify(value));
		return (parsed === undefined ? null : parsed) as JsonValue;
	} catch {
		return String(value);
	}
}
