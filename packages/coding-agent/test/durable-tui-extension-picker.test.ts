import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	computeEnabledPackages,
	loadEnabledPackages,
	migrateLegacyManifest,
	readDisabledList,
	readGlobalPackages,
	writeDisabledList,
} from "../src/experimental/durable-tui/extension-picker.ts";

let root = "";
let manifestPath = "";
let settingsPath = "";

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "pi-durable-ext-"));
	manifestPath = join(root, "durable-tui-extensions.json");
	settingsPath = join(root, "settings.json");
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function makePackageDir(name: string): Promise<string> {
	const path = join(root, name);
	await mkdir(path, { recursive: true });
	return path;
}

async function writeSettings(packages: readonly unknown[]): Promise<void> {
	await writeFile(settingsPath, JSON.stringify({ packages }, null, "\t"), "utf8");
}

describe("loadEnabledPackages", () => {
	test("enables every settings package when no manifest exists", async () => {
		const localPath = await makePackageDir("pi-local");
		await writeSettings([localPath, "npm:awesome-pi-themes"]);

		expect(await readDisabledList(manifestPath)).toEqual([]);
		const result = await loadEnabledPackages(manifestPath, settingsPath);
		expect(result.all.map((entry) => entry.source)).toEqual([localPath, "npm:awesome-pi-themes"]);
		expect(result.enabled).toEqual(result.all);
		expect(result.stale).toEqual([]);
	});

	test("excludes the packages named by the disabled list", async () => {
		const firstPath = await makePackageDir("pi-first");
		const secondPath = await makePackageDir("pi-second");
		const thirdPath = await makePackageDir("pi-third");
		await writeSettings([firstPath, secondPath, thirdPath, "npm:awesome-pi-themes"]);

		await writeDisabledList([firstPath, "npm:awesome-pi-themes"], manifestPath);
		expect(await readDisabledList(manifestPath)).toEqual([firstPath, "npm:awesome-pi-themes"]);

		const result = await loadEnabledPackages(manifestPath, settingsPath);
		expect(result.all.map((entry) => entry.source)).toEqual([
			firstPath,
			secondPath,
			thirdPath,
			"npm:awesome-pi-themes",
		]);
		expect(result.enabled.map((entry) => entry.source)).toEqual([secondPath, thirdPath]);
		expect(result.stale).toEqual([]);
	});

	test("writes schema 2 with an ISO savedAt timestamp", async () => {
		const fixed = new Date("2026-12-18T10:00:00.000Z");
		await writeDisabledList(["npm:awesome-pi-themes"], manifestPath, undefined, () => fixed);
		const raw = await readFile(manifestPath, "utf8");
		expect(raw.endsWith("\n")).toBe(true);
		const written = JSON.parse(raw) as { schema?: unknown; disabled?: unknown; savedAt?: unknown };
		expect(written).toEqual({ schema: 2, disabled: ["npm:awesome-pi-themes"], savedAt: fixed.toISOString() });
	});

	test("reports disabled keys that no settings package matches", async () => {
		const localPath = await makePackageDir("pi-local");
		await writeSettings([localPath]);
		await writeDisabledList(["npm:removed-package", localPath], manifestPath);

		const result = await loadEnabledPackages(manifestPath, settingsPath);
		expect(result.enabled).toEqual([]);
		expect(result.stale).toEqual(["npm:removed-package"]);
	});
});

describe("v1 migration", () => {
	test("backs up a v1 manifest and treats it as having no disabled list", async () => {
		const localPath = await makePackageDir("pi-local");
		await writeSettings([localPath, "npm:awesome-pi-themes"]);
		const legacyRaw = `${JSON.stringify({ selected: ["pi-local"], savedAt: "2026-01-02T03:04:05.000Z" }, null, "\t")}\n`;
		await writeFile(manifestPath, legacyRaw, "utf8");

		expect(await readDisabledList(manifestPath)).toEqual([]);
		expect(await readFile(`${manifestPath}.v1.bak`, "utf8")).toBe(legacyRaw);
		const migrated = JSON.parse(await readFile(manifestPath, "utf8")) as {
			schema?: unknown;
			disabled?: unknown;
			savedAt?: unknown;
		};
		expect(migrated.schema).toBe(2);
		expect(migrated.disabled).toEqual([]);
		expect(typeof migrated.savedAt).toBe("string");

		const result = await loadEnabledPackages(manifestPath, settingsPath);
		expect(result.enabled.map((entry) => entry.source)).toEqual([localPath, "npm:awesome-pi-themes"]);
	});

	test("migrates a v1 manifest whose selected list is empty", async () => {
		const localPath = await makePackageDir("pi-local");
		await writeSettings([localPath]);
		const legacyRaw = `${JSON.stringify({ selected: [], savedAt: "2026-01-02T03:04:05.000Z" }, null, "\t")}\n`;
		await writeFile(manifestPath, legacyRaw, "utf8");

		expect(await readDisabledList(manifestPath)).toEqual([]);
		expect(await readFile(`${manifestPath}.v1.bak`, "utf8")).toBe(legacyRaw);
		const result = await loadEnabledPackages(manifestPath, settingsPath);
		expect(result.enabled.map((entry) => entry.source)).toEqual([localPath]);
	});

	test("is idempotent and leaves the backup untouched", async () => {
		const legacyRaw = `${JSON.stringify({ selected: ["pi-local"], savedAt: "2026-01-02T03:04:05.000Z" }, null, "\t")}\n`;
		await writeFile(manifestPath, legacyRaw, "utf8");

		expect(await migrateLegacyManifest(manifestPath)).toBe(true);
		const migratedRaw = await readFile(manifestPath, "utf8");
		const backupRaw = await readFile(`${manifestPath}.v1.bak`, "utf8");

		expect(await migrateLegacyManifest(manifestPath)).toBe(false);
		expect(await readDisabledList(manifestPath)).toEqual([]);
		expect(await readDisabledList(manifestPath)).toEqual([]);
		expect(await readFile(manifestPath, "utf8")).toBe(migratedRaw);
		expect(await readFile(`${manifestPath}.v1.bak`, "utf8")).toBe(backupRaw);
		expect(backupRaw).toBe(legacyRaw);
	});

	test("treats a malformed manifest as no disabled list without rewriting it", async () => {
		const localPath = await makePackageDir("pi-local");
		await writeSettings([localPath]);
		await writeFile(manifestPath, "{not json", "utf8");

		expect(await readDisabledList(manifestPath)).toEqual([]);
		expect(await readFile(manifestPath, "utf8")).toBe("{not json");
		const result = await loadEnabledPackages(manifestPath, settingsPath);
		expect(result.enabled.map((entry) => entry.source)).toEqual([localPath]);
	});

	test("reports the migration with its backup only on the loading call that migrated", async () => {
		const localPath = await makePackageDir("pi-local");
		await writeSettings([localPath, "npm:awesome-pi-themes"]);
		const legacyRaw = `${JSON.stringify({ selected: ["pi-local"], savedAt: "2026-01-02T03:04:05.000Z" }, null, "\t")}\n`;
		await writeFile(manifestPath, legacyRaw, "utf8");

		const first = await loadEnabledPackages(manifestPath, settingsPath);
		expect(first.legacyManifestMigration).toEqual({ backupPath: `${manifestPath}.v1.bak` });
		expect(first.enabled.map((entry) => entry.source)).toEqual([localPath, "npm:awesome-pi-themes"]);
		expect(await readFile(`${manifestPath}.v1.bak`, "utf8")).toBe(legacyRaw);

		const second = await loadEnabledPackages(manifestPath, settingsPath);
		expect(second.legacyManifestMigration).toBeUndefined();
		expect(second.enabled.map((entry) => entry.source)).toEqual([localPath, "npm:awesome-pi-themes"]);
	});

	test("reports no migration for a missing or schema 2 manifest", async () => {
		expect((await loadEnabledPackages(manifestPath, settingsPath)).legacyManifestMigration).toBeUndefined();

		const localPath = await makePackageDir("pi-local");
		await writeSettings([localPath]);
		await writeDisabledList([localPath], manifestPath);
		const result = await loadEnabledPackages(manifestPath, settingsPath);
		expect(result.legacyManifestMigration).toBeUndefined();
		expect(result.enabled).toEqual([]);
	});
});

describe("readGlobalPackages", () => {
	test("keeps npm specs alongside local directories and skips missing directories", async () => {
		const relativeDir = await makePackageDir("pi-ext-fan");
		const absoluteDir = await makePackageDir("pi-topic-memory");
		await writeSettings([
			"pi-ext-fan",
			absoluteDir,
			"pi-missing",
			"npm:awesome-pi-themes",
			"npm:@aiwayds/pi-orchestrator",
			"npm:scoped-pkg@1.2.3",
			"npm:@scope/with-version@2.0.0",
			"not-a-real-package",
		]);

		const candidates = await readGlobalPackages(settingsPath);
		expect(candidates.map((entry) => ({ name: entry.name, source: entry.source }))).toEqual([
			{ name: "pi-ext-fan", source: "pi-ext-fan" },
			{ name: "pi-topic-memory", source: absoluteDir },
			{ name: "awesome-pi-themes", source: "npm:awesome-pi-themes" },
			{ name: "pi-orchestrator", source: "npm:@aiwayds/pi-orchestrator" },
			{ name: "scoped-pkg", source: "npm:scoped-pkg@1.2.3" },
			{ name: "with-version", source: "npm:@scope/with-version@2.0.0" },
		]);
		expect(candidates[0]?.path).toBe(relativeDir);
		expect(candidates[1]?.path).toBe(absoluteDir);
		for (const npmCandidate of candidates.slice(2)) {
			expect(npmCandidate.path).toBeUndefined();
		}

		const enabled = computeEnabledPackages(candidates, ["npm:@aiwayds/pi-orchestrator"]);
		expect(enabled.enabled.map((entry) => entry.source)).toEqual([
			"pi-ext-fan",
			absoluteDir,
			"npm:awesome-pi-themes",
			"npm:scoped-pkg@1.2.3",
			"npm:@scope/with-version@2.0.0",
		]);
		expect(enabled.stale).toEqual([]);
	});

	test("reads object-form package sources using the inner source string", async () => {
		const localPath = await makePackageDir("pi-object");
		await writeSettings([
			{ source: "npm:awesome-pi-themes", filter: { themes: ["themes/*.ts"] } },
			{ source: localPath },
			{ filter: {} },
		]);

		const candidates = await readGlobalPackages(settingsPath);
		expect(candidates).toEqual([
			{ name: "awesome-pi-themes", source: "npm:awesome-pi-themes" },
			{ name: "pi-object", source: localPath, path: localPath },
		]);

		await writeDisabledList([localPath], manifestPath);
		const result = await loadEnabledPackages(manifestPath, settingsPath);
		expect(result.enabled).toEqual([{ name: "awesome-pi-themes", source: "npm:awesome-pi-themes" }]);
		expect(result.stale).toEqual([]);
	});

	test("returns no candidates when settings are missing or have no packages", async () => {
		expect(await readGlobalPackages(settingsPath)).toEqual([]);
		await writeFile(settingsPath, JSON.stringify({ theme: "dark" }), "utf8");
		expect(await readGlobalPackages(settingsPath)).toEqual([]);
	});
});
