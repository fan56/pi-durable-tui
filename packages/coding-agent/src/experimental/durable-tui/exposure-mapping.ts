// durable-tui: upstream tool exposure → durable registration fields (ticket 020
// (A1), first tier; A-WP5a, second tier). Upstream `ToolExposure`
// (core/extensions/types.ts) says how the model reaches a tool; durable
// expresses the same semantics through `ToolRegistration.callers`
// (`"model"` / `"tools"`, default both) and `deferred` (durable/harness/types.ts;
// `agent.ts` resolves `tools` / `callable` / `deferred` from them). This mapping
// is pure: exposure in, fields out.
//
// Mapping (precise when the discovery tools are available):
// - `direct`     → default callers (model and tools): exact (the status quo).
// - `model-only` → `callers: ["model"]`: exact. Declared to the model while
//   active, never callable from scripts (`ctx.executeTool`).
// - `codemode`   → `callers: ["tools"]` (+ `namespace`): exact. The model is
//   never offered the tool; codemode scripts call it through its namespace.
// - `deferred`   → `deferred: true` (+ `namespace`): exact. Not offered until
//   `tool_search` loads it (`modelTools.add`); scripts can call it any time.
// - `hidden`     → excluded: unreachable upstream, so the caller must not
//   mirror it; it stays out of the model-visible surface in durable too.
//
// Degraded fallback: without the discovery tools (no codemode / tool_search in
// the durable registry) a `codemode` or `deferred` mapping has no way to reach
// the model, so it degrades to a plain direct mirror. The mapping marks it
// `degraded` so the tool bridge can notice — and count only these — in its
// degraded-mapping stderr notice.
//
// Namespace mapping (ticket 020 D-5a): core's `ToolNamespace` is
// `{ name, aliases?, description?, instructions? }`, durable's is
// `{ name, description (required), instructions? }`: a missing `description`
// becomes `""`, `aliases` are dropped, `name` and `instructions` pass through.

import type { ToolNamespace, ToolRegistration } from "@earendil-works/pi-durable";
import type { ToolInfo } from "../../core/extensions/types.ts";

/** The durable registration fields an upstream exposure maps to. */
export type ExposureFields = Pick<ToolRegistration, "callers" | "deferred" | "namespace">;

/** Options resolving the exposure-dependent branch. */
export interface MapToolExposureOptions {
	/**
	 * Whether the durable discovery tools (`codemode`, `tool_search`) are
	 * installed: `true` enables the precise codemode/deferred mappings,
	 * `false` degrades them to direct mirrors.
	 */
	readonly discoveryToolsAvailable: boolean;
}

/** One upstream exposure resolved against durable's registration model. */
export type ExposureMapping =
	| {
			/** Durable expresses the upstream semantics as-is. */
			readonly kind: "precise";
			readonly exposure: "direct" | "model-only" | "codemode" | "deferred";
			/** Fields to merge into the mirrored `ToolRegistration` (empty for `direct`). */
			readonly fields: ExposureFields;
	  }
	| {
			/** No durable discovery surface: the tool degrades to a direct mirror. */
			readonly kind: "degraded";
			readonly exposure: "codemode" | "deferred";
			/** Fields to merge into the mirrored `ToolRegistration` (empty). */
			readonly fields: ExposureFields;
	  }
	| {
			/** The tool must stay unreachable: the caller must not mirror it. */
			readonly kind: "excluded";
			readonly exposure: "hidden";
	  };

/** Map one upstream tool exposure onto durable registration fields. */
export function mapToolExposure(info: ToolInfo, options: MapToolExposureOptions): ExposureMapping {
	const namespace = mapNamespace(info.namespace);
	switch (info.exposure) {
		case "direct":
			return { kind: "precise", exposure: info.exposure, fields: {} };
		case "model-only":
			return { kind: "precise", exposure: info.exposure, fields: { callers: ["model"] } };
		case "codemode":
			if (!options.discoveryToolsAvailable) {
				return { kind: "degraded", exposure: info.exposure, fields: {} };
			}
			return {
				kind: "precise",
				exposure: info.exposure,
				fields: { callers: ["tools"], ...(namespace === undefined ? {} : { namespace }) },
			};
		case "deferred":
			if (!options.discoveryToolsAvailable) {
				return { kind: "degraded", exposure: info.exposure, fields: {} };
			}
			return {
				kind: "precise",
				exposure: info.exposure,
				fields: { deferred: true, ...(namespace === undefined ? {} : { namespace }) },
			};
		case "hidden":
			return { kind: "excluded", exposure: info.exposure };
	}
}

/** Core `ToolNamespace` → durable `ToolNamespace` (ticket 020 D-5a). */
function mapNamespace(namespace: ToolInfo["namespace"]): ToolNamespace | undefined {
	if (namespace === undefined) return undefined;
	return {
		name: namespace.name,
		// Durable requires a description; core leaves it optional.
		description: namespace.description ?? "",
		// `aliases` have no durable counterpart and are dropped.
		...(namespace.instructions === undefined ? {} : { instructions: namespace.instructions }),
	};
}
