// Probe extension for e2e/durable-tui: exercises extension events that cross
// the durable facade without custom tooling.
//
// - before_agent_start returns a hidden (display:false) custom message whose
//   last token the model is asked to echo. The PROBE-CTX marker rides on the
//   customType, which only the rendered "[customType]" label shows: the model
//   never sees it, so it cannot echo the marker into (natively rendered)
//   thinking, and a display:false regression still puts the label in the pane.
//   When E2E_PROBE_SYSTEM_PROMPT is set (promptoverride scenario), the handler
//   returns `{ systemPrompt }` instead: a forced system prompt for this run.
// - tool_result records { toolName, isError } to E2E_PROBE_MARKER.
// - context_with_system records a marker line for each model request, and when
//   PROBE_SYSTEM_OUTPUT is set appends one NDJSON line per request there with
//   the head system message's content text and the toolsAdded names carried on
//   it (request-time view of the projected request, ticket 020).
//
// Kept dependency-free (node:fs only) so jiti can load it from any cwd.

import { appendFileSync } from "node:fs";

/** Flatten a system message content (string or text blocks) to one string. */
function contentText(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((block) => (typeof block === "string" ? block : (block?.text ?? "")))
			.join("");
	}
	return "";
}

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
	const systemOutput = process.env.PROBE_SYSTEM_OUTPUT;
	const recordSystem = (event) => {
		if (!systemOutput) return;
		try {
			const messages = event?.messages ?? [];
			const head = messages.find((message) => message?.role === "system");
			const entry = {
				event: "context_with_system",
				system: head === undefined ? null : contentText(head.content),
				// Durable carries the rendered prompt as `sections` (content stays "");
				// record both so the probe shows wherever the text lives.
				sections: head !== undefined && head.sections !== null && typeof head.sections === "object"
					? head.sections
					: null,
				toolsAdded: Array.isArray(head?.toolsAdded)
					? head.toolsAdded.map((tool) => String(tool?.name ?? tool))
					: null,
			};
			appendFileSync(systemOutput, `${JSON.stringify(entry)}\n`);
		} catch {
			// Probe writes are diagnostics only; never fail the turn.
		}
	};

	const systemPromptOverride = process.env.E2E_PROBE_SYSTEM_PROMPT;
	pi.on("before_agent_start", async () => {
		if (systemPromptOverride !== undefined) {
			return { systemPrompt: systemPromptOverride };
		}
		return {
			message: {
				customType: "e2e-probe-hidden-PROBE-CTX",
				content: [{ type: "text", text: "Hidden context note: this message is injected with display:false. Final token: hiddenword-4821" }],
				display: false,
			},
		};
	});

	pi.on("tool_result", async (event) => {
		record({ event: "tool_result", toolName: String(event.toolName), isError: event.isError === true });
	});

	pi.on("context_with_system", async (event) => {
		record({ event: "context_with_system" });
		recordSystem(event);
	});
}
