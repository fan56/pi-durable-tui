// durable-tui fork layer: request-time projection of the `before_agent_start`
// `systemPrompt` override onto the durable engine. Durable never runs the stable
// agent-session transform, so the override is applied by folding every system
// message into one head message at the `pi.generation` `beforeRequest` hook — the
// same mechanism upstream uses (core/agent-session.ts `_installAgentForcedPromptProjection`).
// Like upstream, the override only lives in memory for the current run and never
// reaches the transcript. The tool declarations (`toolsAdded`) that live inside the
// durable system message are carried over: without them the model would silently
// lose every tool for the projected request (durable resolves "which tools were
// provided" from the pre-hook messages, so nothing errors — the tools just vanish).
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import { defineExtension, type Extension, GenerationTask, hook } from "@earendil-works/pi-durable";
import type { ExtensionError } from "../../core/extensions/types.ts";

/**
 * Fold every system message in `messages` into one head system message whose content
 * is `forced`, keeping the current tool declarations. Replicates the upstream
 * projection (core/agent-session.ts:1931-1947): `getCurrentSystemMessage` replays all
 * system messages, the head takes its resolved `toolsAdded` and first `timestamp`,
 * and every original system message is dropped. Non-system messages are kept as-is by
 * reference; the input array is never mutated.
 *
 * When `messages` has no system message at all, `getCurrentSystemMessage` returns
 * `undefined` (packages/ai/src/utils/transcript.ts:73-93: it bails out when there is
 * neither a system timestamp nor replayed tools, and tools only come from system
 * messages), and upstream still emits the head — `{ role: "system", content: forced,
 * timestamp: Date.now() }` with no `toolsAdded`. We keep that behavior verbatim: the
 * forced prompt is sent, but the request declares no tools. Upstream never hits this
 * in practice because a session always carries a base system message.
 */
export function projectForcedSystemPrompt(messages: readonly Message[], forced: string): Message[] {
	const current = getCurrentSystemMessage(messages);
	const head: SystemMessage = {
		role: "system",
		content: forced,
		...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
		timestamp: current?.timestamp ?? Date.now(),
	};
	return [head, ...messages.filter((message) => message.role !== "system")];
}

/** Identity of one run for the override holder; reference equality decides `clear`. */
export type SystemPromptOverrideToken = object;

/**
 * Per-run holder for the forced system prompt text, keyed by an opaque run token.
 * `clear` only takes effect when the token matches the one `set` last stored, so an
 * old run's cleanup can never drop a newer run's override (upstream scopes the
 * override to one run and clears it in the run's own `finally`, core/agent-session.ts:2044/2105;
 * the token check additionally guards overlapping runs). Not thread-safe by design:
 * set/clear/get all happen on the main loop.
 */
export interface SystemPromptOverrideHolder {
	/** Store `text` for the run identified by `token`, replacing any previous entry. */
	set(token: SystemPromptOverrideToken, text: string): void;
	/** The currently stored override text, or `undefined` when none is stored. */
	get(): string | undefined;
	/** Drop the stored override only if `token` is the one that set it. Returns whether it cleared. */
	clear(token: SystemPromptOverrideToken): boolean;
}

export function createSystemPromptOverrideHolder(): SystemPromptOverrideHolder {
	let current: { token: SystemPromptOverrideToken; text: string } | undefined;
	return {
		set(token, text) {
			current = { token, text };
		},
		get() {
			return current?.text;
		},
		clear(token) {
			if (current === undefined || current.token !== token) return false;
			current = undefined;
			return true;
		},
	};
}

/** How hook failures are reported; shaped like the stable runner's `emitError`. */
export type SystemPromptOverrideErrorReporter = (error: ExtensionError) => void;

/**
 * Durable extension that applies the forced system prompt to every model request.
 * `getForced` is resolved per request (typically `holder.get`); when it returns
 * `undefined` the hook returns `undefined` too, so durable keeps the original
 * messages without copying anything. A failure of `getForced` or of the projection
 * is reported through `onError` and the request passes through unchanged — the run
 * never fails, matching how the upstream runner treats handler exceptions
 * (core/extensions/runner.ts:1479-1490: report `{ extensionPath, event, error, stack }`
 * and keep going).
 */
export function createSystemPromptOverrideExtension(
	getForced: () => string | undefined,
	onError?: SystemPromptOverrideErrorReporter,
): Extension {
	return defineExtension({
		name: "pi-system-prompt-override",
		hooks: [
			hook(GenerationTask, {
				beforeRequest: async (request) => {
					try {
						const forced = getForced();
						if (forced === undefined) return undefined;
						return { messages: projectForcedSystemPrompt(request.messages, forced) };
					} catch (error) {
						onError?.({
							extensionPath: "<durable-tui>",
							event: "beforeRequest",
							error: error instanceof Error ? error.message : String(error),
							...(error instanceof Error && error.stack !== undefined ? { stack: error.stack } : {}),
						});
						return undefined;
					}
				},
			}),
		],
	});
}
