import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { lockSessionDirectory } from "../src/experimental/durable-tui/lock.ts";
import { validateSwitchTarget } from "../src/experimental/durable-tui/sessions-extension.ts";

const tempDirs: string[] = [];

function makeSessionDir(): string {
	const base = mkdtempSync(join(tmpdir(), "durable-tui-sessions-extension-"));
	tempDirs.push(base);
	const directory = join(base, "1794385047177-09d86d9f-d724-4a65-9307-b397f4446936");
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "session.sqlite"), "", "utf8");
	return directory;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

describe("durable-tui sessions switch precheck", () => {
	test("allows a target whose lock directory is an orphan", async () => {
		const directory = makeSessionDir();
		const lockDir = `${directory}.lock`;
		mkdirSync(lockDir);
		const stale = new Date(Date.now() - 60_000);
		utimesSync(lockDir, stale, stale);

		expect(await validateSwitchTarget(directory)).toBeUndefined();

		// The real acquisition heals the orphan lock instead of rejecting it.
		const lock = await lockSessionDirectory(directory, 0);
		expect(existsSync(lockDir)).toBe(true);
		await lock.release();
		expect(existsSync(lockDir)).toBe(false);
	});

	test("rejects a target whose lock is actively held by another process", async () => {
		const directory = makeSessionDir();
		mkdirSync(`${directory}.lock`);

		expect(await validateSwitchTarget(directory)).toBe("That session is open in another process");
	});
});
