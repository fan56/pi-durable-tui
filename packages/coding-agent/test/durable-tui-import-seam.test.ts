import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	clearPendingSwitch,
	getPendingSwitchStore,
	matchesPendingSwitch,
	removeImportCopy,
	setPendingSwitch,
	takePendingSwitch,
} from "../src/experimental/durable-tui/session-import-seam.ts";
import type { DurableTuiSeam, ForkPlan, PendingSwitch } from "../src/experimental/durable-tui/session-import-types.ts";

interface SeamHost {
	__durableTui?: DurableTuiSeam;
}

const host = globalThis as SeamHost;
const tempRoots: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "durable-tui-import-seam-"));
	tempRoots.push(dir);
	return dir;
}

function forkToken(): PendingSwitch {
	const plan: ForkPlan = {
		contentHash: "hash",
		source: { id: "source-id", cwd: "/tmp", createdAt: "2026-01-01T00:00:00.000Z" },
		entries: [],
		keptCount: 0,
		skipped: {
			offBranch: 0,
			preCompaction: 0,
			keptCompaction: 0,
			keptSystem: 0,
			compactionDetails: 0,
			excludedBash: 0,
			label: 0,
			usage: 0,
			orphanToolResult: 0,
			contextEditOmitted: 0,
			unknownKind: 0,
		},
		empty: true,
		parent: { id: "parent-location", entryId: "entry-1", position: "at" },
	};
	return { kind: "fork", plan };
}

beforeEach(() => {
	host.__durableTui = {
		session: { addExtensionPaths: () => undefined },
		appliedExtensionPaths: new Set<string>(["existing"]),
	};
});

afterEach(() => {
	clearPendingSwitch();
	delete host.__durableTui;
	for (const dir of tempRoots.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("pending switch store", () => {
	test("set then take returns the token and empties the seam", () => {
		const token: PendingSwitch = { kind: "resume", targetPath: "/tmp/a.jsonl" };
		setPendingSwitch(token);
		expect(takePendingSwitch()).toEqual(token);
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("set replaces a previous token and clear drops it", () => {
		setPendingSwitch({ kind: "resume", targetPath: "/tmp/a.jsonl" });
		const second: PendingSwitch = { kind: "import", targetPath: "/tmp/b.jsonl", destinationExistedBefore: false };
		setPendingSwitch(second);
		expect(takePendingSwitch()).toEqual(second);

		setPendingSwitch({
			kind: "reuse",
			targetPath: "/tmp/c.jsonl",
			locationId: "loc-1",
			cwd: "/tmp",
			directory: "/tmp/loc-1",
		});
		clearPendingSwitch();
		expect(takePendingSwitch()).toBeUndefined();
	});

	test("store is created lazily without replacing existing seam fields", () => {
		const existing = host.__durableTui!;
		const store = getPendingSwitchStore();
		expect(host.__durableTui).toBe(existing);
		expect(host.__durableTui!.pendingSwitch).toBe(store);
		expect(getPendingSwitchStore()).toBe(store);
		expect(existing.session).toBeDefined();
		expect([...existing.appliedExtensionPaths]).toEqual(["existing"]);
	});

	test("take and clear are safe when the seam or store is absent", () => {
		delete host.__durableTui;
		expect(takePendingSwitch()).toBeUndefined();
		expect(() => clearPendingSwitch()).not.toThrow();
	});
});

describe("matchesPendingSwitch", () => {
	test("matches kind and resolved target path", () => {
		const token: PendingSwitch = { kind: "resume", targetPath: "/tmp/dir/../a.jsonl" };
		expect(matchesPendingSwitch(token, "resume", "/tmp/a.jsonl")).toBe(true);
		expect(matchesPendingSwitch(token, "resume", "/tmp/other.jsonl")).toBe(false);
		expect(matchesPendingSwitch(token, "fork", "/tmp/a.jsonl")).toBe(false);
		expect(matchesPendingSwitch(token, "resume", undefined)).toBe(false);
		expect(matchesPendingSwitch(token, "new", "/tmp/a.jsonl")).toBe(false);
	});

	test("import and reuse tokens match resume only on the same path", () => {
		const imported: PendingSwitch = {
			kind: "import",
			targetPath: "/tmp/copy.jsonl",
			destinationExistedBefore: false,
		};
		expect(matchesPendingSwitch(imported, "resume", "/tmp/copy.jsonl")).toBe(true);
		expect(matchesPendingSwitch(imported, "resume", "/tmp/source.jsonl")).toBe(false);

		const reused: PendingSwitch = {
			kind: "reuse",
			targetPath: "/tmp/reuse.jsonl",
			locationId: "loc-2",
			cwd: "/tmp",
			directory: "/tmp/loc-2",
		};
		expect(matchesPendingSwitch(reused, "resume", "/tmp/reuse.jsonl")).toBe(true);
		expect(matchesPendingSwitch(reused, "resume", "/tmp/other.jsonl")).toBe(false);
	});

	test("fork tokens match fork only, without a path check", () => {
		const token = forkToken();
		expect(matchesPendingSwitch(token, "fork", undefined)).toBe(true);
		expect(matchesPendingSwitch(token, "fork", "/tmp/anything.jsonl")).toBe(true);
		expect(matchesPendingSwitch(token, "resume", "/tmp/a.jsonl")).toBe(false);
	});

	test("undefined token never matches", () => {
		expect(matchesPendingSwitch(undefined, "resume", "/tmp/a.jsonl")).toBe(false);
		expect(matchesPendingSwitch(undefined, "fork", undefined)).toBe(false);
	});
});

describe("removeImportCopy", () => {
	test("removes a copy when destination did not exist before", async () => {
		const dir = makeTempDir();
		const copy = join(dir, "session-copy.jsonl");
		writeFileSync(copy, "{}\n");
		const result = await removeImportCopy(copy, false);
		expect(result.removed).toBe(true);
		expect(existsSync(copy)).toBe(false);
	});

	test("guard 1: skips when destination existed before the event", async () => {
		const dir = makeTempDir();
		const copy = join(dir, "existing.jsonl");
		writeFileSync(copy, "{}\n");
		const result = await removeImportCopy(copy, true);
		expect(result).toEqual({ removed: false, reason: "destination-existed", path: copy });
		expect(existsSync(copy)).toBe(true);
	});

	test("guard: empty or undefined path is a no-op", async () => {
		expect(await removeImportCopy("", false)).toEqual({ removed: false, reason: "empty-path" });
		expect(await removeImportCopy(undefined, false)).toEqual({ removed: false, reason: "empty-path" });
	});

	test("guard 2: skips when the path is not the registered path", async () => {
		const dir = makeTempDir();
		const copy = join(dir, "copy.jsonl");
		const other = join(dir, "other.jsonl");
		writeFileSync(copy, "{}\n");
		const result = await removeImportCopy(copy, false, { registeredPath: other });
		expect(result.removed).toBe(false);
		expect(result.reason).toBe("unregistered-path");
		expect(existsSync(copy)).toBe(true);
	});

	test("guard 3: never deletes the user's source file", async () => {
		const dir = makeTempDir();
		const source = join(dir, "source.jsonl");
		writeFileSync(source, "{}\n");
		const result = await removeImportCopy(source, false, { registeredPath: source, sourcePath: source });
		expect(result).toEqual({ removed: false, reason: "source-file", path: source });
		expect(existsSync(source)).toBe(true);
	});

	test("reports removal failure without throwing", async () => {
		const dir = makeTempDir();
		const nonEmptyDir = join(dir, "not-a-file");
		mkdirSync(nonEmptyDir);
		writeFileSync(join(nonEmptyDir, "child.txt"), "keep");
		const result = await removeImportCopy(nonEmptyDir, false);
		expect(result.removed).toBe(false);
		expect(result.reason).toBe("remove-failed");
		expect(result.error).toBeTruthy();
		expect(existsSync(join(nonEmptyDir, "child.txt"))).toBe(true);

		const missing = join(dir, "missing-parent", "copy.jsonl");
		const missingResult = await removeImportCopy(missing, false);
		expect(missingResult.removed).toBe(false);
		expect(missingResult.reason).toBe("remove-failed");
	});
});
