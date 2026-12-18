// durable-tui fork layer: request-time `context` / `context_with_system` events
// for the durable engine. Durable streams straight from `models.streamSimple`
// and never runs the stable agent-session transform, so this extension dispatches
// the stable runner's `emitContext` from the generation `beforeRequest` hook.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import { defineExtension, type Extension, GenerationTask, hook } from "@earendil-works/pi-durable";
import type { ExtensionError } from "../../core/extensions/types.ts";

/** Minimal stable runner surface needed here, so tests can pass a fake. */
export interface ContextEventsRunner {
	hasHandlers(eventType: string): boolean;
	emitContext(messages: AgentMessage[]): Promise<AgentMessage[]>;
	emitError(error: ExtensionError): void;
}

/** Resolved per request, so a session created after the registry can supply its runner. */
export type ContextEventsRunnerSource = () => ContextEventsRunner | undefined;

const CONTEXT_EVENTS = ["context", "context_with_system"] as const;

/**
 * Run the stable runner's request-time transforms over one request's messages.
 * Returns `undefined` when no runner is wired or no handler is registered, so the durable
 * hook leaves the request untouched without copying the messages array. A runner failure
 * is reported like the upstream runner and never breaks the request.
 */
export async function applyContextEvents(
	messages: readonly Message[],
	runner: ContextEventsRunner | undefined,
): Promise<readonly Message[] | undefined> {
	if (runner === undefined) return undefined;
	try {
		if (!CONTEXT_EVENTS.some((event) => runner.hasHandlers(event))) return undefined;
		// emitContext clones its input before handing it to handlers; the casts only drop readonly.
		const transformed = await runner.emitContext(messages as AgentMessage[]);
		return transformed as readonly Message[];
	} catch (error) {
		runner.emitError({
			extensionPath: "<durable-tui>",
			event: "context",
			error: error instanceof Error ? error.message : String(error),
			...(error instanceof Error && error.stack !== undefined ? { stack: error.stack } : {}),
		});
		return undefined;
	}
}

/** Durable extension that forwards each model request through the stable runner's context events. */
export function createContextEventsExtension(getRunner: ContextEventsRunnerSource): Extension {
	return defineExtension({
		name: "pi-context-events",
		hooks: [
			hook(GenerationTask, {
				beforeRequest: async (request) => {
					const messages = await applyContextEvents(request.messages, getRunner());
					return messages === undefined ? undefined : { messages };
				},
			}),
		],
	});
}
