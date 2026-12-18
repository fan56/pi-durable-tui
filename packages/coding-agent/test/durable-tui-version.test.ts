import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR, VERSION } from "../src/config.ts";

const mainPath = resolve(__dirname, "../src/experimental/durable-tui/main.ts");
const sourceResolverUrl = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

async function runEntry(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-durable-version-"));
	tempDirs.push(agentDir);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_OFFLINE: "1",
		[ENV_AGENT_DIR]: agentDir,
	};
	delete env.PI_SKIP_VERSION_CHECK;
	const child = spawn(process.execPath, ["--import", sourceResolverUrl, mainPath, ...args], {
		cwd: agentDir,
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => {
		stdout += chunk.toString();
	});
	child.stderr.on("data", (chunk) => {
		stderr += chunk.toString();
	});
	const code = await new Promise<number | null>((resolvePromise, reject) => {
		child.on("error", reject);
		child.on("close", (exitCode) => resolvePromise(exitCode));
	});
	return { code, stdout, stderr };
}

describe("--version", () => {
	it("prints the durable-tui version and exits 0 without loading extensions", async () => {
		const result = await runEntry(["--version"]);

		expect(result.code).toBe(0);
		expect(result.stdout).toBe(`pi-durable-tui ${VERSION}\n`);
		expect(result.stderr).toBe("");
	});

	it("accepts -v and takes precedence over print mode", async () => {
		const result = await runEntry(["-p", "hello", "-v"]);

		expect(result.code).toBe(0);
		expect(result.stdout).toBe(`pi-durable-tui ${VERSION}\n`);
		expect(result.stderr).toBe("");
	});
});
