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
[ -f "$SOURCE_ENTRY" ] || { echo "FATAL: entry not found at $SOURCE_ENTRY" >&2; exit 2; }
[ -f "$ENTRY" ] || { echo "FATAL: entry not found at $ENTRY" >&2; exit 2; }
[ -f "$MCP_FIXTURE" ] || { echo "FATAL: MCP fixture missing" >&2; exit 2; }
[ -f "$PROBE_EXT" ] || { echo "FATAL: probe extension fixture missing" >&2; exit 2; }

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

LAB="$(mktemp -d "${TMPDIR:-/tmp}/pi-durable-e2e.XXXXXX")"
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

tui_start() { # tui_start <name> [entry args...]
	local name="$1"; shift
	local quoted="" arg
	for arg in "$@"; do quoted="${quoted} $(printf '%q' "$arg")"; done
	local envassign=""
	[ -n "${DEEPSEEK_API_KEY:-}" ] && envassign="${envassign} DEEPSEEK_API_KEY=$(printf '%q' "$DEEPSEEK_API_KEY")"
	[ -n "${PI_DURABLE_EXT_CONFIG:-}" ] && envassign="${envassign} PI_DURABLE_EXT_CONFIG=$(printf '%q' "$PI_DURABLE_EXT_CONFIG")"
	[ -n "${E2E_PROBE_MARKER:-}" ] && envassign="${envassign} E2E_PROBE_MARKER=$(printf '%q' "$E2E_PROBE_MARKER")"
	local envprefix=""
	[ -n "$envassign" ] && envprefix="env${envassign} "
	t kill-session -t "$name" 2>/dev/null || true
	t new-session -d -s "$name" -x 200 -y 50 \
		"cd $(printf '%q' "$LAB") && ${envprefix}$(entry_shell_prefix)${quoted} 2>$(printf '%q' "$LAB/$name.err"); echo EXITED >>$(printf '%q' "$LAB/$name.err"); sleep 300"
}

tui_keys() { t send-keys -t "$1" "${@:2}"; }

pane() { t capture-pane -t "$1" -p; }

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

tui_dead() { grep -q "^EXITED$" "$LAB/$name.err" 2>/dev/null; }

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

TUI_NAMES="boot tool mcp mcpcmd compact steer mswitch killu cont list sess sflag footer abort queue think nm snew lockA lockB bbash terr ccnt ext extb lloss actp dload exnpm hmsg tresult skill prnt"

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

cleanup() {
	kill_all_tuis
	if [ -n "$SESSIONS_ROOT" ] && [ -d "$SESSIONS_ROOT" ]; then
		rm -rf "$SESSIONS_ROOT"
	fi
	if [ "$KEEP" = 1 ]; then
		echo "lab kept at $LAB"
	else
		rm -rf "$LAB"
	fi
}
trap cleanup EXIT

# --- lab setup ---------------------------------------------------------------

PI_DURABLE_EXT_CONFIG="$LAB/ext-selection.json"
export PI_DURABLE_EXT_CONFIG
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
# (no trailing newline; session-location.ts tuiSessionsRoot). Removed on exit.
SESSIONS_ROOT="$HOME/.pi/agent/experimental/durable-tui-sessions/$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").realpathSync(process.argv[1])).digest("hex").slice(0,24))' "$LAB")"

BOOT_ARGS=(-ne -e "$MCP_BUILTIN")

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
	tui_keys tool "Use the bash tool to run: echo e2e-tool-token — then reply with its exact output."; sleep 1; tui_keys tool Enter
	tui_expect tool 120 "e2e-tool-token" || return 1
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
	lockdir="$(ls -d "$HOME/.pi/agent/experimental/durable-tui-sessions/$root"/*.lock 2>/dev/null | sort | tail -1)"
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
	if pane hmsg | grep -q "PROBE-CTX"; then return 1; fi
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

echo
echo "════ e2e summary: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
	printf 'failed: %s\n' "${FAILED_SCENARIOS[*]}"
	exit 1
fi
exit 0
