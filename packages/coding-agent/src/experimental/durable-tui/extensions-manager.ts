// durable-tui: the "/extensions" command — choose which global settings
// packages are DISABLED at startup. The default boot loads every package in
// settings.json minus the disabled list recorded here (an absent manifest
// means every package, matching upstream pi). --no-extensions skips all global
// packages without reading the manifest; --with-extensions ignores the
// manifest and loads everything. /ext toggles the checklist, persists it,
// appends newly re-enabled package sources to the live resource loader, and
// reloads — so re-enabling applies without a restart. Disabling a package only
// takes effect on the next boot: reload re-resolves the loader's path list and
// has no remove channel.
//
// jiti gives this extension its own module instances, so the facade and the
// boot-time "already applied" path set are shared through globalThis (objects
// cannot travel through process.env the way the session id does).

import type { ExtensionAPI, ExtensionCommandContext } from "../../core/extensions/types.ts";
import {
	type PackageCandidate,
	readDisabledList,
	readGlobalPackages,
	resolveInstalledNpmPackageDir,
	writeDisabledList,
} from "./extension-picker.ts";

const DONE_ROW = "完成：保存并重载（新勾选立即生效）";
const CANCEL_ROW = "取消：不保存退出";
// Extension toggles do not affect theme discovery, so state it in the header.
const CHECKLIST_TITLE =
	"启动加载的扩展（回车切换勾选，Esc 退出）\n注：禁用某个包不会屏蔽它提供的主题（主题不受扩展开关影响）";

export type ExtensionBootMode = "none" | "all" | "enabled";

export interface ExtensionBootFlags {
	noExtensions?: boolean;
	withExtensions?: boolean;
}

/** Maps CLI flags to the startup extension mode; --no-extensions wins if both are set. */
export function resolveExtensionBootMode(flags: ExtensionBootFlags): ExtensionBootMode {
	if (flags.noExtensions) return "none";
	if (flags.withExtensions) return "all";
	return "enabled";
}

/** Source string handed to the resource loader: local path when present, else the raw source. */
export function packageLoadSource(pkg: PackageCandidate): string {
	return pkg.path ?? pkg.source;
}

/** Settings identity key tracked in the boot seam's applied set. */
function packageSourceKey(pkg: PackageCandidate): string {
	return pkg.path ?? pkg.source;
}

/** Live-load source: installed npm packages resolve to their managed directory. */
async function runtimePackageLoadSource(
	pkg: PackageCandidate,
	resolveInstalledNpmDir: (source: string) => Promise<string | undefined>,
): Promise<string> {
	if (pkg.path !== undefined) return pkg.path;
	if (pkg.source.startsWith("npm:")) {
		return (await resolveInstalledNpmDir(pkg.source)) ?? pkg.source;
	}
	return pkg.source;
}

interface DurableTuiSeam {
	session: { addExtensionPaths(paths: string[]): void };
	appliedExtensionPaths: Set<string>;
	runtimeExtensionSources?: string[];
}

/** Injectable state access for tests; production uses the manifest helpers. */
export interface ExtensionsManagerDeps {
	readPackages?: () => Promise<PackageCandidate[]>;
	readDisabled?: () => Promise<string[]>;
	writeDisabled?: (disabled: readonly string[]) => Promise<void>;
	/** Resolves an installed npm package's managed directory; defaults to extension-picker. */
	resolveInstalledNpmDir?: (source: string) => Promise<string | undefined>;
}

export default function extensionsManagerExtension(pi: ExtensionAPI): void {
	registerExtensionsManager(pi);
}

export function registerExtensionsManager(pi: ExtensionAPI, deps: ExtensionsManagerDeps = {}): void {
	const readPackages = deps.readPackages ?? (() => readGlobalPackages());
	const readDisabled = deps.readDisabled ?? (() => readDisabledList());
	const writeDisabled = deps.writeDisabled ?? ((disabled: readonly string[]) => writeDisabledList(disabled));
	const resolveInstalledNpmDir =
		deps.resolveInstalledNpmDir ?? ((source: string) => resolveInstalledNpmPackageDir(source));

	pi.registerCommand("extensions", {
		description: "配置启动时禁用的全局扩展包（持久化；重新开启的立即生效）",
		handler: async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
			if (ctx.mode !== "tui") return;
			const packages = await readPackages();
			if (packages.length === 0) {
				ctx.ui.notify("全局 settings.json 里没有可管理的扩展包", "info");
				return;
			}
			const disabled = new Set(await readDisabled());

			let done = false;
			while (!done) {
				const rows = packages.map((pkg) => ({
					pkg,
					label: `${disabled.has(pkg.source) ? "[ ]" : "[x]"} ${pkg.name}`,
				}));
				const picked = await ctx.ui.select(CHECKLIST_TITLE, [
					...rows.map((row) => row.label),
					DONE_ROW,
					CANCEL_ROW,
				]);
				if (picked === undefined || picked === CANCEL_ROW) return;
				if (picked === DONE_ROW) {
					done = true;
					break;
				}
				const row = rows.find((candidate) => candidate.label === picked);
				if (row === undefined) return;
				if (disabled.has(row.pkg.source)) disabled.delete(row.pkg.source);
				else disabled.add(row.pkg.source);
			}

			// Only settings packages are stored; stale manifest keys drop here.
			const disabledSources = packages.filter((pkg) => disabled.has(pkg.source)).map((pkg) => pkg.source);
			await writeDisabled(disabledSources);
			// Settings identity keys track what boot applied; the source appended
			// to the live loader is resolved separately so an installed npm package
			// reuses its managed directory instead of triggering a temporary install.
			const enabledPackages = packages.filter((pkg) => !disabled.has(pkg.source));
			const seam = (globalThis as { __durableTui?: DurableTuiSeam }).__durableTui;
			if (seam === undefined) {
				ctx.ui.notify(`已保存：启用 ${enabledPackages.length} 个扩展，重启 pi-durable-tui 后生效`, "info");
				return;
			}
			const addedPackages = enabledPackages.filter((pkg) => !seam.appliedExtensionPaths.has(packageSourceKey(pkg)));
			const addedSources = await Promise.all(
				addedPackages.map((pkg) => runtimePackageLoadSource(pkg, resolveInstalledNpmDir)),
			);
			const enabledKeys = new Set(enabledPackages.map(packageSourceKey));
			const disabledCount = [...seam.appliedExtensionPaths].filter((source) => !enabledKeys.has(source)).length;
			if (addedSources.length > 0) {
				for (const pkg of addedPackages) seam.appliedExtensionPaths.add(packageSourceKey(pkg));
				// Track resolved load sources separately: switched facades pass them
				// as extraExtensions, which need paths/dirs rather than npm: specs.
				if (seam.runtimeExtensionSources === undefined) seam.runtimeExtensionSources = [];
				const runtimeSources = seam.runtimeExtensionSources;
				for (const source of addedSources) {
					if (!runtimeSources.includes(source)) runtimeSources.push(source);
				}
				seam.session.addExtensionPaths(addedSources);
			}
			const suffix =
				addedSources.length > 0
					? "新开启的重载中…"
					: disabledCount > 0
						? `；关闭的 ${disabledCount} 个重启后不再加载`
						: "";
			ctx.ui.notify(`已保存：启用 ${enabledPackages.length} 个扩展${suffix}`, "info");
			if (addedSources.length === 0) return;
			// ctx is stale after reload() resolves — touch nothing afterwards.
			try {
				await ctx.reload();
			} catch (error) {
				console.error("[durable-tui] reload after /extensions failed:", error);
			}
		},
	});
}
