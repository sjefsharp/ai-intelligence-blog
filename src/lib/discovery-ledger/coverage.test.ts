import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { validateCoverage } from "./index.js";

const editionDate = "2026-03-29";
let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "discovery-coverage-"));
});

afterEach(async () => rm(root, { recursive: true, force: true }));

const observations = [
	{ sourceId: "vendor", rings: [1], status: "CHECKED_NONE" },
	{ sourceId: "research", rings: [2], status: "CHECKED_FOUND" },
	{ sourceId: "community", rings: [3], status: "CHECKED_NONE" },
];

async function checkCoverage(
	sourceRecords: typeof observations,
	ledgerDate = editionDate,
) {
	const ledgerPath = join(root, "ledger.json");
	await writeFile(
		ledgerPath,
		JSON.stringify({
			executionContext: { editionDate: ledgerDate },
			sourceRecords,
		}),
	);
	return validateCoverage({
		editionDate,
		"complete-discovery-ledger": ledgerPath,
	});
}

it("reports checks and gaps from the exact complete ledger", async () => {
	await expect(
		checkCoverage([
			...observations,
			{ sourceId: "comparative", rings: [1], status: "INACCESSIBLE" },
		]),
	).resolves.toMatchObject({
		"coverage-report": {
			editionDate,
			byRing: [
				{
					ring: 1,
					sourcesChecked: 1,
					gaps: [{ sourceId: "comparative", status: "INACCESSIBLE" }],
				},
				{ ring: 2, sourcesChecked: 1, gaps: [] },
				{ ring: 3, sourcesChecked: 1, gaps: [] },
			],
		},
		outputArtifacts: [
			{
				artifactId: "coverage-report",
				path: "memory://coverage-report",
				required: true,
			},
		],
	});
});

it("rejects a ledger belonging to another edition", async () => {
	await expect(checkCoverage(observations, "2026-03-28")).rejects.toThrow(
		/another edition/,
	);
});

it("rejects a ring with no completed source check", async () => {
	await expect(
		checkCoverage([
			...observations.slice(0, 2),
			{ ...observations[2], status: "NOT_CHECKED" },
		]),
	).rejects.toThrow(/Ring 3 has no completed source checks/);
});
