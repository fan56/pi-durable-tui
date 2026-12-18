// durable-tui: one-shot switch tokens on the __durableTui seam and the /import
// copy cleanup (ticket 016 §4.0.1, §4.1.6, WP6a).

import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { SessionStartEvent } from "../../core/extensions/types.ts";
import type { DurableTuiSeam, PendingSwitch, PendingSwitchStore } from "./session-import-types.ts";

interface SeamHost {
	__durableTui?: Partial<DurableTuiSeam>;
}

function createPendingSwitchStore(): PendingSwitchStore {
	let pending: PendingSwitch | undefined;
	return {
		set(token: PendingSwitch): void {
			// A new switch event replaces any token left over from a previous one.
			pending = token;
		},
		take(): PendingSwitch | undefined {
			const token = pending;
			pending = undefined;
			return token;
		},
		clear(): void {
			pending = undefined;
		},
	};
}

/**
 * Get the pending-switch store from the global seam, creating it lazily.
 * Existing seam fields (`session`, `appliedExtensionPaths`, ...) are left intact.
 */
export function getPendingSwitchStore(): PendingSwitchStore {
	const host = globalThis as SeamHost;
	let seam = host.__durableTui;
	if (seam === undefined) {
		seam = {};
		host.__durableTui = seam;
	}
	let store = seam.pendingSwitch;
	if (store === undefined) {
		store = createPendingSwitchStore();
		seam.pendingSwitch = store;
	}
	return store;
}

/** Register a one-shot switch token; any previously registered token is dropped. */
export function setPendingSwitch(token: PendingSwitch): void {
	getPendingSwitchStore().set(token);
}

/** Consume the pending switch token; always leaves the seam empty. */
export function takePendingSwitch(): PendingSwitch | undefined {
	return (globalThis as SeamHost).__durableTui?.pendingSwitch?.take();
}

/** Drop any pending switch token without consuming it. */
export function clearPendingSwitch(): void {
	(globalThis as SeamHost).__durableTui?.pendingSwitch?.clear();
}

/**
 * True when the token matches the session start event reason and, for
 * path-carrying kinds, the resolved session file. Pure; the caller still must
 * `take` the token and discard it on mismatch (§4.0.1).
 */
export function matchesPendingSwitch(
	token: PendingSwitch | undefined,
	reason: SessionStartEvent["reason"],
	sessionFile: string | undefined,
): token is PendingSwitch {
	if (token === undefined) return false;
	if (token.kind === "fork") return reason === "fork";
	if (reason !== "resume") return false;
	if (sessionFile === undefined || sessionFile === "") return false;
	return resolve(token.targetPath) === resolve(sessionFile);
}

export type RemoveImportCopyReason =
	| "empty-path"
	| "destination-existed"
	| "unregistered-path"
	| "source-file"
	| "remove-failed";

export interface RemoveImportCopyResult {
	removed: boolean;
	reason?: RemoveImportCopyReason;
	path?: string;
	error?: string;
}

export interface RemoveImportCopyOptions {
	/**
	 * Registered copy path (from the import token). Cleanup is skipped when it
	 * differs from `targetPath`; defaults to `targetPath` for the contract call.
	 */
	registeredPath?: string;
	/** User source file; cleanup is skipped when it resolves to `targetPath`. */
	sourcePath?: string;
}

/**
 * Delete the copy made by /import under three guards (§4.1.6): the destination
 * did not exist before the event, the path matches the registered copy path,
 * and it is not the user's source file. Failures are reported, never thrown.
 * An empty or undefined `targetPath` is a no-op.
 */
export async function removeImportCopy(
	targetPath: string | undefined,
	destinationExistedBefore: boolean,
	options?: RemoveImportCopyOptions,
): Promise<RemoveImportCopyResult> {
	if (targetPath === undefined || targetPath === "") {
		return { removed: false, reason: "empty-path" };
	}
	if (destinationExistedBefore !== false) {
		return { removed: false, reason: "destination-existed", path: targetPath };
	}
	const registeredPath = options?.registeredPath ?? targetPath;
	if (resolve(registeredPath) !== resolve(targetPath)) {
		return { removed: false, reason: "unregistered-path", path: targetPath };
	}
	if (options?.sourcePath !== undefined && resolve(options.sourcePath) === resolve(targetPath)) {
		return { removed: false, reason: "source-file", path: targetPath };
	}
	try {
		await rm(targetPath);
		return { removed: true, path: targetPath };
	} catch (error) {
		return {
			removed: false,
			reason: "remove-failed",
			path: targetPath,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}
