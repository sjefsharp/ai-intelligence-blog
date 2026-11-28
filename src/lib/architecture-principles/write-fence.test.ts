import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { promises as fsPromises } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	claimEditionLock,
	withOwnedEditionLock,
} from "../workflow-orchestrator/edition-lock.js";
import { runWithEditionWriteFence } from "../workflow-orchestrator/write-fence.js";
import { evaluateArchitecturePrinciples } from "./index.js";
import { createArchitecturePrinciplesEngine } from "./engine.js";
import {
	initializeRegister,
	persistKnowledgeContinuityResult,
	writeDelta,
} from "./store.js";

const editionDate = "2099-01-02";
const editionId = `edition_${editionDate}`;
const originalCwd = process.cwd();
const originalDataDir = process.env.ARCHITECTURE_PRINCIPLES_DATA_DIR;
let workspace: string;
let dataDirectory: string;

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "architecture-write-fence-"));
	dataDirectory = join(workspace, "data/architecture-principles");
	process.env.ARCHITECTURE_PRINCIPLES_DATA_DIR = dataDirectory;
	process.chdir(workspace);
});

afterEach(() => {
	process.chdir(originalCwd);
	if (originalDataDir === undefined) {
		delete process.env.ARCHITECTURE_PRINCIPLES_DATA_DIR;
	} else {
		process.env.ARCHITECTURE_PRINCIPLES_DATA_DIR = originalDataDir;
	}
	rmSync(workspace, { recursive: true, force: true });
});

describe("architecture principles workflow write fencing", () => {
	it("does not initialize register files after lock takeover", async () => {
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);

		let failure: unknown;
		try {
			await runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() => evaluateArchitecturePrinciples({ editionDate }),
			);
		} catch (error) {
			failure = error;
		}

		const evaluationDirectory = join(
			workspace,
			"data/architecture-principles/evaluations",
		);
		const checkpointDirectory = join(dataDirectory, "checkpoints");
		expect(existsSync(dataDirectory)).toBe(false);
		expect(
			existsSync(checkpointDirectory)
				? readdirSync(checkpointDirectory)
				: [],
		).toEqual([]);
		expect(
			existsSync(join(dataDirectory, "architecture-principles.json")),
		).toBe(false);
		expect(
			existsSync(evaluationDirectory)
				? readdirSync(evaluationDirectory)
				: [],
		).toEqual([]);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toContain("CONCURRENT_EXECUTION");
	});

	it("does not initialize the delta directory after lock takeover", async () => {
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);

		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() =>
					writeDelta({
						editionDate,
						proposedChanges: [],
						validationResults: [],
					}),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");
		expect(existsSync(dataDirectory)).toBe(false);
	});

	it("does not initialize continuity persistence after lock takeover", async () => {
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);

		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() =>
					persistKnowledgeContinuityResult({
						gateStatus: "PASS",
						registerAvailable: true,
						existingPrinciplesRead: 0,
						proposedDeltas: [],
						persistenceVerified: true,
						independentReadbackVerified: true,
						unresolvedHypotheses: [],
						failedUpdates: [],
						details: "Test continuity result",
						evaluatedAt: "2026-01-01T00:00:00.000Z",
						evaluatedBy: "test",
					}),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");
		expect(existsSync(dataDirectory)).toBe(false);
	});

	it("does not persist the Markdown register after lock takeover", async () => {
		const register = await initializeRegister();
		const engine = createArchitecturePrinciplesEngine();
		const writeMarkdown = (
			engine as unknown as {
				generateMarkdownRegister: (
					value: typeof register,
				) => Promise<void>;
			}
		).generateMarkdownRegister.bind(engine);
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);
		const writeFileSpy = vi
			.spyOn(fsPromises, "writeFile")
			.mockResolvedValue(undefined as never);

		try {
			await expect(
				runWithEditionWriteFence(
					(publish) => withOwnedEditionLock(owner, publish),
					() => writeMarkdown(register),
				),
			).rejects.toThrow("CONCURRENT_EXECUTION");
			expect(writeFileSpy).not.toHaveBeenCalled();
		} finally {
			writeFileSpy.mockRestore();
		}
	});
});
