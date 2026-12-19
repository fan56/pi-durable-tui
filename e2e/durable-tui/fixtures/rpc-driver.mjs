// RPC-mode e2e driver: spawns `pi-durable-tui --mode rpc`, speaks the JSONL
// protocol (rpc-mode.ts) over stdin/stdout, and prints one machine-decidable
// line per check plus a final verdict line for run.sh to grep:
//   rpc-check ok|FAIL <name>[ :: detail]
//   rpc-driver: PASS|FAIL
// Usage:
//   node rpc-driver.mjs --cwd DIR --model ID --deadline SECS --log PREFIX -- <cmd> [args...]
// The child command (after `--`) is the durable-tui entry plus its args, e.g.
//   node --import resolver.ts main.ts --mode rpc   (source)
//   node dist/bundle/durable-tui.js --mode rpc     (bundle)
// Raw child stdout/stderr lines are appended to "<log>-stdout.log" /
// "<log>-stderr.log" as evidence. Credentials never pass through this script.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import * as readline from "node:readline";

const CHECK_ORDER = [
	"spawn",
	"state-response",
	"state-model",
	"prompt-response",
	"prompt-ordering",
	"assistant-message-end",
	"agent-settled",
	"post-turn-state",
	"last-assistant-text",
	"exit-code-0",
	"stderr-clean",
	"stdout-all-json",
];

function parseArgv(argv) {
	const sep = argv.indexOf("--");
	if (sep < 0) throw new Error("usage: rpc-driver.mjs --cwd DIR --model ID --deadline SECS --log PREFIX -- <cmd>...");
	const opts = { cwd: undefined, model: undefined, deadline: 240, log: undefined };
	for (let i = 0; i < sep; i++) {
		switch (argv[i]) {
			case "--cwd": opts.cwd = argv[++i]; break;
			case "--model": opts.model = argv[++i]; break;
			case "--deadline": opts.deadline = Number(argv[++i]); break;
			case "--log": opts.log = argv[++i]; break;
			default: throw new Error(`unknown option: ${argv[i]}`);
		}
	}
	const cmd = argv.slice(sep + 1);
	if (!opts.cwd || !cmd.length) throw new Error("missing --cwd or child command");
	return { opts, cmd };
}

const { opts, cmd } = parseArgv(process.argv.slice(2));
const endAt = Date.now() + opts.deadline * 1000;
const remainingMs = () => Math.max(0, endAt - Date.now());

const recorded = new Set();
let anyFailed = false;
function record(name, ok, detail = "") {
	if (recorded.has(name)) return;
	recorded.add(name);
	if (!ok) anyFailed = true;
	console.log(`rpc-check ${ok ? "ok" : "FAIL"} ${name}${detail ? ` :: ${detail}` : ""}`);
}

/** Fail the named check and mark every not-yet-recorded check as not reached. */
function failFrom(name, detail) {
	record(name, false, detail);
	for (const pending of CHECK_ORDER) {
		if (!recorded.has(pending)) record(pending, false, "not reached: earlier check failed");
	}
}

const child = spawn(cmd[0], cmd.slice(1), { cwd: opts.cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
// The child may die while we are mid-write (crash, early exit); an unhandled
// EPIPE on stdin would crash the driver instead of failing the checks.
let stdinWriteError = null;
child.stdin.on("error", (err) => {
	stdinWriteError = String(err);
});
// A spawn failure (ENOENT, EACCES) surfaces as an 'error' event, often without
// any 'exit'; treat it like a dead child so every wait ends immediately.
let spawnError = null;
child.on("error", (err) => {
	spawnError = String(err);
});

const stdoutLog = opts.log ? `${opts.log}-stdout.log` : null;
const stderrLog = opts.log ? `${opts.log}-stderr.log` : null;
const rawStdoutLines = [];
const stderrTextChunks = [];
let sawFirstStdoutLine = false;
let childExitInfo = null; // { code, signal } once the child process is gone
child.on("exit", (code, signal) => {
	childExitInfo = { code, signal };
});
const exited = () =>
	spawnError !== null ||
	stdinWriteError !== null ||
	childExitInfo !== null ||
	child.exitCode !== null ||
	child.signalCode !== null;
const deathDetail = () => {
	if (spawnError !== null) return `spawn error: ${spawnError}`;
	if (stdinWriteError !== null) return `stdin write error: ${stdinWriteError}`;
	if (childExitInfo) {
		return `exit=${JSON.stringify(childExitInfo.code === null ? `signal:${childExitInfo.signal}` : childExitInfo.code)}`;
	}
	return "child process gone";
};

child.stdout.setEncoding("utf8");
readline.createInterface({ input: child.stdout }).on("line", (line) => {
	rawStdoutLines.push(line);
	if (!sawFirstStdoutLine) sawFirstStdoutLine = true;
	if (stdoutLog) appendFileSync(stdoutLog, line + "\n");
});
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
	stderrTextChunks.push(chunk);
	if (stderrLog) appendFileSync(stderrLog, chunk);
});

// Wait for the first already-received line matching predicate. Waits re-scan
// the whole log instead of consuming lines in order (responses and events are
// independent streams), but arrival ORDER itself is asserted by dedicated
// checks (prompt-ordering) via rawStdoutLines indices.
function waitFor(predicate, timeoutMs) {
	const deadline = Date.now() + Math.min(timeoutMs, remainingMs());
	return new Promise((resolve) => {
		const poll = () => {
			for (let i = 0; i < rawStdoutLines.length; i++) {
				let parsed;
				try {
					parsed = JSON.parse(rawStdoutLines[i]);
				} catch {
					continue; // non-JSON lines are judged by the stdout-all-json check
				}
				if (predicate(parsed)) {
					resolve({ line: parsed, raw: rawStdoutLines[i] });
					return;
				}
			}
			// A dead child will never emit more lines: stop waiting now and let
			// the caller fail this check instead of burning the full timeout.
			if (exited()) {
				resolve(null);
				return;
			}
			if (Date.now() >= deadline) {
				resolve(null);
				return;
			}
			setTimeout(poll, 150);
		};
		poll();
	});
}

const send = (obj) => child.stdin.write(JSON.stringify(obj) + "\n");

const textOf = (message) =>
	Array.isArray(message?.content)
		? message.content.map((part) => (part?.type === "text" ? part.text : "")).join("")
		: typeof message?.content === "string"
			? message.content
			: "";

/** Index of the first raw stdout line matching the predicate, or -1. */
function indexOfLine(predicate) {
	for (let i = 0; i < rawStdoutLines.length; i++) {
		let parsed;
		try {
			parsed = JSON.parse(rawStdoutLines[i]);
		} catch {
			continue;
		}
		if (predicate(parsed)) return i;
	}
	return -1;
}

async function run() {
	// 0)+1) spawn and first command together: get_state goes out immediately;
	// the child counts as started only once it actually speaks (its first
	// stdout line — typically the state-1 response). spawn() alone returns
	// before the process exists (ENOENT etc. surface later as error/exit).
	send({ id: "state-1", type: "get_state" });
	const state1 = await waitFor((m) => m.type === "response" && m.command === "get_state" && m.id === "state-1", 90_000);
	const spawnOk = state1 !== null || (sawFirstStdoutLine && !exited());
	record("spawn", spawnOk, spawnOk ? "" : deathDetail());
	if (!spawnOk) return failFrom("state-response", `child did not start (${deathDetail()})`);

	// get_state before any turn: model/sessionId present, idle
	if (!state1) return failFrom("state-response", `no get_state response within timeout (${deathDetail()})`);
	const d1 = state1.line;
	const stateOk =
		d1.success === true &&
		d1.data?.isStreaming === false &&
		typeof d1.data?.sessionId === "string" &&
		d1.data.sessionId.length > 0 &&
		!!d1.data?.model;
	record(
		"state-response",
		stateOk,
		stateOk
			? ""
			: `success=${d1.success} isStreaming=${d1.data?.isStreaming} sessionId=${JSON.stringify(d1.data?.sessionId)} model=${JSON.stringify(d1.data?.model)}`,
	);
	const modelOk =
		stateOk &&
		typeof d1.data.model === "object" &&
		typeof d1.data.model.id === "string" &&
		(opts.model === undefined || d1.data.model.id === opts.model);
	record(
		"state-model",
		modelOk,
		modelOk ? "" : `expected model id ${opts.model}, got ${JSON.stringify(d1.data?.model?.id)}`,
	);
	if (!stateOk || !modelOk) return failFrom("assistant-message-end", "state checks failed");

	// 2) prompt: the authoritative response with disposition "started" is
	// emitted when the prompt is accepted, i.e. BEFORE the turn's streaming
	// events (assistant message_start / agent_end). prompt-ordering asserts
	// that arrival order via raw stdout line indices.
	send({ id: "prompt-1", type: "prompt", message: "Reply with exactly RPC-OK" });

	// 3) the turn runs: assistant message_end carries RPC-OK
	const endEvent = await waitFor(
		(m) => m.type === "message_end" && m.message?.role === "assistant" && textOf(m.message).includes("RPC-OK"),
		150_000,
	);
	record(
		"assistant-message-end",
		endEvent !== null,
		endEvent === null ? "no assistant message_end with RPC-OK within timeout" : "",
	);

	// 4) turn settles
	const settled = await waitFor((m) => m.type === "agent_settled", 30_000);
	record("agent-settled", settled !== null, settled === null ? "no agent_settled within timeout" : "");

	// 5) prompt response: authoritative answer, disposition must be "started"
	const prompt1 = await waitFor((m) => m.type === "response" && m.command === "prompt" && m.id === "prompt-1", 60_000);
	const dispositionOk = prompt1 !== null && prompt1.line.success === true && prompt1.line.data?.disposition === "started";
	record(
		"prompt-response",
		dispositionOk,
		prompt1 === null
			? "no prompt response within timeout"
			: prompt1.line.success === true
				? dispositionOk
					? ""
					: `disposition=${JSON.stringify(prompt1.line.data?.disposition)} (expected "started")`
				: `error=${JSON.stringify(prompt1.line.error)}`,
	);

	// 6) ordering: prompt-1 response strictly before the first assistant
	// message_start and before agent_end. A response that only arrives after
	// the run (submission settles post-turn) fails this check.
	if (prompt1 !== null && prompt1.line.success === true) {
		const responseIdx = indexOfLine((m) => m.type === "response" && m.command === "prompt" && m.id === "prompt-1");
		const firstAssistantStartIdx = indexOfLine(
			(m) => m.type === "message_start" && m.message?.role === "assistant",
		);
		const firstAgentEndIdx = indexOfLine((m) => m.type === "agent_end");
		const orderingOk =
			responseIdx >= 0 &&
			firstAssistantStartIdx >= 0 &&
			firstAgentEndIdx >= 0 &&
			responseIdx < firstAssistantStartIdx &&
			responseIdx < firstAgentEndIdx;
		record(
			"prompt-ordering",
			orderingOk,
			orderingOk
				? ""
				: `response line ${responseIdx}, first assistant message_start line ${firstAssistantStartIdx}, first agent_end line ${firstAgentEndIdx} (expected response first)`,
		);
	} else {
		record("prompt-ordering", false, "prompt response missing or failed; ordering not observable");
	}

	if (!endEvent || !settled) return failFrom("post-turn-state", "turn did not complete");
	if (!prompt1 || prompt1.line.success !== true) return failFrom("post-turn-state", "prompt command failed");

	// 7) post-turn state + last assistant text
	send({ id: "state-2", type: "get_state" });
	const state2 = await waitFor((m) => m.type === "response" && m.command === "get_state" && m.id === "state-2", 30_000);
	const state2Ok =
		state2 !== null &&
		state2.line.success === true &&
		state2.line.data?.isStreaming === false &&
		state2.line.data?.messageCount >= 2;
	record(
		"post-turn-state",
		state2Ok,
		state2 === null
			? "no get_state response within timeout"
			: state2Ok
				? ""
				: `success=${state2.line.success} isStreaming=${state2.line.data?.isStreaming} messageCount=${state2.line.data?.messageCount}`,
	);
	send({ id: "last-1", type: "get_last_assistant_text" });
	const last = await waitFor(
		(m) => m.type === "response" && m.command === "get_last_assistant_text" && m.id === "last-1",
		30_000,
	);
	const lastOk =
		last !== null &&
		last.line.success === true &&
		typeof last.line.data?.text === "string" &&
		last.line.data.text.includes("RPC-OK");
	record(
		"last-assistant-text",
		lastOk,
		last === null || last.line.success !== true
			? `no/failed response: ${JSON.stringify(last?.line.error)}`
			: lastOk
				? ""
				: `text=${JSON.stringify(last.line.data?.text)}`,
	);
	if (!state2Ok || !lastOk) return failFrom("exit-code-0", "post-turn checks failed");

	// 8) close stdin: clean shutdown with exit code 0
	child.stdin.end();
	const exitInfo = await new Promise((resolve) => {
		if (exited()) {
			// childExitInfo can still be null here (spawn error or the exit event
			// has not been delivered yet) — never dereference it unguarded.
			resolve(
				childExitInfo !== null && childExitInfo.signal !== null && childExitInfo.signal !== undefined
					? `signal:${childExitInfo.signal}`
					: childExitInfo !== null
						? childExitInfo.code
						: "child process gone before stdin close",
			);
			return;
		}
		const timer = setTimeout(() => resolve("timeout"), Math.min(30_000, remainingMs()) || 1);
		child.once("exit", (code, signal) => {
			clearTimeout(timer);
			resolve(signal !== null ? `signal:${signal}` : code);
		});
	});
	record("exit-code-0", exitInfo === 0, `exit=${JSON.stringify(exitInfo)}`);

	// 9) stderr must not carry uncaught errors
	const stderrAll = stderrTextChunks.join("");
	const badStderr = stderrAll.match(
		/Uncaught exception|UnhandledPromiseRejection|ERR_UNCAUGHT_EXCEPTION|durable-tui: (rpc|print) mode failed/,
	);
	record(
		"stderr-clean",
		badStderr === null,
		badStderr ? `stderr matched ${JSON.stringify(badStderr[0])}` : "",
	);

	// 10) every stdout line must be valid JSON (catches protocol pollution,
	// e.g. an extension package manager writing "added 1 package" to stdout)
	const badLines = rawStdoutLines.filter((line) => {
		try {
			JSON.parse(line);
			return false;
		} catch {
			return true;
		}
	});
	record(
		"stdout-all-json",
		badLines.length === 0 && rawStdoutLines.length > 0,
		rawStdoutLines.length === 0
			? "no stdout lines at all"
			: badLines.length > 0
				? `${badLines.length} non-JSON line(s), first: ${JSON.stringify(badLines[0].slice(0, 200))}`
				: "",
	);
}

// A child that dies mid-run never emits more lines: every waitFor observes
// exited() and resolves immediately, so the pending checks fail with the
// exit detail instead of waiting out their timeouts. failFrom cascades the
// remaining checks to "not reached" in that flow.
const hardTimer = setTimeout(() => {
	try {
		child.kill("SIGKILL");
	} catch {}
}, Math.max(1000, opts.deadline * 1000 + 15_000));

try {
	await run();
} catch (err) {
	record("driver-crash", false, String(err && err.stack ? err.stack.split("\n")[0] : String(err)));
	failFrom("driver-crash", "driver threw");
} finally {
	clearTimeout(hardTimer);
	try {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	} catch {}
}

const pass = !anyFailed && recorded.size === CHECK_ORDER.length;
console.log(`rpc-driver: ${pass ? "PASS" : "FAIL"}`);
process.exit(pass ? 0 : 1);
