import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";

const mainPath = resolve(__dirname, "../src/experimental/durable-tui/main.ts");
const sourceResolverUrl = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;
const bundlePath = resolve(__dirname, "../dist/bundle/durable-tui.js");
const hasBundle = existsSync(bundlePath);
const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

interface RunResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

const nodeExperimentalWarning = /^\(node:\d+\) ExperimentalWarning: .*$/;
const nodeTraceWarningsHint = /^\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)$/;

function withoutNodeExperimentalWarnings(stderr: string): string {
	return stderr
		.split("\n")
		.filter((line) => !nodeExperimentalWarning.test(line) && !nodeTraceWarningsHint.test(line))
		.join("\n");
}

function runNode(args: string[]): Promise<RunResult> {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-durable-bundle-entry-"));
	tempDirs.push(agentDir);
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_OFFLINE: "1",
		[ENV_AGENT_DIR]: agentDir,
	};
	delete env.PI_SKIP_VERSION_CHECK;
	const child = spawn(process.execPath, args, {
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
	return new Promise<RunResult>((resolvePromise, reject) => {
		child.on("error", reject);
		child.on("close", (exitCode) => resolvePromise({ code: exitCode, stdout, stderr }));
	});
}

describe("durable-tui bundle entry", () => {
	const bundleIt = hasBundle ? it : it.skip;
	bundleIt(
		hasBundle
			? "runs main() from the bundle launcher and prints the version"
			: "skipped: packages/coding-agent/dist/bundle/durable-tui.js is missing (build the bundle first)",
		async () => {
			const result = await runNode([bundlePath, "--version"]);

			expect(result.code).toBe(0);
			expect(result.stdout.startsWith("pi-durable-tui ")).toBe(true);
			expect(withoutNodeExperimentalWarnings(result.stderr)).toBe("");
		},
	);

	it("does not start the TUI when main.ts is imported", async () => {
		const script = `const mod = await import(${JSON.stringify(pathToFileURL(mainPath).href)}); console.log(typeof mod.main);`;
		const result = await runNode(["--import", sourceResolverUrl, "--input-type=module", "-e", script]);

		expect(result.code).toBe(0);
		expect(result.stdout).toBe("function\n");
		expect(withoutNodeExperimentalWarnings(result.stderr)).toBe("");
	});
});
