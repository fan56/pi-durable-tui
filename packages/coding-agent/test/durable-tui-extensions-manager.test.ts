import { afterEach, describe, expect, test, vi } from "vitest";
import type { ExtensionAPI, ExtensionCommandContext } from "../src/core/extensions/types.ts";
import type { PackageCandidate } from "../src/experimental/durable-tui/extension-picker.ts";
import {
	packageLoadSource,
	registerExtensionsManager,
	resolveExtensionBootMode,
} from "../src/experimental/durable-tui/extensions-manager.ts";

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void>;
type SelectAction = string | undefined | ((labels: string[]) => string | undefined);
type TestSeam = {
	session: { addExtensionPaths(paths: string[]): void };
	appliedExtensionPaths: Set<string>;
	runtimeExtensionSources?: string[];
};

const DONE_ROW = "完成：保存并重载（新勾选立即生效）";
const CANCEL_ROW = "取消：不保存退出";

const globalScope = globalThis as { __durableTui?: unknown };
let previousSeam: unknown;

afterEach(() => {
	if (previousSeam === undefined) delete globalScope.__durableTui;
	else globalScope.__durableTui = previousSeam;
	previousSeam = undefined;
});

function setSeam(seam: TestSeam | undefined): void {
	globalScope.__durableTui = seam;
}

interface HarnessOptions {
	packages: PackageCandidate[];
	disabled: string[];
	selections: SelectAction[];
	applied?: string[];
	runtimeExtensionSources?: string[];
	resolveInstalledNpmDir?: (source: string) => Promise<string | undefined>;
}

function createHarness(options: HarnessOptions) {
	previousSeam = globalScope.__durableTui;
	let storedDisabled = [...options.disabled];
	const writes: string[][] = [];
	const addExtensionPaths = vi.fn<(paths: string[]) => void>();
	const seam: TestSeam = {
		session: { addExtensionPaths },
		appliedExtensionPaths: new Set(options.applied ?? []),
		runtimeExtensionSources: options.runtimeExtensionSources,
	};
	setSeam(seam);

	const handlers = new Map<string, CommandHandler>();
	const pi = {
		registerCommand: (name: string, command: { handler: CommandHandler }) => {
			handlers.set(name, command.handler);
		},
	} as unknown as ExtensionAPI;
	registerExtensionsManager(pi, {
		readPackages: async () => options.packages,
		readDisabled: async () => [...storedDisabled],
		writeDisabled: async (disabled) => {
			writes.push([...disabled]);
			storedDisabled = [...disabled];
		},
		resolveInstalledNpmDir: options.resolveInstalledNpmDir ?? (async () => undefined),
	});

	const offered: string[][] = [];
	const titles: string[] = [];
	const selections = [...options.selections];
	const select = vi.fn(async (title: string, labels: string[]) => {
		titles.push(title);
		offered.push(labels);
		const action = selections.shift();
		return typeof action === "function" ? action(labels) : action;
	});
	const notify = vi.fn();
	const reload = vi.fn(async () => {});
	const ctx = {
		mode: "tui",
		ui: { select, notify },
		reload,
	} as unknown as ExtensionCommandContext;
	const run = () => handlers.get("extensions")!("", ctx);
	return { addExtensionPaths, notify, offered, reload, run, seam, titles, writes };
}

const LOCAL_A: PackageCandidate = { name: "pi-alpha", source: "/pkgs/pi-alpha", path: "/pkgs/pi-alpha" };
const LOCAL_B: PackageCandidate = { name: "pi-beta", source: "/pkgs/pi-beta", path: "/pkgs/pi-beta" };
const NPM_THEMES: PackageCandidate = { name: "awesome-pi-themes", source: "npm:awesome-pi-themes" };

describe("resolveExtensionBootMode", () => {
	test("defaults to the manifest-filtered enabled set", () => {
		expect(resolveExtensionBootMode({})).toBe("enabled");
	});

	test("maps --no-extensions to none", () => {
		expect(resolveExtensionBootMode({ noExtensions: true })).toBe("none");
	});

	test("maps --with-extensions to all", () => {
		expect(resolveExtensionBootMode({ withExtensions: true })).toBe("all");
	});

	test("--no-extensions wins when both flags are given", () => {
		expect(resolveExtensionBootMode({ noExtensions: true, withExtensions: true })).toBe("none");
	});
});

describe("packageLoadSource", () => {
	test("prefers the resolved local directory path", () => {
		expect(packageLoadSource(LOCAL_A)).toBe("/pkgs/pi-alpha");
	});

	test("keeps the raw npm source when no local path exists", () => {
		expect(packageLoadSource(NPM_THEMES)).toBe("npm:awesome-pi-themes");
	});
});

describe("/extensions disabled checklist", () => {
	test("lists every candidate including npm sources and reflects the disabled list", async () => {
		const harness = createHarness({
			packages: [LOCAL_A, NPM_THEMES],
			disabled: [NPM_THEMES.source],
			selections: [DONE_ROW],
			applied: [LOCAL_A.path!],
		});

		await harness.run();

		expect(harness.offered[0]).toEqual(["[x] pi-alpha", "[ ] awesome-pi-themes", DONE_ROW, CANCEL_ROW]);
		expect(harness.writes).toEqual([[NPM_THEMES.source]]);
		expect(harness.addExtensionPaths).not.toHaveBeenCalled();
		expect(harness.reload).not.toHaveBeenCalled();
	});

	test("disabling a package persists it as disabled without reloading", async () => {
		const harness = createHarness({
			packages: [LOCAL_A, LOCAL_B],
			disabled: [],
			selections: [(labels) => labels.find((label) => label.endsWith("pi-beta")), DONE_ROW],
			applied: [LOCAL_A.path!, LOCAL_B.path!],
		});

		await harness.run();

		expect(harness.writes).toEqual([[LOCAL_B.source]]);
		expect(harness.addExtensionPaths).not.toHaveBeenCalled();
		expect(harness.reload).not.toHaveBeenCalled();
		expect(harness.notify).toHaveBeenCalledWith("已保存：启用 1 个扩展；关闭的 1 个重启后不再加载", "info");
	});

	test("re-enabling a disabled local package appends its path and reloads", async () => {
		const harness = createHarness({
			packages: [LOCAL_A, LOCAL_B],
			disabled: [LOCAL_B.source],
			selections: [(labels) => labels.find((label) => label.endsWith("pi-beta")), DONE_ROW],
			applied: [LOCAL_A.path!],
		});

		await harness.run();

		expect(harness.writes).toEqual([[]]);
		expect(harness.addExtensionPaths).toHaveBeenCalledWith([LOCAL_B.path]);
		expect(harness.seam.appliedExtensionPaths.has(LOCAL_B.path!)).toBe(true);
		expect(harness.seam.runtimeExtensionSources).toEqual([LOCAL_B.path]);
		expect(harness.reload).toHaveBeenCalledTimes(1);
		expect(harness.notify).toHaveBeenCalledWith("已保存：启用 2 个扩展新开启的重载中…", "info");
	});

	test("re-enabling a disabled npm package appends its raw source when not installed", async () => {
		const harness = createHarness({
			packages: [NPM_THEMES],
			disabled: [NPM_THEMES.source],
			selections: [(labels) => labels.find((label) => label.endsWith("awesome-pi-themes")), DONE_ROW],
			applied: [],
		});

		await harness.run();

		expect(harness.writes).toEqual([[]]);
		expect(harness.addExtensionPaths).toHaveBeenCalledWith(["npm:awesome-pi-themes"]);
		expect(harness.seam.runtimeExtensionSources).toEqual(["npm:awesome-pi-themes"]);
		expect(harness.reload).toHaveBeenCalledTimes(1);
	});

	test("re-enabling a disabled installed npm package appends its managed directory and reloads", async () => {
		const managedDir = "/agent/npm/node_modules/awesome-pi-themes";
		const resolveInstalledNpmDir = vi.fn(async (source: string) =>
			source === NPM_THEMES.source ? managedDir : undefined,
		);
		const harness = createHarness({
			packages: [NPM_THEMES],
			disabled: [NPM_THEMES.source],
			selections: [(labels) => labels.find((label) => label.endsWith("awesome-pi-themes")), DONE_ROW],
			applied: [],
			resolveInstalledNpmDir,
		});

		await harness.run();

		expect(resolveInstalledNpmDir).toHaveBeenCalledWith(NPM_THEMES.source);
		expect(harness.writes).toEqual([[]]);
		expect(harness.addExtensionPaths).toHaveBeenCalledWith([managedDir]);
		expect(harness.seam.appliedExtensionPaths.has(NPM_THEMES.source)).toBe(true);
		expect(harness.seam.runtimeExtensionSources).toEqual([managedDir]);
		expect(harness.seam.runtimeExtensionSources).not.toContain(NPM_THEMES.source);
		expect(harness.reload).toHaveBeenCalledTimes(1);
	});

	test("cancelling leaves the manifest untouched", async () => {
		const harness = createHarness({
			packages: [LOCAL_A],
			disabled: [],
			selections: [(labels) => labels.find((label) => label.endsWith("pi-alpha")), CANCEL_ROW],
			applied: [LOCAL_A.path!],
		});

		await harness.run();

		expect(harness.writes).toEqual([]);
		expect(harness.addExtensionPaths).not.toHaveBeenCalled();
		expect(harness.reload).not.toHaveBeenCalled();
		expect(harness.notify).not.toHaveBeenCalled();
	});

	test("saves without live loading when the runtime seam is absent", async () => {
		const harness = createHarness({
			packages: [LOCAL_A, LOCAL_B],
			disabled: [LOCAL_B.source],
			selections: [(labels) => labels.find((label) => label.endsWith("pi-beta")), DONE_ROW],
		});
		setSeam(undefined);

		await harness.run();

		expect(harness.writes).toEqual([[]]);
		expect(harness.addExtensionPaths).not.toHaveBeenCalled();
		expect(harness.reload).not.toHaveBeenCalled();
		expect(harness.notify).toHaveBeenCalledWith("已保存：启用 2 个扩展，重启 pi-durable-tui 后生效", "info");
	});

	test("notes that disabling a package does not hide its themes", async () => {
		const harness = createHarness({
			packages: [LOCAL_A],
			disabled: [],
			selections: [CANCEL_ROW],
			applied: [LOCAL_A.path!],
		});

		await harness.run();

		expect(harness.titles[0]).toContain("注：禁用某个包不会屏蔽它提供的主题（主题不受扩展开关影响）");
	});
});
