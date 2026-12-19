import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { ImportedFromRecord } from "../src/experimental/durable-tui/session-import-types.ts";
import type { TuiSessionLocation } from "../src/experimental/durable-tui/session-location.ts";
import {
	findImportedByHash,
	metaPath,
	readMeta,
	updateMeta,
	writeInitialMeta,
} from "../src/experimental/durable-tui/session-meta.ts";

const SESSION_ID_A = "1794385047177-09d86d9f-d724-4a65-9307-b397f4446936";
const SESSION_ID_B = "1794385047178-6f9c8c6e-1b1b-4f2f-8f4a-94a5a1e1b2c3";

const dirs: string[] = [];

async function tempRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "pi-durable-tui-meta-"));
	dirs.push(root);
	return root;
}

function location(root: string, id = SESSION_ID_A, cwd = "/work"): TuiSessionLocation {
	const directory = join(root, id);
	return {
		id,
		directory,
		database: join(directory, "session.sqlite"),
		cwd,
		created: true,
		release: async () => undefined,
	};
}

function importedFrom(contentHash: string): ImportedFromRecord {
	return {
		sourceId: "source-session",
		sourceCwd: "/source",
		sourceCreatedAt: "2026-01-01T00:00:00.000Z",
		contentHash,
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
	};
}

async function writeSidecar(directory: string, raw: unknown): Promise<void> {
	await mkdir(directory, { recursive: true });
	await writeFile(metaPath(directory), `${JSON.stringify(raw, null, "\t")}\n`, "utf-8");
}

afterEach(async () => {
	for (const dir of dirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

describe("durable-tui session meta", () => {
	test("writeInitialMeta without seed keeps the legacy sidecar shape", async () => {
		const root = await tempRoot();
		const loc = location(root);
		await mkdir(loc.directory, { recursive: true });
		await writeInitialMeta(loc);
		const raw = JSON.parse(await readFile(metaPath(loc.directory), "utf-8")) as Record<string, unknown>;
		expect(Object.keys(raw).sort()).toEqual(["createdAt", "cwd", "id", "updatedAt"]);
		expect(raw.importedFrom).toBeUndefined();
		expect(raw.parent).toBeUndefined();
	});

	test("legacy sidecar round-trips unchanged after updateMeta", async () => {
		const root = await tempRoot();
		const directory = join(root, SESSION_ID_A);
		const legacy = {
			id: SESSION_ID_A,
			cwd: "/work",
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			title: "old title",
		};
		await writeSidecar(directory, legacy);
		expect(await readMeta(directory)).toEqual(legacy);
		await updateMeta(directory, { name: "renamed" });
		const raw = JSON.parse(await readFile(metaPath(directory), "utf-8")) as Record<string, unknown>;
		expect(raw.name).toBe("renamed");
		expect("importedFrom" in raw).toBe(false);
		expect("parent" in raw).toBe(false);
	});

	test("writeInitialMeta writes importedFrom and parent and updateMeta preserves them", async () => {
		const root = await tempRoot();
		const loc = location(root);
		await mkdir(loc.directory, { recursive: true });
		const record = importedFrom("hash-abc");
		const parent = { id: SESSION_ID_B, entryId: "entry-1", position: "before" as const };
		await writeInitialMeta(loc, { title: "first prompt", name: "named", importedFrom: record, parent });
		const meta = await readMeta(loc.directory);
		expect(meta?.title).toBe("first prompt");
		expect(meta?.name).toBe("named");
		expect(meta?.importedFrom).toEqual(record);
		expect(meta?.parent).toEqual(parent);
		await updateMeta(loc.directory, { title: "later title" });
		const updated = await readMeta(loc.directory);
		expect(updated?.title).toBe("later title");
		expect(updated?.name).toBe("named");
		expect(updated?.importedFrom).toEqual(record);
		expect(updated?.parent).toEqual(parent);
	});

	test("writeInitialMeta does not clobber an existing sidecar when given a seed", async () => {
		const root = await tempRoot();
		const loc = location(root);
		const existing = {
			id: loc.id,
			cwd: loc.cwd,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
			title: "keep me",
		};
		await writeSidecar(loc.directory, existing);
		await writeInitialMeta(loc, { title: "new", importedFrom: importedFrom("hash-x") });
		expect(await readMeta(loc.directory)).toEqual(existing);
	});

	test("findImportedByHash returns the matching summary, skipping corrupt and db-less dirs", async () => {
		const root = await tempRoot();
		const hit = location(root, SESSION_ID_A);
		await mkdir(hit.directory, { recursive: true });
		await writeFile(join(hit.directory, "session.sqlite"), "");
		await writeInitialMeta(hit, { title: "imported", importedFrom: importedFrom("hash-hit") });

		// Corrupt sidecar in a valid-shaped directory is skipped.
		const corrupt = location(root, SESSION_ID_B);
		await mkdir(corrupt.directory, { recursive: true });
		await writeFile(join(corrupt.directory, "session.sqlite"), "");
		await writeFile(metaPath(corrupt.directory), "{not json", "utf-8");

		const found = await findImportedByHash(root, "hash-hit");
		expect(found?.directory).toBe(hit.directory);
		expect(found?.importedFrom).toEqual(importedFrom("hash-hit"));

		expect(await findImportedByHash(root, "hash-miss")).toBeUndefined();
	});

	test("findImportedByHash ignores a matching sidecar without session.sqlite", async () => {
		const root = await tempRoot();
		const loc = location(root);
		await mkdir(loc.directory, { recursive: true });
		await writeInitialMeta(loc, { importedFrom: importedFrom("hash-empty") });
		expect(await findImportedByHash(root, "hash-empty")).toBeUndefined();
	});

	test("findImportedByHash returns undefined when the root is missing", async () => {
		const root = await tempRoot();
		expect(await findImportedByHash(join(root, "missing"), "hash")).toBeUndefined();
	});
});
