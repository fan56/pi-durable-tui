import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import type { CodemodeWasmModule } from "@earendil-works/pi-codemode";
import { describe, expect, test, vi } from "vitest";
import {
	CODEMODE_REACHES_TOOLS,
	createDiscoveryTools,
	createWasmLoader,
	DISCOVERY_TOOL_EXPOSURE,
	TOOL_SEARCH_REACHES_TOOLS,
} from "../src/experimental/durable-tui/discovery-tools.ts";

// Count the wasm and worker-entry reads without changing what config.ts returns: the laziness test
// asserts neither happens while only building the factory, and the real-sandbox test asserts the
// first run does both. Only discovery-tools.ts imports config in this file's graph.
const configCalls = vi.hoisted(() => ({ wasm: 0, worker: 0 }));
vi.mock("../src/config.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/config.ts")>();
	return {
		...actual,
		getQuickJSWasmPath: () => {
			configCalls.wasm++;
			return actual.getQuickJSWasmPath();
		},
		getCodemodeWorkerSpecifier: () => {
			configCalls.worker++;
			return actual.getCodemodeWorkerSpecifier();
		},
	};
});

// The same file config.ts resolves, without going through the counted mock above.
const wasmPath: string | undefined = (() => {
	try {
		return createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm");
	} catch {
		return undefined;
	}
})();

describe("createDiscoveryTools", () => {
	test("the codemode extension declares codemode model-only plus the internal model tools", () => {
		const { codemode } = createDiscoveryTools();
		expect(codemode.name).toBe("codemode");
		const tools = codemode.tools ?? [];
		const codemodeTool = tools.find((tool) => tool.name === "codemode");
		expect(codemodeTool).toBeDefined();
		expect(codemodeTool?.callers).toEqual(["model"]);
		expect(codemodeTool?.replay).toBe("safe");
		// The internal model tools are callable by scripts (through the models.* globals) only.
		expect(tools.find((tool) => tool.name === "pi.codemode.models.classify")?.callers).toEqual(["tools"]);
		expect(tools.find((tool) => tool.name === "pi.codemode.models.generateImages")?.callers).toEqual(["tools"]);
		// codemode is the only tool of the extension the model is offered.
		expect(tools.filter((tool) => (tool.callers ?? []).includes("model")).map((tool) => tool.name)).toEqual([
			"codemode",
		]);
		expect(codemode.sections?.map((section) => section.key)).toEqual(["codemode"]);
	});

	test("models: false leaves the internal model tools out", () => {
		const { codemode } = createDiscoveryTools({ models: false });
		expect(codemode.tools?.map((tool) => tool.name)).toEqual(["codemode"]);
	});

	test("the tool_search extension declares tool_search model-only", () => {
		const { toolSearch } = createDiscoveryTools();
		expect(toolSearch.name).toBe("tool-search");
		const tools = toolSearch.tools ?? [];
		expect(tools.map((tool) => tool.name)).toEqual(["tool_search"]);
		expect(tools[0]?.callers).toEqual(["model"]);
		expect(tools[0]?.replay).toBe("safe");
		expect(toolSearch.sections ?? []).toEqual([]);
	});

	test("the metadata contract values match the upstream tool definitions verbatim", () => {
		expect(JSON.stringify(CODEMODE_REACHES_TOOLS())).toBe("[]");
		expect(TOOL_SEARCH_REACHES_TOOLS()).toBe("all");
		expect(DISCOVERY_TOOL_EXPOSURE).toBe("model-only");
	});

	test("building the factory loads no wasm and consults no worker specifier", async () => {
		configCalls.wasm = 0;
		configCalls.worker = 0;
		const { sandbox } = createDiscoveryTools();
		expect(configCalls.wasm).toBe(0);
		expect(configCalls.worker).toBe(0);
		// Nothing ever ran; closing must be safe all the same (wiring will call it on shutdown).
		await sandbox.close();
		expect(configCalls.wasm).toBe(0);
		expect(configCalls.worker).toBe(0);
	});

	test("the sandbox runs QuickJS in a worker and evaluates an expression", { timeout: 60_000 }, async (context) => {
		// The real sandbox needs quickjs-wasi/quickjs.wasm on disk; without the package there is
		// nothing to prove, so the case skips with that reason.
		if (wasmPath === undefined || !existsSync(wasmPath)) {
			context.skip(true, "quickjs-wasi/quickjs.wasm is not installed, so the QuickJS sandbox cannot start");
			return;
		}
		configCalls.wasm = 0;
		configCalls.worker = 0;
		const { sandbox } = createDiscoveryTools();
		try {
			const result = await sandbox.execute("return 1 + 1");
			expect(result).toMatchObject({ ok: true, value: 2 });
		} finally {
			await sandbox.close();
		}
		// The first run is what loaded the wasm and consulted the worker specifier. The worker
		// itself started out of pi-codemode's default entry (unbundled runtime: the config
		// specifier is undefined there), which is what produced the result above.
		expect(configCalls.wasm).toBeGreaterThanOrEqual(1);
		expect(configCalls.worker).toBeGreaterThanOrEqual(1);
	});
});

describe("createWasmLoader (P2-6)", () => {
	test("memoizes a successful load: the underlying load runs once", async () => {
		const module = {} as CodemodeWasmModule;
		const load = vi.fn(async () => module);
		const loader = createWasmLoader(load);
		expect(await loader()).toBe(module);
		expect(await loader()).toBe(module);
		expect(load).toHaveBeenCalledTimes(1);
	});

	test("a rejected load is not memoized: the next read retries instead of replaying the error", async () => {
		let attempt = 0;
		const load = vi.fn(async (): Promise<CodemodeWasmModule> => {
			attempt++;
			if (attempt === 1) throw new Error("transient wasm read failure");
			return {} as CodemodeWasmModule;
		});
		const loader = createWasmLoader(load);
		await expect(loader()).rejects.toThrow("transient wasm read failure");
		// The retry succeeds, and the successful load is then memoized again.
		const retried = await loader();
		expect(load).toHaveBeenCalledTimes(2);
		expect(await loader()).toBe(retried);
		expect(load).toHaveBeenCalledTimes(2);
	});
});
