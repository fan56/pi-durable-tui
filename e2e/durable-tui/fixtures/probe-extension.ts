// Probe extension for e2e/durable-tui: exercises extension events that cross
// the durable facade without custom tooling.
//
// - before_agent_start returns a hidden (display:false) custom message whose
//   last token the model is asked to echo; the prefix must never render.
// - tool_result records { toolName, isError } to E2E_PROBE_MARKER.
// - context_with_system records a marker line for each model request.
//
// Kept dependency-free (node:fs only) so jiti can load it from any cwd.

import { appendFileSync } from "node:fs";

export default function (pi) {
	const marker = process.env.E2E_PROBE_MARKER;
	const record = (entry) => {
		if (!marker) return;
		try {
			appendFileSync(marker, `${JSON.stringify(entry)}\n`);
		} catch {
			// Marker writes are diagnostics only; never fail the turn.
		}
	};

	pi.on("before_agent_start", async () => ({
		message: {
			customType: "e2e-probe",
			content: [{ type: "text", text: "PROBE-CTX-7391 Final token: hiddenword-4821" }],
			display: false,
		},
	}));

	pi.on("tool_result", async (event) => {
		record({ event: "tool_result", toolName: String(event.toolName), isError: event.isError === true });
	});

	pi.on("context_with_system", async () => {
		record({ event: "context_with_system" });
	});
}
