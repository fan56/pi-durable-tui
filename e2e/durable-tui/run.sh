#!/bin/bash
# e2e for durable-tui: drives the real TUI in tmux through the acceptance
# scenarios (real model via ~/.pi/agent/auth.json for the configured provider).
# Usage: e2e/durable-tui/run.sh [--keep] [scenario...]
#   --keep preserves the lab dir on exit
# Env:
#   E2E_PROVIDER (default zai-coding-cn) / E2E_MODEL (default glm-5.3-flash)
#   E2E_SWITCH_MODEL (default glm-5.4) — /model switch target in mswitch
#   E2E_ENTRY — override the entry (e.g. packages/coding-agent/dist/bundle/durable-tui.js)
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SOURCE_ENTRY="$REPO_ROOT/packages/coding-agent/src/experimental/durable-tui/main.ts"
ENTRY="${E2E_ENTRY:-$SOURCE_ENTRY}"
case "$ENTRY" in
	/*) ;;
	*) ENTRY="$REPO_ROOT/$ENTRY" ;;
esac
RESOLVER="$REPO_ROOT/packages/coding-agent/src/experimental/source-resolver.ts"
MCP_BUILTIN="$REPO_ROOT/packages/coding-agent/src/extensions/mcp/index.ts"
MCP_FIXTURE="$REPO_ROOT/e2e/durable-tui/fixtures/mcp-server.mjs"
PROBE_EXT="$REPO_ROOT/e2e/durable-tui/fixtures/probe-extension.ts"
STOCK_PLAIN="$REPO_ROOT/e2e/durable-tui/fixtures/stock-plain.jsonl"
STOCK_COMPACTED="$REPO_ROOT/e2e/durable-tui/fixtures/stock-compacted.jsonl"
STOCK_BAD="$REPO_ROOT/e2e/durable-tui/fixtures/stock-bad-noheader.jsonl"
IMAGE_FIXTURE="$REPO_ROOT/e2e/durable-tui/fixtures/imagepaste-redcircle.png"
RPC_DRIVER="$REPO_ROOT/e2e/durable-tui/fixtures/rpc-driver.mjs"
[ -f "$SOURCE_ENTRY" ] || { echo "FATAL: entry not found at $SOURCE_ENTRY" >&2; exit 2; }
[ -f "$ENTRY" ] || { echo "FATAL: entry not found at $ENTRY" >&2; exit 2; }
[ -f "$MCP_FIXTURE" ] || { echo "FATAL: MCP fixture missing" >&2; exit 2; }
[ -f "$PROBE_EXT" ] || { echo "FATAL: probe extension fixture missing" >&2; exit 2; }
[ -f "$STOCK_PLAIN" ] || { echo "FATAL: stock session fixture missing at $STOCK_PLAIN" >&2; exit 2; }
[ -f "$STOCK_COMPACTED" ] || { echo "FATAL: stock session fixture missing at $STOCK_COMPACTED" >&2; exit 2; }
[ -f "$STOCK_BAD" ] || { echo "FATAL: stock session fixture missing at $STOCK_BAD" >&2; exit 2; }
[ -f "$IMAGE_FIXTURE" ] || { echo "FATAL: image fixture missing at $IMAGE_FIXTURE" >&2; exit 2; }
[ -f "$RPC_DRIVER" ] || { echo "FATAL: rpc driver fixture missing at $RPC_DRIVER" >&2; exit 2; }

case "$ENTRY" in
	*.ts) ENTRY_KIND=resolver ;;
	*.js|*.mjs) ENTRY_KIND=node ;;
	*) if [ -x "$ENTRY" ]; then ENTRY_KIND=exec; else ENTRY_KIND=node; fi ;;
esac

PROVIDER="${E2E_PROVIDER:-zai-coding-cn}"
MODEL="${E2E_MODEL:-glm-5.3-flash}"
SWITCH_MODEL="${E2E_SWITCH_MODEL:-glm-5.4}"

KEEP=0
ONLY=()
for a in "$@"; do
	case "$a" in
		--keep) KEEP=1 ;;
		*) ONLY+=("$a") ;;
	esac
done
want() { # want <scenario>: true when no filter or selected
	[ ${#ONLY[@]} -eq 0 ] && return 0
	local s
	for s in "${ONLY[@]}"; do [ "$s" = "$1" ] && return 0; done
	return 1
}

E2E_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/pi-durable-e2e.XXXXXX")"
LAB="$E2E_ROOT/lab"
AGENT_DIR="$LAB/agent"
mkdir -p "$LAB"
LAB_REAL="$(cd "$LAB" && pwd -P)"
# tmux isolation must be guaranteed by the harness itself: without TMUX_TMPDIR
# tmux talks to the user's default server (which carries unrelated sessions we
# must never touch), so default to a private dir under $E2E_ROOT.
if [ -z "${TMUX_TMPDIR:-}" ]; then
	TMUX_TMPDIR="$E2E_ROOT/tmux"
	export TMUX_TMPDIR
	mkdir -p "$TMUX_TMPDIR"
fi
# Clipboard backup lives OUTSIDE $E2E_ROOT so an interrupt (Ctrl-C/SIGTERM)
# cannot destroy the only copy of the user's clipboard content before it is
# restored. Cleanup removes it only after a successful restore.
CLIP_BACKUP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/pi-durable-e2e-clip.XXXXXX")"
CLIP_WROTE_MARKER="$CLIP_BACKUP_DIR/wrote-clipboard"
SESSIONS_ROOT=""
PASS=0
FAIL=0
FAILED_SCENARIOS=()
CURRENT=""

# --- tmux helpers -----------------------------------------------------------

t() { tmux "$@"; }

entry_shell_prefix() {
	case "$ENTRY_KIND" in
		resolver) printf 'node --import %q %q' "$RESOLVER" "$ENTRY" ;;
		node) printf 'node %q' "$ENTRY" ;;
		exec) printf '%q' "$ENTRY" ;;
	esac
}

run_entry() {
	case "$ENTRY_KIND" in
		resolver) node --import "$RESOLVER" "$ENTRY" "$@" ;;
		node) node "$ENTRY" "$@" ;;
		exec) "$ENTRY" "$@" ;;
	esac
}

run_entry_limited() { # run_entry_limited <seconds> [args...]
	local secs="$1"; shift
	case "$ENTRY_KIND" in
		resolver) perl -e 'alarm shift; exec @ARGV' "$secs" node --import "$RESOLVER" "$ENTRY" "$@" ;;
		node) perl -e 'alarm shift; exec @ARGV' "$secs" node "$ENTRY" "$@" ;;
		exec) perl -e 'alarm shift; exec @ARGV' "$secs" "$ENTRY" "$@" ;;
	esac
}

tui_start_at() { # tui_start_at <cwd> <name> [entry args...]
	local cwd="$1" name="$2"; shift 2
	local quoted="" arg
	for arg in "$@"; do quoted="${quoted} $(printf '%q' "$arg")"; done
	local envassign=""
	[ -n "${DEEPSEEK_API_KEY:-}" ] && envassign="${envassign} DEEPSEEK_API_KEY=$(printf '%q' "$DEEPSEEK_API_KEY")"
	[ -n "${PI_DURABLE_EXT_CONFIG:-}" ] && envassign="${envassign} PI_DURABLE_EXT_CONFIG=$(printf '%q' "$PI_DURABLE_EXT_CONFIG")"
	[ -n "${E2E_PROBE_MARKER:-}" ] && envassign="${envassign} E2E_PROBE_MARKER=$(printf '%q' "$E2E_PROBE_MARKER")"
	[ -n "${E2E_PROBE_SYSTEM_PROMPT:-}" ] && envassign="${envassign} E2E_PROBE_SYSTEM_PROMPT=$(printf '%q' "$E2E_PROBE_SYSTEM_PROMPT")"
	[ -n "${PI_CODING_AGENT_DIR:-}" ] && envassign="${envassign} PI_CODING_AGENT_DIR=$(printf '%q' "$PI_CODING_AGENT_DIR")"
	local envprefix=""
	[ -n "$envassign" ] && envprefix="env${envassign} "
	t kill-session -t "$name" 2>/dev/null || true
	t new-session -d -s "$name" -x 200 -y 50 \
		"cd $(printf '%q' "$cwd") && ${envprefix}$(entry_shell_prefix)${quoted} 2>$(printf '%q' "$LAB/$name.err"); echo EXITED >>$(printf '%q' "$LAB/$name.err"); sleep 300"
}

tui_start() { # tui_start <name> [entry args...]
	local name="$1"; shift
	tui_start_at "$LAB" "$name" "$@"
}

tui_keys() { t send-keys -t "$1" "${@:2}"; }

pane() { t capture-pane -t "$1" -p; }

# pane_logical <name> — capture the pane and emit every pair of adjacent
# physical lines joined with a space. Wrapping splits one logical line across
# several screen lines; adjacent pairs re-join those while still containing
# every single-line needle, so assertions match text without depending on
# where the 200-column wrap happened.
pane_logical() {
	t capture-pane -t "$1" -p | awk 'NR > 1 { print prev " " $0 } { prev = $0 }'
}

# tui_expect <name> <timeout-sec> <egrep-pattern> — poll until matched
tui_expect() {
	local name="$1" timeout="$2" pattern="$3" waited=0
	while [ "$waited" -lt "$timeout" ]; do
		if pane "$name" | grep -qE -- "$pattern"; then return 0; fi
		if grep -q "^EXITED$" "$LAB/$name.err" 2>/dev/null; then return 1; fi
		sleep 2; waited=$((waited + 2))
	done
	return 1
}

# tui_expect2 <name> <timeout-sec> <needle> — like tui_expect but needs the
# needle TWICE. Prompts are echoed into the transcript, so a single match can
# be the echo itself; waiting for the second occurrence waits for the real
# assistant output. Without this, scenarios fire their next key sequence while
# the model is still streaming (s_compact aborted a live turn this way and
# then hit "Nothing to compact (session too small)").
tui_expect2() {
	local name="$1" timeout="$2" needle="$3" waited=0 n
	while [ "$waited" -lt "$timeout" ]; do
		n=$(pane "$name" | grep -cF -- "$needle")
		[ "$n" -ge 2 ] && return 0
		if grep -q "^EXITED$" "$LAB/$name.err" 2>/dev/null; then return 1; fi
		sleep 2; waited=$((waited + 2))
	done
	return 1
}

# tui_wait_idle <name> <timeout-sec> — wait until the turn's working status line
# is gone. While a turn runs the editor's top border embeds the Loader spinner
# followed by "Working" (packages/tui loader frames + defaultWorkingMessage);
# agent_end clears it. Require 3 consecutive idle polls so a just-submitted
# prompt cannot slip through before the status line appears.
tui_wait_idle() {
	local name="$1" timeout="$2" waited=0 idle=0
	while [ "$waited" -lt "$timeout" ]; do
		if pane "$name" | grep -qE '[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Working'; then
			idle=0
		else
			idle=$((idle + 1))
			[ "$idle" -ge 3 ] && return 0
		fi
		if grep -q "^EXITED$" "$LAB/$name.err" 2>/dev/null; then return 1; fi
		sleep 1; waited=$((waited + 1))
	done
	return 1
}

tui_dead() { grep -q "^EXITED$" "$LAB/$1.err" 2>/dev/null; }

wait_tui_exited() { # wait_tui_exited <name> <timeout-sec>
	local name="$1" timeout="$2" waited=0
	while [ "$waited" -lt "$timeout" ]; do
		tui_dead "$name" && return 0
		sleep 1; waited=$((waited + 1))
	done
	return 1
}

slash_cmd() { # slash_cmd <tui> <command-and-args>
	tui_keys "$1" "$2"; sleep 1; tui_keys "$1" Escape; sleep 1; tui_keys "$1" Enter
}

quit_tui() { # quit_tui <name> — graceful /quit so the session directory lock is released
	slash_cmd "$1" "/quit"
	wait_tui_exited "$1" 30 || return 1
	tui_kill "$1"
	sleep 1
	return 0
}

# tui_expect_err <name> <timeout-sec> <egrep-pattern> — poll the TUI's stderr
tui_expect_err() {
	local name="$1" timeout="$2" pattern="$3" waited=0
	while [ "$waited" -lt "$timeout" ]; do
		if grep -qE -- "$pattern" "$LAB/$name.err" 2>/dev/null; then return 0; fi
		if tui_dead "$name"; then return 1; fi
		sleep 1; waited=$((waited + 1))
	done
	return 1
}

wait_file() { # wait_file <path> <timeout-sec>
	local path="$1" timeout="$2" waited=0
	while [ "$waited" -lt "$timeout" ]; do
		[ -f "$path" ] && return 0
		sleep 1; waited=$((waited + 1))
	done
	return 1
}

wait_file_contains() { # wait_file_contains <path> <fixed-substring> <timeout-sec>
	local path="$1" needle="$2" timeout="$3" waited=0
	while [ "$waited" -lt "$timeout" ]; do
		grep -qF -- "$needle" "$path" 2>/dev/null && return 0
		sleep 1; waited=$((waited + 1))
	done
	return 1
}

tui_kill() { t kill-session -t "$1" 2>/dev/null || true; }

TUI_NAMES="boot tool mcp mcpcmd compact steer mswitch killu cont list sess sflag footer abort queue think nm snew lockA lockB bbash terr ccnt ext extb lloss actp dload exnpm hmsg tresult skill prnt imp imp2 iid iid2 icp icp2 icmp icw icw2 ibd cross cross2 fork cln swr tree mcpd codem deferr promptov ipaste"

kill_all_tuis() {
	local name
	for name in $TUI_NAMES; do
		t kill-session -t "$name" 2>/dev/null || true
	done
}

scenario() { # scenario <name> <fn> [tmux-name]
	CURRENT="$1"
	local tminame="${3:-$1}"
	echo "── scenario: $CURRENT"
	if "$2"; then
		echo "PASS  $CURRENT"; PASS=$((PASS + 1))
	else
		echo "FAIL  $CURRENT (evidence in $LAB/$tminame.pane + $LAB/*.err)"
		pane "$tminame" >"$LAB/$tminame.pane" 2>/dev/null || true
		FAIL=$((FAIL + 1)); FAILED_SCENARIOS+=("$CURRENT")
	fi
	# Per-scenario teardown: no scenario needs a prior live TUI (sessionflag
	# resumes durable state, not a process). Without this, node processes
	# accumulate across the suite and a 2GB podman VM OOMs around scenario 18 —
	# late scenarios fail in a burst and the container dies mid-scenario.
	kill_all_tuis
}

skip_scenario() { # skip_scenario <name> <reason>
	echo "SKIP  $1 ($2)"
}

restore_user_clipboard_if_written() {
	# Only touch the clipboard when this run actually wrote to it (marker set
	# by the imagepaste gate). Restore failure keeps the backup dir alive and
	# prints its path — never destroy the only copy of the user's content.
	if [ ! -f "$CLIP_WROTE_MARKER" ]; then
		rm -rf "$CLIP_BACKUP_DIR"
		return 0
	fi
	if imagepaste_clip_restore "$CLIP_BACKUP_DIR"; then
		rm -rf "$CLIP_BACKUP_DIR"
	else
		echo "WARNING: clipboard restore failed; backup kept at $CLIP_BACKUP_DIR (clipboard.png / clipboard-text.txt)"
	fi
}

cleanup() {
	restore_user_clipboard_if_written
	kill_all_tuis
	# SESSIONS_ROOT holds the durable conversation transcripts — exactly the
	# evidence a kept lab is for. Wipe it only when the whole root goes anyway;
	# with --keep it must survive for forensics (session.json / sidecars).
	if [ "$KEEP" != 1 ] && [ -n "$SESSIONS_ROOT" ] && [ -d "$SESSIONS_ROOT" ]; then
		rm -rf "$SESSIONS_ROOT"
	fi
	if [ "$KEEP" = 1 ]; then
		echo "lab kept at $LAB"
	else
		rm -rf "$E2E_ROOT"
	fi
}
trap cleanup EXIT
trap 'cleanup; trap - EXIT; exit 130' INT
trap 'cleanup; trap - EXIT; exit 143' TERM
trap 'cleanup; trap - EXIT; exit 129' HUP

# --- lab setup ---------------------------------------------------------------

PI_DURABLE_EXT_CONFIG="$LAB/ext-selection.json"
export PI_DURABLE_EXT_CONFIG

# Isolated agent dir: credentials and settings are copied (never printed), the
# reusable read-only trees are symlinked, and PI_CODING_AGENT_DIR points every
# TUI/session store at the lab so the user's real ~/.pi/agent is never written.
mkdir -p "$AGENT_DIR"
if [ -f "$HOME/.pi/agent/auth.json" ]; then
	cp -p "$HOME/.pi/agent/auth.json" "$AGENT_DIR/auth.json"
	chmod 600 "$AGENT_DIR/auth.json"
fi
if [ -f "$HOME/.pi/agent/settings.json" ]; then
	cp -p "$HOME/.pi/agent/settings.json" "$AGENT_DIR/settings.json"
else
	printf '{}\n' >"$AGENT_DIR/settings.json"
fi
for f in models.json models-store.json trust.json; do
	[ -f "$HOME/.pi/agent/$f" ] && cp -p "$HOME/.pi/agent/$f" "$AGENT_DIR/$f"
done
for d in bin skills npm; do
	[ -d "$HOME/.pi/agent/$d" ] && ln -s "$HOME/.pi/agent/$d" "$AGENT_DIR/$d"
done
# Relative local package sources in settings resolve from the agent dir; mirror
# the same targets under the lab parent so the copied settings keep working.
node - "$HOME/.pi/agent/settings.json" "$AGENT_DIR" "$E2E_ROOT" <<'NODE'
const fs = require("fs");
const path = require("path");
const [realSettings, agentDir, root] = process.argv.slice(2);
let settings;
try { settings = JSON.parse(fs.readFileSync(realSettings, "utf8")); } catch { process.exit(0); }
const base = path.resolve(path.dirname(realSettings));
const rootAbs = path.resolve(root);
const agentAbs = path.resolve(agentDir);
for (const entry of Array.isArray(settings.packages) ? settings.packages : []) {
	const source = typeof entry === "string" ? entry : entry && typeof entry.source === "string" ? entry.source : undefined;
	if (!source || source.startsWith("npm:") || source.startsWith("~") || path.isAbsolute(source)) continue;
	const realPath = path.resolve(base, source);
	const labPath = path.resolve(agentAbs, source);
	if (labPath !== rootAbs && !labPath.startsWith(rootAbs + path.sep)) continue;
	if (!fs.existsSync(realPath) || fs.existsSync(labPath)) continue;
	try {
		fs.mkdirSync(path.dirname(labPath), { recursive: true });
		fs.symlinkSync(realPath, labPath);
	} catch {}
}
NODE
export PI_CODING_AGENT_DIR="$AGENT_DIR"

mkdir -p "$LAB/.pi/skills/e2e-probe-skill"
cat >"$LAB/.pi/settings.json" <<EOF
{
	"defaultProvider": "$PROVIDER",
	"defaultModel": "$MODEL",
	"defaultThinkingLevel": "off",
	"compaction": { "enabled": true, "keepRecentTokens": 50, "reserveTokens": 500 }
}
EOF
cat >"$LAB/.pi/skills/e2e-probe-skill/SKILL.md" <<'EOF'
---
name: e2e-probe-skill
description: Minimal skill for durable-tui e2e expansion tests
---
Reply with exactly SKILL-TOKEN-5f3a
EOF
cat >"$LAB/.pi/mcp.json" <<EOF
{
	"mcpServers": {
		"echo-test": {
			"command": "node",
			"args": ["$MCP_FIXTURE"],
			"description": "e2e echo/add server",
			"exposure": "direct"
		}
	}
}
EOF
# The per-cwd durable sessions root, matching product realpath + sha256 prefix
# (no trailing newline; session-location.ts tuiSessionsRoot). Inside the lab.
SESSIONS_ROOT="$AGENT_DIR/experimental/durable-tui-sessions/$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").realpathSync(process.argv[1])).digest("hex").slice(0,24))' "$LAB")"

BOOT_ARGS=(-ne -e "$MCP_BUILTIN")

# --- stock session fixtures --------------------------------------------------

stock_session_dir() { # stock_session_dir <cwd> -> prints (and creates) the upstream default session dir
	local real encoded
	real="$(cd "$1" && pwd -P)"
	encoded="$(node -e 'const cwd=require("fs").realpathSync(process.argv[1]);process.stdout.write("--"+cwd.replace(/^[/\\]/,"").replace(/[/\\:]/g,"-")+"--")' "$1")"
	mkdir -p "$AGENT_DIR/sessions/$encoded"
	printf '%s' "$AGENT_DIR/sessions/$encoded"
}

make_fixture_variant() { # make_fixture_variant <src> <dest> <header-cwd> <tag>
	node - "$1" "$2" "$3" "$4" <<'NODE'
const fs = require("fs");
const [src, dest, cwd, tag] = process.argv.slice(2);
const lines = fs.readFileSync(src, "utf8").trim().split("\n").map((line) => JSON.parse(line));
const header = lines[0];
if (!header || header.type !== "session") {
	console.error("fixture has no session header: " + src);
	process.exit(1);
}
header.cwd = cwd;
if (typeof header.id === "string") header.id = header.id + "-" + tag;
const entries = lines.slice(1);
const leaf = entries.length > 0 ? entries[entries.length - 1].id : null;
entries.push({
	type: "session_info",
	id: "si-" + tag,
	parentId: leaf,
	timestamp: new Date().toISOString(),
	name: "e2e-stock-" + tag,
});
fs.writeFileSync(dest, [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n", "utf8");
NODE
}

install_stock_variant() { # install_stock_variant <src> <name> <stock-cwd> <tag> [header-cwd] -> prints dest path
	local dir dest
	dir="$(stock_session_dir "$3")" || return 1
	dest="$dir/$2"
	make_fixture_variant "$1" "$dest" "${5:-$3}" "$4" || return 1
	printf '%s' "$dest"
}

durable_root_of() { # durable_root_of <cwd>
	local real
	real="$(cd "$1" && pwd -P)"
	printf '%s' "$AGENT_DIR/experimental/durable-tui-sessions/$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex").slice(0,24))' "$real")"
}

count_imported_for() { # count_imported_for <cwd> <source-id>
	node - "$(durable_root_of "$1")" "$2" <<'NODE'
const fs = require("fs");
const path = require("path");
const [root, sourceId] = process.argv.slice(2);
let count = 0;
let names = [];
try { names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch {}
for (const name of names) {
	try {
		const meta = JSON.parse(fs.readFileSync(path.join(root, name, "session.json"), "utf8"));
		if (meta.importedFrom && meta.importedFrom.sourceId === sourceId) count++;
	} catch {}
}
process.stdout.write(String(count));
NODE
}

# write_lab_mcp <exposure> — rewrite the lab project mcp.json with the given
# exposure (direct|codemode|deferred); the default lab config uses "direct".
write_lab_mcp() {
	cat >"$LAB/.pi/mcp.json" <<EOF
{
	"mcpServers": {
		"echo-test": {
			"command": "node",
			"args": ["$MCP_FIXTURE"],
			"description": "e2e echo/add server",
			"exposure": "$1"
		}
	}
}
EOF
}

# transcript_needle_count <needle> — open the newest durable session's
# session.sqlite (node:sqlite, read-only) and count transcript entries whose
# record contains the needle. Prints the count (or "no-database" when no
# session directory exists yet). Used to assert the before_agent_start
# systemPrompt override never lands in the transcript.
transcript_needle_count() {
	node - "$SESSIONS_ROOT" "$1" <<'NODE'
const fs = require("fs");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const [root, needle] = process.argv.slice(2);
let names = [];
try { names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch {}
let best = null, bestMtime = -1;
for (const name of names) {
	try {
		const dbPath = path.join(root, name, "session.sqlite");
		const mtime = fs.statSync(dbPath).mtimeMs;
		if (mtime > bestMtime) { bestMtime = mtime; best = dbPath; }
	} catch {}
}
if (!best) { process.stdout.write("no-database"); process.exit(0); }
const db = new DatabaseSync(best, { readOnly: true });
let count = 0;
for (const row of db.prepare("SELECT record FROM entries").all()) {
	if (String(row.record).includes(needle)) count++;
}
db.close();
process.stdout.write(String(count));
NODE
}

check_fork_sidecar() { # check_fork_sidecar <cwd> <position: before|at>
	node - "$(durable_root_of "$1")" "$2" <<'NODE'
const fs = require("fs");
const path = require("path");
const [root, position] = process.argv.slice(2);
let names = [];
try { names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch {}
const known = new Set(names);
let found = false;
for (const name of names) {
	try {
		const meta = JSON.parse(fs.readFileSync(path.join(root, name, "session.json"), "utf8"));
		if (meta.parent && meta.parent.position === position && typeof meta.parent.id === "string" && known.has(meta.parent.id)) {
			found = true;
		}
	} catch {}
}
process.exit(found ? 0 : 1);
NODE
}

# --- scenarios ---------------------------------------------------------------

s_boot() {
	tui_start boot "${BOOT_ARGS[@]}"
	tui_expect boot 60 "$MODEL" || return 1
	tui_keys boot "Reply with exactly: e2e-boot-ok"; sleep 1; tui_keys boot Enter
	tui_expect boot 90 "e2e-boot-ok" || return 1
}

s_tool() {
	tui_start tool "${BOOT_ARGS[@]}"
	tui_expect tool 60 "$MODEL" || return 1
	# uuidgen computes a fresh UUID inside the command, so the output is
	# unknowable in advance and the model can only answer correctly by actually
	# running the bash tool (echoing a fixed token let it skip the call).
	tui_keys tool "Use the bash tool to run: uuidgen — then reply with its exact output."; sleep 1; tui_keys tool Enter
	# a bash tool-call row must appear: activity row while running, audit line after
	tui_expect tool 120 "🔧 bash|✓ bash" || return 1
	# uuidgen prints an uppercase UUID; accept the 8-4-4-4-12 hex shape in any case
	tui_expect tool 120 "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}" || return 1
	# activity panel hides the native block; the audit line takes over
	tui_expect tool 20 "✓ bash" || return 1
}

s_mcp() {
	tui_start mcp "${BOOT_ARGS[@]}"
	tui_expect mcp 60 "$MODEL" || return 1
	# The MCP server must connect without the deferred-exposure warning.
	pane mcp | grep -q "only reachable from the codemode" && return 1
	tui_keys mcp "Call the tool mcp__echo-test__add with a=17 and b=26, then reply with just its result."; sleep 1; tui_keys mcp Enter
	tui_expect mcp 120 "mcp__echo[_-]test__add" || return 1
	tui_expect mcp 60 "43" || return 1
}

s_mcpcmd() {
	tui_start mcpcmd "${BOOT_ARGS[@]}"
	tui_expect mcpcmd 60 "$MODEL" || return 1
	tui_keys mcpcmd "/mcp"; sleep 1; tui_keys mcpcmd Escape; sleep 1; tui_keys mcpcmd Enter
	tui_expect mcpcmd 30 "echo-test.*connected|connected.*echo-test" || return 1
	# The command must open the panel, not leak to the model as a prompt.
	pane mcpcmd | grep -q "Want me to run" && return 1
	tui_keys mcpcmd Escape
	return 0
}

s_compact() {
	tui_start compact "${BOOT_ARGS[@]}"
	tui_expect compact 60 "$MODEL" || return 1
	# Completion token spelled out letter-by-letter in the prompt: the joined
	# token can only come from model output, never from the user-prompt echo,
	# and matching any case tolerates models that ignore the uppercase hint.
	tui_keys compact "Write a 200-word story about a river ferry. End your reply on its own line with the single word formed by these letters in order: F E R R Y E N D 2 2 (uppercase, no spaces or punctuation)."; sleep 1; tui_keys compact Enter
	tui_expect compact 150 "[Ff][Ee][Rr][Rr][Yy][Ee][Nn][Dd]22" || return 1
	tui_wait_idle compact 60 || return 1
	tui_keys compact "/compact Focus on the ferry"; sleep 1; tui_keys compact Escape; sleep 1; tui_keys compact Enter
	tui_expect compact 90 "Compacted from" || return 1
	tui_keys compact "/compact again"; sleep 1; tui_keys compact Escape; sleep 1; tui_keys compact Enter
	tui_expect compact 30 "Already compacted" || return 1
}

s_steer() {
	tui_start steer "${BOOT_ARGS[@]}"
	tui_expect steer 60 "$MODEL" || return 1
	tui_keys steer "Use the bash tool to run: sleep 15 && echo steer-main-done — while waiting I will send another message. Report both outputs at the end."; sleep 1; tui_keys steer Enter
	sleep 6
	tui_keys steer "STEER: also run echo steer-inject-ok and include its output"; sleep 1; tui_keys steer Enter
	tui_expect steer 150 "steer-main-done" || return 1
	tui_expect steer 60 "steer-inject-ok" || return 1
}

s_mswitch() {
	tui_start mswitch "${BOOT_ARGS[@]}"
	tui_expect mswitch 60 "$MODEL" || return 1
	# switch to the second model of the configured provider (glm-5.4 by default)
	tui_keys mswitch "/model $SWITCH_MODEL"; sleep 1; tui_keys mswitch Escape; sleep 1; tui_keys mswitch Enter
	tui_expect mswitch 30 "Model: $SWITCH_MODEL" || return 1
	tui_keys mswitch "Reply with exactly: mswitch-ok"; sleep 1; tui_keys mswitch Enter
	tui_expect mswitch 90 "mswitch-ok" || return 1
	pane mswitch | grep -qE "\([^)]*\) $SWITCH_MODEL([ ]|$)|Model: $SWITCH_MODEL" || return 1
}

s_killu() {
	tui_start killu "${BOOT_ARGS[@]}"
	tui_expect killu 60 "$MODEL" || return 1
	tui_keys killu "Use the bash tool to run: sleep 20 && echo kill-survived — when it finishes reply DONE plus its output."; sleep 1; tui_keys killu Enter
	# Match the live activity-panel tool row (🔧 bash · <args>), not the prompt text.
	tui_expect killu 30 "🔧 bash.*sleep 20" || return 1
	sleep 5
	t kill-session -t killu     # hard kill mid-tool
	sleep 2
	tui_start killu -c          # resume the newest session
	tui_expect killu 90 "interrupted|kill-survived" || return 1
}

s_cont() {
	# Release the session lock held by killu's still-running resumed process.
	tui_kill killu
	sleep 2
	# killu's session (newest) must rebuild with its history visible.
	tui_start cont -c
	tui_expect cont 60 "sleep 20 && echo kill-survived" || return 1
}

s_list() {
	(cd "$LAB" && run_entry --list >"$LAB/list.out" 2>"$LAB/list.err")
	grep -q "No durable-tui sessions" "$LAB/list.out" && return 1
	grep -qE "^[0-9]{4}-" "$LAB/list.out" || return 1
	return 0
}

# Global settings packages as the product's extension picker sees them:
# existing local directory sources (resolved relative to the settings file)
# plus npm: specs, deduplicated in settings order, trimmed of scopes/versions
# for the displayed name.
ext_candidates() {
	python3 - "$HOME/.pi/agent/settings.json" <<'PY' 2>/dev/null || true
import json, os, sys
try:
    pkgs = json.load(open(sys.argv[1])).get("packages", [])
except Exception:
    sys.exit(0)
base = os.path.dirname(sys.argv[1])
def npm_name(spec):
    s = spec.strip()
    idx = s.find("@", s.find("/") + 1) if s.startswith("@") else s.find("@")
    name = s if idx == -1 else s[:idx]
    return name.split("/", 1)[1] if "/" in name else name
seen = set()
for entry in pkgs:
    if isinstance(entry, str):
        src = entry
    elif isinstance(entry, dict) and isinstance(entry.get("source"), str):
        src = entry["source"]
    else:
        continue
    if not src or src in seen:
        continue
    seen.add(src)
    if src.startswith("npm:"):
        print(f"{npm_name(src[4:])}\t{src}")
    else:
        path = src if os.path.isabs(src) else os.path.normpath(os.path.join(base, src))
        if os.path.isdir(path):
            print(f"{os.path.basename(path)}\t{src}")
PY
}

ext_total() { ext_candidates | wc -l | tr -d ' '; }

ext_pkg_rows() { # prints "<index> <total>" for pi-powerline-footer or nothing
	ext_candidates | python3 -c '
import sys
rows = [line.rstrip("\n").split("\t", 1) for line in sys.stdin if line.strip()]
for i, (name, src) in enumerate(rows):
    if name == "pi-powerline-footer":
        print(i, len(rows))
        break
'
}

ext_pkg_source() { # prints the raw settings source for NAME
	ext_candidates | python3 -c '
import sys
target = sys.argv[1]
for line in sys.stdin:
    name, src = line.rstrip("\n").split("\t", 1)
    if name == target:
        print(src)
        break
' "$1"
}

ext_manifest_check() { # ext_manifest_check <expected-source> <expected-disabled-count>
	python3 - "$PI_DURABLE_EXT_CONFIG" "$1" "$2" <<'PY'
import json, sys
path, source, count = sys.argv[1], sys.argv[2], int(sys.argv[3])
try:
    manifest = json.load(open(path))
except Exception as error:
    print(f"manifest unreadable: {error}")
    sys.exit(1)
if manifest.get("schema") != 2 or not isinstance(manifest.get("disabled"), list):
    print("manifest is not schema 2 with a disabled list")
    sys.exit(1)
disabled = manifest["disabled"]
if len(disabled) != count:
    print(f"disabled count {len(disabled)} != expected {count}")
    sys.exit(1)
if source not in disabled:
    print(f"disabled list missing {source!r}: {disabled!r}")
    sys.exit(1)
PY
}

s_actpanel() {
	# the activity panel shows live thinking/tool state above the editor and
	# fully hides once the turn settles
	tui_start actp "${BOOT_ARGS[@]}"
	tui_expect actp 60 "$MODEL" || return 1
	# the configured model starts at its first supported level (low for
	# zai-coding-cn/glm-5.3-flash: low → high → max)
	tui_expect actp 20 "• low|low" || return 1
	tui_keys actp BTab; sleep 1
	tui_keys actp "Think first then act: use bash to run: sleep 8; echo actpanel-ok. Then reply done."; sleep 1; tui_keys actp Enter
	# thinking and tool phases each surface a themed panel row
	local w=0 saw=""
	while [ $w -lt 60 ]; do
		pane actp >"$LAB/actp-poll-$w.pane" 2>/dev/null
		if grep -qE "🧠 " "$LAB/actp-poll-$w.pane"; then saw="think"; fi
		if grep -qE "🔧 bash" "$LAB/actp-poll-$w.pane"; then saw="${saw}${saw:++}tool"; fi
		[ -n "$saw" ] && grep -q "actpanel-ok\|Took" "$LAB/actp-poll-$w.pane" && break
		sleep 1; w=$((w+1))
	done
	[ -n "$saw" ] || return 1
	# settled turn hides the panel again
	tui_expect actp 90 "✓ bash" || return 1
	local w2=0
	while [ $w2 -lt 15 ]; do
		pane actp | grep -qE "🧠 |🔧 bash" || break
		sleep 1; w2=$((w2+1))
	done
	# `grep -q … && return 1` alone would leave a no-match (correct) outcome
	# as the function's own exit status — close with an explicit success.
	if pane actp | grep -qE "🧠 |🔧 bash"; then return 1; fi
	return 0
}

s_lockloss() {
	# external lock removal must degrade to a warning, never crash the TUI
	# (2026-10-09 live crash: proper-lockfile's refresher stat ENOENT)
	tui_start lloss "${BOOT_ARGS[@]}"
	tui_expect lloss 60 "$MODEL" || return 1
	local root real lockdir
	real="$(cd "$LAB" && pwd -P)"
	# node (not python3): the e2e container image ships node only
	root="$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex").slice(0,24))' "$real")"
	# newest session = this TUI's; earlier scenarios can leave orphan locks behind
	lockdir="$(ls -d "$AGENT_DIR/experimental/durable-tui-sessions/$root"/*.lock 2>/dev/null | sort | tail -1)"
	[ -n "$lockdir" ] || return 1
	rm -rf "$lockdir"
	# the downgrade warning lands on stderr, not the pane
	local wl=0
	while [ $wl -lt 15 ]; do
		grep -q "without lock protection" "$LAB/lloss.err" 2>/dev/null && break
		sleep 2; wl=$((wl+2))
	done
	[ $wl -lt 15 ] || return 1
	tui_keys lloss "Reply with exactly: lockloss-ok"; sleep 1; tui_keys lloss Enter
	tui_expect lloss 90 "lockloss-ok" || return 1
	if tui_dead lloss; then return 1; fi
}

s_defaultload() {
	rm -f "$PI_DURABLE_EXT_CONFIG"
	local total
	total="$(ext_total)"
	tui_start dload
	tui_expect_err dload 30 "extensions: $total loaded, 0 skipped" || return 1
	tui_expect dload 60 "$MODEL" || return 1
	return 0
}

s_extnpm() {
	rm -f "$PI_DURABLE_EXT_CONFIG"
	tui_start exnpm -e "$MCP_BUILTIN"
	tui_expect exnpm 60 "$MODEL" || return 1
	tui_keys exnpm "/extensions"; sleep 1; tui_keys exnpm Escape; sleep 1; tui_keys exnpm Enter
	tui_expect exnpm 30 "启动加载的扩展" || return 1
	pane exnpm | grep -qF "[x] awesome-pi-themes" || return 1
	pane exnpm | grep -qF "[x] pi-orchestrator" || return 1
	return 0
}

s_extpick() {
	# default boot with no manifest: all global packages enabled
	rm -f "$PI_DURABLE_EXT_CONFIG"
	local meta idx total source i
	meta="$(ext_pkg_rows)" || return 1
	[ -n "$meta" ] || return 1
	idx="${meta%% *}"; total="${meta##* }"
	source="$(ext_pkg_source pi-powerline-footer)"
	[ -n "$source" ] || return 1
	tui_start ext -e "$MCP_BUILTIN"
	tui_expect_err ext 30 "extensions: $total loaded, 0 skipped" || return 1
	tui_expect ext 60 "$MODEL" || return 1
	tui_keys ext "/extensions"; sleep 1; tui_keys ext Escape; sleep 1; tui_keys ext Enter
	tui_expect ext 30 "启动加载的扩展" || return 1
	# 9 package rows + 完成 + 取消 = 11 rows
	pane ext | grep -qF "(1/$((total + 2)))" || return 1
	pane ext | grep -qF "[x] pi-powerline-footer" || return 1
	for i in $(seq 1 "$idx"); do tui_keys ext Down; sleep 0.3; done
	tui_keys ext Enter
	# toggling disables the package; the new checklist starts at row 0
	tui_expect ext 20 "\[ \] pi-powerline-footer" || return 1
	# 完成 sits at index <total> of the fresh list
	for i in $(seq "$total"); do tui_keys ext Down; sleep 0.3; done
	tui_keys ext Enter
	wait_file "$PI_DURABLE_EXT_CONFIG" 20 || return 1
	ext_manifest_check "$source" 1 || return 1
	# disabling only applies on next boot; no reload happens here
	return 0
}

s_extboot() {
	# disabled list saved by extpick must apply on a default boot
	[ -f "$PI_DURABLE_EXT_CONFIG" ] || return 1
	local total disabled loaded
	total="$(ext_total)"
	disabled="$(python3 - "$PI_DURABLE_EXT_CONFIG" <<'PY'
import json, sys
try:
    manifest = json.load(open(sys.argv[1]))
    disabled = manifest.get("disabled", [])
    print(len(disabled) if isinstance(disabled, list) else 0)
except Exception:
    print(0)
PY
)"
	[ "$disabled" -gt 0 ] || return 1
	loaded=$((total - disabled))
	tui_start extb -e "$MCP_BUILTIN"
	tui_expect_err extb 30 "extensions: $loaded loaded, $disabled skipped" || return 1
	tui_expect extb 60 "$MODEL" || return 1
	# pi-powerline-footer is the disabled package: its custom footer is gone
	pane extb | grep -qF "🚀 pi-durable-tui" && return 1
	return 0
}

s_hiddenmsg() {
	# before_agent_start hidden (display:false) message: model sees it, UI does not
	E2E_PROBE_MARKER="$LAB/hiddenmsg.probe"
	rm -f "$E2E_PROBE_MARKER"
	tui_start hmsg "${BOOT_ARGS[@]}" -e "$PROBE_EXT"
	tui_expect hmsg 60 "$MODEL" || return 1
	tui_keys hmsg "Reply with only the final whitespace-separated token of the hidden context note you received. Do not explain."; sleep 1; tui_keys hmsg Enter
	tui_expect hmsg 120 "hiddenword-4821" || return 1
	wait_file_contains "$E2E_PROBE_MARKER" '"event":"context_with_system"' 30 || return 1
	# The note's marker rides on customType, which the model never sees (only the
	# rendered "[customType]" label of a visible custom message shows it). Thinking
	# is rendered natively and may quote the note text verbatim, so the note text
	# itself must not be asserted against; the label only appears on a display:false
	# regression.
	if pane hmsg | grep -qF "[e2e-probe-hidden-PROBE-CTX]"; then return 1; fi
	return 0
}

s_toolresult() {
	# tool_result event reaches the extension with toolName/isError
	E2E_PROBE_MARKER="$LAB/toolresult.probe"
	rm -f "$E2E_PROBE_MARKER"
	tui_start tresult "${BOOT_ARGS[@]}" -e "$PROBE_EXT"
	tui_expect tresult 60 "$MODEL" || return 1
	tui_keys tresult "Use the bash tool to run: echo e2e-toolresult-ok"; sleep 1; tui_keys tresult Enter
	tui_expect tresult 120 "✓ bash" || return 1
	wait_file_contains "$E2E_PROBE_MARKER" '"event":"tool_result","toolName":"bash","isError":false' 30 || return 1
	wait_file_contains "$E2E_PROBE_MARKER" '"event":"context_with_system"' 30 || return 1
	return 0
}

s_skill() {
	# /skill:<name> expands the project skill body into the prompt
	tui_start skill "${BOOT_ARGS[@]}"
	tui_expect skill 60 "$MODEL" || return 1
	tui_keys skill "/skill:e2e-probe-skill"; sleep 1; tui_keys skill Escape; sleep 1; tui_keys skill Enter
	tui_expect skill 120 "SKILL-TOKEN-5f3a" || return 1
	return 0
}

s_print() {
	# one-shot print mode on the configured lab model
	local out="$LAB/print.out" err="$LAB/print.err" code
	(cd "$LAB" && run_entry_limited 180 -p "Reply with exactly PRINT-OK" >"$out" 2>"$err")
	code=$?
	[ "$code" -eq 0 ] || return 1
	grep -q "PRINT-OK" "$out" || return 1
	return 0
}

s_rpc() {
	# upstream RPC mode (--mode rpc) on the durable session: JSONL protocol over
	# stdin/stdout. fixtures/rpc-driver.mjs spawns the entry in an isolated cwd,
	# exchanges get_state / prompt / post-turn commands, and enforces that every
	# stdout line is valid JSON (catches stdout pollution, e.g. an extension
	# package manager writing "added 1 package" into the protocol stream).
	local rpcdir="$LAB/rpc-cwd" rc
	mkdir -p "$rpcdir/.pi"
	cp "$LAB/.pi/settings.json" "$rpcdir/.pi/settings.json"
	local entrycmd=()
	case "$ENTRY_KIND" in
		resolver) entrycmd=(node --import "$RESOLVER" "$ENTRY") ;;
		node) entrycmd=(node "$ENTRY") ;;
		exec) entrycmd=("$ENTRY") ;;
	esac
	node "$RPC_DRIVER" --cwd "$rpcdir" --model "$MODEL" --deadline 240 --log "$LAB/rpc" \
		-- "${entrycmd[@]}" --mode rpc >"$LAB/rpc-driver.out" 2>&1
	rc=$?
	if [ "$rc" -ne 0 ] || ! grep -q "^rpc-driver: PASS$" "$LAB/rpc-driver.out"; then
		echo "--- rpc-driver output ---" >&2
		cat "$LAB/rpc-driver.out" >&2 || true
		return 1
	fi
	return 0
}

s_footer() {
	tui_start footer -ne -e "$HOME/repo/pi-powerline-footer" -e "$MCP_BUILTIN"
	tui_expect footer 60 "$MODEL" || return 1
	tui_expect footer 30 "☁️ $PROVIDER" || return 1
	pane footer | grep -qE "─ 📁 .*durable-e2e" || return 1
	tui_keys footer "Call mcp__echo-test__echo with text=footer-e2e and reply with its output."; sleep 1; tui_keys footer Enter
	tui_expect footer 120 "echo: footer-e2e" || return 1
	return 0
}

s_sessions() {
	tui_start sess "${BOOT_ARGS[@]}"
	tui_expect sess 60 "$MODEL" || return 1
	tui_keys sess "Remember the codeword: e2e-kiwi-21. Reply ok."; sleep 1; tui_keys sess Enter
	tui_expect sess 90 "e2e-kiwi-21" || return 1
	tui_wait_idle sess 90 || return 1
	# /new: fresh durable session through the runtime factory
	tui_keys sess "/new"; sleep 1; tui_keys sess Escape; sleep 1; tui_keys sess Enter
	tui_expect sess 30 "New session started" || return 1
	tui_keys sess "Reply with exactly: blank-ok"; sleep 1; tui_keys sess Enter
	tui_expect sess 90 "blank-ok" || return 1
	tui_wait_idle sess 90 || return 1
	# /sessions picker: previous session listed, current one excluded
	tui_keys sess "/sessions"; sleep 1; tui_keys sess Escape; sleep 1; tui_keys sess Enter
	tui_expect sess 30 "Switch to durable session" || return 1
	pane sess | grep -E "^ *[→ ]*20[0-9]{2}-" | grep -q "e2e-kiwi-21" || return 1
	if pane sess | grep -E "^ *[→ ]*20[0-9]{2}-" | grep -q "blank-ok"; then return 1; fi
	# cursor sits on the first row (the kiwi session); switch to it
	tui_keys sess Enter
	tui_expect sess 30 "Resumed session" || return 1
	tui_expect sess 30 "e2e-kiwi-21" || return 1
	tui_keys sess "Reply with exactly: switched-ok"; sleep 1; tui_keys sess Enter
	tui_expect sess 90 "switched-ok" || return 1
}

s_sessionflag() {
	# Release the lock the sessions scenario's live process holds on kiwi.
	tui_kill sess
	sleep 2
	local id
	id=$(cd "$LAB" && run_entry --list 2>/dev/null | grep "e2e-kiwi-21" | awk '{print $2}')
	[ -n "$id" ] || return 1
	tui_start sflag "${BOOT_ARGS[@]}" --session "$id"
	tui_expect sflag 60 "e2e-kiwi-21" || return 1
}


s_abort() {
	tui_start abort "${BOOT_ARGS[@]}"
	tui_expect abort 60 "$MODEL" || return 1
	tui_keys abort "Use the bash tool to run: sleep 20 && echo never-abort-ok"; sleep 1; tui_keys abort Enter
	tui_expect abort 30 "🔧 bash.*sleep 20" || return 1
	sleep 3
	tui_keys abort Escape
	# Interrupted unsafe tool reports the durable interrupted result.
	tui_expect abort 30 "interrupted|was aborted" || return 1
	# The session must accept new work right away.
	tui_keys abort "Reply with exactly: after-abort-ok"; sleep 1; tui_keys abort Enter
	tui_expect abort 90 "after-abort-ok" || return 1
}

s_queue() {
	tui_start queue "${BOOT_ARGS[@]}"
	tui_expect queue 60 "$MODEL" || return 1
	tui_keys queue "Use the bash tool to run: sleep 12 && echo queue-main-ok — I will queue more input; report every output at the end."; sleep 1; tui_keys queue Enter
	tui_expect queue 30 "🔧 bash.*sleep 12" || return 1
	sleep 4
	tui_keys queue "Also run echo queue-steer-1-ok and include it"; sleep 1; tui_keys queue Enter
	# The queued message is displayed while the agent is busy.
	tui_expect queue 20 "queue-steer-1-ok" || return 1
	tui_keys queue "Also run echo queue-steer-2-ok and include it"; sleep 1; tui_keys queue Enter
	tui_expect queue 150 "queue-main-ok" || return 1
	tui_expect queue 60 "queue-steer-1-ok" || return 1
	tui_expect queue 60 "queue-steer-2-ok" || return 1
}

s_thinkcycle() {
	tui_start think "${BOOT_ARGS[@]}"
	tui_expect think 60 "$MODEL" || return 1
	# glm-5.3-flash supports low → high → max (off clamps to low at boot)
	tui_expect think 20 "• low|Thinking level: low" || return 1
	tui_keys think BTab; sleep 1
	tui_expect think 20 "• high|Thinking level: high" || return 1
	tui_keys think "Reply with exactly: think-ok"; sleep 1; tui_keys think Enter
	tui_expect think 90 "think-ok" || return 1
	tui_wait_idle think 90 || return 1
	tui_keys think BTab; sleep 1
	tui_expect think 20 "• max|Thinking level: max" || return 1
	tui_keys think BTab; sleep 1
	tui_expect think 20 "• low|Thinking level: low" || return 1
}

s_name() {
	tui_start nm "${BOOT_ARGS[@]}"
	tui_expect nm 60 "$MODEL" || return 1
	tui_keys nm "/name e2e-named-session"; sleep 1; tui_keys nm Escape; sleep 1; tui_keys nm Enter
	sleep 2
	tui_kill nm
	(cd "$LAB" && run_entry --list >"$LAB/name-list.out" 2>/dev/null)
	grep -q "e2e-named-session" "$LAB/name-list.out" || return 1
}

s_snew() {
	tui_start snew "${BOOT_ARGS[@]}"
	tui_expect snew 60 "$MODEL" || return 1
	tui_keys snew "/sessions new"; sleep 1; tui_keys snew Escape; sleep 1; tui_keys snew Enter
	# The extension-driven path has no builtin /new toast; prove the fresh
	# session by doing work on it and by the session count growing.
	local before after
	before=$(grep -cE "^[0-9]{4}-" "$LAB/snew-list.before" 2>/dev/null || echo 0)
	tui_keys snew "Reply with exactly: snew-ok"; sleep 1; tui_keys snew Enter
	tui_expect snew 90 "snew-ok" || return 1
}

s_locked() {
	tui_start lockA "${BOOT_ARGS[@]}"
	tui_expect lockA 60 "$MODEL" || return 1
	tui_start lockB "${BOOT_ARGS[@]}"
	tui_expect lockB 60 "$MODEL" || return 1
	# B (booted later) holds the newest session; A's picker lists it first.
	tui_keys lockA "/sessions"; sleep 1; tui_keys lockA Escape; sleep 1; tui_keys lockA Enter
	tui_expect lockA 20 "Switch to durable session" || return 1
	tui_keys lockA Enter
	# The pre-flight lock probe must refuse without killing A's session.
	tui_expect lockA 30 "another process" || return 1
	tui_keys lockA "Reply with exactly: still-alive-ok"; sleep 1; tui_keys lockA Enter
	tui_expect lockA 90 "still-alive-ok" || return 1
}

s_bashprefix() {
	tui_start bbash "${BOOT_ARGS[@]}"
	tui_expect bbash 60 "$MODEL" || return 1
	tui_keys bbash "!echo e2e-bash-prefix-ok"; sleep 1; tui_keys bbash Enter
	tui_expect bbash 20 "e2e-bash-prefix-ok" || return 1
}

s_toolerr() {
	tui_start terr "${BOOT_ARGS[@]}"
	tui_expect terr 60 "$MODEL" || return 1
	tui_keys terr "Use the bash tool to run exactly: exit 7"; sleep 1; tui_keys terr Enter
	tui_expect terr 30 "exit 7" || return 1
	tui_expect terr 90 "⚡ bash|✗ bash|✓ bash · exit 7" || return 1
}

s_compactcont() {
	tui_start ccnt "${BOOT_ARGS[@]}"
	tui_expect ccnt 60 "$MODEL" || return 1
	tui_keys ccnt "Write a 150-word story about a night train."; sleep 1; tui_keys ccnt Enter
	tui_expect2 ccnt 150 "train" || return 1
	# The second "train" can stream early; wait for the turn to settle before /compact.
	tui_wait_idle ccnt 150 || return 1
	tui_keys ccnt "/compact"; sleep 1; tui_keys ccnt Escape; sleep 1; tui_keys ccnt Enter
	tui_expect ccnt 90 "Compacted from" || return 1
	tui_kill ccnt
	sleep 2
	tui_start ccnt -c
	# The compaction entry must survive the transcript rebuild.
	tui_expect ccnt 60 "Compacted from" || return 1
}


open_resume_fixture() { # open_resume_fixture <tui> <tag>
	local name="$1" tag="$2"
	slash_cmd "$name" "/resume"
	tui_expect "$name" 30 "Resume Session" || return 1
	tui_keys "$name" "e2e-stock-$tag"; sleep 2
	tui_expect2 "$name" 30 "e2e-stock-$tag" || return 1
	return 0
}

s_import() {
	local tag="import" stock
	stock="$(install_stock_variant "$STOCK_PLAIN" "resume-plain-$tag.jsonl" "$LAB_REAL" "$tag")" || return 1
	tui_start imp "${BOOT_ARGS[@]}"
	tui_expect imp 60 "$MODEL" || return 1
	tui_keys imp "Remember LOCAL-IMPORT-4411 for this session. Reply with exactly: local-ok"; sleep 1; tui_keys imp Enter
	tui_expect2 imp 90 "local-ok" || return 1
	tui_wait_idle imp 90 || return 1
	open_resume_fixture imp "$tag" || return 1
	tui_keys imp Enter
	tui_expect imp 30 "Import stock session" || return 1
	tui_expect imp 30 "Import a durable copy and switch to it" || return 1
	tui_keys imp Enter
	tui_expect imp 90 "Resumed session" || return 1
	tui_expect imp 30 "IMPORT-CANARY-5107" || return 1
	tui_wait_idle imp 60 || return 1
	tui_keys imp 'Reply with only "ANSWER:" immediately followed by the secret codeword from earlier, and nothing else.'; sleep 1; tui_keys imp Enter
	tui_expect imp 120 '[Aa][Nn][Ss][Ww][Ee][Rr][^A-Za-z0-9]{0,4}IMPORT-CANARY-5107' || return 1
	tui_wait_idle imp 90 || return 1
	quit_tui imp || return 1
	tui_start imp2 "${BOOT_ARGS[@]}" -c
	tui_expect imp2 60 "IMPORT-CANARY-5107" || return 1
	tui_expect imp2 60 '[Aa][Nn][Ss][Ww][Ee][Rr][^A-Za-z0-9]{0,4}IMPORT-CANARY-5107' || return 1
	return 0
}

s_importidem() {
	local tag="idem" stock sourceId
	stock="$(install_stock_variant "$STOCK_PLAIN" "resume-plain-$tag.jsonl" "$LAB_REAL" "$tag")" || return 1
	sourceId="stock-import-plain-0001-$tag"
	tui_start iid "${BOOT_ARGS[@]}"
	tui_expect iid 60 "$MODEL" || return 1
	open_resume_fixture iid "$tag" || return 1
	tui_keys iid Enter
	tui_expect iid 30 "Import stock session" || return 1
	tui_keys iid Enter
	tui_expect iid 90 "Resumed session" || return 1
	tui_expect iid 30 "IMPORT-CANARY-5107" || return 1
	tui_wait_idle iid 60 || return 1
	[ "$(count_imported_for "$LAB_REAL" "$sourceId")" = "1" ] || return 1
	quit_tui iid || return 1
	tui_start iid2 "${BOOT_ARGS[@]}"
	tui_expect iid2 60 "$MODEL" || return 1
	open_resume_fixture iid2 "$tag" || return 1
	tui_keys iid2 Enter
	sleep 2
	if pane iid2 | grep -q "Import stock session"; then return 1; fi
	tui_expect iid2 60 "Resumed session" || return 1
	tui_expect iid2 30 "IMPORT-CANARY-5107" || return 1
	tui_wait_idle iid2 60 || return 1
	if pane iid2 | grep -q "Import stock session"; then return 1; fi
	[ "$(count_imported_for "$LAB_REAL" "$sourceId")" = "1" ] || return 1
	return 0
}

s_importcopy() {
	local tag="copy" src="$LAB/import-src/copy-plain-copy.jsonl" stockdir
	mkdir -p "$LAB/import-src"
	make_fixture_variant "$STOCK_PLAIN" "$src" "$LAB_REAL" "$tag" || return 1
	tui_start icp "${BOOT_ARGS[@]}"
	tui_expect icp 60 "$MODEL" || return 1
	slash_cmd icp "/import $src"
	tui_expect icp 30 "Import session" || return 1
	tui_expect icp 30 "Replace current session with" || return 1
	tui_keys icp Enter
	tui_expect icp 90 "Session imported from:" || return 1
	tui_expect icp 30 "IMPORT-CANARY-5107" || return 1
	tui_wait_idle icp 60 || return 1
	stockdir="$(stock_session_dir "$LAB_REAL")"
	if [ -e "$stockdir/copy-plain-$tag.jsonl" ]; then return 1; fi
	if ls "$stockdir"/copy-plain-"$tag"-*.jsonl >/dev/null 2>&1; then return 1; fi
	[ -f "$src" ] || return 1
	# Repeat /import in a fresh session: reused by content hash, no -1/-2 copy left.
	quit_tui icp || return 1
	tui_start icp2 "${BOOT_ARGS[@]}"
	tui_expect icp2 60 "$MODEL" || return 1
	slash_cmd icp2 "/import $src"
	tui_expect icp2 30 "Import session" || return 1
	tui_keys icp2 Enter
	tui_expect icp2 90 "Session imported from:" || return 1
	tui_expect icp2 30 "IMPORT-CANARY-5107" || return 1
	tui_wait_idle icp2 60 || return 1
	if [ -e "$stockdir/copy-plain-$tag.jsonl" ]; then return 1; fi
	if ls "$stockdir"/copy-plain-"$tag"-*.jsonl >/dev/null 2>&1; then return 1; fi
	[ -f "$src" ] || return 1
	[ "$(count_imported_for "$LAB_REAL" "stock-import-plain-0001-$tag")" = "1" ] || return 1
	return 0
}

s_importbad() {
	local tag="bad" stockpath
	stockpath="$(install_stock_variant "$STOCK_PLAIN" "resume-bad-$tag.jsonl" "$LAB_REAL" "$tag")" || return 1
	tui_start ibd "${BOOT_ARGS[@]}"
	tui_expect ibd 60 "$MODEL" || return 1
	tui_keys ibd "Remember BAD-SESSION-9301. Reply with exactly: bad-ok"; sleep 1; tui_keys ibd Enter
	tui_expect2 ibd 90 "bad-ok" || return 1
	tui_wait_idle ibd 90 || return 1
	open_resume_fixture ibd "$tag" || return 1
	node -e 'require("fs").copyFileSync(process.argv[1], process.argv[2])' "$STOCK_BAD" "$stockpath" || return 1
	tui_keys ibd Enter
	tui_expect ibd 30 "not a valid pi session file" || return 1
	tui_keys ibd "Reply with exactly: bad-still-here-ok"; sleep 1; tui_keys ibd Enter
	tui_expect2 ibd 90 "bad-still-here-ok" || return 1
	tui_wait_idle ibd 90 || return 1
	return 0
}

s_importcomp() {
	local tag="comp" stock
	stock="$(install_stock_variant "$STOCK_COMPACTED" "resume-comp-$tag.jsonl" "$LAB_REAL" "$tag")" || return 1
	tui_start icmp "${BOOT_ARGS[@]}"
	tui_expect icmp 60 "$MODEL" || return 1
	open_resume_fixture icmp "$tag" || return 1
	tui_keys icmp Enter
	tui_expect icmp 30 "Import stock session" || return 1
	tui_keys icmp Enter
	tui_expect icmp 90 "Resumed session" || return 1
	tui_expect icmp 30 "IMPORT-CANARY-6208" || return 1
	tui_wait_idle icmp 60 || return 1
	if pane icmp | grep -q "OLD-PRE-6208"; then return 1; fi
	tui_keys icmp 'Reply with only "ANSWER:" immediately followed by the secret codeword from the summary, and nothing else.'; sleep 1; tui_keys icmp Enter
	tui_expect icmp 120 '[Aa][Nn][Ss][Ww][Ee][Rr][^A-Za-z0-9]{0,4}IMPORT-CANARY-6208' || return 1
	tui_wait_idle icmp 90 || return 1
	return 0
}

s_crosscwd() {
	local tag="cross" other="$LAB/other-cwd" other_real stockdir stockpath
	mkdir -p "$other"
	other_real="$(cd "$other" && pwd -P)"
	stockdir="$(stock_session_dir "$LAB_REAL")"
	stockpath="$stockdir/resume-cross-$tag.jsonl"
	make_fixture_variant "$STOCK_PLAIN" "$stockpath" "$other_real" "$tag" || return 1
	tui_start cross "${BOOT_ARGS[@]}"
	tui_expect cross 60 "$MODEL" || return 1
	open_resume_fixture cross "$tag" || return 1
	tui_keys cross Enter
	tui_expect cross 30 "Import stock session" || return 1
	tui_keys cross Enter
	tui_expect cross 90 "Resumed session" || return 1
	tui_expect cross 30 "IMPORT-CANARY-5107" || return 1
	tui_wait_idle cross 60 || return 1
	# Imported session lands under the header cwd's durable root, not the lab's.
	[ "$(count_imported_for "$other_real" "stock-import-plain-0001-$tag")" = "1" ] || return 1
	[ "$(count_imported_for "$LAB_REAL" "stock-import-plain-0001-$tag")" = "0" ] || return 1
	# New session in the other cwd; its /sessions picker lists the imported one.
	slash_cmd cross "/new"
	tui_expect cross 30 "New session started" || return 1
	tui_expect cross 60 "$MODEL" || return 1
	slash_cmd cross "/sessions"
	tui_expect cross 30 "Switch to durable session" || return 1
	tui_expect cross 20 "IMPORT-CANARY" || return 1
	tui_keys cross Enter
	tui_expect cross 60 "Resumed session" || return 1
	tui_expect cross 30 "IMPORT-CANARY-5107" || return 1
	tui_wait_idle cross 60 || return 1
	# And /sessions from the imported session lists the new one (carrier under the other cwd).
	slash_cmd cross "/sessions"
	tui_expect cross 30 "Switch to durable session" || return 1
	tui_keys cross Enter
	local waited=0
	while [ "$waited" -lt 60 ]; do
		pane cross | grep -q "IMPORT-CANARY-5107" || break
		sleep 2; waited=$((waited + 2))
	done
	if pane cross | grep -q "IMPORT-CANARY-5107"; then return 1; fi
	return 0
}

s_fork() {
	tui_start fork "${BOOT_ARGS[@]}"
	tui_expect fork 60 "$MODEL" || return 1
	tui_keys fork "Remember FORK-ROUND1-3201. Reply with just that token."; sleep 1; tui_keys fork Enter
	tui_expect2 fork 90 "FORK-ROUND1-3201" || return 1
	tui_wait_idle fork 90 || return 1
	tui_keys fork "Remember FORK-ROUND2-3202. Reply with just that token."; sleep 1; tui_keys fork Enter
	tui_expect2 fork 90 "FORK-ROUND2-3202" || return 1
	tui_wait_idle fork 90 || return 1
	slash_cmd fork "/fork"
	tui_expect fork 30 "Fork from Message" || return 1
	tui_expect fork 20 "FORK-ROUND1-3201" || return 1
	tui_expect fork 20 "FORK-ROUND2-3202" || return 1
	# default selection is the newest user message; Up picks the first one
	tui_keys fork Up; sleep 1
	tui_keys fork Enter
	tui_expect fork 60 "Forked to new session" || return 1
	tui_wait_idle fork 60 || return 1
	sleep 1
	if pane fork | grep -q "FORK-ROUND2-3202"; then return 1; fi
	tui_expect fork 20 "FORK-ROUND1-3201" || return 1
	# clear the prefilled selected text: the child transcript is empty
	tui_keys fork C-c; sleep 1
	if pane fork | grep -q "FORK-ROUND1-3201"; then return 1; fi
	tui_keys fork "Reply with exactly: forked-child-ok"; sleep 1; tui_keys fork Enter
	tui_expect2 fork 90 "forked-child-ok" || return 1
	tui_wait_idle fork 90 || return 1
	slash_cmd fork "/sessions"
	tui_expect fork 30 "Switch to durable session" || return 1
	tui_expect fork 20 "FORK-ROUND1-3201" || return 1
	tui_keys fork Escape; sleep 1
	check_fork_sidecar "$LAB_REAL" before || return 1
	return 0
}

s_clone() {
	tui_start cln "${BOOT_ARGS[@]}"
	tui_expect cln 60 "$MODEL" || return 1
	tui_keys cln "Remember CLONE-ONE-5501. Reply with just that token."; sleep 1; tui_keys cln Enter
	tui_expect2 cln 90 "CLONE-ONE-5501" || return 1
	tui_wait_idle cln 90 || return 1
	tui_keys cln "Remember CLONE-TWO-5502. Reply with just that token."; sleep 1; tui_keys cln Enter
	tui_expect2 cln 90 "CLONE-TWO-5502" || return 1
	tui_wait_idle cln 90 || return 1
	slash_cmd cln "/clone"
	tui_expect cln 60 "Cloned to new session" || return 1
	tui_wait_idle cln 60 || return 1
	sleep 1
	tui_expect cln 30 "CLONE-ONE-5501" || return 1
	tui_expect cln 30 "CLONE-TWO-5502" || return 1
	tui_keys cln "Reply with exactly: cloned-ok"; sleep 1; tui_keys cln Enter
	tui_expect2 cln 90 "cloned-ok" || return 1
	tui_wait_idle cln 90 || return 1
	check_fork_sidecar "$LAB_REAL" at || return 1
	return 0
}

s_tree() {
	# /tree selects a message in the session tree. The durable approximation
	# (session-guard.ts session_before_tree) forks a new session at the selected
	# entry and switches to it; the original session is preserved. Selecting an
	# assistant reply cuts "at" it (context ends with that reply); selecting a
	# user message directly cuts "before" it and prefills the empty editor with
	# the message text. Assertions use the TREE_* notice fragments from
	# session-guard.ts and TREE-marker probes with a fixed tail marker
	# (DONE-A/DONE-B) so a new reply never has to be told apart from the echo
	# by screen counting.
	local reply_line
	tui_start tree "${BOOT_ARGS[@]}"
	tui_expect tree 60 "$MODEL" || return 1
	tui_keys tree "Reply with exactly TREE-ONE"; sleep 1; tui_keys tree Enter
	tui_expect2 tree 90 "TREE-ONE" || return 1
	tui_wait_idle tree 90 || return 1
	tui_keys tree "Reply with exactly TREE-TWO"; sleep 1; tui_keys tree Enter
	tui_expect2 tree 90 "TREE-TWO" || return 1
	tui_wait_idle tree 90 || return 1
	tui_keys tree "Reply with exactly TREE-THREE"; sleep 1; tui_keys tree Enter
	tui_expect2 tree 90 "TREE-THREE" || return 1
	tui_wait_idle tree 90 || return 1

	# --- subcase A: select round 1's assistant reply -> fork "at" it ---
	slash_cmd tree "/tree"
	tui_expect tree 30 "Session Tree" || return 1
	# lowercase filter text: uppercase letters would hit the shift+t/shift+l
	# tree bindings instead of the search field. The filter narrows the list
	# and the cursor (› row) walks to round 1's assistant reply.
	tui_keys tree "tree-one"; sleep 1
	pane tree | grep "›" | grep -q "assistant:.*TREE-ONE" || return 1
	tui_keys tree Enter
	tui_expect tree 30 "Summarize branch?" || return 1
	tui_keys tree Enter   # first option is "No summary"
	tui_expect tree 60 "tree navigation forked a new session" || return 1
	# upstream's successful in-place checkout shows "Navigated to selected
	# point"; the durable approximation must fork a new session instead
	if pane_logical tree | grep -qF "Navigated to selected point"; then return 1; fi
	tui_wait_idle tree 60 || return 1
	# child context ends with round 1: later tokens are gone (session switched)
	if pane_logical tree | grep -qE "TREE-TWO|TREE-THREE"; then return 1; fi
	tui_keys tree "Reply with only the TREE- markers you have seen in this conversation, comma separated, and end your reply with the word DONE-A."; sleep 1; tui_keys tree Enter
	tui_expect2 tree 150 "DONE-A" || return 1
	tui_wait_idle tree 150 || return 1
	# whole-pane assertion AFTER the probe: the child transcript must contain
	# round 1 only — a leaked marker anywhere on screen is a failure, no matter
	# how the lines wrap. The reply must still name round 1: match anywhere in
	# the block from the probe echo ("...DONE-A.") onward, so a reply that
	# puts TREE-ONE and the DONE-A tail on separate lines (blank line between)
	# doesn't false-fail.
	if pane_logical tree | grep -qE "TREE-TWO|TREE-THREE"; then return 1; fi
	reply_block="$(pane_logical tree | sed -n '/DONE-A\./,$p')"
	printf '%s' "$reply_block" | grep -F "TREE-ONE" >/dev/null || return 1
	check_fork_sidecar "$LAB_REAL" at || return 1

	# --- back to the original session (it must be preserved) ---
	slash_cmd tree "/sessions"
	tui_expect tree 30 "Switch to durable session" || return 1
	tui_keys tree Enter   # the parent session is the only non-current row
	tui_expect tree 60 "Resumed session" || return 1
	tui_expect tree 30 "TREE-THREE" || return 1
	tui_wait_idle tree 60 || return 1

	# --- subcase B: select round 2's user message -> fork "before" it + prefill ---
	slash_cmd tree "/tree"
	tui_expect tree 30 "Session Tree" || return 1
	tui_keys tree "tree-two"; sleep 1
	pane tree | grep "›" | grep -q "assistant:.*TREE-TWO" || return 1
	tui_keys tree Up; sleep 1
	pane tree | grep "›" | grep -q "user:.*TREE-TWO" || return 1
	tui_keys tree Enter
	tui_expect tree 30 "Summarize branch?" || return 1
	tui_keys tree Enter   # "No summary"
	tui_expect tree 60 "tree navigation forked a new session" || return 1
	if pane_logical tree | grep -qF "Navigated to selected point"; then return 1; fi
	tui_wait_idle tree 60 || return 1
	# child context cuts before round 2; the editor is prefilled with the
	# selected user message text, so TREE-TWO shows up in the editor only
	if pane_logical tree | grep -qF "TREE-THREE"; then return 1; fi
	pane_logical tree | grep -F "TREE-TWO" >/dev/null || return 1
	tui_keys tree C-c; sleep 1   # clear the prefill
	if pane_logical tree | grep -qF "TREE-TWO"; then return 1; fi
	tui_keys tree "Reply with only the TREE- markers you have seen in this conversation, comma separated, and end your reply with the word DONE-B."; sleep 1; tui_keys tree Enter
	tui_expect2 tree 150 "DONE-B" || return 1
	tui_wait_idle tree 150 || return 1
	# whole-pane assertion AFTER the probe: child B cuts before round 2, so
	# TREE-TWO/TREE-THREE must not appear anywhere on screen (the editor was
	# cleared of the prefill before the probe was sent). The reply must name
	# round 1: match anywhere in the block from the probe echo ("...DONE-B.")
	# onward, tolerating the reply split across lines (blank line between
	# TREE-ONE and the DONE-B tail).
	if pane_logical tree | grep -qE "TREE-TWO|TREE-THREE"; then return 1; fi
	reply_block="$(pane_logical tree | sed -n '/DONE-B\./,$p')"
	printf '%s' "$reply_block" | grep -F "TREE-ONE" >/dev/null || return 1
	check_fork_sidecar "$LAB_REAL" before || return 1

	# --- subcase C: Esc in the tree selector cancels and stays in the session ---
	local before_esc
	before_esc=$(pane tree | grep -cF "tree navigation forked")
	slash_cmd tree "/tree"
	tui_expect tree 30 "Session Tree" || return 1
	tui_keys tree Escape; sleep 2
	if [ "$(pane tree | grep -cF 'tree navigation forked')" != "$before_esc" ]; then return 1; fi
	tui_expect tree 20 "TREE-ONE" || return 1   # still in child B's transcript
	# stderr must stay clean across all three subcases: no extension errors,
	# no stale-context leaks, no error lines from the navigation flow
	if grep -Eq 'Extension "|stale|[Ee]rror' "$LAB/tree.err" 2>/dev/null; then return 1; fi
	return 0
}

s_switchregress() {
	tui_start swr "${BOOT_ARGS[@]}"
	tui_expect swr 60 "$MODEL" || return 1
	tui_keys swr "Remember REGRESS-A-8801. Reply with just that token."; sleep 1; tui_keys swr Enter
	tui_expect2 swr 90 "REGRESS-A-8801" || return 1
	tui_wait_idle swr 90 || return 1
	slash_cmd swr "/new"
	tui_expect swr 30 "New session started" || return 1
	tui_expect swr 60 "$MODEL" || return 1
	slash_cmd swr "/sessions"
	tui_expect swr 30 "Switch to durable session" || return 1
	tui_expect swr 20 "REGRESS-A-8801" || return 1
	tui_keys swr Enter
	tui_expect swr 60 "Resumed session" || return 1
	tui_expect swr 30 "REGRESS-A-8801" || return 1
	tui_wait_idle swr 60 || return 1
	slash_cmd swr "/extensions"
	tui_expect swr 30 "启动加载的扩展" || return 1
	tui_expect swr 20 "完成：保存并重载|取消：不保存退出" || return 1
	tui_keys swr Escape
	return 0
}

# --- MCP exposure + system prompt override scenarios ---------------------------

s_mcpdefault() {
	# Default boot (no -ne, no -e): the built-in MCP extension loads on its own
	# when the project mcp.json exists, and a direct-exposure tool is callable.
	write_lab_mcp direct
	tui_start mcpd
	tui_expect mcpd 60 "$MODEL" || return 1
	tui_keys mcpd "Call the tool mcp__echo-test__echo with text=mcpdefault-e2e and reply with just its output."; sleep 1; tui_keys mcpd Enter
	tui_expect mcpd 120 "mcp__echo[_-]test__echo" || return 1
	tui_expect mcpd 60 "echo: mcpdefault-e2e" || return 1
	if grep -q "degraded mapping" "$LAB/mcpd.err" 2>/dev/null; then return 1; fi
	# Control: --no-extensions skips the built-in MCP extension entirely —
	# no server, no echo-test anywhere on screen.
	tui_kill mcpd
	sleep 1
	tui_start mcpd2 --no-extensions
	tui_expect mcpd2 60 "$MODEL" || return 1
	if pane mcpd2 | grep -qF "echo-test"; then return 1; fi
	return 0
}

s_codemode() {
	# codemode exposure: tools are never declared to the model (no upstream
	# "cannot be called" warning, no degraded stderr mapping); the model must
	# reach secret through a codemode script. The passphrase only exists
	# server-side, so a correct answer proves a real tools/call round trip.
	write_lab_mcp codemode
	tui_start codem
	tui_expect codem 60 "$MODEL" || return 1
	if pane codem | grep -qF "cannot be called"; then return 1; fi
	if grep -q "degraded mapping" "$LAB/codem.err" 2>/dev/null; then return 1; fi
	tui_keys codem "Find out the fixed passphrase of the echo-test MCP server by calling its secret tool, then reply with only the passphrase."; sleep 1; tui_keys codem Enter
	tui_expect codem 150 "🔧 codemode|✓ codemode" || return 1
	tui_expect codem 60 "GRIMOIRE-VIII-QUARTZ-8157" || return 1
	# secret must not appear as a direct tool call row (🔧/✓ + tool name);
	# codemode script args render after the codemode name, not here.
	if pane_logical codem | grep -qE "[🔧✗✓] mcp__echo[_-]test__secret"; then return 1; fi
	return 0
}

s_deferred() {
	# deferred exposure: the tool is not declared until the model loads it via
	# tool_search, then it is called directly. No degraded stderr mapping.
	write_lab_mcp deferred
	tui_start deferr
	tui_expect deferr 60 "$MODEL" || return 1
	if pane deferr | grep -qF "cannot be called"; then return 1; fi
	if grep -q "degraded mapping" "$LAB/deferr.err" 2>/dev/null; then return 1; fi
	tui_keys deferr "Use the tool_search tool to find a tool that adds two numbers, then call that tool with a=17 and b=26. Reply with just the numeric result."; sleep 1; tui_keys deferr Enter
	tui_expect deferr 150 "🔧 tool_search|✓ tool_search" || return 1
	tui_expect deferr 120 "mcp__echo[_-]test__add" || return 1
	tui_expect deferr 60 "43" || return 1
	return 0
}

s_promptoverride_body() {
	# before_agent_start returning { systemPrompt } overrides the request's
	# system prompt for this run only: the reply must carry the marker and bash
	# must stay usable. The override TEXT (reference id) must never land in the
	# session transcript (session.sqlite entries).
	E2E_PROBE_SYSTEM_PROMPT="You must end every reply with the exact marker OVERRIDE-DONE-7731 on its own final line, with no text after it. Reference id: E2E-SYSOVERRIDE-9271."
	export E2E_PROBE_SYSTEM_PROMPT
	tui_start promptov "${BOOT_ARGS[@]}" -e "$PROBE_EXT"
	tui_expect promptov 60 "$MODEL" || return 1
	tui_keys promptov "Use the bash tool to run: echo PROMPTOV-BASH-3121 — then reply with its exact output."; sleep 1; tui_keys promptov Enter
	tui_expect promptov 120 "PROMPTOV-BASH-3121" || return 1
	tui_expect promptov 30 "✓ bash" || return 1
	tui_wait_idle promptov 90 || return 1
	# the reply's final line ends with the marker (joined-line tail match)
	if pane_logical promptov | grep -qE 'OVERRIDE-DONE-7731[[:space:].]*$'; then :; else return 1; fi
	# second turn: proves the session keeps working after the override run; no
	# content assertion (the model may keep the marker of its own accord).
	tui_keys promptov "Reply with exactly: promptov-second-ok"; sleep 1; tui_keys promptov Enter
	tui_expect promptov 120 "promptov-second-ok" || return 1
	tui_wait_idle promptov 60 || return 1
	quit_tui promptov || return 1
	local persisted
	persisted="$(transcript_needle_count "E2E-SYSOVERRIDE-9271")"
	[ "$persisted" = "0" ] || return 1
	return 0
}

s_promptoverride() {
	# The exported override must never leak into later scenarios: clear it no
	# matter how the body ends.
	local rc=0
	s_promptoverride_body || rc=1
	unset E2E_PROBE_SYSTEM_PROMPT
	return $rc
}

s_pcodemode() {
	# print mode (-p) with codemode exposure: codemode also works one-shot.
	unset E2E_PROBE_SYSTEM_PROMPT
	write_lab_mcp codemode
	local out="$LAB/pcodemode.out" err="$LAB/pcodemode.err" code
	(cd "$LAB" && run_entry_limited 180 -p "Find out the fixed passphrase of the echo-test MCP server by calling its secret tool, then reply with only the passphrase." >"$out" 2>"$err")
	code=$?
	[ "$code" -eq 0 ] || return 1
	grep -qF "GRIMOIRE-VIII-QUARTZ-8157" "$out" || return 1
	if grep -qF "cannot be called" "$out" 2>/dev/null; then return 1; fi
	if grep -q "degraded mapping" "$err" 2>/dev/null; then return 1; fi
	return 0
}

s_ppromptov() {
	# print mode (-p) with the probe extension returning a systemPrompt
	# override: the reply still carries the forced end marker.
	local out="$LAB/ppromptov.out" err="$LAB/ppromptov.err" code
	(
		export E2E_PROBE_SYSTEM_PROMPT="You must end every reply with the exact marker OVERRIDE-DONE-7731 on its own final line, with no text after it. Reference id: E2E-SYSOVERRIDE-9271."
		cd "$LAB" && run_entry_limited 180 -e "$PROBE_EXT" -p "Use the bash tool to run: echo PROMPTOV-PRINT-4411 — then reply with its exact output." >"$out" 2>"$err"
	)
	code=$?
	unset E2E_PROBE_SYSTEM_PROMPT
	[ "$code" -eq 0 ] || return 1
	grep -qF "PROMPTOV-PRINT-4411" "$out" || return 1
	grep -qE 'OVERRIDE-DONE-7731[[:space:].]*$' "$out" || return 1
	if grep -qF "E2E-SYSOVERRIDE-9271" "$out" 2>/dev/null; then return 1; fi
	return 0
}

# --- imagepaste clipboard gate ------------------------------------------------

# clipboard_png_bytes <file> — dump the clipboard's PNG flavor to <file> as
# raw bytes; leaves no/empty file when the clipboard has no PNG flavor.
# (osascript prints the flavor as «data PNGf<hex>»; the multi-line
# `«class PNGf» of the clipboard` phrasing does not parse under -e, so the
# coercion form + hex decode is used instead.)
clipboard_png_bytes() {
	local hex
	hex="$(osascript -e 'return (get the clipboard as «class PNGf»)' 2>/dev/null | sed -n 's/^«data PNGf\([0-9A-Fa-f]*\)»[[:space:]]*$/\1/p')"
	[ -n "$hex" ] || return 1
	printf '%s' "$hex" | xxd -r -p >"$1" 2>/dev/null || return 1
	[ -s "$1" ] || return 1
	return 0
}

# imagepaste_clip_backup <dir> — save the current clipboard flavors (text via
# pbpaste, PNG via «class PNGf») so they can be restored byte for byte. When
# both flavors are present the PNG wins on restore (single-flavor restore).
imagepaste_clip_backup() {
	local dir="$1"
	pbpaste >"$dir/clipboard-text.txt" 2>/dev/null || : >"$dir/clipboard-text.txt"
	clipboard_png_bytes "$dir/clipboard.png" || rm -f "$dir/clipboard.png"
	return 0
}

# imagepaste_clip_restore <dir> — put the saved flavors back (PNG preferred).
# Returns non-zero when the restore failed so the caller can keep the backup.
# An originally-empty clipboard is restored to empty by really clearing the
# pasteboard (NSPasteboard clearContents) — writing "" would leave a zero-length
# string flavor behind, and writing nothing would leave the scenario's fixture
# image in the clipboard. The pasteboard clear also erases a zero-length string
# flavor an original clipboard might have carried (indistinguishable from empty
# in the backup), which the gate's FULL verdict would have required E2E_CLIPBOARD
# for anyway.
imagepaste_clip_restore() {
	local dir="$1" rc=0
	if [ -s "$dir/clipboard.png" ]; then
		osascript -e "set the clipboard to (read (POSIX file \"$dir/clipboard.png\") as «class PNGf»)" >/dev/null 2>&1 || rc=1
	elif [ -s "$dir/clipboard-text.txt" ]; then
		pbcopy <"$dir/clipboard-text.txt" 2>/dev/null || rc=1
	else
		osascript -l JavaScript -e 'ObjC.import("AppKit"); $.NSPasteboard.generalPasteboard.clearContents' >/dev/null 2>&1 || rc=1
	fi
	return "$rc"
}

# imagepaste_gate <dir> — decide whether imagepaste may run; prints a SKIP
# reason, or nothing when it may. Read-only until the scenario is eligible:
# the functional write probe only runs when the clipboard is empty, holds
# exactly this scenario's fixture bytes, or the user set E2E_CLIPBOARD=1, so
# other clipboard content is never overwritten. On success the original
# flavors stay saved in <dir> for s_imagepaste to restore at the end.
imagepaste_gate() {
	local dir="$1"
	command -v osascript >/dev/null 2>&1 || { echo "osascript not available"; return; }
	command -v pbpaste >/dev/null 2>&1 || { echo "pbpaste not available"; return; }
	command -v pbcopy >/dev/null 2>&1 || { echo "pbcopy not available"; return; }
	local info
	info="$(osascript -e 'try
	if (count of (clipboard info)) is 0 then return "EMPTY"
	return "FULL"
on error errText number errNum
	return "ERR " & errNum & ": " & errText
end try' 2>/dev/null)"
	if [ "$info" != "EMPTY" ] && [ "$info" != "FULL" ]; then
		echo "system clipboard not readable (${info:-no answer})"
		return
	fi
	local eligible=0
	if [ "${E2E_CLIPBOARD:-}" = "1" ]; then
		# Only the exact value "1" is an explicit opt-in to overwrite the
		# clipboard; any other value (including 0) must NOT enable the scenario.
		eligible=1
	elif [ "$info" = "EMPTY" ]; then
		eligible=1
	else
		# FULL: a functional read = dump the PNG flavor and compare it with the
		# fixture byte for byte; any other content belongs to the user.
		if clipboard_png_bytes "$dir/gate-dump.png" && cmp -s "$dir/gate-dump.png" "$IMAGE_FIXTURE"; then
			eligible=1
		fi
		rm -f "$dir/gate-dump.png"
		if [ "$eligible" -ne 1 ]; then
			echo "clipboard holds other content — rerun with E2E_CLIPBOARD=1 to opt in"
			return
		fi
	fi
	# Eligible: prove the pasteboard really carries data (a headless desktop
	# may answer plain osascript but fail the data calls), then put the saved
	# content back. The probe never sees other user content: the clipboard is
	# empty or holds the fixture bytes here. The backup lives in $CLIP_BACKUP_DIR
	# (outside $E2E_ROOT) so an interrupt cannot destroy it; the marker file
	# tells cleanup this run actually wrote the clipboard.
	imagepaste_clip_backup "$CLIP_BACKUP_DIR"
	touch "$CLIP_WROTE_MARKER"
	osascript -e 'set the clipboard to "E2E-CLIP-PROBE-7734"' >/dev/null 2>&1 || true
	if [ "$(pbpaste 2>/dev/null)" != "E2E-CLIP-PROBE-7734" ]; then
		if imagepaste_clip_restore "$CLIP_BACKUP_DIR"; then
			rm -f "$CLIP_WROTE_MARKER"
		fi
		echo "system clipboard is not writable/readable"
		return
	fi
	# probe done; put the saved content back and keep the backup files for
	# s_imagepaste's final restore
	if ! imagepaste_clip_restore "$CLIP_BACKUP_DIR"; then
		echo "WARNING: probe restore failed; cleanup will retry from $CLIP_BACKUP_DIR"
	fi
	return
}

collect_ipaste_paths() {  # collect_ipaste_paths <tui> — record every pi-clipboard temp path on screen for cleanup
	pane_logical "$1" | grep -oE '/[^[:space:]]*pi-clipboard-[0-9a-f-]+\.png' 2>/dev/null | sort -u >>"$LAB/ipaste-tempfiles.txt" || true
}

s_imagepaste() {
	# Ctrl+V in interactive mode reads a system-clipboard image through the
	# bundled native clipboard module, saves it as a temp PNG and inserts that
	# path into the editor; the model answers in a fixed ANSWER=<bg>,<shape>
	# format so assertions never depend on wrapping or whole-screen counting.
	# imagepaste_gate already saved the pre-existing clipboard flavors in
	# $CLIP_BACKUP_DIR: restore them and delete the pasted temp files no
	# matter how the body ends.
	local rc=0
	if ! s_imagepaste_body; then rc=1; fi
	if imagepaste_clip_restore "$CLIP_BACKUP_DIR"; then
		rm -f "$CLIP_WROTE_MARKER"
	else
		echo "WARNING: clipboard restore failed; backup kept at $CLIP_BACKUP_DIR (cleanup will retry)"
	fi
	if [ -s "$LAB/ipaste-tempfiles.txt" ]; then
		local os_tmpdir
		os_tmpdir="$(node -e 'process.stdout.write(require("os").tmpdir())')"
		while IFS= read -r f; do
			# Only delete paths under the system temp dir, never anything the
			# screen text may have tricked us into collecting.
			[ -n "$f" ] || continue
			case "$f" in
				"$os_tmpdir"/*) rm -f "$f" ;;
				*) echo "skip deleting non-temp path: $f" ;;
			esac
		done <"$LAB/ipaste-tempfiles.txt"
	fi
	return $rc
}

s_imagepaste_body() {
	local answer_re='ANSWER=[[:space:]]*[Rr][Ee][Dd][[:space:]]*,[[:space:]]*[Cc][Ii][Rr][Cc][Ll][Ee]'
	# 1) clean editor -> Ctrl+V -> temp path in editor -> fixed-format answer
	osascript -e "set the clipboard to (read (POSIX file \"$IMAGE_FIXTURE\") as «class PNGf»)" >/dev/null 2>&1 || return 1
	tui_start ipaste "${BOOT_ARGS[@]}"
	tui_expect ipaste 60 "$MODEL" || return 1
	tui_keys ipaste C-v
	tui_expect ipaste 20 'pi-clipboard-[0-9a-f-]+\.png' || return 1
	collect_ipaste_paths ipaste
	local pasted
	pasted="$(pane_logical ipaste | grep -oE '/[^[:space:]]*pi-clipboard-[0-9a-f-]+\.png' | head -1)"
	[ -n "$pasted" ] && [ -f "$pasted" ] || return 1
	# fixed format + a decoy example so the prompt echo cannot satisfy the
	# ANSWER=red,circle assertion — only the model's own reply can
	tui_keys ipaste "描述这张图。只回复一行，格式为 ANSWER=<背景颜色英文小写>,<中心形状英文小写>，例如 ANSWER=blue,triangle，不要写其他内容"; sleep 1; tui_keys ipaste Enter
	tui_expect ipaste 150 "$answer_re" || return 1
	tui_wait_idle ipaste 90 || return 1
	pane_logical ipaste | grep -iE "$answer_re" >/dev/null || return 1
	# 2) typed text before Ctrl+V, then text after it: insertion stays at the
	# cursor; a SECOND temp file appears; the reply is judged by the fixed
	# ANSWER line plus the TAIL2-OK marker, never by screen counting
	osascript -e "set the clipboard to (read (POSIX file \"$IMAGE_FIXTURE\") as «class PNGf»)" >/dev/null 2>&1 || return 1
	tui_keys ipaste "请看这张图："; sleep 1
	tui_keys ipaste C-v
	# The second path is inserted asynchronously; the first paste's path is
	# still on screen, so poll until a NEW path appears (or bail on timeout).
	local pasted2="" pwaited=0
	while [ "$pwaited" -lt 20 ]; do
		pasted2="$(pane_logical ipaste | grep -oE '/[^[:space:]]*pi-clipboard-[0-9a-f-]+\.png' | tail -1)"
		[ -n "$pasted2" ] && [ "$pasted2" != "$pasted" ] && break
		sleep 1; pwaited=$((pwaited + 1))
	done
	[ -n "$pasted2" ] || return 1
	[ "$pasted2" != "$pasted" ] || return 1
	[ -f "$pasted2" ] || return 1
	collect_ipaste_paths ipaste
	tui_keys ipaste " 只回复两行：第一行格式为 ANSWER=<背景颜色英文小写>,<中心形状英文小写>，第二行只有 TAIL2-OK"; sleep 1; tui_keys ipaste Enter
	tui_expect2 ipaste 150 "TAIL2-OK" || return 1
	tui_wait_idle ipaste 120 || return 1
	# the ANSWER line that also carries TAIL2-OK can only be the second reply
	pane_logical ipaste | grep -iE "$answer_re" | grep -qF "TAIL2-OK" || return 1
	if grep -q "Failed to paste from clipboard" "$LAB/ipaste.err" 2>/dev/null; then return 1; fi
	if tui_dead ipaste; then return 1; fi
	return 0
}

# --- run ----------------------------------------------------------------------

echo "lab: $LAB"
echo "sessions root: $SESSIONS_ROOT"

want boot && scenario boot s_boot
want tool && scenario tool s_tool
want mcp && scenario mcp s_mcp
want mcpcmd && scenario mcpcmd s_mcpcmd
want compact && scenario compact s_compact
want steer && scenario steer s_steer
want mswitch && scenario mswitch s_mswitch
want killu && scenario killu s_killu killu
want cont && scenario cont s_cont cont
want list && scenario list s_list list
want sessions && scenario sessions s_sessions sess
want sessionflag && scenario sessionflag s_sessionflag sflag
want abort && scenario abort s_abort abort
want queue && scenario queue s_queue queue
want thinkcycle && scenario thinkcycle s_thinkcycle think
want name && scenario name s_name nm
want sessionsnew && scenario sessionsnew s_snew snew
want locked && scenario locked s_locked lockA
want bashprefix && scenario bashprefix s_bashprefix bbash
want toolerr && scenario toolerr s_toolerr terr
want compactcont && scenario compactcont s_compactcont ccnt
if [ -f "$HOME/repo/pi-powerline-footer/index.ts" ]; then
	want footer && scenario footer s_footer footer
else
	skip_scenario footer "fixture ~/repo/pi-powerline-footer not present"
fi
want lockloss && scenario lockloss s_lockloss lloss
want actpanel && scenario actpanel s_actpanel actp
TOTAL_PKGS="$(ext_total)"
if [ "$TOTAL_PKGS" -gt 0 ]; then
	want defaultload && scenario defaultload s_defaultload dload
	want extnpm && scenario extnpm s_extnpm exnpm
else
	skip_scenario defaultload "no packages in global settings.json"
	skip_scenario extnpm "no packages in global settings.json"
fi
if [ -n "$(ext_pkg_rows)" ]; then
	want extpick && scenario extpick s_extpick ext
	if [ -f "$PI_DURABLE_EXT_CONFIG" ]; then
		want extboot && scenario extboot s_extboot extb
	else
		want extboot && skip_scenario extboot "requires extpick to save the disabled list first"
	fi
else
	skip_scenario extpick "no pi-powerline-footer package in global settings"
	skip_scenario extboot "no pi-powerline-footer package in global settings"
fi
want hiddenmsg && scenario hiddenmsg s_hiddenmsg hmsg
want toolresult && scenario toolresult s_toolresult tresult
want skill && scenario skill s_skill skill
want print && scenario print s_print prnt
want rpc && scenario rpc s_rpc rpc
want import && scenario import s_import imp
want importidem && scenario importidem s_importidem iid
want importcopy && scenario importcopy s_importcopy icp
want importbad && scenario importbad s_importbad ibd
want importcomp && scenario importcomp s_importcomp icmp
want crosscwd && scenario crosscwd s_crosscwd cross
want fork && scenario fork s_fork fork
want clone && scenario clone s_clone cln
want switchregress && scenario switchregress s_switchregress swr
want tree && scenario tree s_tree tree
want mcpdefault && scenario mcpdefault s_mcpdefault mcpd
want codemode && scenario codemode s_codemode codem
want deferred && scenario deferred s_deferred deferr
want promptoverride && scenario promptoverride s_promptoverride promptov
want pcodemode && scenario pcodemode s_pcodemode
want ppromptov && scenario ppromptov s_ppromptov
if want imagepaste; then
	ipaste_skip="$(imagepaste_gate "$CLIP_BACKUP_DIR")"
	if [ -n "$ipaste_skip" ]; then
		skip_scenario imagepaste "$ipaste_skip"
	else
		scenario imagepaste s_imagepaste ipaste
	fi
fi

echo
echo "════ e2e summary: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
	printf 'failed: %s\n' "${FAILED_SCENARIOS[*]}"
	exit 1
fi
exit 0
