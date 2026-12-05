import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { getEditorialWindow } from "./editorial-window.js";
import { WorkflowOrchestrator } from "./workflow-orchestrator/engine.js";
import {
	CliOptionsSchema,
	type EditionContext,
} from "./workflow-orchestrator/schema.js";
import { claimEditionLock } from "./workflow-orchestrator/edition-lock.js";

it("does not initialize an execution manifest after lock takeover", async () => {
	const previousWorkingDirectory = process.cwd();
	const testRoot = await mkdtemp(
		join(tmpdir(), "editorial-window-write-fence-"),
	);
	const editionDate = "2099-01-15";
	const editionId = `edition_${editionDate}`;
	const engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({ mode: "EXECUTE" }),
	);

	try {
		process.chdir(testRoot);
		const window = getEditorialWindow(editionDate);
		const context: EditionContext = {
			editionId,
			editionDate,
			timezone: "Europe/Amsterdam",
			reportingWindow: {
				start: window.start,
				end: window.end,
				startZoned: window.startZoned.toString(),
				endZoned: window.endZoned.toString(),
				durationHours: window.durationHours,
			},
			windowResolvedAt: window.end,
		};
		await engine.acquireLock(context);
		await claimEditionLock(editionId, true);
		await expect(engine.createManifest(context)).rejects.toThrow(
			"CONCURRENT_EXECUTION",
		);
		await expect(
			readdir(join(testRoot, "data", "execution-manifests")),
		).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		await engine.releaseLock().catch(() => undefined);
		process.chdir(previousWorkingDirectory);
		await rm(testRoot, { recursive: true, force: true });
	}
});
