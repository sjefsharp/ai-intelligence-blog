import { readFile } from "node:fs/promises";
import { z } from "astro/zod";
import type { DiscoveryRing } from "./types.js";

const discoveryRings = [1, 2, 3] as const;
const coverageLedgerSchema = z.object({
	executionContext: z.object({ editionDate: z.string() }),
	sourceRecords: z.array(
		z.object({
			sourceId: z.string().min(1),
			rings: z.array(z.literal(discoveryRings)).nonempty(),
			status: z.enum([
				"CHECKED_FOUND",
				"CHECKED_NONE",
				"INACCESSIBLE",
				"NOT_CHECKED",
				"ERROR",
			]),
		}),
	),
});

type SourceObservation = z.infer<
	typeof coverageLedgerSchema
>["sourceRecords"][number];

function summarizeRing(ring: DiscoveryRing, observations: SourceObservation[]) {
	const records = observations.filter((observation) =>
		observation.rings.includes(ring),
	);
	const gaps = records.filter(
		({ status }) => status !== "CHECKED_FOUND" && status !== "CHECKED_NONE",
	);
	const sourcesChecked = records.length - gaps.length;
	if (sourcesChecked === 0) {
		throw new Error(`Ring ${ring} has no completed source checks`);
	}
	return {
		ring,
		sourcesChecked,
		gaps: gaps.map(({ sourceId, status }) => ({ sourceId, status })),
	};
}

export async function validateCoverage(input: {
	editionDate: string;
	"complete-discovery-ledger": string;
}) {
	const ledger = coverageLedgerSchema.parse(
		JSON.parse(await readFile(input["complete-discovery-ledger"], "utf8")),
	);
	if (ledger.executionContext.editionDate !== input.editionDate) {
		throw new Error("Discovery coverage ledger belongs to another edition");
	}

	return {
		"coverage-report": {
			editionDate: input.editionDate,
			byRing: discoveryRings.map((ring) =>
				summarizeRing(ring, ledger.sourceRecords),
			),
		},
		outputArtifacts: [
			{
				artifactId: "coverage-report",
				path: "memory://coverage-report",
				required: true,
			},
		],
	};
}
