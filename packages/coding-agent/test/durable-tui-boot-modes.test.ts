import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	loadEnabledPackages,
	readGlobalPackages,
	resolveExtensionBootPlan,
	resolveInstalledNpmPackageDir,
	writeDisabledList,
} from "../src/experimental/durable-tui/extension-picker.ts";

let root = "";
let agentDir = "";
let manifestPath = "";
let settingsPath = "";

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-durable-boot-"));
	agentDir = join(root, "agent");
	manifestPath = join(agentDir, "durable-tui-extensions.json");
	settingsPath = join(agentDir, "settings.json");
	await mkdir(agentDir, { recursive: true });
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function makeDir(...parts: string[]): Promise<string> {
	const path = join(root, ...parts);
	await mkdir(path, { recursive: true });
	return path;
}

async function writeSettings(packages: readonly unknown[]): Promise<void> {
	await writeFile(settingsPath, JSON.stringify({ packages }, null, "\t"), "utf8");
}

describe("resolveExtensionBootPlan", () => {
	test("with an empty disabled list leaves upstream extension discovery on", async () => {
		const localPath = await makeDir("pkgs", "pi-local");
		await writeSettings([localPath, "npm:awesome-pi-themes"]);
		await writeDisabledList([], manifestPath);

		const loaded = await loadEnabledPackages(manifestPath, settingsPath);
		const plan = await resolveExtensionBootPlan(
			{ mode: "enabled", packages: loaded.all, enabled: loaded.enabled },
			agentDir,
		);

		expect(plan.noExtensions).toBe(false);
		expect(plan.additionalExtensionPaths).toBeUndefined();
		expect(plan.appliedSources).toEqual([localPath, "npm:awesome-pi-themes"]);
	});

	test("with an absent manifest leaves upstream extension discovery on", async () => {
		const localPath = await makeDir("pkgs", "pi-local");
		await writeSettings([localPath]);

		const loaded = await loadEnabledPackages(manifestPath, settingsPath);
		const plan = await resolveExtensionBootPlan(
			{ mode: "enabled", packages: loaded.all, enabled: loaded.enabled },
			agentDir,
		);

		expect(plan.noExtensions).toBe(false);
		expect(plan.additionalExtensionPaths).toBeUndefined();
	});

	test("with a disabled package loads the enabled set from local and installed npm directories", async () => {
		const localAlpha = await makeDir("pkgs", "pi-alpha");
		const localBeta = await makeDir("pkgs", "pi-beta");
		const installedThemes = await makeDir("agent", "npm", "node_modules", "awesome-pi-themes");
		const installedScoped = await makeDir("agent", "npm", "node_modules", "@aiwayds", "pi-orchestrator");
		await writeSettings([
			localAlpha,
			localBeta,
			"npm:awesome-pi-themes",
			"npm:@aiwayds/pi-orchestrator",
			"npm:not-installed-themes",
		]);
		await writeDisabledList([localAlpha], manifestPath);

		const loaded = await loadEnabledPackages(manifestPath, settingsPath);
		const plan = await resolveExtensionBootPlan(
			{ mode: "enabled", packages: loaded.all, enabled: loaded.enabled },
			agentDir,
		);

		expect(plan.noExtensions).toBe(true);
		expect(plan.additionalExtensionPaths).toEqual([
			localBeta,
			installedThemes,
			installedScoped,
			"npm:not-installed-themes",
		]);
		expect(plan.appliedSources).toEqual([
			localBeta,
			"npm:awesome-pi-themes",
			"npm:@aiwayds/pi-orchestrator",
			"npm:not-installed-themes",
		]);
	});

	test("treats a disabled list with only stale keys like upstream discovery", async () => {
		const localPath = await makeDir("pkgs", "pi-local");
		await writeSettings([localPath, "npm:awesome-pi-themes"]);
		await writeDisabledList(["npm:removed-package"], manifestPath);

		const loaded = await loadEnabledPackages(manifestPath, settingsPath);
		const plan = await resolveExtensionBootPlan(
			{ mode: "enabled", packages: loaded.all, enabled: loaded.enabled },
			agentDir,
		);

		expect(plan.noExtensions).toBe(false);
		expect(plan.additionalExtensionPaths).toBeUndefined();
	});

	test("--with-extensions leaves upstream discovery on and records every settings source", async () => {
		const localPath = await makeDir("pkgs", "pi-local");
		await writeSettings([localPath, "npm:awesome-pi-themes"]);

		const packages = await readGlobalPackages(settingsPath);
		const plan = await resolveExtensionBootPlan({ mode: "all", packages }, agentDir);

		expect(plan.noExtensions).toBe(false);
		expect(plan.additionalExtensionPaths).toBeUndefined();
		expect(plan.appliedSources).toEqual([localPath, "npm:awesome-pi-themes"]);
	});

	test("--no-extensions skips settings packages without extra paths", async () => {
		const plan = await resolveExtensionBootPlan({ mode: "none", packages: [] }, agentDir);

		expect(plan.noExtensions).toBe(true);
		expect(plan.additionalExtensionPaths).toBeUndefined();
		expect(plan.appliedSources).toEqual([]);
	});
});

describe("resolveInstalledNpmPackageDir", () => {
	test("resolves an installed scoped npm package to its node_modules directory", async () => {
		const installedScoped = await makeDir("agent", "npm", "node_modules", "@aiwayds", "pi-orchestrator");

		expect(await resolveInstalledNpmPackageDir("npm:@aiwayds/pi-orchestrator", agentDir)).toBe(installedScoped);
		expect(await resolveInstalledNpmPackageDir("npm:@aiwayds/pi-orchestrator@2.0.0", agentDir)).toBe(installedScoped);
	});

	test("returns undefined for uninstalled or non-npm sources", async () => {
		expect(await resolveInstalledNpmPackageDir("npm:awesome-pi-themes", agentDir)).toBeUndefined();
		expect(await resolveInstalledNpmPackageDir("/pkgs/pi-local", agentDir)).toBeUndefined();
	});
});
