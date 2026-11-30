import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	claimEditionLock,
	withOwnedEditionLock,
} from "../workflow-orchestrator/edition-lock.js";
import { runWithEditionWriteFence } from "../workflow-orchestrator/write-fence.js";
import {
	generateVisualizations,
	validateVisualizationAccessibility,
} from "./index.js";

const editionDate = "2099-01-02";
const editionId = `edition_${editionDate}`;
const originalCwd = process.cwd();
let workspace: string;

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "visualization-write-fence-"));
	process.chdir(workspace);
});

afterEach(() => {
	process.chdir(originalCwd);
	rmSync(workspace, { recursive: true, force: true });
});

async function runAfterTakeover<T>(operation: () => Promise<T>): Promise<T> {
	const owner = await claimEditionLock(editionId, false);
	await claimEditionLock(editionId, true);

	return runWithEditionWriteFence(
		(publish) => withOwnedEditionLock(owner, publish),
		operation,
	);
}

describe("visualization workflow write fencing", () => {
	it("does not persist generated visuals after lock takeover", async () => {
		await expect(
			runAfterTakeover(() =>
				generateVisualizations({
					editionDate,
					selection: [
						{
							decision: "SELECTED",
							id: "story-1",
							title: "Test story",
							explanationOpportunities: [
								{
									type: "process",
									steps: [{ label: "Step one" }],
								},
							],
						},
					],
				}),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");

		const visualizationDirectory = join(
			workspace,
			`editions/edition_${editionDate}/assets/visualizations`,
		);
		expect(
			existsSync(visualizationDirectory)
				? readdirSync(visualizationDirectory)
				: [],
		).toEqual([]);
	});

	it("does not persist accessibility reports after lock takeover", async () => {
		await expect(
			runAfterTakeover(() =>
				validateVisualizationAccessibility({ editionDate }),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");

		const reportDirectory = join(workspace, "data/quality/visualization");
		expect(
			existsSync(reportDirectory) ? readdirSync(reportDirectory) : [],
		).toEqual([]);
	});
});
