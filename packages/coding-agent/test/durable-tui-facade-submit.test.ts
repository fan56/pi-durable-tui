import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai";
import { createRegistry, Harness, type Submission } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { describe, expect, test, vi } from "vitest";
import {
	createRuntimeSeam,
	type DurableFacadeRunState,
	type DurableRuntimeSeamDeps,
} from "../src/experimental/durable-tui/durable-agent-session.ts";

describe("durable-tui runtime seam: real durable queued input", () => {
	test("queued input returns at admission, settles only when the run ends, and cleans pending", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-durable-tui-facade-submit-"));
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const harness = await Harness.open(
			await openNodeSqliteStorage(join(dir, "session.sqlite")),
			{ models, registry: createRegistry() },
			BACKGROUND_CONTEXT,
		);
		try {
			const root = await harness.root(BACKGROUND_CONTEXT, {
				agent: { model: { provider: "faux", modelId: "faux-1" } },
			});
			let reached!: () => void;
			const reachedPromise = new Promise<void>((resolve) => {
				reached = resolve;
			});
			const hold: FauxResponseStep = (_request, options) =>
				new Promise((_, reject) => {
					reached();
					const signal = options?.signal;
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			faux.setResponses([hold]);

			const started = await root.submit({ type: "input", content: "start", whenBusy: "steer" }, BACKGROUND_CONTEXT);
			await reachedPromise;

			const runState: DurableFacadeRunState = {
				running: true,
				compacting: false,
				abortRequested: false,
				runStarts: 1,
			};
			const pendingQueuedInputs: { text: string; submission: Submission | undefined }[] = [];
			const emitError = vi.fn();
			const seam = createRuntimeSeam({
				root,
				context: BACKGROUND_CONTEXT,
				extensionRunner: {
					emitToolCall: async (_event: unknown) => undefined,
					emitToolResult: async (_event: unknown, result: unknown) => result,
					emitError,
				} as unknown as DurableRuntimeSeamDeps["extensionRunner"],
				prompt: async () => undefined,
				runState,
				steeringMessages: [],
				followUpMessages: [],
				emitQueueUpdate: vi.fn(),
				recordTitle: vi.fn(),
				pendingQueuedInputs,
				reportError: vi.fn(),
			});

			const result = await Promise.race([
				seam.submitInput({ text: "queued", whenBusy: "followUp" }).then(() => "returned"),
				new Promise<string>((resolve) => {
					setTimeout(() => resolve("blocked"), 500);
				}),
			]);
			expect(result).toBe("returned");
			expect(pendingQueuedInputs).toHaveLength(1);
			const queuedSubmission = pendingQueuedInputs[0]?.submission;
			expect(queuedSubmission).toBeDefined();
			if (queuedSubmission === undefined) throw new Error("queued submission missing");

			// The queued input stays unsettled while the run is active.
			let queuedSettled = false;
			void queuedSubmission.wait(BACKGROUND_CONTEXT).then(
				() => {
					queuedSettled = true;
				},
				() => {
					queuedSettled = true;
				},
			);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(queuedSettled).toBe(false);

			await root.abort(BACKGROUND_CONTEXT);
			await queuedSubmission.wait(BACKGROUND_CONTEXT);
			await started.wait(BACKGROUND_CONTEXT);
			await vi.waitFor(() => expect(pendingQueuedInputs).toEqual([]));
			// Aborting a run withdraws the queued input as "aborted" without an error.
			expect(emitError).not.toHaveBeenCalled();
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
