// Durable TUI extension manifest: /extensions records which global
// settings.json packages are DISABLED instead of allowing a selected subset.
//
// Startup wiring (main.ts): call loadEnabledPackages() to get the boot set —
// `all` is every global settings package, `enabled` is that list minus the
// disabled keys in the manifest. With no saved manifest every package is
// enabled, and resolveExtensionBootPlan() then leaves upstream extension
// discovery untouched (the same resource loading as --with-extensions). When a
// package is disabled, the enabled set rides on additionalExtensionPaths:
// local directories by path and installed npm packages by their managed
// `<agentDir>/npm/node_modules/<name>` directory, so the resource loader sees
// the same directory as the settings package and registers its resources once.
// Only uninstalled npm specs keep their `npm:` source (temporary install).
//
// Manifest: ~/.pi/agent/durable-tui-extensions.json (PI_DURABLE_EXT_CONFIG
// overrides the path), schema 2:
//   { "schema": 2, "disabled": string[], "savedAt": string }
// Disabled keys are the package source strings exactly as written in
// settings.json (e.g. "/Users/x/pi-foo" or "npm:awesome-pi-themes").
// A legacy v1 file ({ selected }) is copied to <manifest>.v1.bak and replaced
// with schema 2 with an empty disabled list; its allow-list only applied to
// the retired clean-mode boot, so it is not converted.
//
// All filesystem and clock side effects are parameters so tests can inject
// fakes; production callers rely on the defaults.

import { readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { minimatch } from "minimatch";
import { CONFIG_DIR_NAME, getAgentDir } from "../../config.ts";
import { BUILTIN_PATH_PREFIX } from "../../core/source-info.ts";

/** Filesystem operations used by the picker; tests inject fakes. */
export interface ExtensionPickerFs {
	readFile(path: string): Promise<string>;
	writeFile(path: string, content: string): Promise<void>;
	stat(path: string): Promise<{ isDirectory(): boolean }>;
}

/** One global settings package the manifest can disable. */
export interface PackageCandidate {
	/** Directory basename for local packages, or npm package name without scope/version. */
	name: string;
	/** Source string as written in settings.json; the key stored in `disabled`. */
	source: string;
	/** Resolved absolute directory for existing local directory sources; unset for npm specs. */
	path?: string;
}

/** Result of subtracting the manifest's disabled keys from the settings packages. */
export interface EnabledPackages {
	/** Every global settings package, in settings order. */
	all: readonly PackageCandidate[];
	/** Packages whose source is not disabled. */
	enabled: readonly PackageCandidate[];
	/** Disabled keys with no matching settings package; ignored, dropped on next save. */
	stale: readonly string[];
	/** Set only when this call migrated a legacy v1 manifest in place. */
	legacyManifestMigration?: { backupPath: string };
}

const defaultFs: ExtensionPickerFs = {
	readFile: (path) => readFile(path, "utf8"),
	writeFile: (path, content) => writeFile(path, content, "utf8"),
	stat: (path) => stat(path),
};

/** Manifest location: PI_DURABLE_EXT_CONFIG override, else the agent dir. */
export function extensionManifestPath(): string {
	const override = process.env.PI_DURABLE_EXT_CONFIG;
	if (override !== undefined && override !== "") return override;
	return join(getAgentDir(), "durable-tui-extensions.json");
}

type ParsedManifest = { kind: "v1" } | { kind: "v2"; disabled: string[] } | { kind: "invalid" };

// The manifest is a stored file format, so its shape is checked at runtime.
function parseManifest(raw: string): ParsedManifest {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { kind: "invalid" };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { kind: "invalid" };
	const record = parsed as { schema?: unknown; disabled?: unknown; selected?: unknown };
	if (record.schema === 2) {
		if (!Array.isArray(record.disabled)) return { kind: "invalid" };
		const disabled = record.disabled.filter((entry): entry is string => typeof entry === "string");
		return { kind: "v2", disabled };
	}
	if ((record.schema === undefined || record.schema === 1) && Array.isArray(record.selected)) return { kind: "v1" };
	return { kind: "invalid" };
}

function formatManifest(disabled: readonly string[], now: Date): string {
	return `${JSON.stringify({ schema: 2, disabled: [...disabled], savedAt: now.toISOString() }, null, "\t")}\n`;
}

async function rewriteLegacyManifest(
	manifestPath: string,
	originalRaw: string,
	fs: ExtensionPickerFs,
	now: () => Date,
): Promise<void> {
	const backupPath = `${manifestPath}.v1.bak`;
	// Keep the original backup if an earlier attempt already wrote one.
	const existing = await fs.readFile(backupPath).catch(() => undefined);
	if (existing === undefined) await fs.writeFile(backupPath, originalRaw);
	await fs.writeFile(manifestPath, formatManifest([], now()));
}

/**
 * Migrates a legacy v1 manifest in place: copies the original to
 * `<manifest>.v1.bak` and writes schema 2 with an empty disabled list.
 * Returns true only on the call that performed the migration.
 */
export async function migrateLegacyManifest(
	manifestPath: string = extensionManifestPath(),
	fs: ExtensionPickerFs = defaultFs,
	now: () => Date = () => new Date(),
): Promise<boolean> {
	const raw = await fs.readFile(manifestPath).catch(() => undefined);
	if (raw === undefined || parseManifest(raw).kind !== "v1") return false;
	await rewriteLegacyManifest(manifestPath, raw, fs, now);
	return true;
}

/** Reads the disabled source keys; a missing or unreadable manifest means none. */
export async function readDisabledList(
	manifestPath: string = extensionManifestPath(),
	fs: ExtensionPickerFs = defaultFs,
	now: () => Date = () => new Date(),
): Promise<string[]> {
	const { disabled } = await readDisabledState(manifestPath, fs, now);
	return disabled;
}

async function readDisabledState(
	manifestPath: string,
	fs: ExtensionPickerFs,
	now: () => Date,
): Promise<{ disabled: string[]; migrated: boolean }> {
	const raw = await fs.readFile(manifestPath).catch(() => undefined);
	if (raw === undefined) return { disabled: [], migrated: false };
	const manifest = parseManifest(raw);
	if (manifest.kind === "v1") {
		// v1's allow-list only applied to the clean-mode boot that no longer exists;
		// the new default loads every package, so the migrated list starts empty.
		try {
			await rewriteLegacyManifest(manifestPath, raw, fs, now);
			return { disabled: [], migrated: true };
		} catch (error) {
			console.error("[durable-tui] failed to migrate v1 extensions manifest:", error);
			return { disabled: [], migrated: false };
		}
	}
	return { disabled: manifest.kind === "v2" ? manifest.disabled : [], migrated: false };
}

/** Writes the schema 2 manifest with the given disabled source keys. */
export async function writeDisabledList(
	disabled: readonly string[],
	manifestPath: string = extensionManifestPath(),
	fs: ExtensionPickerFs = defaultFs,
	now: () => Date = () => new Date(),
): Promise<void> {
	await fs.writeFile(manifestPath, formatManifest(disabled, now()));
}

/** Parses global settings.json `packages` into selectable candidates. */
export async function readGlobalPackages(
	settingsPath: string = join(getAgentDir(), "settings.json"),
	fs: ExtensionPickerFs = defaultFs,
): Promise<PackageCandidate[]> {
	const raw = await fs.readFile(settingsPath).catch(() => undefined);
	if (raw === undefined) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (typeof parsed !== "object" || parsed === null) return [];
	const packages = (parsed as { packages?: unknown }).packages;
	if (!Array.isArray(packages)) return [];
	const baseDir = dirname(settingsPath);
	const candidates: PackageCandidate[] = [];
	const seenSources = new Set<string>();
	for (const entry of packages) {
		const source = readPackageSource(entry);
		if (source === undefined || source === "" || seenSources.has(source)) continue;
		seenSources.add(source);
		const candidate = await readCandidate(source, baseDir, fs);
		if (candidate !== undefined) candidates.push(candidate);
	}
	return candidates;
}

// settings.json is stored input: string sources and { source, filter? } objects.
function readPackageSource(entry: unknown): string | undefined {
	if (typeof entry === "string") return entry;
	if (typeof entry !== "object" || entry === null) return undefined;
	const source = (entry as { source?: unknown }).source;
	return typeof source === "string" ? source : undefined;
}

async function readCandidate(
	source: string,
	baseDir: string,
	fs: ExtensionPickerFs,
): Promise<PackageCandidate | undefined> {
	if (source.startsWith("npm:")) {
		return { name: npmDisplayName(source.slice("npm:".length)), source };
	}
	const path = isAbsolute(source) ? source : resolve(baseDir, source);
	const isDirectory = await fs.stat(path).then(
		(info) => info.isDirectory(),
		() => false,
	);
	if (!isDirectory) return undefined;
	return { name: basename(path), source, path };
}

function npmDisplayName(spec: string): string {
	const trimmed = spec.trim();
	const versionAt = trimmed.startsWith("@") ? trimmed.indexOf("@", trimmed.indexOf("/") + 1) : trimmed.indexOf("@");
	const name = versionAt === -1 ? trimmed : trimmed.slice(0, versionAt);
	const slash = name.indexOf("/");
	return slash === -1 ? name : name.slice(slash + 1);
}

/** Full npm package name (scope kept) from an `npm:` spec; version is stripped. */
function npmPackageName(spec: string): string | undefined {
	const trimmed = spec.trim();
	if (trimmed === "") return undefined;
	const match = trimmed.match(/^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/);
	const name = match?.[1] ?? trimmed;
	if (name.split("/").some((part) => part === "" || part === "." || part === "..")) return undefined;
	return name;
}

/**
 * Resolves an installed user-scope npm package directory from its `npm:` source.
 * Mirrors package-manager's managed layout `<agentDir>/npm/node_modules/<name>`.
 * Returns undefined when the package is not installed there.
 */
export async function resolveInstalledNpmPackageDir(
	source: string,
	agentDir: string = getAgentDir(),
	fs: ExtensionPickerFs = defaultFs,
): Promise<string | undefined> {
	if (!source.startsWith("npm:")) return undefined;
	const name = npmPackageName(source.slice("npm:".length));
	if (name === undefined) return undefined;
	const nodeModulesDir = resolve(agentDir, "npm", "node_modules");
	const dir = resolve(nodeModulesDir, ...name.split("/"));
	if (!dir.startsWith(`${nodeModulesDir}${sep}`)) return undefined;
	const info = await fs.stat(dir).catch(() => undefined);
	return info?.isDirectory() ? dir : undefined;
}

/** Source string handed to the resource loader at startup. */
async function packageBootSource(pkg: PackageCandidate, agentDir: string, fs: ExtensionPickerFs): Promise<string> {
	if (pkg.path !== undefined) return pkg.path;
	if (pkg.source.startsWith("npm:")) {
		return (await resolveInstalledNpmPackageDir(pkg.source, agentDir, fs)) ?? pkg.source;
	}
	return pkg.source;
}

/** Raw settings source keys used by the /extensions seam to track applied packages. */
function packageSourceKey(pkg: PackageCandidate): string {
	return pkg.path ?? pkg.source;
}

export interface ExtensionBootPlanInput {
	/** Boot mode chosen from CLI flags. */
	mode: "none" | "all" | "enabled";
	/** Every global settings package, in settings order (empty for none). */
	packages: readonly PackageCandidate[];
	/** Enabled subset; defaults to `packages`. */
	enabled?: readonly PackageCandidate[];
}

export interface ExtensionBootPlan {
	/** True when upstream must skip settings packages. */
	noExtensions: boolean;
	/**
	 * Package sources for additionalExtensionPaths. Undefined when upstream
	 * discovers the settings packages itself (default with nothing disabled, or
	 * --with-extensions).
	 */
	additionalExtensionPaths: string[] | undefined;
	/** Enabled settings source keys already loaded at boot. */
	appliedSources: string[];
}

/** Maps the boot mode and enabled set to the session's extension wiring. */
export async function resolveExtensionBootPlan(
	input: ExtensionBootPlanInput,
	agentDir: string = getAgentDir(),
	fs: ExtensionPickerFs = defaultFs,
): Promise<ExtensionBootPlan> {
	if (input.mode === "none") {
		return { noExtensions: true, additionalExtensionPaths: undefined, appliedSources: [] };
	}
	const enabled = input.enabled ?? input.packages;
	if (input.mode === "all" || enabled.length === input.packages.length) {
		// Nothing disabled: upstream loads every settings package, same as --with-extensions.
		return {
			noExtensions: false,
			additionalExtensionPaths: undefined,
			appliedSources: enabled.map(packageSourceKey),
		};
	}
	const additionalExtensionPaths = await Promise.all(enabled.map((pkg) => packageBootSource(pkg, agentDir, fs)));
	return {
		noExtensions: true,
		additionalExtensionPaths,
		appliedSources: enabled.map(packageSourceKey),
	};
}

// --- built-in MCP settings gate --------------------------------------------
// Upstream resolves built-in extensions during package discovery: enabled
// unless the settings `extensions` patterns exclude them (`-builtin:mcp` /
// `!builtin:mcp`), with project `+`/`-`/`!` overrides winning
// (package-manager.ts). Filtered boot turns that discovery off, so the boot
// plan re-checks the same settings before carrying `builtin:mcp` on a CLI
// path; a user's --no-extensions skips the check entirely (upstream
// semantics: no built-ins at all under noExtensions).

/** The synthetic path the built-in MCP extension resolves under. */
export const BUILTIN_MCP_PATH = `${BUILTIN_PATH_PREFIX}mcp`;

/** Matches a built-in path the way upstream does for `builtin:<name>`: glob patterns for `!`, exact for `+`/`-` (the basename route is identical for built-in paths). */
function matchesBuiltinPath(path: string, target: string, exact: boolean): boolean {
	const normalized = target.startsWith("./") ? target.slice(2) : target;
	if (exact) return normalized === path;
	return minimatch(path, normalized) || minimatch(basename(path), normalized);
}

/** Global settings patterns: `!` excludes, `+` force-includes, `-` force-excludes (category precedence, mirroring isEnabledByOverrides). */
function globalBuiltinEnabled(path: string, patterns: readonly string[]): boolean {
	const overrides = patterns.filter((p) => p.startsWith("!") || p.startsWith("+") || p.startsWith("-"));
	const excludes = overrides.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
	const forceIncludes = overrides.filter((p) => p.startsWith("+")).map((p) => p.slice(1));
	const forceExcludes = overrides.filter((p) => p.startsWith("-")).map((p) => p.slice(1));
	let enabled = true;
	if (excludes.some((target) => matchesBuiltinPath(path, target, false))) enabled = false;
	if (forceIncludes.some((target) => matchesBuiltinPath(path, target, true))) enabled = true;
	if (forceExcludes.some((target) => matchesBuiltinPath(path, target, true))) enabled = false;
	return enabled;
}

/** Project override patterns (`+`/`-`/`!`): the last matching entry wins (mirroring applyAutoloadDisabledPatterns over the override subset). */
function projectBuiltinEnabled(path: string, patterns: readonly string[]): boolean | undefined {
	let enabled: boolean | undefined;
	for (const pattern of patterns) {
		if (!pattern.startsWith("!") && !pattern.startsWith("+") && !pattern.startsWith("-")) continue;
		const exact = pattern.startsWith("+") || pattern.startsWith("-");
		if (!matchesBuiltinPath(path, pattern.slice(1), exact)) continue;
		enabled = pattern.startsWith("+");
	}
	return enabled;
}

/** Whether settings leave the built-in MCP extension enabled: project overrides win, then global patterns (the upstream package-manager built-in resolution). */
export function isBuiltinMcpEnabledBySettings(
	globalPatterns: readonly string[],
	projectPatterns: readonly string[],
): boolean {
	return (
		projectBuiltinEnabled(BUILTIN_MCP_PATH, projectPatterns) ?? globalBuiltinEnabled(BUILTIN_MCP_PATH, globalPatterns)
	);
}

/**
 * Whether a filtered-boot session must carry `builtin:mcp` on a CLI path: the
 * session's *current* settings, read for this cwd. Upstream discovery re-reads
 * settings on every resource-loader rebuild, so the decision has to be made per
 * session (P2-4) — a boot-time answer would freeze the boot cwd's settings for
 * every later switch. The boot-mode facts (default mode with upstream discovery
 * skipped) are the caller's: main() collapses them into the facade's
 * `builtinMcpCliPathGate` flag, which only the filtered boot submode sets.
 */
export async function shouldLoadBuiltInMcpViaCliPath(cwd: string, agentDir: string = getAgentDir()): Promise<boolean> {
	const patterns = await readBuiltinMcpSettingsPatterns(cwd, agentDir);
	return isBuiltinMcpEnabledBySettings(patterns.global, patterns.project);
}

/** Reads the settings `extensions` patterns the boot-time builtin gate checks (global agent settings + project `.pi/settings.json`; missing files yield empty lists). */
export async function readBuiltinMcpSettingsPatterns(
	cwd: string,
	agentDir: string = getAgentDir(),
	fs: ExtensionPickerFs = defaultFs,
): Promise<{ global: string[]; project: string[] }> {
	const readPatterns = async (path: string): Promise<string[]> => {
		const raw = await fs.readFile(path).catch(() => undefined);
		if (raw === undefined) return [];
		try {
			const parsed = JSON.parse(raw) as { extensions?: unknown };
			if (!Array.isArray(parsed.extensions)) return [];
			return parsed.extensions.filter((entry): entry is string => typeof entry === "string");
		} catch {
			return [];
		}
	};
	return {
		global: await readPatterns(join(agentDir, "settings.json")),
		project: await readPatterns(join(cwd, CONFIG_DIR_NAME, "settings.json")),
	};
}

/** Subtracts disabled source keys from the settings candidates. */
export function computeEnabledPackages(
	candidates: readonly PackageCandidate[],
	disabled: readonly string[],
): EnabledPackages {
	const known = new Set(candidates.map((candidate) => candidate.source));
	const disabledSet = new Set<string>();
	const stale: string[] = [];
	for (const source of disabled) {
		if (disabledSet.has(source)) continue;
		disabledSet.add(source);
		if (!known.has(source)) stale.push(source);
	}
	return {
		all: candidates,
		enabled: candidates.filter((candidate) => !disabledSet.has(candidate.source)),
		stale,
	};
}

/** Reads the manifest and global settings, returning the enabled boot set. */
export async function loadEnabledPackages(
	manifestPath: string = extensionManifestPath(),
	settingsPath: string = join(getAgentDir(), "settings.json"),
	fs: ExtensionPickerFs = defaultFs,
	now: () => Date = () => new Date(),
): Promise<EnabledPackages> {
	const { disabled, migrated } = await readDisabledState(manifestPath, fs, now);
	const candidates = await readGlobalPackages(settingsPath, fs);
	const result = computeEnabledPackages(candidates, disabled);
	if (migrated) return { ...result, legacyManifestMigration: { backupPath: `${manifestPath}.v1.bak` } };
	return result;
}
