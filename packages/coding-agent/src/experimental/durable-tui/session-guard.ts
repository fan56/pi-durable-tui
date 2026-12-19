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
//     register a fork token;
//   - /tree is approximated (§4.3 phase 2): the handler resolves the fork
//     position from the durable entry kind and drives forkAndSwitch, which
//     runs the upstream runtime fork — the session_before_fork token path —
//     so the switch consumes the one-shot token on the same factory branch as
//     /fork. The event is always cancelled to block the upstream in-place
//     checkout, which cannot work on the append-only durable log.

import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "../../core/extensions/types.ts";
import { clearPendingSwitch, setPendingSwitch } from "./session-import-seam.ts";
import type { DurableTuiCurrentSession, DurableTuiSeam, ForkPlan, SeedAgentConfig } from "./session-import-types.ts";
import { planStockImport } from "./session-import-wiring.ts";
import { normalizeSessionCwd, tuiSessionsRoot } from "./session-location.ts";
import { findImportedByHash } from "./session-meta.ts";
import { FATAL_SWITCH_TEARDOWN_ERROR_CODE, reportFatalSwitchTeardown } from "./session-switch-host.ts";
import { durableIdFromCarrierPath } from "./sessions-extension.ts";

export const FORK_UNAVAILABLE_NOTICE =
	"durable-tui: fork is not available — no durable session is open (staying in the current session)";
export const FORK_ENTRY_NOT_FOUND_NOTICE =
	"durable-tui: cannot fork — that message is not in the current session; open /fork again and pick a listed message (staying in the current session)";
export const FORK_BEFORE_NOT_USER_NOTICE =
	"durable-tui: cannot fork before that entry — /fork only branches before user messages; pick a user message, or use /clone to branch at the current leaf (staying in the current session)";
export const TREE_UNSUPPORTED_NOTICE =
	"durable-tui: tree navigation is not supported — use /fork to branch from a message, or /new for a fresh session (staying in the current session)";
export const TREE_FORKED_NOTICE =
	"durable-tui: tree navigation forked a new session at the selected message and switched to it (the original session is preserved)";
export const TREE_FORK_ROLLED_BACK_NOTICE =
	"durable-tui: tree navigation failed — staying in the current session (see the fork warning above)";
export const TREE_ENTRY_NOT_FOUND_NOTICE =
	"durable-tui: cannot navigate — that message is not in the current session; open /tree again and pick a listed message (staying in the current session)";
// Upstream wording (AgentSession.navigateTree's in-flight guards), extended
// with the staying note so the user knows the session is untouched.
export const TREE_STREAMING_NOTICE =
	"durable-tui: wait for the current response to finish before navigating the session tree (staying in the current session)";
export const TREE_COMPACTING_NOTICE =
	"durable-tui: wait for the current compaction or tree navigation to finish before navigating the session tree (staying in the current session)";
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
		awaitingMissingCwdRetry = undefined;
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
	pi.on("session_before_tree", async (event, ctx) => {
		awaitingMissingCwdRetry = undefined;
		// Capture the UI capabilities BEFORE any switch: forkAndSwitch tears the
		// live session down (runtime teardownCurrent → dispose →
		// extensionRunner.invalidate), after which every ctx getter throws
		// stale-context — even `ctx.hasUI` would blow up this handler, the
		// runner would swallow the error as extension_error, and navigateTree
		// would keep running on the disposed session. The captured ui object
		// keeps working across the switch: its methods close over the
		// persistent TUI, which survives the session replacement.
		const hasUI = ctx.hasUI;
		const ui = hasUI ? ctx.ui : undefined;
		try {
			const host = durableSeam()?.forkHost;
			if (host?.forkAndSwitch === undefined || host?.treePositionFor === undefined) {
				deferredNotify(hasUI, ui, TREE_UNSUPPORTED_NOTICE);
				return { cancel: true };
			}
			// The durable proxy binds navigateTree to the raw AgentSession, so
			// navigateTree's own in-flight guards read the raw session's
			// isStreaming/isCompacting and miss a durable runState run. Gate it
			// here with upstream's wording instead of forking mid-run.
			//
			// The gate reads the durable run state, NOT the proxy session:
			// the proxy maps isCompacting to `runState.compacting || raw.isCompacting`
			// (durable-agent-session.ts), and upstream navigateTree sets its
			// branch-summary abort controller BEFORE emitting this event
			// (agent-session.ts), which makes the raw isCompacting — and with it
			// the proxy's — true during every /tree. Reading the proxy here
			// cancelled every navigation (45aac9446 regression). Durable-only
			// state covers the real cases: `running` covers a live prompt
			// (auto-compaction runs inside the run), `compacting` covers /compact.
			// A seam without runState (test seams) skips the gate: a false cancel
			// breaks /tree outright, while the fork path still consumes the
			// session_before_fork flow.
			const runState = durableSeam()?.current?.runState;
			if (runState !== undefined) {
				const state = runState();
				if (state.running) {
					deferredNotify(hasUI, ui, TREE_STREAMING_NOTICE);
					return { cancel: true };
				}
				if (state.compacting) {
					deferredNotify(hasUI, ui, TREE_COMPACTING_NOTICE);
					return { cancel: true };
				}
			}
			// The durable log has no in-session branches, so the upstream in-place
			// checkout is approximated by forking a new durable session at the
			// selected entry and switching to it (§4.3). The fork reuses /fork's
			// flow: the runtime emits session_before_fork, this extension registers
			// the one-shot fork token there, and the factory consumes it on
			// reason "fork" — failures roll back to the original session through
			// the factory's fail-soft path.
			const position = await host.treePositionFor(event.preparation.targetId);
			const outcome = await host.forkAndSwitch(event.preparation.targetId, position);
			if (outcome.switched) {
				// Upstream /tree behavior: a selected user message prefills an empty
				// editor with its text (the message itself stays out of the context).
				// Runs through the captured ui — the fresh ctx is already stale here.
				// A failing prefill must not misreport the switch as failed: log it
				// and keep the success notice.
				try {
					if (ui !== undefined && outcome.editorText !== undefined && ui.getEditorText().trim() === "") {
						ui.setEditorText(outcome.editorText);
					}
				} catch (prefillError) {
					console.error("[durable-tui] tree editor prefill failed:", prefillError);
				}
				// Approximation notice: upstream /tree truncates in place, here the
				// user has entered a new session and the original is intact.
				deferredNotify(hasUI, ui, TREE_FORKED_NOTICE, "info");
			} else if (outcome.rolledBack === true) {
				deferredNotify(hasUI, ui, TREE_FORK_ROLLED_BACK_NOTICE);
			} else {
				// The fork guard refused and already notified the reason; leave the
				// seam empty so no token leaks into a later switch.
				clearPendingSwitch();
			}
		} catch (error) {
			clearPendingSwitch();
			if (errorCode(error) === FATAL_SWITCH_TEARDOWN_ERROR_CODE) {
				// Both the switch and the fallback restore failed: there is no live
				// session left to stay in. Surface the fatal guidance through the
				// entry's finisher (stops the TUI, prints recovery steps, exits
				// non-zero); this handler still returns cancel below so the
				// disposed session is never driven further.
				reportFatalSwitchTeardown(error instanceof Error ? error.message : String(error));
				return { cancel: true };
			}
			deferredNotify(hasUI, ui, treeFailureNotice(error));
		}
		// Cancel in every case (the try/catch above keeps this reachable even
		// when post-switch UI work throws): the default in-place
		// checkout/reloadSession must not run on top of the durable log. Upstream
		// shows "Navigation cancelled" for this — the known wart of the
		// approximation (§4.3).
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

function effectiveCwdOf(sourceCwd: string, ctxCwd: string): string {
	if (sourceCwd !== "" && existsSync(sourceCwd)) return normalizeSessionCwd(sourceCwd);
	return normalizeSessionCwd(ctxCwd);
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "warning"): void {
	if (ctx.hasUI) ctx.ui.notify(message, type);
	else console.error(message);
}

/** UI capabilities captured from a ctx before the session it belongs to is torn down. */
type CapturedUi = { hasUI: boolean; ui: ExtensionUIContext | undefined };

function notifyUi(captured: CapturedUi, message: string, type: "info" | "warning" | "error" = "warning"): void {
	if (captured.hasUI && captured.ui !== undefined) captured.ui.notify(message, type);
	else console.error(message);
}

/**
 * Send a tree-handler notice on the NEXT macrotask.
 *
 * navigateTree's caller writes "Navigation cancelled" into the status line
 * right after this handler resolves ({ cancel: true }), which wipes a notice
 * sent synchronously. Deferring lands our message after that overwrite, so
 * the durable-tui notice is what stays on screen. Errors (the captured ui is
 * the live TUI across the switch, but stay defensive) must not escape the
 * handler — a thrown deferred callback would only surface as an unhandled
 * rejection, never lose the cancel.
 */
function deferredNotify(
	hasUI: boolean,
	ui: ExtensionUIContext | undefined,
	message: string,
	type: "info" | "warning" | "error" = "warning",
): void {
	const captured: CapturedUi = { hasUI, ui };
	setTimeout(() => {
		try {
			notifyUi(captured, message, type);
		} catch (error) {
			console.error("[durable-tui] tree notice failed:", error);
		}
	}, 0);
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

function treeFailureNotice(error: unknown): string {
	if (errorCode(error) === "entryNotFound") return TREE_ENTRY_NOT_FOUND_NOTICE;
	const detail = error instanceof Error ? error.message : String(error);
	return `durable-tui: could not fork at the selected message (${detail}) — staying in the current session`;
}

function errorCode(error: unknown): unknown {
	if (!(error instanceof Error) || !("code" in error)) return undefined;
	return (error as Error & { readonly code?: unknown }).code;
}
