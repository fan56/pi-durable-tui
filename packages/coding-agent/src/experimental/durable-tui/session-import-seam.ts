// durable-tui: one-shot switch tokens on the __durableTui seam and the /import
// copy cleanup (ticket 016 §4.0.1, §4.1.6, WP6a).

import { rm } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { getAgentDir, getSessionsDir } from "../../config.ts";
import type { SessionStartEvent } from "../../core/extensions/types.ts";
import { resolvePath } from "../../utils/paths.ts";
import type {
	DurableTuiSeam,
	PendingSwitch,
	PendingSwitchStore,
	RemoveImportCopyOptions,
	RemoveImportCopyResult,
} from "./session-import-types.ts";

export type {
	RemoveImportCopyOptions,
	RemoveImportCopyReason,
	RemoveImportCopyResult,
} from "./session-import-types.ts";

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

/** Mirror core/session-manager's default session directory without its mkdir side effect. */
function defaultSessionDirPath(cwd: string): string {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(getAgentDir());
	const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return join(resolvedAgentDir, "sessions", safePath);
}

/**
 * Delete the copy made by /import under guards (§4.1.6): the destination did
 * not exist before the event, it is not the user's source file, and it lives
 * directly inside the cwd's stock default session directory. Failures are
 * reported, never thrown. An empty or undefined `targetPath` is a no-op.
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
	if (options?.sourcePath !== undefined && resolve(options.sourcePath) === resolve(targetPath)) {
		return { removed: false, reason: "source-file", path: targetPath };
	}
	const resolvedTarget = resolve(targetPath);
	const outside: RemoveImportCopyResult = {
		removed: false,
		reason: "outside-session-dir",
		path: targetPath,
	};
	if (options?.cwd === undefined) return outside;
	const sessionsRoot = resolve(getSessionsDir());
	if (!resolvedTarget.startsWith(`${sessionsRoot}${sep}`)) return outside;
	if (dirname(resolvedTarget) !== resolve(defaultSessionDirPath(options.cwd))) return outside;
	try {
		await rm(resolvedTarget);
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
