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

export { persistDiscoveryEvidence } from "./consolidation.js";

/**
 * Validate discovery coverage and record gaps
 * Entry point for workflow stage B06_VALIDATE_DISCOVERY_COVERAGE
 */
export { validateCoverage } from "./coverage.js";
