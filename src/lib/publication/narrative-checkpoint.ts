import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "astro/zod";
import { fencedWrite } from "../workflow-orchestrator/write-fence.js";
import { EDITION_DATE_PATTERN } from "./schema.js";

const checkpointIdPattern = /^checkpoint_(\d{4}-\d{2}-\d{2})_\d+$/;
const counter = z.number().int().nonnegative();
const narrativeSegmentSchema = z.strictObject({
	type: z.enum([
		"opening",
		"story",
		"transition",
		"reorientation",
		"conclusion",
	]),
	content: z.string(),
	claimIds: z.array(z.string()),
	sourceIds: z.array(z.string()),
});
const checkpointSchema = z.strictObject({
	id: z.string().regex(checkpointIdPattern),
	editionDate: z.string().regex(EDITION_DATE_PATTERN),
	step: counter,
	totalSteps: counter,
	completedSegments: z.array(narrativeSegmentSchema),
	processedStoryIds: z.array(z.string()),
	llmStats: z.strictObject({
		requests: counter,
		tokens: counter,
		providersUsed: z.array(z.string()),
		cacheHits: counter,
	}),
	errors: z.array(z.string()),
	timestamp: counter,
});

export type NarrativeSegment = z.infer<typeof narrativeSegmentSchema>;
export type GenerationCheckpoint = z.infer<typeof checkpointSchema>;

function checkIdentity(editionDate: string, id: string): void {
	if (checkpointIdPattern.exec(id)?.[1] !== editionDate) {
		throw new Error("Narrative checkpoint ID does not match the edition");
	}
}

export async function writeNarrativeCheckpoint(
	directory: string,
	input: unknown,
): Promise<void> {
	const checkpoint = checkpointSchema.parse(input);
	checkIdentity(checkpoint.editionDate, checkpoint.id);
	const destination = join(directory, `${checkpoint.id}.json`);
	const temporary = `${destination}.${randomUUID()}.tmp`;
	await fencedWrite(async () => {
		await mkdir(directory, { recursive: true });
		await writeFile(temporary, JSON.stringify(checkpoint, null, 2), {
			encoding: "utf8",
			flag: "wx",
			mode: 0o600,
		});
		try {
			await rename(temporary, destination);
		} finally {
			await rm(temporary, { force: true });
		}
	});
}

export async function loadNarrativeCheckpoint(
	directory: string,
	editionDate: string,
	id: string,
): Promise<GenerationCheckpoint | null> {
	checkIdentity(editionDate, id);
	let content: string;
	try {
		content = await readFile(join(directory, `${id}.json`), "utf8");
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			error.code === "ENOENT"
		)
			return null;
		throw error;
	}
	const checkpoint = checkpointSchema.parse(JSON.parse(content));
	if (checkpoint.editionDate !== editionDate || checkpoint.id !== id) {
		throw new Error(
			"Stored narrative checkpoint does not match the requested edition and ID",
		);
	}
	return checkpoint;
}
