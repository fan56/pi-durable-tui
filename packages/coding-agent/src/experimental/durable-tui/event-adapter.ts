// durable-tui spike: reconstructs pi-agent-core AgentEvents — the stream
// AgentSession._handleAgentEvent and the interactive TUI already understand —
// from durable conversation-view snapshots (spec §9.3). Upstream durable 1.5
// removed the event stream (watchEvents, spec §9.4): a renderer watches state
// (`Conversation.watch()`), so this adapter diffs successive ConversationView
// values — transcript entries plus the `pi.live` document — and re-derives the
// event shapes the stock agent would have emitted for the same steps.
//
// `tui.custom-message` entries are written by the durable-tui facade for
// extension-injected custom messages (`pi.sendMessage` / a `before_agent_start`
// handler's `message`): `data: { customType, display }` and `model: [user
// message carrying the custom content]`. `display: false` is model-visible but
// hidden from the UI: no message_start/message_end is emitted (no user bubble),
// while the run framing and bookkeeping around it are unaffected. `display:
// true` becomes a stock `CustomMessage` (`role: "custom"`): message_start and
// message_end are emitted as upstream `_appendCustomMessage` does, so
// AgentSession persists it as a CustomMessageEntry and the TUI renders it.

import type { AgentEvent, AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	JsonObject as AiJsonObject,
	AssistantMessage,
	AssistantMessageEvent,
	Message,
} from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import type { ConversationView, EntryRecord, LiveState, ToolSlot } from "@earendil-works/pi-durable";
import type { CustomMessage } from "../../core/messages.ts";

type ContentBlock = AssistantMessage["content"][number];
/** What the adapter announced about one `pi.live.tools` slot so far. */
interface SlotTrack {
	name: string;
	// Parked slots (`sleeping`/`waiting`) stay in flight for consumers: only
	// `done` ends a tool execution, so parking must not emit tool_execution_end.
	status: "pending" | "running" | "sleeping" | "waiting" | "done";
	args: AiJsonObject | undefined;
	output: string;
}

/** One `translate()` step: the agent events to ingest and the entries that are new since the previous view. */
export interface AdapterStep {
	events: AgentEvent[];
	appendedEntries: readonly EntryRecord[];
}

/** Translate successive conversation views into AgentEvents; stateful across views of a run. */
export class DurableEventAdapter {
	private started = false;
	private runAnnounced = false;
	private partial: AssistantMessage | undefined;
	private partialAttempt: number | undefined;
	/** The streamed blocks that have not been closed with a *_end event yet. */
	private readonly openBlocks = new Set<number>();
	private readonly slots = new Map<string, SlotTrack>();
	private runMessages: AgentMessage[] = [];
	/** User entries emitted before the run they belong to was announced. */
	private pendingRunMessages: AgentMessage[] = [];
	/** Replaying a run that ended before its first view arrived. */
	private replayingCompletedRun = false;
	private turnMessage: AgentMessage | undefined;
	private turnToolResults: ToolResultMessage[] = [];
	private readonly seenEntryIds = new Set<string>();
	/** Snapshot watermark: entries at or before this id predate the facade's baseline. */
	private readonly baselineThrough: number | undefined;
	/** The view being translated; result-entry lookups read its window. */
	private view: ConversationView | undefined;

	/**
	 * `baselineEntryIds` is the creation-time snapshot's history: entries in
	 * the first view outside it are new. `baselineThroughEntryId` covers
	 * snapshot entries the active transcript view omits (compacted history).
	 */
	constructor(baselineEntryIds: Iterable<string> = [], baselineThroughEntryId?: string) {
		for (const id of baselineEntryIds) this.seenEntryIds.add(id);
		if (baselineThroughEntryId !== undefined) {
			const through = Number(baselineThroughEntryId);
			if (Number.isFinite(through)) this.baselineThrough = through;
		}
	}

	/**
	 * Diff one conversation view against the previous one. Entries in the
	 * creation-time baseline are history (no message_end replay, nothing
	 * appended); entries outside it are new and processed like later appends.
	 * Live state (`pi.live`) in the first view is adopted so a facade
	 * attaching to a recovered run keeps streaming it.
	 */
	translate(view: ConversationView): AdapterStep {
		this.view = view;
		const live = (view.docs["pi.live"] ?? undefined) as LiveState | undefined;
		const running = live?.run !== undefined;
		const events: AgentEvent[] = [];

		if (!this.started) {
			this.started = true;
			if (running) {
				this.announceRun(events);
				this.adoptPartial(live, events);
			}
			const appended = this.computeAppended(view);
			if (!running && !this.runAnnounced && hasRunMessages(appended)) {
				// The run started and ended before the first view arrived: replay
				// it as a complete run so its entries are not dropped.
				this.replayingCompletedRun = true;
				this.announceRun(events);
			}
			this.syncEntries(appended, events);
			if (running) this.adoptSlots(live, events);
			if (!running) this.endRun(events);
			return { events, appendedEntries: appended };
		}

		if (running && !this.runAnnounced) {
			this.announceRun(events);
		}
		const appended = this.computeAppended(view);
		// The streamed partial first, so the entry that completes it lands after
		// the last deltas (the same commit clears `generation` and places the
		// entry — message_end must not re-announce the message).
		this.syncPartial(live, events);
		if (!running && !this.runAnnounced && hasRunMessages(appended)) {
			this.replayingCompletedRun = true;
			this.announceRun(events);
		}
		this.syncEntries(appended, events);
		this.syncSlots(live, events);
		if (!running) this.endRun(events);
		return { events, appendedEntries: appended };
	}

	/** Entries of this view never seen before and not in the baseline; records them as seen. */
	private computeAppended(view: ConversationView): EntryRecord[] {
		const appended: EntryRecord[] = [];
		for (const entry of view.entries) {
			const id = String(entry.id);
			if (this.seenEntryIds.has(id)) continue;
			this.seenEntryIds.add(id);
			if (this.baselineThrough !== undefined) {
				const numeric = Number(id);
				if (Number.isFinite(numeric) && numeric <= this.baselineThrough) continue;
			}
			appended.push(entry);
		}
		return appended;
	}

	// --- transcript entries -> message_start/message_end/turn framing ---

	private syncEntries(appended: readonly EntryRecord[], events: AgentEvent[]): void {
		for (const entry of appended) {
			if (entry.kind === "tui.custom-message") {
				const record = customMessageRecord(entry);
				// Malformed or hidden records stay out of the event stream; run
				// framing around them is untouched.
				if (record === undefined || !record.display) continue;
				const source = entry.model?.[0];
				if (source === undefined || !this.runAnnounced) continue;
				const content = source.content;
				if (typeof content !== "string" && !Array.isArray(content)) continue;
				const message = {
					role: "custom",
					customType: record.customType,
					content: cloneValue(content as CustomMessage["content"]),
					display: true,
					...(record.details === undefined ? {} : { details: cloneValue(record.details) }),
					timestamp: customTimestamp(source.timestamp),
				} as CustomMessage;
				events.push({ type: "message_start", message }, { type: "message_end", message });
				this.runMessages.push(message);
				continue;
			}
			// Only transcript message entries become agent messages; structural
			// entries (pi.system, pi.compaction, ...) surface via appendedEntries
			// alone. A pi.reset carries a message only for its handoff.
			if (
				entry.kind !== "pi.user" &&
				entry.kind !== "pi.assistant" &&
				entry.kind !== "pi.tool-result" &&
				entry.kind !== "pi.reset"
			) {
				continue;
			}
			const rawMessage = entryMessage(entry);
			if (rawMessage === undefined) continue;
			const message = cloneValue(rawMessage);
			if (message.role === "system") continue; // stable never emits system messages as agent events
			if (entry.kind === "pi.reset" && message.role !== "user") continue;
			const userEntry = entry.kind === "pi.user" && message.role === "user";
			if (message.role === "assistant") {
				// A streamed assistant already had its message_start from the partial;
				// its blocks close with the entry (they are final there).
				if (this.partial === undefined) {
					if (this.runAnnounced) {
						if (this.turnMessage !== undefined) events.push(...this.closeTurn());
						events.push({ type: "turn_start" }, { type: "message_start", message });
						this.turnMessage = message;
					}
				} else {
					// The committed entry is authoritative: the stored partial can
					// lag it (a fast tool round settles before the last args
					// commit reaches pi.live.generation).
					this.partial.content = cloneValue(message.content);
					events.push(...this.closeStreamingBlocks());
					this.turnMessage = message;
				}
				this.partial = undefined;
				this.partialAttempt = undefined;
			} else if (message.role === "user" && this.turnMessage !== undefined && this.runAnnounced) {
				// A user entry while a turn is open starts the next one.
				events.push(...this.closeTurn(), { type: "turn_start" });
			}
			// A new user prompt entry streams as its own pair even before the run
			// is announced (the entry lands ahead of pi.live.run). Other entries
			// stay silent while idle; the bootstrap baseline never reaches here.
			if (!this.runAnnounced && !userEntry) continue;
			const normalized = message.role === "user" ? normalizeUserMessage(message) : (message as AgentMessage);
			if (message.role === "user" || (this.replayingCompletedRun && message.role === "toolResult")) {
				events.push({ type: "message_start", message: normalized });
			}
			events.push({ type: "message_end", message: normalized });
			if (this.runAnnounced) this.runMessages.push(normalized);
			else this.pendingRunMessages.push(normalized);
			if (message.role === "toolResult") this.turnToolResults.push(message);
		}
	}

	// --- pi.live.generation.message -> message_start/message_update streaming ---

	/** One streaming step: the mutated partial plus the stock per-delta event. */
	private updateEvent(assistantMessageEvent: AssistantMessageEvent): AgentEvent {
		return { type: "message_update", message: this.partial as AssistantMessage, assistantMessageEvent };
	}

	private adoptPartial(live: LiveState | undefined, events: AgentEvent[]): void {
		const streamed = live?.generation?.message;
		if (streamed === undefined) return;
		this.partial = cloneAssistant(streamed as AssistantMessage);
		this.partialAttempt = live?.generation?.attempt;
		this.openBlocks.clear();
		this.partial.content.forEach((_, index) => {
			this.openBlocks.add(index);
		});
		events.push({ type: "turn_start" }, { type: "message_start", message: this.partial });
		// Content that arrived with the first sighting is delivered as the stock
		// start-then-delta pair, so widgets see the text twice-tap they expect.
		this.partial.content.forEach((block, index) => {
			const delta = initialDelta(block);
			if (delta !== undefined && delta.length > 0) {
				events.push(this.deltaEvent(block.type, index, delta));
			}
		});
	}

	private deltaEvent(type: ContentBlock["type"], index: number, delta: string): AgentEvent {
		if (type === "text") {
			return this.updateEvent({
				type: "text_delta",
				contentIndex: index,
				delta,
				partial: this.partial as AssistantMessage,
			});
		}
		return this.updateEvent({
			type: "thinking_delta",
			contentIndex: index,
			delta,
			partial: this.partial as AssistantMessage,
		});
	}

	private syncPartial(live: LiveState | undefined, events: AgentEvent[]): void {
		const generation = live?.generation;
		const streamed = generation?.message as AssistantMessage | undefined;
		if (generation === undefined || streamed === undefined) {
			if (this.partial !== undefined && generation !== undefined && generation.attempt !== this.partialAttempt) {
				// A new attempt opened while the old partial never became an entry
				// (fault): close it; the retried partial is a fresh message.
				events.push(...this.closeStreamingBlocks());
				this.partial = undefined;
				this.partialAttempt = undefined;
				this.openBlocks.clear();
			}
			return;
		}
		if (this.partial !== undefined && generation.attempt !== this.partialAttempt) {
			// Retry: the previous attempt's partial closes, the new one starts.
			events.push(...this.closeStreamingBlocks());
			this.partial = undefined;
			this.partialAttempt = undefined;
		}
		if (this.partial === undefined) {
			this.adoptPartial(live, events);
			return;
		}
		this.partial.usage = cloneValue(streamed.usage);
		const prevContent = this.partial.content;
		const nextContent = streamed.content as ContentBlock[];
		// The stored partial only ever appends blocks in step; a shrink means the
		// response restarted — re-anchor without events, as the old whole-message
		// sync ("message" change) did.
		if (nextContent.length < prevContent.length) {
			this.partial.content = nextContent.map((block) => cloneValue(block));
			this.openBlocks.clear();
			this.partial.content.forEach((_, index) => {
				this.openBlocks.add(index);
			});
			return;
		}
		for (let index = 0; index < nextContent.length; index++) {
			const block = nextContent[index];
			const tracked = prevContent[index];
			if (tracked === undefined || tracked.type !== block.type) {
				// A new block also closes the one before it: the provider finished
				// that block before opening this one.
				const predecessor = index > 0 ? prevContent[index - 1] : undefined;
				if (predecessor !== undefined && this.openBlocks.has(index - 1)) {
					events.push(...this.closeBlock(index - 1, predecessor));
				}
				this.partial.content[index] = cloneValue(block);
				this.openBlocks.add(index);
				if (block.type === "text") {
					events.push(this.updateEvent({ type: "text_start", contentIndex: index, partial: this.partial }));
				} else if (block.type === "thinking") {
					events.push(this.updateEvent({ type: "thinking_start", contentIndex: index, partial: this.partial }));
				} else if (block.type === "toolCall") {
					events.push(this.updateEvent({ type: "toolcall_start", contentIndex: index, partial: this.partial }));
				}
				const delta = initialDelta(block);
				if (delta !== undefined && delta.length > 0) {
					events.push(this.deltaEvent(block.type, index, delta));
				} else if (block.type === "toolCall" && typeof (block as { arguments?: unknown }).arguments === "string") {
					const args = (block as unknown as { arguments: string }).arguments;
					if (args.length > 0) {
						events.push(
							this.updateEvent({
								type: "toolcall_delta",
								contentIndex: index,
								delta: args,
								partial: this.partial,
							}),
						);
					}
				}
				continue;
			}
			const current = cloneValue(tracked);
			this.partial.content[index] = current;
			if (block.type === "text" && current.type === "text") {
				const delta = block.text.slice(current.text.length);
				if (delta.length > 0) {
					current.text = block.text;
					events.push(this.updateEvent({ type: "text_delta", contentIndex: index, delta, partial: this.partial }));
				}
			} else if (block.type === "thinking" && current.type === "thinking") {
				const delta = block.thinking.slice(current.thinking.length);
				if (delta.length > 0) {
					current.thinking = block.thinking;
					events.push(
						this.updateEvent({ type: "thinking_delta", contentIndex: index, delta, partial: this.partial }),
					);
				}
			} else if (block.type === "toolCall" && current.type === "toolCall") {
				applyToolcallBlock(current, block, index, events, this.partial, (ame) => this.updateEvent(ame));
			}
		}
	}

	/** *_end events for every block still open, in index order. */
	private closeStreamingBlocks(): AgentEvent[] {
		const events: AgentEvent[] = [];
		const partial = this.partial;
		if (partial === undefined) {
			this.openBlocks.clear();
			return events;
		}
		for (const index of [...this.openBlocks].sort((a, b) => a - b)) {
			const block = partial.content[index];
			if (block !== undefined) events.push(...this.closeBlock(index, block));
		}
		return events;
	}

	private closeBlock(index: number, block: ContentBlock): AgentEvent[] {
		this.openBlocks.delete(index);
		const partial = this.partial;
		if (partial === undefined) return [];
		if (block.type === "thinking") {
			return [this.updateEvent({ type: "thinking_end", contentIndex: index, content: block.thinking, partial })];
		}
		if (block.type === "text") {
			return [this.updateEvent({ type: "text_end", contentIndex: index, content: block.text, partial })];
		}
		if (block.type === "toolCall") {
			return [this.updateEvent({ type: "toolcall_end", contentIndex: index, toolCall: block, partial })];
		}
		return [];
	}

	// --- pi.live.tools -> tool_execution_* ---

	private adoptSlots(live: LiveState | undefined, events: AgentEvent[]): void {
		// Baseline: announce only calls still in flight; done slots are history.
		for (const slot of live?.tools ?? []) {
			if (slot.status === "done") continue;
			this.slots.set(slot.callId, {
				name: slot.name,
				status: slot.status,
				args: this.resolveArgs(slot.callId, live),
				output: slot.output ?? "",
			});
			events.push({
				type: "tool_execution_start",
				toolCallId: slot.callId,
				toolName: slot.name,
				args: this.slots.get(slot.callId)?.args ?? {},
			});
		}
	}

	private syncSlots(live: LiveState | undefined, events: AgentEvent[]): void {
		for (const slot of live?.tools ?? []) {
			const tracked = this.slots.get(slot.callId);
			if (tracked === undefined) {
				const args = this.resolveArgs(slot.callId, live);
				this.slots.set(slot.callId, {
					name: slot.name,
					status: slot.status,
					args,
					output: slot.output ?? "",
				});
				events.push({
					type: "tool_execution_start",
					toolCallId: slot.callId,
					toolName: slot.name,
					args: args ?? {},
				});
				if (slot.status === "done") {
					// Created and settled between two views.
					events.push(...this.slotEndEvent(slot));
				}
				continue;
			}
			if (tracked.args === undefined) tracked.args = this.resolveArgs(slot.callId, live);
			const output = slot.output ?? "";
			if (slot.status !== "done" && output !== tracked.output) {
				tracked.output = output;
				events.push({
					type: "tool_execution_update",
					toolCallId: slot.callId,
					toolName: slot.name,
					args: tracked.args ?? {},
					partialResult: { content: [{ type: "text", text: output }] },
				});
			}
			if (slot.status === "done" && tracked.status !== "done") {
				tracked.status = "done";
				events.push(...this.slotEndEvent(slot));
			}
		}
		// A slot the view dropped left with its round: already ended, drop quietly.
		for (const callId of [...this.slots.keys()]) {
			if (!(live?.tools ?? []).some((slot) => slot.callId === callId)) this.slots.delete(callId);
		}
	}

	/** tool_execution_end for a settled slot, with the result entry's message when placed. */
	private slotEndEvent(slot: ToolSlot): AgentEvent[] {
		const entry = slot.entry === undefined ? undefined : this.entryById(slot.entry);
		const message = entry === undefined ? undefined : entryMessage(entry);
		const result = message?.role === "toolResult" ? (message as ToolResultMessage) : undefined;
		return [
			{
				type: "tool_execution_end",
				toolCallId: slot.callId,
				toolName: slot.name,
				result: {
					content: cloneValue(result?.content ?? [{ type: "text", text: "(no result entry)" }]),
				},
				isError: result?.isError === true,
			},
		];
	}

	private entryById(id: EntryRecord["id"]): EntryRecord | undefined {
		return this.view?.entries.find((entry) => String(entry.id) === String(id));
	}

	/** The tool call's parsed arguments: the streamed block first, then the transcript. */
	private resolveArgs(callId: string, live: LiveState | undefined): AiJsonObject | undefined {
		const streamed = live?.generation?.message as AssistantMessage | undefined;
		const fromStream = toolCallArgs(streamed, callId);
		if (fromStream !== undefined) return fromStream;
		for (let index = (this.view?.entries.length ?? 0) - 1; index >= 0; index--) {
			const message = entryMessage(this.view!.entries[index]);
			if (message?.role !== "assistant") continue;
			const args = toolCallArgs(message as AssistantMessage, callId);
			if (args !== undefined) return args;
		}
		return undefined;
	}

	// --- run framing ---

	private announceRun(events: AgentEvent[]): void {
		this.runAnnounced = true;
		this.runMessages = this.pendingRunMessages;
		this.pendingRunMessages = [];
		events.push({ type: "agent_start" });
	}

	private closeTurn(): AgentEvent[] {
		if (this.turnMessage === undefined) return [];
		const events: AgentEvent[] = [{ type: "turn_end", message: this.turnMessage, toolResults: this.turnToolResults }];
		this.turnMessage = undefined;
		this.turnToolResults = [];
		return events;
	}

	private endRun(events: AgentEvent[]): void {
		if (!this.runAnnounced) return;
		if (this.partial !== undefined) {
			events.push(...this.closeStreamingBlocks());
			this.partial = undefined;
			this.partialAttempt = undefined;
		}
		if (this.turnMessage !== undefined) events.push(...this.closeTurn());
		// Slots that never settled before the run ended (fault): close them so
		// extension and UI state does not stick.
		for (const [callId, tracked] of [...this.slots]) {
			this.slots.delete(callId);
			if (tracked.status === "done") continue;
			events.push({
				type: "tool_execution_end",
				toolCallId: callId,
				toolName: tracked.name,
				result: { content: [{ type: "text", text: "(no result entry)" }] },
				isError: true,
			});
		}
		this.runAnnounced = false;
		this.replayingCompletedRun = false;
		events.push({ type: "agent_end", messages: this.runMessages });
		this.runMessages = [];
	}
}

/** True while tool arguments still stream: a JSON text, not the parsed object. */
function isArgsText(args: unknown): boolean {
	return typeof args === "string";
}

/** The streamed content of a first-sighted block, as its delta: text or thinking. */
function initialDelta(block: ContentBlock): string | undefined {
	if (block.type === "text") return block.text;
	if (block.type === "thinking") return block.thinking;
	return undefined;
}

/** The parsed arguments of the call `callId` in `message`, if it carries them as an object. */
function toolCallArgs(message: AssistantMessage | undefined, callId: string): AiJsonObject | undefined {
	if (message === undefined) return undefined;
	for (const block of message.content ?? []) {
		if (block.type === "toolCall" && block.id === callId && !isArgsText(block.arguments)) {
			return cloneValue(block.arguments);
		}
	}
	return undefined;
}

/**
 * Fold a streamed tool-call block into the tracked partial. While arguments
 * stream they are an accumulated JSON string; the parsed object replaces it
 * once the block completes (the matching toolcall_end event).
 */
function applyToolcallBlock(
	tracked: Extract<ContentBlock, { type: "toolCall" }>,
	block: Extract<ContentBlock, { type: "toolCall" }>,
	index: number,
	events: AgentEvent[],
	partial: AssistantMessage,
	wrap: (assistantMessageEvent: AssistantMessageEvent) => AgentEvent,
): void {
	// While arguments stream they are an accumulated JSON string; the parsed
	// object replaces the field once the block completes (toolcall_end).
	const holder = tracked as unknown as { arguments: string | AiJsonObject };
	const streamed = block as unknown as { arguments: string | AiJsonObject };
	if (typeof holder.arguments === "string" && typeof streamed.arguments === "string") {
		const delta = streamed.arguments.slice(holder.arguments.length);
		if (delta.length > 0) {
			holder.arguments = streamed.arguments;
			events.push(wrap({ type: "toolcall_delta", contentIndex: index, delta, partial }));
		}
		return;
	}
	if (typeof holder.arguments === "string" && typeof streamed.arguments !== "string") {
		// String -> parsed object: the block completed.
		holder.arguments = cloneValue(streamed.arguments);
		events.push(wrap({ type: "toolcall_end", contentIndex: index, toolCall: cloneValue(block), partial }));
		return;
	}
	holder.arguments = cloneValue(streamed.arguments);
}

function cloneAssistant(message: AssistantMessage): AssistantMessage {
	return cloneValue(message);
}

/** Deep-copy a JSON-like value so frozen durable records never escape the adapter. */
export function cloneValue<T>(value: T): T {
	if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as unknown as T;
	if (value !== null && typeof value === "object") {
		const copy: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			copy[key] = cloneValue(item);
		}
		return copy as T;
	}
	return value;
}

/**
 * durable stores user input as a plain string (submissions.ts writes
 * `content: draft.content`); the stable ecosystem (extensions, stats, the
 * stock TUI paths that assume pi-ai's array form) expects text blocks.
 * Return a normalized copy, leaving array content untouched.
 */
export function normalizeUserMessage(message: Message): AgentMessage {
	if (message.role !== "user" || typeof message.content !== "string") return message as AgentMessage;
	return {
		...message,
		content: [{ type: "text", text: message.content }],
	} as unknown as AgentMessage;
}

/** The `data` payload of a `tui.custom-message` entry; `display` missing is hidden. */
function customMessageRecord(
	entry: EntryRecord,
): { customType: string; display: boolean; details?: unknown } | undefined {
	const value = entry.data;
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const customType = (value as { customType?: unknown }).customType;
	if (typeof customType !== "string") return undefined;
	const details = (value as { details?: unknown }).details;
	return {
		customType,
		display: (value as { display?: unknown }).display === true,
		...(details === undefined ? {} : { details }),
	};
}

/** A millisecond timestamp for a CustomMessage from a durable user message. */
function customTimestamp(timestamp: unknown): number {
	if (typeof timestamp === "number" && Number.isFinite(timestamp)) return timestamp;
	if (typeof timestamp === "string") {
		const parsed = Date.parse(timestamp);
		if (!Number.isNaN(parsed)) return parsed;
	}
	return Date.now();
}

/** Whether the entries carry assistant or tool-result messages that need run framing. */
function hasRunMessages(entries: readonly EntryRecord[]): boolean {
	for (const entry of entries) {
		if (
			entry.kind !== "pi.user" &&
			entry.kind !== "pi.assistant" &&
			entry.kind !== "pi.tool-result" &&
			entry.kind !== "pi.reset"
		) {
			continue;
		}
		const role = entryMessage(entry)?.role;
		if (role === "assistant" || role === "toolResult") return true;
	}
	return false;
}

function entryMessage(entry: EntryRecord): AgentMessage | undefined {
	const message = entry.model?.[0];
	return message === undefined ? undefined : (message as AgentMessage);
}
