import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "astro/zod";
import { fencedWrite } from "../workflow-orchestrator/write-fence.js";

const rings = [1, 2, 3] as const;
const ringLedger = z.object({
	executionContext: z.object({
		editionDate: z.string(),
		rings: z.array(z.literal(rings)),
		sourceIds: z.array(z.string()),
	}),
	sourceRecords: z
		.array(
			z.looseObject({
				sourceId: z.string(),
				rings: z.array(z.literal(rings)),
				status: z.enum([
					"CHECKED_FOUND",
					"CHECKED_NONE",
					"NOT_CHECKED",
					"INACCESSIBLE",
					"ERROR",
				]),
			}),
		)
		.nonempty(),
});
const discoveredItem = z.object({
	id: z.string(),
	sourceId: z.string(),
	ring: z.literal(rings),
});
type Ring = (typeof rings)[number];
type ConsolidationInput = { editionDate: string } & Record<
	`ring${Ring}-${"ledger" | "discovered"}`,
	string
>;

async function readRing(input: ConsolidationInput, ring: Ring) {
	const ledgerPath = input[`ring${ring}-ledger`];
	const ledger = ringLedger.parse(
		JSON.parse(await readFile(ledgerPath, "utf8")),
	);
	const context = ledger.executionContext;
	if (
		context.editionDate !== input.editionDate ||
		context.rings.length !== 1 ||
		context.rings[0] !== ring
	) {
		throw new Error(
			`Ledger does not belong to Ring ${ring} of edition ${input.editionDate}`,
		);
	}
	const checkedSources = new Set(
		ledger.sourceRecords
			.filter(
				({ rings, status }) =>
					rings.includes(ring) && status === "CHECKED_FOUND",
			)
			.map(({ sourceId }) => sourceId),
	);
	const lines = (await readFile(input[`ring${ring}-discovered`], "utf8"))
		.split(/\r?\n/)
		.filter((line) => line.trim());
	for (const line of lines) {
		const item = discoveredItem.parse(JSON.parse(line));
		if (item.ring !== ring || !checkedSources.has(item.sourceId)) {
			throw new Error(
				`Discovered item ${item.id} has no matching Ring ${ring} source observation`,
			);
		}
	}
	return { ledgerPath, ledger, lines };
}

export async function persistDiscoveryEvidence(input: ConsolidationInput) {
	const { editionDate } = input;
	if (!/^\d{4}-\d{2}-\d{2}$/.test(editionDate))
		throw new Error("Invalid discovery edition date");
	const entries = await Promise.all(
		rings.map((ring) => readRing(input, ring)),
	);
	const lines = entries.flatMap((entry) => entry.lines);
	const completeLedger = {
		version: "1.0.0",
		executionContext: {
			editionDate,
			rings,
			sourceIds: [
				...new Set(
					entries.flatMap(
						({ ledger }) => ledger.executionContext.sourceIds,
					),
				),
			],
		},
		ringLedgerPaths: entries.map(({ ledgerPath }) => ledgerPath),
		sourceRecords: entries.flatMap(({ ledger }) => ledger.sourceRecords),
	};
	const discoveredPath = `data/discovered/${editionDate}.jsonl`;
	const ledgerPath = `data/discovery-ledger/${editionDate}_complete_${randomUUID()}.json`;
	await fencedWrite(async () => {
		await writeFile(
			discoveredPath,
			lines.length ? `${lines.join("\n")}\n` : "",
			"utf8",
		);
		await writeFile(
			ledgerPath,
			`${JSON.stringify(completeLedger, null, 2)}\n`,
			"utf8",
		);
	});
	return {
		outputArtifacts: [
			{
				artifactId: "consolidated-discovery",
				path: discoveredPath,
				required: true,
			},
			{
				artifactId: "complete-discovery-ledger",
				path: ledgerPath,
				required: true,
			},
		],
	};
}
