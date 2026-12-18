#!/usr/bin/env bash
#
# Fork layer: build the self-contained `pi-durable-tui` release archive.
#
# WHY NOT A BUN BINARY: upstream build-binaries.sh compiles a single-file
# executable with `bun build --compile`. That route is closed to durable-tui —
# its conversation store is backed by Node's built-in `node:sqlite`
# (@earendil-works/pi-durable/storage/sqlite/node), which Bun does not
# implement ("No such built-in module: node:sqlite" at runtime). The archive
# therefore ships the esbuild bundle plus the runtime packages the bundle
# leaves external or resolves from disk at runtime, and runs on stock Node.
#
# Usage:
#   ./scripts/build-durable-tui-release.sh [--skip-build] [--out <dir>] [--platform <name>]
#
# Options:
#   --skip-build       Reuse the existing upstream package dist/ (still
#                      recompile the durable-tui tree and rebuild the bundle)
#   --out <dir>        Output directory (default: release/)
#   --platform <name>  darwin-arm64 | darwin-x64 | linux-x64 | linux-arm64
#                      (default: the host platform)
#
# Output:
#   <out>/pi-durable-tui-<version>-<platform>.tar.gz
#   <out>/pi-durable-tui-<version>-<platform>.tar.gz.sha256
#   <out>/aiwayds-pi-durable-tui-<version>.tgz
#   <out>/aiwayds-pi-durable-tui-<version>.tgz.sha256
#
# The archive and the npm tarball package the same staged tree; platform only
# changes the archive filename. Both unpacks contain:
#   pi-durable-tui        launcher (node ./bundle/durable-tui.js)
#   bundle/               esbuild output; every dependency except the externals
#                         below is inlined here
#   bundle/native/        pi-tui native prebuilds (same relative tree as the
#                         upstream pi-tui package's native/) so the bundled
#                         clipboard loader resolves them via <moduleDir>/../native
#   dist/                 runtime assets resolved under <install>/dist by
#                         src/config.ts helpers (builtin themes, interactive
#                         assets, HTML export templates) plus docs/examples
#                         referenced from the system prompt
#   package.json          pins the runtime dependencies listed below
#   README.md             install + usage
#   CHANGELOG.md
#
# Install: unpack, run `npm install --omit=dev` inside, then ./pi-durable-tui

set -euo pipefail

cd "$(dirname "$0")/.."

SKIP_BUILD=false
OUTPUT_DIR="release"
PLATFORM=""

while [[ $# -gt 0 ]]; do
    case $1 in
        --skip-build) SKIP_BUILD=true; shift ;;
        --out) OUTPUT_DIR="$2"; shift 2 ;;
        --platform) PLATFORM="$2"; shift 2 ;;
        *) echo "Unknown option: $1"; exit 1 ;;
    esac
done

case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) host_platform="darwin-arm64" ;;
    Darwin-x86_64) host_platform="darwin-x64" ;;
    Linux-x86_64) host_platform="linux-x64" ;;
    Linux-aarch64) host_platform="linux-arm64" ;;
    *) echo "Unsupported host: $(uname -s)-$(uname -m)"; exit 1 ;;
esac
PLATFORM="${PLATFORM:-$host_platform}"
case "$PLATFORM" in
    darwin-arm64|darwin-x64|linux-x64|linux-arm64) ;;
    *) echo "Invalid platform: $PLATFORM"; exit 1 ;;
esac

if [[ "$OUTPUT_DIR" != /* ]]; then
    OUTPUT_DIR="$(pwd)/$OUTPUT_DIR"
fi

# Remove stale durable-tui build artifacts before gating. dist/ is not cleaned
# by tsc, so old bundle or experimental output could satisfy the assertions
# below or be packed into the archive.
echo "==> Cleaning stale durable-tui build artifacts..."
rm -rf packages/coding-agent/dist/bundle packages/coding-agent/dist/experimental

# Remove any npm tarball (and its checksum) left in the output directory by an
# earlier run, so this run always repacks from the staging tree just built.
# Only the npm tarball and its checksum are removed; platform archives and
# their checksums are kept.
rm -f "$OUTPUT_DIR"/aiwayds-pi-durable-tui-*.tgz "$OUTPUT_DIR"/aiwayds-pi-durable-tui-*.tgz.sha256

# Build gate. `npm run build` alone is not enough: its tsconfig.build.json
# excludes src/experimental, so dist/experimental is never recompiled (tsc
# does not clean dist) and build-coding-agent-bundle.mjs either bundles stale
# durable-tui output or, on a clean checkout, silently skips the durable-tui
# entry and its sibling extensions altogether. Both branches therefore run the
# same gate as the release workflow: workspace build, durable tsc, bundle.
if [[ "$SKIP_BUILD" == "false" ]]; then
    echo "==> Building all workspace packages..."
    npm run build
else
    echo "==> Skipping workspace build (--skip-build)"
fi
echo "==> Recompiling the experimental durable-tui tree..."
npx tsc -p packages/coding-agent/tsconfig.build.durable.json
echo "==> Rebuilding the coding-agent bundle..."
node scripts/build-coding-agent-bundle.mjs

# Packaging gate: fail loudly instead of shipping a launcher whose import
# fails (or an archive missing the extensions main.ts loads at startup) when
# the bundle step skipped the durable-tui entry.
REQUIRED_BUNDLE_FILES=(
    packages/coding-agent/dist/bundle/durable-tui.js
    packages/coding-agent/dist/bundle/durable-tui-runtime.js
    packages/coding-agent/dist/bundle/activity-panel.js
    packages/coding-agent/dist/bundle/extensions-manager.js
    packages/coding-agent/dist/bundle/session-guard.js
    packages/coding-agent/dist/bundle/sessions-extension.js
)
missing_bundle_files=""
for file in "${REQUIRED_BUNDLE_FILES[@]}"; do
    if [[ ! -f "$file" ]]; then
        missing_bundle_files="${missing_bundle_files:+$missing_bundle_files, }$file"
    fi
done
if [[ -n "$missing_bundle_files" ]]; then
    echo "error: durable-tui bundle is incomplete; missing: $missing_bundle_files" >&2
    echo "Run the build gate (npm run build && npx tsc -p packages/coding-agent/tsconfig.build.durable.json && node scripts/build-coding-agent-bundle.mjs) and retry." >&2
    exit 1
fi

# The fork's own version line, deliberately independent of upstream pi's 1.x.
# Keeping it in VERSION (not packages/coding-agent/package.json) means an
# upstream version bump never collides with this fork's releases.
VERSION="$(tr -d '[:space:]' < VERSION)"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

BUNDLE_DIR="$STAGE/pi-durable-tui"
mkdir -p "$BUNDLE_DIR"
cp -r packages/coding-agent/dist/bundle "$BUNDLE_DIR/bundle"

# Runtime assets the bundled-node layout resolves under <install>/dist via the
# helpers in packages/coding-agent/src/config.ts (getThemesDir,
# getInteractiveAssetsDir, getExportTemplateDir). Mirrors upstream copy-assets,
# but copied from src so the archive does not depend on copy-assets having run
# for the current dist/ (--skip-build skips it). Missing theme files crash the
# settings/theme selector with ENOENT on open.
mkdir -p "$BUNDLE_DIR/dist/modes/interactive/theme" \
	"$BUNDLE_DIR/dist/modes/interactive/assets" \
	"$BUNDLE_DIR/dist/core/export-html/vendor"
cp packages/coding-agent/src/modes/interactive/theme/*.json "$BUNDLE_DIR/dist/modes/interactive/theme/"
cp packages/coding-agent/src/modes/interactive/assets/*.png "$BUNDLE_DIR/dist/modes/interactive/assets/"
cp packages/coding-agent/src/core/export-html/template.html \
	packages/coding-agent/src/core/export-html/template.css \
	packages/coding-agent/src/core/export-html/template.js \
	"$BUNDLE_DIR/dist/core/export-html/"
cp packages/coding-agent/src/core/export-html/vendor/*.js "$BUNDLE_DIR/dist/core/export-html/vendor/"

# Docs and examples interpolated into the system prompt (getDocsPath /
# getExamplesPath). Every upstream distribution channel ships them (npm files
# field, bun copy-binary-assets); the archive matches.
cp -r packages/coding-agent/docs "$BUNDLE_DIR/docs"
cp -r packages/coding-agent/examples "$BUNDLE_DIR/examples"

# Native platform prebuilds (clipboard and modifier helpers). Upstream ships
# them inside the pi-tui package as native/<platform>/prebuilds/<platform>-<arch>/
# *.node, resolved by getNativeModuleCandidates() relative to the loader's
# module directory. In the bundle the loader is compiled into bundle/chunks, so
# its ../native candidate is bundle/native: copying the whole native tree at
# that root keeps the same relative layout and makes getNativeClipboard() work.
# The prebuilds are tracked in git for every supported platform, so a clean
# checkout has them; guard the copy for trees without them (assertion below).
NATIVE_SRC="packages/tui/native"
if [[ -d "$NATIVE_SRC" ]]; then
	cp -r "$NATIVE_SRC" "$BUNDLE_DIR/bundle/native"
	if [[ -n "$(find "$NATIVE_SRC" -path '*/prebuilds/*' -name '*.node' 2>/dev/null | head -n 1)" ]]; then
		source_prebuilds="$(find "$NATIVE_SRC" -path '*/prebuilds/*' -name '*.node' | wc -l | tr -d ' ')"
		staged_prebuilds="$(find "$BUNDLE_DIR/bundle/native" -path '*/prebuilds/*' -name '*.node' | wc -l | tr -d ' ')"
		if [[ "$staged_prebuilds" -lt 1 || "$staged_prebuilds" -ne "$source_prebuilds" ]]; then
			echo "error: staged native prebuilds ($staged_prebuilds) do not match checkout ($source_prebuilds)" >&2
			exit 1
		fi
	fi
fi

# The manifest template lives in scripts/ so it is reviewed as JSON instead of
# hiding in a heredoc. __VERSION__ comes from VERSION. Dependency pins are
# checked against the workspace's installed versions: a workspace dependency
# bump that forgets this template fails the build instead of shipping a stale
# pin. Keep the dependency list to packages the bundle actually resolves at
# runtime: @silvia-odwyer/photon-node and jiti are external in
# build-coding-agent-bundle.mjs, quickjs-wasi is resolved via createRequire for
# quickjs.wasm (getQuickJSWasmPath in src/config.ts). bufferutil,
# utf-8-validate and kerberos appear in the bundle only inside guarded optional
# paths that work when absent; supports-color is not referenced at all.
node - "$VERSION" "$BUNDLE_DIR/package.json" <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const [version, outPath] = process.argv.slice(2);
const manifest = JSON.parse(
	fs.readFileSync("scripts/durable-tui-package.json.template", "utf8").replaceAll("__VERSION__", version),
);
if (manifest.version !== version) {
	throw new Error(`manifest version ${manifest.version} does not match VERSION ${version}`);
}
for (const [name, pin] of Object.entries(manifest.dependencies)) {
	const installed = JSON.parse(fs.readFileSync(path.join("node_modules", name, "package.json"), "utf8")).version;
	if (installed !== pin) {
		throw new Error(`manifest pins ${name}@${pin}, but the workspace has ${installed}`);
	}
}
fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, "\t")}\n`);
NODE

# Launcher. Mirrors the local pi-durable-tui wrapper's contract, but resolves
# relative to its own directory so the archive is relocatable.
cat > "$BUNDLE_DIR/pi-durable-tui" <<'EOF'
#!/usr/bin/env node
// pi-durable-tui — the stable pi TUI on the durable runtime.
//
// Dynamic import, not createRequire: the runtime graph has top-level await,
// which require() rejects with ERR_REQUIRE_ASYNC_MODULE.
import { enableCompileCache } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

enableCompileCache();
const here = dirname(fileURLToPath(import.meta.url));
import(join(here, "bundle", "durable-tui.js"));
EOF
chmod +x "$BUNDLE_DIR/pi-durable-tui"

cp README.md "$BUNDLE_DIR/README.md"
cp CHANGELOG.md "$BUNDLE_DIR/CHANGELOG.md" 2>/dev/null || true
cp packages/coding-agent/CHANGELOG.md "$BUNDLE_DIR/UPSTREAM-CHANGELOG.md" 2>/dev/null || true
cp LICENSE "$BUNDLE_DIR/LICENSE" 2>/dev/null || true

# Ship a lockfile so the install is reproducible without network resolution
# guesswork. `npm install --package-lock-only` writes it in place — only the
# manifest is kept, no node_modules is materialized.
( cd "$BUNDLE_DIR" && npm install --package-lock-only --omit=dev --no-audit --no-fund >/dev/null )

write_sha256() {
    local file="$1"
    if command -v sha256sum >/dev/null 2>&1; then
        ( cd "$OUTPUT_DIR" && sha256sum "$file" > "$file.sha256" )
    else
        ( cd "$OUTPUT_DIR" && shasum -a 256 "$file" > "$file.sha256" )
    fi
}

ARCHIVE="pi-durable-tui-${VERSION}-${PLATFORM}.tar.gz"
mkdir -p "$OUTPUT_DIR"
tar -czf "$OUTPUT_DIR/$ARCHIVE" -C "$STAGE" pi-durable-tui
write_sha256 "$ARCHIVE"

# npm tarball from the same staging directory. npm names a scoped package
# @scope/name as scope-name-<version>.tgz; the files whitelist in the manifest
# keeps package-lock.json out. The tarball is platform-independent and is
# packed fresh on every run (any tarball from a previous run was removed at
# startup), but at most once per run: the flag below guards the pack so it is
# not repeated if this script ever iterates over several platforms.
NPM_ARCHIVE="aiwayds-pi-durable-tui-${VERSION}.tgz"
NPM_PACKED=false
if [[ "$NPM_PACKED" == "false" ]]; then
    ( cd "$BUNDLE_DIR" && npm pack --pack-destination "$OUTPUT_DIR" >/dev/null )
    if [[ ! -f "$OUTPUT_DIR/$NPM_ARCHIVE" ]]; then
        echo "Expected npm tarball not found: $OUTPUT_DIR/$NPM_ARCHIVE"
        exit 1
    fi
    NPM_PACKED=true
fi
write_sha256 "$NPM_ARCHIVE"

echo "==> Done."
ls -lh "$OUTPUT_DIR/$ARCHIVE" "$OUTPUT_DIR/$NPM_ARCHIVE"
cat "$OUTPUT_DIR/$ARCHIVE.sha256" "$OUTPUT_DIR/$NPM_ARCHIVE.sha256"
