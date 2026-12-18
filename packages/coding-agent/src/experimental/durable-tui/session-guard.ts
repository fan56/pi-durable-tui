// durable-tui: gate session switches and forks BEFORE AgentSessionRuntime
// tears the live session down (ticket 016 §4.1.6, §4.1.7, §4.2.4, §4.3).
//
// AgentSessionRuntime.switchSession()/fork() call teardownCurrent() first and
// the runtime factory last, so a factory refusal fires after the live session
// is already disposed. The handler runs before teardown:
//   - carrier paths pass through (the factory opens that durable directory);
//   - a stock JSONL path is pre-flighted and confirmed, then a one-shot
//     switch token tells the factory whether to reuse or import it;
//   - a missing target path is an /import copy (upstream creates it after the
//     event), registered as an import token;
//   - /fork and /clone build a plan through the mounted fork host, then
//     register a fork token.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "../../core/extensions/types.ts";
import { clearPendingSwitch, setPendingSwitch } from "./session-import-seam.ts";
import type { DurableTuiCurrentSession, DurableTuiSeam, ForkPlan, SeedAgentConfig } from "./session-import-types.ts";
import { planStockImport } from "./session-import-wiring.ts";
import { tuiSessionsRoot } from "./session-location.ts";
import { findImportedByHash } from "./session-meta.ts";
import { durableIdFromCarrierPath } from "./sessions-extension.ts";

export const FORK_UNAVAILABLE_NOTICE =
	"durable-tui: fork is not available — no durable session is open (staying in the current session)";
export const FORK_ENTRY_NOT_FOUND_NOTICE =
	"durable-tui: cannot fork — that message is not in the current session; open /fork again and pick a listed message (staying in the current session)";
export const FORK_BEFORE_NOT_USER_NOTICE =
	"durable-tui: cannot fork before that entry — /fork only branches before user messages; pick a user message, or use /clone to branch at the current leaf (staying in the current session)";
export const TREE_UNSUPPORTED_NOTICE =
	"durable-tui: tree navigation is not supported — use /fork to branch from a message, or /new for a fresh session (staying in the current session)";
export const RESUME_IMPORT_CONFIRM_TITLE = "Import stock session";
export const RESUME_IMPORT_CONFIRM_MESSAGE =
	"This is a stock pi session. Import a durable copy and switch to it? The original session file will not be modified.";
export const RESUME_IMPORT_CANCELLED_NOTICE = "durable-tui: import cancelled — staying in the current session";
export const RESUME_CONFIRM_UNAVAILABLE_NOTICE =
	"durable-tui: cannot confirm the import without the TUI — staying in the current session";

/**
 * Target whose stored cwd was missing on the previous event. The upstream
 * Continue/Fork/Cancel prompt happens after this event; Continue re-emits it
 * with a cwdOverride that the event does not carry, so the matching second
 * event resumes the normal confirmation/registration flow.
 */
let awaitingMissingCwdRetry: string | undefined;

export default function sessionGuardExtension(pi: ExtensionAPI): void {
	pi.on("session_before_fork", async (event, ctx) => {
		clearPendingSwitch();
		const host = durableSeam()?.forkHost;
		if (host === undefined) {
			notify(ctx, FORK_UNAVAILABLE_NOTICE);
			return { cancel: true };
		}
		let plan: ForkPlan;
		try {
			plan = await host.planFork(event.entryId, event.position);
		} catch (error) {
			clearPendingSwitch();
			notify(ctx, forkFailureNotice(error));
			return { cancel: true };
		}
		let seedAgent: SeedAgentConfig | undefined;
		try {
			seedAgent = await currentSeedAgent(durableSeam()?.current);
		} catch (error) {
			clearPendingSwitch();
			const detail = error instanceof Error ? error.message : String(error);
			notify(
				ctx,
				`durable-tui: could not read the current session settings (${detail}) — staying in the current session`,
			);
			return { cancel: true };
		}
		setPendingSwitch({ kind: "fork", plan, ...(seedAgent === undefined ? {} : { seedAgent }) });
		return undefined;
	});
	pi.on("session_before_tree", (_event, ctx) => {
		notify(ctx, TREE_UNSUPPORTED_NOTICE);
		return { cancel: true };
	});
	pi.on("session_before_switch", async (event, ctx) => {
		// Every switch event starts clean: a token left by an earlier failed
		// upstream step must never leak into this one (§4.0.1).
		clearPendingSwitch();
		// "new" (ctx.newSession, /new, /clear) has no target file to inspect.
		if (event.reason !== "resume" || event.targetSessionFile === undefined) {
			awaitingMissingCwdRetry = undefined;
			return;
		}
		if (awaitingMissingCwdRetry !== undefined && awaitingMissingCwdRetry !== event.targetSessionFile) {
			awaitingMissingCwdRetry = undefined;
		}
		try {
			return await handleResumeTarget(event.targetSessionFile, ctx);
		} catch (error) {
			clearPendingSwitch();
			awaitingMissingCwdRetry = undefined;
			const detail = error instanceof Error ? error.message : String(error);
			notify(ctx, `durable-tui: could not prepare the session switch (${detail}) — staying in the current session`);
			return { cancel: true };
		}
	});
}

async function handleResumeTarget(targetPath: string, ctx: ExtensionContext): Promise<{ cancel: boolean } | undefined> {
	// Only the carrier paths this fork's picker hands to the factory are
	// durable; the factory resolves the durable id from them.
	if (durableIdFromCarrierPath(targetPath, ctx.cwd) !== undefined) {
		awaitingMissingCwdRetry = undefined;
		return undefined;
	}

	// /import emits session_before_switch("resume", <copy>) before copying;
	// the copy does not exist yet (except sourceAlreadyStored, which exists and
	// follows the resume path safely: no copy cleanup is attempted).
	if (!existsSync(targetPath)) {
		awaitingMissingCwdRetry = undefined;
		setPendingSwitch({
			kind: "import",
			targetPath,
			resolvedTargetPath: resolve(targetPath),
			destinationExistedBefore: false,
		});
		return undefined;
	}

	// Pre-flight the stock JSONL file without touching it (planImport file
	// source is read-only; no newline repair, no migration rewrite).
	try {
		readFileSync(targetPath);
	} catch {
		clearPendingSwitch();
		awaitingMissingCwdRetry = undefined;
		notify(
			ctx,
			`durable-tui: cannot read ${targetPath} — check the path and its permissions, then try /resume again (staying in the current session)`,
		);
		return { cancel: true };
	}
	const plan = planStockImport({ kind: "file", path: targetPath });
	if (plan.empty) {
		clearPendingSwitch();
		awaitingMissingCwdRetry = undefined;
		if (plan.source.id === "" && plan.source.cwd === "" && plan.source.createdAt === "") {
			notify(
				ctx,
				`durable-tui: ${targetPath} is not a valid pi session file (missing session header) — pick another session with /resume (staying in the current session)`,
			);
		} else {
			notify(
				ctx,
				`durable-tui: ${targetPath} has no messages to import — pick another session with /resume (staying in the current session)`,
			);
		}
		return { cancel: true };
	}

	// Missing source cwd: leave it to upstream's Continue/Fork/Cancel prompt
	// (no token, no cancel) on the first event. Continue re-emits this event
	// with cwdOverride; the retry registers the token as usual.
	const sourceCwdMissing = plan.source.cwd !== "" && !existsSync(plan.source.cwd);
	if (sourceCwdMissing) {
		if (awaitingMissingCwdRetry !== targetPath) {
			awaitingMissingCwdRetry = targetPath;
			return undefined;
		}
	} else {
		awaitingMissingCwdRetry = undefined;
	}

	// Imports belong to the effective cwd: the source header cwd when it still
	// exists, otherwise the current session cwd (the same cwd the factory opens).
	const effectiveCwd = effectiveCwdOf(plan.source.cwd, ctx.cwd);
	const existing = await findImportedByHash(tuiSessionsRoot(effectiveCwd), plan.contentHash);
	if (existing !== undefined) {
		awaitingMissingCwdRetry = undefined;
		setPendingSwitch({
			kind: "reuse",
			targetPath,
			locationId: basename(existing.directory),
			cwd: effectiveCwd,
			directory: existing.directory,
			sourcePath: targetPath,
		});
		return undefined;
	}

	if (!ctx.hasUI) {
		clearPendingSwitch();
		awaitingMissingCwdRetry = undefined;
		notify(ctx, RESUME_CONFIRM_UNAVAILABLE_NOTICE);
		return { cancel: true };
	}
	const confirmed = await ctx.ui.confirm(RESUME_IMPORT_CONFIRM_TITLE, RESUME_IMPORT_CONFIRM_MESSAGE);
	if (!confirmed) {
		clearPendingSwitch();
		awaitingMissingCwdRetry = undefined;
		notify(ctx, RESUME_IMPORT_CANCELLED_NOTICE, "info");
		return { cancel: true };
	}
	awaitingMissingCwdRetry = undefined;
	setPendingSwitch({ kind: "resume", targetPath, sourcePath: targetPath });
	return undefined;
}

/** Match selectTuiSession's realpath(resolve(cwd)) normalization, tolerating missing paths. */
function normalizeCwd(cwd: string): string {
	const resolved = resolve(cwd);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

function effectiveCwdOf(sourceCwd: string, ctxCwd: string): string {
	if (sourceCwd !== "" && existsSync(sourceCwd)) return normalizeCwd(sourceCwd);
	return normalizeCwd(ctxCwd);
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "warning"): void {
	if (ctx.hasUI) ctx.ui.notify(message, type);
	else console.error(message);
}

function durableSeam(): Partial<DurableTuiSeam> | undefined {
	return (globalThis as { __durableTui?: Partial<DurableTuiSeam> }).__durableTui;
}

async function currentSeedAgent(current: DurableTuiCurrentSession | undefined): Promise<SeedAgentConfig | undefined> {
	if (current === undefined) return undefined;
	const config = await current.agentConfig();
	return config.model === undefined && config.thinkingLevel === undefined ? undefined : config;
}

function forkFailureNotice(error: unknown): string {
	const code = errorCode(error);
	if (code === "entryNotFound") return FORK_ENTRY_NOT_FOUND_NOTICE;
	if (code === "beforeNotUserMessage") return FORK_BEFORE_NOT_USER_NOTICE;
	const detail = error instanceof Error ? error.message : String(error);
	return `durable-tui: could not fork (${detail}) — staying in the current session`;
}

function errorCode(error: unknown): unknown {
	if (!(error instanceof Error) || !("code" in error)) return undefined;
	return (error as Error & { readonly code?: unknown }).code;
}
