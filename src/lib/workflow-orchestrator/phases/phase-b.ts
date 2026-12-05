/**
 * Phase B — Research Discovery: Mandatory Coverage Verification
 *
 * Verifies that all mandatory monitoring targets (coding agents, developer tools)
 * have been checked in the current edition's discovery ledger.
 */

import { readFile } from "node:fs/promises";
import { z } from "astro/zod";
import { findUncheckedMandatorySources } from "../../discovery-ledger/verify.js";
import { loadSourceRegistry } from "./phase-a.js";

const coverageLedgerSchema = z.object({
	executionContext: z.object({ editionDate: z.string() }),
	sourceRecords: z.array(
		z.object({
			sourceId: z.string().min(1),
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

export async function verifyMandatoryCoverage(input: {
	editionDate: string;
	"source-registry": string;
	"complete-discovery-ledger": string;
}) {
	const registry = await loadSourceRegistry(input["source-registry"]);
	const expectedSourceIds = [...registry.values()]
		.filter(
			({ criticality, status }) =>
				criticality === "mandatory" && status === "active",
		)
		.map(({ id }) => id);
	if (expectedSourceIds.length === 0) {
		throw new Error("No active mandatory sources in the source registry");
	}

	const ledger = coverageLedgerSchema.parse(
		JSON.parse(await readFile(input["complete-discovery-ledger"], "utf8")),
	);
	if (ledger.executionContext.editionDate !== input.editionDate) {
		throw new Error("Mandatory coverage ledger belongs to another edition");
	}
	const unchecked = findUncheckedMandatorySources({
		expectedSourceIds,
		observations: ledger.sourceRecords,
	});
	if (unchecked.length > 0) {
		throw new Error(
			`Mandatory coverage verification failed: ${unchecked.join(", ")}`,
		);
	}

	return {
		verified: true,
		verifiedBy: "mandatory-coverage-verifier",
		verifiedAt: new Date().toISOString(),
		mandatorySourceIds: expectedSourceIds,
		outputArtifacts: [
			{
				artifactId: "mandatory-coverage-report",
				path: "memory://mandatory-coverage-report",
				required: true,
			},
		],
	};
}
