// durable-tui: rebuild a stable SessionManager transcript (header + SessionEntry
// chain) from a durable conversation's active entries, so the stock TUI renders
// history on `--continue` and session stats/usage read the real transcript
// (wayfinder ticket 009, resolution 6, gap 1).
//
// Mapping (durable entries.ts → session-manager.ts entry types):
//   pi.user / pi.assistant / pi.tool-result / pi.system → { type: "message", message }
//     (pi.system keeps its system message so tool loadouts restore from the branch)
//   pi.compaction → { type: "compaction", summary, firstKeptEntryId, tokensBefore }
//   pi.reset with a handoff user message → { type: "message" }; without → skipped
//   tui.custom-entry (display-only write with data { customType, data? })
//     → { type: "custom", customType, data } (pi.appendEntry parity)
//   tui.custom-message (extension custom message: data { customType, display },
//     model [user message carrying its content]) → { type: "custom_message",
//     customType, content, display } (pi.sendMessage / before_agent_start
//     parity). Hidden messages (display: false) still contribute to model
//     context, so they are replayed too and the TUI hides them by display.
// Session entry ids reuse the durable entry ids, so `pi.compaction`'s `head`
// reference (the first kept entry) is valid in the rebuilt chain as-is.

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { EntryRecord } from "@earendil-works/pi-durable";
import {
	CURRENT_SESSION_VERSION,
	type CustomMessageEntry,
	type FileEntry,
	type SessionEntry,
	type SessionHeader,
} from "../../core/session-manager.ts";
import { cloneValue, normalizeUserMessage } from "./event-adapter.ts";

const SUMMARY_OPEN = "<summary>";
const SUMMARY_CLOSE = "</summary>";

/** Result of rebuilding one durable conversation's active transcript. */
export interface RebuiltTranscript {
	/** `[header, ...entries]`, ready for `SessionManager.inMemory(cwd, opts, fileEntries)`. */
	fileEntries: FileEntry[];
	/** durable entry id → rebuilt session entry id (identity mapping today). */
	readonly idMap: ReadonlyMap<string, string>;
	/** Number of mapped and skipped entries, for diagnostics. */
	readonly stats: { mapped: number; skipped: number };
}

/** Unwrap the fixed summary envelope durable compaction writes around the text. */
export function unwrapCompactionSummary(text: string): string {
	const open = text.indexOf(SUMMARY_OPEN);
	const close = text.lastIndexOf(SUMMARY_CLOSE);
	if (open === -1 || close === -1 || close <= open) return text.trim();
	return text.slice(open + SUMMARY_OPEN.length, close).trim();
}

/** Map one durable entry to a session entry, or undefined when it has no stable counterpart. */
export function entryToSessionEntry(entry: EntryRecord, timestamp: string): SessionEntry | undefined {
	const message = entry.model?.[0];
	switch (entry.kind) {
		case "pi.user": {
			if (message === undefined) return undefined;
			return {
				type: "message",
				message: normalizeUserMessage(cloneValue(message)),
				id: String(entry.id),
				parentId: null,
				timestamp,
			};
		}
		case "pi.assistant":
		case "pi.tool-result":
		case "pi.system": {
			if (message === undefined) return undefined;
			if (entry.kind === "pi.system" && message.role !== "system") return undefined;
			return {
				type: "message",
				message: cloneValue(message) as AgentMessage,
				id: String(entry.id),
				parentId: null,
				timestamp,
			};
		}
		case "pi.reset": {
			// A reset with a handoff message contributes that user text; a plain
			// reset is context bookkeeping only.
			if (message === undefined || message.role !== "user") return undefined;
			return {
				type: "message",
				message: normalizeUserMessage(cloneValue(message)),
				id: String(entry.id),
				parentId: null,
				timestamp,
			};
		}
		case "pi.compaction": {
			const summaryText = message !== undefined && message.role === "user" ? contentTextOf(message) : "";
			return {
				type: "compaction",
				summary: unwrapCompactionSummary(summaryText),
				firstKeptEntryId: entry.head === undefined ? "" : String(entry.head),
				// durable does not report tokensBefore; the live facade captures it.
				tokensBefore: 0,
				id: String(entry.id),
				parentId: null,
				timestamp,
			};
		}
		case "tui.custom-message": {
			const payload = customMessagePayload(entry);
			if (payload === undefined) return undefined;
			return {
				type: "custom_message",
				customType: payload.customType,
				content: payload.content,
				...(payload.details === undefined ? {} : { details: payload.details }),
				display: payload.display,
				id: String(entry.id),
				parentId: null,
				timestamp,
			};
		}
		case "tui.custom-entry": {
			const payload = customEntryPayload(entry);
			if (payload === undefined) return undefined;
			return {
				type: "custom",
				customType: payload.customType,
				...(payload.data === undefined ? {} : { data: payload.data }),
				id: String(entry.id),
				parentId: null,
				timestamp,
			};
		}
		default:
			// Unknown/future kinds: display-only here.
			return undefined;
	}
}

/** Validate the stored `tui.custom-message` payload and content at the durable boundary. */
function customMessagePayload(
	entry: EntryRecord,
): Pick<CustomMessageEntry, "customType" | "content" | "display" | "details"> | undefined {
	const value = entry.data;
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const customType = (value as { customType?: unknown }).customType;
	if (typeof customType !== "string") return undefined;
	const content = entry.model?.[0]?.content;
	if (typeof content !== "string" && !Array.isArray(content)) return undefined;
	const details = (value as { details?: unknown }).details;
	return {
		customType,
		content: cloneValue(content as CustomMessageEntry["content"]),
		display: (value as { display?: unknown }).display === true,
		...(details === undefined ? {} : { details: cloneValue(details) }),
	};
}

/** Validate the stored `tui.custom-entry` payload at the durable storage boundary. */
function customEntryPayload(entry: EntryRecord): { customType: string; data?: unknown } | undefined {
	const value = entry.data;
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const customType = (value as { customType?: unknown }).customType;
	if (typeof customType !== "string") return undefined;
	const data = (value as { data?: unknown }).data;
	return data === undefined ? { customType } : { customType, data: cloneValue(data) };
}

/** Rebuild the active transcript of a durable conversation view. */
export function rebuildTranscript(
	conversationId: string,
	cwd: string,
	entries: readonly EntryRecord[],
): RebuiltTranscript {
	const timestamp = new Date().toISOString();
	// Current version: an unversioned header makes SessionManager.inMemory run
	// v1->v2 migration, which reissues every entry id and leaves compaction
	// firstKeptEntryId dangling.
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: conversationId,
		timestamp,
		cwd,
	};
	const mapped: SessionEntry[] = [];
	const idMap = new Map<string, string>();
	let skipped = 0;
	for (const entry of entries) {
		const sessionEntry = entryToSessionEntry(entry, timestamp);
		if (sessionEntry === undefined) {
			skipped++;
			continue;
		}
		mapped.push(sessionEntry);
		idMap.set(String(entry.id), sessionEntry.id);
	}
	// A compaction head naming an entry that did not survive mapping (a bare
	// reset, say) falls back to the next mapped entry, keeping the retained
	// segment start resolvable on the rebuilt chain.
	const mappedIds = new Set(mapped.map((item) => item.id));
	for (let i = 0; i < mapped.length; i++) {
		const item = mapped[i]!;
		if (item.type !== "compaction") continue;
		if (item.firstKeptEntryId === "" || mappedIds.has(item.firstKeptEntryId)) continue;
		const next = mapped.slice(i + 1).find((candidate) => candidate.type !== "compaction");
		const firstKeptEntryId = next?.id ?? "";
		mapped[i] = { ...item, firstKeptEntryId };
		if (firstKeptEntryId !== "") mappedIds.add(firstKeptEntryId);
	}
	// Linearize: each entry's parent is the previous mapped entry (mirrors the
	// durable active-transcript order; ids may be reused but parentage is what
	// getBranch() walks).
	for (let i = 0; i < mapped.length; i++) {
		mapped[i] = { ...mapped[i], parentId: i === 0 ? null : mapped[i - 1]!.id } as SessionEntry;
	}
	return { fileEntries: [header, ...mapped], idMap, stats: { mapped: mapped.length, skipped } };
}

function contentTextOf(message: { content?: unknown }): string {
	const content = message.content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { type: "text"; text: string } =>
				typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text",
		)
		.map((block) => block.text)
		.join("\n");
}
