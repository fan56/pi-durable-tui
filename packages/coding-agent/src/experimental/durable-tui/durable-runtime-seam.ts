// durable-tui: the `DurableRuntimeSeam` contract between the stable extension
// API (`pi.sendMessage` / `pi.sendUserMessage` / `pi.appendEntry` and the tool
// hooks) and the durable engine (wayfinder ticket 014, section 4). Types only:
// the facade implements it, headless-session.ts routes the runner runtime to
// it, and tool-bridge.ts consumes it. The reverse direction (durable events to
// the stable session pipeline) stays in headless-session.ts.

import type { JsonValue } from "@earendil-works/chord/json";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { JsonObject, ToolExecutionResult } from "@earendil-works/pi-durable";

/** A tool call as the seam sees it: durable `call.id`/`call.name`, resolved. */
export type SeamToolCall = {
	/** Durable `call.id`; nested calls are `<parent>/<key>`. */
	toolCallId: string;
	/** Resolved, post-`prepareArguments` tool name. */
	toolName: string;
	/** Mutable call arguments; `beforeTool` rewrites land here in place. */
	input: Record<string, unknown>;
	/** `call.parent?.callId` when this is a nested call. */
	parentToolCallId?: string;
};

/** Custom message content shape accepted by `pi.sendMessage` and the seam. */
export type CustomMessageLike = {
	customType: string;
	content: string | readonly (TextContent | ImageContent)[];
	display?: boolean;
	details?: unknown;
};

/**
 * The minimal interface the facade exposes to the headless/bridge layer.
 * Every method maps one stable extension API surface onto durable primitives;
 * error semantics are specified per method in ticket 014 section 4.3.
 */
export interface DurableRuntimeSeam {
	/**
	 * Submit user input. While a run is active, resolves once the input is admitted
	 * to the durable inbox (not when the run finishes); later settlement failures
	 * are reported through the extension runner. When idle, mirrors the stable
	 * prompt: resolves when the started run finishes. Admission errors reject.
	 */
	submitInput(
		input: {
			text: string;
			images?: readonly ImageContent[];
			/** How a busy conversation queues the input; omitted behaves like the prompt override. */
			whenBusy?: "steer" | "followUp";
		},
		/**
		 * Fires once the input is admitted to the durable inbox (before the
		 * started run settles, like the stable prompt's preflight hook); not
		 * called when admission rejects.
		 */
		onAdmitted?: () => void,
	): Promise<void>;

	/** Display-only entry (not model context): appended immediately, even mid-run. */
	submitWrite(entry: { kind: string; data?: JsonValue }): Promise<void>;

	/** Stable `tool_call` event; maps the durable `beforeTool` hook. Never rejects. */
	emitToolCall(call: SeamToolCall): Promise<{ arguments?: JsonObject; block?: string }>;

	/** Stable `tool_result` event; maps the durable `afterTool` hook. Never rejects. */
	emitToolResult(call: SeamToolCall, result: ToolExecutionResult): Promise<ToolExecutionResult>;

	/** Persist `pi.appendEntry`; resolves once admitted. */
	persistCustomEntry(entry: { customType: string; data?: unknown }): Promise<void>;

	/**
	 * `pi.sendUserMessage`: routed through the facade's `prompt` override, never
	 * the base-class prompt of the non-running in-process target agent.
	 */
	sendUserMessage(
		content: string | readonly (TextContent | ImageContent)[],
		options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
	): Promise<void>;

	/** `pi.sendMessage`: four delivery cases, see ticket 014 sections 4.3/4.4. */
	sendMessage(
		message: CustomMessageLike,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void>;
}
