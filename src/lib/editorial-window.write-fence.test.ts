import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { initExecutionManifest } from "./editorial-window.js";
import {
	claimEditionLock,
	withOwnedEditionLock,
} from "./workflow-orchestrator/edition-lock.js";
import { runWithEditionWriteFence } from "./workflow-orchestrator/write-fence.js";

it("does not initialize an execution manifest after lock takeover", async () => {
	const previousWorkingDirectory = process.cwd();
	const testRoot = await mkdtemp(
		join(tmpdir(), "editorial-window-write-fence-"),
	);
	const editionId = "edition_2099-01-15";

	try {
		process.chdir(testRoot);
		const owner = await claimEditionLock(editionId, false);

		let signalExecutionStarted!: () => void;
		let allowManifestInitialization!: () => void;
		const executionStarted = new Promise<void>((resolve) => {
			signalExecutionStarted = resolve;
		});
		const manifestPermission = new Promise<void>((resolve) => {
			allowManifestInitialization = resolve;
		});

		const staleExecution = runWithEditionWriteFence(
			(publish) => withOwnedEditionLock(owner, publish),
			async () => {
				signalExecutionStarted();
				await manifestPermission;
				return initExecutionManifest({ editionDate: "2099-01-15" });
			},
		);

		await executionStarted;
		await claimEditionLock(editionId, true);
		allowManifestInitialization();

		await expect(staleExecution).rejects.toThrow("CONCURRENT_EXECUTION");
		await expect(
			readdir(join(testRoot, "data", "execution-manifests")),
		).rejects.toMatchObject({ code: "ENOENT" });
	} finally {
		process.chdir(previousWorkingDirectory);
		await rm(testRoot, { recursive: true, force: true });
	}
});
