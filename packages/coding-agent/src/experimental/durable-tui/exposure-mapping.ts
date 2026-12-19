// durable-tui: upstream tool exposure → durable registration fields (ticket 020
// (A1), first tier). Upstream `ToolExposure` (core/extensions/types.ts) says how
// the model reaches a tool; durable expresses the same semantics through
// `ToolRegistration.callers` (`"model"` / `"tools"`, default both) and
// `deferred` (durable/harness/types.ts; `agent.ts` resolves `tools` / `callable`
// / `deferred` from them). This mapping is pure: exposure in, fields out.
//
// First-tier mapping:
// - `direct`     → default callers (model and tools): exact (the status quo).
// - `model-only` → `callers: ["model"]`: exact. Declared to the model while
//   active, never callable from scripts (`ctx.executeTool`).
// - `codemode` / `deferred` → degraded to a plain direct mirror for now
//   (durable has no codemode/tool-search surface yet). The mapping marks them
//   so the tool bridge can notice — and count only these — in its
//   degraded-mapping stderr notice. Tier 2 refines them to
//   `callers: ["tools"]` / `deferred: true` plus namespaces.
// - `hidden`     → excluded: unreachable upstream, so the caller must not
//   mirror it; it stays out of the model-visible surface in durable too.

import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { ToolExposure } from "../../core/extensions/types.ts";

/** The durable registration fields an upstream exposure maps to. */
export type ExposureFields = Pick<ToolRegistration, "callers" | "deferred">;

/** One upstream exposure resolved against durable's registration model. */
export type ExposureMapping =
	| {
			/** Durable expresses the upstream semantics as-is. */
			readonly kind: "precise";
			readonly exposure: "direct" | "model-only";
			/** Fields to merge into the mirrored `ToolRegistration` (empty for `direct`). */
			readonly fields: ExposureFields;
	  }
	| {
			/** No durable equivalent yet: the tool degrades to a direct mirror. */
			readonly kind: "degraded";
			readonly exposure: "codemode" | "deferred";
			/** Fields to merge into the mirrored `ToolRegistration` (empty for now). */
			readonly fields: ExposureFields;
	  }
	| {
			/** The tool must stay unreachable: the caller must not mirror it. */
			readonly kind: "excluded";
			readonly exposure: "hidden";
	  };

/** Map one upstream tool exposure onto durable registration fields. */
export function mapToolExposure(exposure: ToolExposure): ExposureMapping {
	switch (exposure) {
		case "direct":
			return { kind: "precise", exposure, fields: {} };
		case "model-only":
			return { kind: "precise", exposure, fields: { callers: ["model"] } };
		case "codemode":
		case "deferred":
			// Tier 2 (ticket 020 A-WP5) maps these to `callers: ["tools"]` /
			// `deferred: true`, plus namespace passthrough.
			return { kind: "degraded", exposure, fields: {} };
		case "hidden":
			return { kind: "excluded", exposure };
	}
}
