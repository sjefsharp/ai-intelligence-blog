import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./engine.js", () => ({
	createBookDeltaEngine: vi.fn(() => ({
		run: vi.fn(async () => ({
			proposals: [],
			artifact: {},
			evaluationResult: {},
			knowledgeContinuityResult: {},
			modelRequests: 0,
			tokensUsed: 0,
			droppedCandidateCount: 0,
		})),
	})),
}));

import { evaluateBookDelta } from "./index.js";
import { getArtifactPath, getEvaluationResultPath } from "./store.js";
import {
	claimEditionLock,
	withOwnedEditionLock,
} from "../workflow-orchestrator/edition-lock.js";
import { runWithEditionWriteFence } from "../workflow-orchestrator/write-fence.js";

const editionDate = "2099-01-02";
let originalCwd: string;
let workspace: string;

beforeEach(() => {
	originalCwd = process.cwd();
	workspace = mkdtempSync(join(tmpdir(), "book-delta-stage-"));
	process.chdir(workspace);
});

afterEach(() => {
	process.chdir(originalCwd);
	rmSync(workspace, { recursive: true, force: true });
});

describe("Book Delta workflow artifact paths", () => {
	it("returns the edition-scoped paths persisted by the store", async () => {
		const result = await evaluateBookDelta({ editionDate });
		const artifacts = new Map(
			result.outputArtifacts.map(
				(artifact: { artifactId: string; path: string }) => [
					artifact.artifactId,
					artifact.path,
				],
			),
		);

		expect(artifacts.get("book-delta")).toBe(getArtifactPath(editionDate));
		expect(artifacts.get("book-delta-evaluation")).toBe(
			getEvaluationResultPath(editionDate),
		);
	});

	it("does not persist an evaluation after lock takeover", async () => {
		const editionId = `edition_${editionDate}`;
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);

		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() => evaluateBookDelta({ editionDate }),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");

		const evaluationDirectory = join(
			workspace,
			"data/book-delta/evaluations",
		);
		expect(
			existsSync(evaluationDirectory)
				? readdirSync(evaluationDirectory)
				: [],
		).toEqual([]);
	});
});
