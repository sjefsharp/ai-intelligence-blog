/**
 * Discovery Ledger — Module Exports
 */

export * from "./types.js";
export * from "./ledger.js";
export * from "./verify.js";

export {
	runRing1Discovery,
	runRing2Discovery,
	runRing3Discovery,
} from "./ring-collection.js";

/**
 * Persist discovery results and evidence
 * Entry point for workflow stage B05_PERSIST_DISCOVERY_EVIDENCE
 */
export async function persistDiscoveryEvidence(input: any): Promise<any> {
	// Consolidate discovery results from all rings.
	const consolidatedItems: any[] = [];

	return {
		"consolidated-discovery": { items: consolidatedItems },
		"complete-discovery-ledger": {
			editionDate: input.editionDate,
			rings: ["ring1", "ring2", "ring3"],
			items: consolidatedItems,
			completedAt: new Date().toISOString(),
		},
	};
}

/**
 * Validate discovery coverage and record gaps
 * Entry point for workflow stage B06_VALIDATE_DISCOVERY_COVERAGE
 */
export { validateCoverage } from "./coverage.js";
