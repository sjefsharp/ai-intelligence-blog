import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	claimEditionLock,
	withOwnedEditionLock,
} from "../workflow-orchestrator/edition-lock.js";
import { runWithEditionWriteFence } from "../workflow-orchestrator/write-fence.js";
import {
	loadNarrativeCheckpoint,
	writeNarrativeCheckpoint,
} from "./narrative-checkpoint.js";

let directory: string;
const editionDate = "2026-11-20";
const id = `checkpoint_${editionDate}_1795150800000`;
const record = {
	id,
	editionDate,
	step: 1,
	totalSteps: 3,
	completedSegments: [
		{
			type: "opening",
			content: "Test narrative.\n",
			claimIds: [],
			sourceIds: [],
		},
	],
	processedStoryIds: [],
	llmStats: { requests: 0, tokens: 0, providersUsed: [], cacheHits: 0 },
	errors: [],
	timestamp: 1795150800000,
};

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "narrative-checkpoint-"));
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

describe("narrative checkpoint boundary", () => {
	it("round-trips the existing edition-scoped JSON format", async () => {
		const checkpointDirectory = join(directory, "nested", "checkpoints");
		await writeNarrativeCheckpoint(checkpointDirectory, record);
		expect(
			JSON.parse(
				await readFile(join(checkpointDirectory, `${id}.json`), "utf8"),
			),
		).toEqual(record);
		await expect(
			loadNarrativeCheckpoint(checkpointDirectory, editionDate, id),
		).resolves.toEqual(record);
	});

	it("rejects a stored checkpoint for another edition", async () => {
		await writeFile(
			join(directory, `${id}.json`),
			JSON.stringify({ ...record, editionDate: "2026-11-19" }),
		);
		await expect(
			loadNarrativeCheckpoint(directory, editionDate, id),
		).rejects.toThrow("does not match");
	});

	it("rejects path-like IDs before reading or writing a file", async () => {
		await expect(
			loadNarrativeCheckpoint(directory, editionDate, "../outside"),
		).rejects.toThrow("does not match the edition");
		await expect(
			writeNarrativeCheckpoint(directory, {
				...record,
				id: "../outside",
			}),
		).rejects.toThrow();
	});

	it("does not persist a checkpoint after lock takeover", async () => {
		const originalCwd = process.cwd();
		process.chdir(directory);
		try {
			const owner = await claimEditionLock(
				`edition_${editionDate}`,
				false,
			);
			await claimEditionLock(`edition_${editionDate}`, true);
			const checkpointDirectory = join(directory, "checkpoints");
			const checkpointPath = join(checkpointDirectory, `${id}.json`);

			await expect(
				runWithEditionWriteFence(
					(publish) => withOwnedEditionLock(owner, publish),
					() => writeNarrativeCheckpoint(checkpointDirectory, record),
				),
			).rejects.toThrow("CONCURRENT_EXECUTION");
			expect(existsSync(checkpointPath)).toBe(false);
			expect(existsSync(checkpointDirectory)).toBe(false);
		} finally {
			process.chdir(originalCwd);
		}
	});

	it("does not persist a malformed segment", async () => {
		await expect(
			writeNarrativeCheckpoint(directory, {
				...record,
				completedSegments: [{ type: "opening", content: 7 }],
			}),
		).rejects.toThrow();
		await expect(
			loadNarrativeCheckpoint(directory, editionDate, id),
		).resolves.toBeNull();
	});
});
