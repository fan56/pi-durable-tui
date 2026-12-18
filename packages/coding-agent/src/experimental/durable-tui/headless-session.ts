// durable-tui: the "externally driven headless session" contract (wayfinder
// ticket 009, resolution 7). The facade runs a REAL AgentSession whose
// in-process agent never receives a prompt; instead, durable watchEvents
// batches are fed through the session's own event pipeline so persistence to
// the SessionManager, extension dispatch, and the AgentSessionEvent fan-out
// all run the production code path. Upstream keeps `_handleAgentEvent`,
// `_emit`, and friends private, and R4 forbids editing upstream files when a
// new-file alternative exists — so this module is the single, typed place
// that reaches across that boundary. If upstream ever publicizes the seams
// or ships a first-class headless session, delete this file and use theirs.

import type { AgentEvent } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai/compat";
import type { AgentSession, AgentSessionEvent } from "../../core/agent-session.ts";
import type { ExtensionRuntime, InputSource } from "../../core/extensions/types.ts";
import type { DurableRuntimeSeam } from "./durable-runtime-seam.ts";

/** Input-handler result: `undefined` means an extension consumed the input. */
export type HeadlessInputResult = { text: string; images: ImageContent[] | undefined } | undefined;

/**
 * The private AgentSession members the facade drives, behind public methods.
 * Field types mirror agent-session.ts; the structural cast lives only here.
 */
type SessionInternals = {
	_handleAgentEvent: (event: AgentEvent) => Promise<void>;
	_emit: (event: AgentSessionEvent) => void;
	_emitQueueUpdate: () => void;
	_steeringMessages: string[];
	_followUpMessages: string[];
	_runInputHandlers(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<HeadlessInputResult>;
	_entryIdsByMessage: WeakMap<object, string>;
	_tryExecuteExtensionCommand(text: string): Promise<boolean>;
};

/** The public contract over a real session driven by external events. */
export interface HeadlessSessionContract {
	/** Run one agent event through the production pipeline (extensions, listeners, persistence). */
	ingestAgentEvent(event: AgentEvent): Promise<void>;
	/** Emit an AgentSessionEvent directly to subscribers (session-layer-only events). */
	emitSessionEvent(event: AgentSessionEvent): void;
	/** Re-emit the queue display state from the internal queue mirrors. */
	emitQueueUpdate(): void;
	/** Run extension `input` handlers; `undefined` means the input was consumed. */
	runInputHandlers(
		text: string,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<HeadlessInputResult>;
	/** Execute a registered extension command ("/name args"); true when handled. */
	tryExecuteExtensionCommand(text: string): Promise<boolean>;
	/** The live queue mirror arrays the base class de-queues from on user message_start. */
	readonly steeringMessages: string[];
	readonly followUpMessages: string[];
	/** Session entry id the pipeline assigned to a persisted message, if any. */
	sessionEntryIdOf(message: object): string | undefined;
	/** Dispatch one extension event (pi.on(...)) through the bound runner. */
	emitExtensionEvent(event: Parameters<AgentSession["extensionRunner"]["emit"]>[0]): Promise<unknown>;
	/**
	 * Invoke `callback` after every tool-registry refresh on the session.
	 * Extension tool registrations (`pi.registerTool`) funnel through
	 * `_refreshToolRegistry`; wrapping it catches those. Active-set-only
	 * changes (`setActiveTools`) do NOT pass here — callers must sync from
	 * their own setActiveTools paths too.
	 */
	onToolRegistryRefresh(callback: () => void): void;
	/**
	 * Replace the runner runtime's `pi.sendMessage`, `pi.sendUserMessage`, and
	 * `pi.appendEntry` with seam-backed implementations. Without a seam those
	 * entries throw an actionable error instead of lighting up the
	 * never-running in-process agent. Returns false when the runtime shape
	 * changed (upstream private access).
	 */
	bindRuntimeSeam(seam: DurableRuntimeSeam | undefined): boolean;
}

/** Bind the contract to a real AgentSession built with a non-running agent. */
export function bindHeadlessInternals(session: AgentSession): HeadlessSessionContract {
	const internals = session as unknown as SessionInternals;
	return {
		ingestAgentEvent: (event) => internals._handleAgentEvent(event),
		emitSessionEvent: (event) => internals._emit(event),
		emitQueueUpdate: () => internals._emitQueueUpdate(),
		runInputHandlers: (text, source, streamingBehavior) =>
			internals._runInputHandlers(text, undefined, source, streamingBehavior),
		tryExecuteExtensionCommand: (text: string) => internals._tryExecuteExtensionCommand(text),
		get steeringMessages(): string[] {
			return internals._steeringMessages;
		},
		get followUpMessages(): string[] {
			return internals._followUpMessages;
		},
		sessionEntryIdOf: (message) => internals._entryIdsByMessage.get(message),
		emitExtensionEvent: (event) => session.extensionRunner.emit(event),
		onToolRegistryRefresh: (callback) => {
			const holder = session as unknown as Record<string, unknown>;
			if (Object.hasOwn(holder, "_refreshToolRegistry")) {
				throw new Error("headless-session: onToolRegistryRefresh bound twice");
			}
			const prototype = Object.getPrototypeOf(session) as Record<string, unknown>;
			const original = prototype._refreshToolRegistry as (this: AgentSession, ...args: unknown[]) => void;
			if (typeof original !== "function") {
				throw new Error("headless-session: _refreshToolRegistry is not a prototype method (upstream change?)");
			}
			holder._refreshToolRegistry = function (this: AgentSession, ...args: unknown[]) {
				const result = original.apply(this, args);
				try {
					callback();
				} catch (error) {
					console.error("[durable-tui] tool-registry refresh callback failed:", error);
				}
				return result;
			};
		},
		bindRuntimeSeam: (seam) => {
			const runner = session.extensionRunner as unknown as {
				runtime?: Partial<Pick<ExtensionRuntime, "sendMessage" | "sendUserMessage" | "appendEntry">>;
			};
			const runtime = runner?.runtime;
			if (
				runtime === undefined ||
				typeof runtime.sendMessage !== "function" ||
				typeof runtime.sendUserMessage !== "function" ||
				typeof runtime.appendEntry !== "function"
			) {
				return false;
			}
			if (seam === undefined) {
				const unavailable = (method: string) => (): never => {
					throw new Error(
						`durable-tui: pi.${method} is unavailable — the durable engine owns the conversation loop and no runtime seam is bound. Open the session through DurableAgentSession (which binds the seam) instead of using the headless layer directly.`,
					);
				};
				runtime.sendMessage = unavailable("sendMessage");
				runtime.sendUserMessage = unavailable("sendUserMessage");
				runtime.appendEntry = unavailable("appendEntry");
				return true;
			}
			const reportError = (event: string, error: unknown): void => {
				session.extensionRunner.emitError({
					extensionPath: "<runtime>",
					event,
					error: error instanceof Error ? error.message : String(error),
				});
			};
			runtime.sendMessage = (message, options) => {
				void seam.sendMessage(message, options).catch((error) => reportError("send_message", error));
			};
			runtime.sendUserMessage = (content, options) => {
				void seam.sendUserMessage(content, options).catch((error) => reportError("send_user_message", error));
			};
			runtime.appendEntry = (customType, data) => {
				// Extensions read the entry back synchronously (getBranch().at(-1)),
				// so the in-memory append and event come first; the durable write is
				// admitted asynchronously and failures only get reported.
				const manager = session.sessionManager as AgentSession["sessionManager"] | undefined;
				if (manager !== undefined) {
					const entryId = manager.appendCustomEntry(customType, data);
					const entry = manager.getEntry(entryId);
					if (entry !== undefined) internals._emit({ type: "entry_appended", entry });
				}
				void seam.persistCustomEntry({ customType, data }).catch((error) => reportError("append_entry", error));
			};
			return true;
		},
	};
}
