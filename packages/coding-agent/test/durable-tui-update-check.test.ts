import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	checkForDurableTuiUpdate,
	DURABLE_TUI_LATEST_URL,
	formatDurableTuiUpdateNotice,
} from "../src/experimental/durable-tui/update-check.ts";
import { allowNetwork } from "./test-network-env.ts";

let root = "";
let cachePath = "";

beforeEach(async () => {
	allowNetwork();
	root = await mkdtemp(join(tmpdir(), "pi-durable-update-check-"));
	cachePath = join(root, "durable-tui-update-check.json");
});

afterEach(async () => {
	vi.unstubAllGlobals();
	await rm(root, { recursive: true, force: true });
});

describe("checkForDurableTuiUpdate", () => {
	test("reports a newer fork release with the npm install command", async () => {
		const fetchMock = vi.fn(async () => Response.json({ version: "0.14.0" }));
		vi.stubGlobal("fetch", fetchMock);

		const update = await checkForDurableTuiUpdate("0.13.0", { cachePath, now: () => 1_000 });

		expect(update).toEqual({
			version: "0.14.0",
			notice: "New version 0.14.0 is available. Run: npm i -g @aiwayds/pi-durable-tui",
		});
		expect(update?.notice).toContain("Run: npm i -g @aiwayds/pi-durable-tui");
		expect(DURABLE_TUI_LATEST_URL).toBe("https://registry.npmjs.org/@aiwayds/pi-durable-tui/latest");
		expect(fetchMock).toHaveBeenCalledWith(
			DURABLE_TUI_LATEST_URL,
			expect.objectContaining({
				headers: expect.objectContaining({ accept: "application/json" }),
			}),
		);
	});

	test("stays silent when the package is not published (404)", async () => {
		const fetchMock = vi.fn(async () => new Response("not found", { status: 404 }));
		vi.stubGlobal("fetch", fetchMock);

		await expect(checkForDurableTuiUpdate("0.13.0", { cachePath, now: () => 1_000 })).resolves.toBeUndefined();
	});

	test("stays silent on network failure", async () => {
		const fetchMock = vi.fn(async () => {
			throw new Error("fetch failed");
		});
		vi.stubGlobal("fetch", fetchMock);

		await expect(checkForDurableTuiUpdate("0.13.0", { cachePath, now: () => 1_000 })).resolves.toBeUndefined();
	});

	test("stays silent when the installed version is current", async () => {
		const fetchMock = vi.fn(async () => Response.json({ version: "0.13.0" }));
		vi.stubGlobal("fetch", fetchMock);

		await expect(checkForDurableTuiUpdate("0.13.0", { cachePath, now: () => 1_000 })).resolves.toBeUndefined();
	});

	test("caches the lookup and throttles network checks across starts", async () => {
		let now = 10_000;
		const fetchMock = vi.fn(async () => Response.json({ version: "0.14.0" }));
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			checkForDurableTuiUpdate("0.13.0", { cachePath, now: () => now, intervalMs: 60_000 }),
		).resolves.toMatchObject({ version: "0.14.0" });
		now += 1_000;
		await expect(
			checkForDurableTuiUpdate("0.13.0", { cachePath, now: () => now, intervalMs: 60_000 }),
		).resolves.toMatchObject({ version: "0.14.0" });
		expect(fetchMock).toHaveBeenCalledTimes(1);

		const cached = JSON.parse(await readFile(cachePath, "utf8")) as { checkedAt?: number; latestVersion?: string };
		expect(cached).toEqual({ checkedAt: 10_000, latestVersion: "0.14.0" });

		now += 60_000;
		await checkForDurableTuiUpdate("0.13.0", { cachePath, now: () => now, intervalMs: 60_000 });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	test("throttles repeated failed lookups without surfacing an error", async () => {
		const fetchMock = vi.fn(async () => new Response("not found", { status: 404 }));
		vi.stubGlobal("fetch", fetchMock);

		await checkForDurableTuiUpdate("0.13.0", { cachePath, now: () => 1_000, intervalMs: 60_000 });
		await checkForDurableTuiUpdate("0.13.0", { cachePath, now: () => 2_000, intervalMs: 60_000 });

		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	test("skips the lookup when disabled", async () => {
		const fetchMock = vi.fn(async () => Response.json({ version: "0.14.0" }));
		vi.stubGlobal("fetch", fetchMock);

		await expect(
			checkForDurableTuiUpdate("0.13.0", { cachePath, now: () => 1_000, skip: true }),
		).resolves.toBeUndefined();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	test("formats the fork update notice", () => {
		expect(formatDurableTuiUpdateNotice("1.2.3")).toBe(
			"New version 1.2.3 is available. Run: npm i -g @aiwayds/pi-durable-tui",
		);
	});
});
