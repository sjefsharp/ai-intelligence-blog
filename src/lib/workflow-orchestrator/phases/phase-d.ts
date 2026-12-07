/**
 * Phase D — Editorial Decision: Selection Completeness Validation
 *
 * Verifies that all selected stories have complete evidence, no blocking
 * unresolved issues, and all editorial dependencies are resolved.
 */

import {
	validateSelectionCompleteness,
	resolveEditorialDependencies,
} from "../../editorial-selection/index.js";

/**
 * Validate Selection Completeness (D02_VALIDATE_SELECTION_COMPLETENESS).
 * Entry point for workflow stage D02.
 * Verifies that all selected stories have complete evidence and no blocking unresolved issues.
 */
export async function validateSelectionCompletenessWrapper(input: unknown) {
	const result = await validateSelectionCompleteness(input);

	return {
		"selection-validation": result,
		outputArtifacts: [
			{
				artifactId: "selection-validation",
				path: "memory://selection-validation",
				required: true,
			},
		],
	};
}

/**
 * Resolve Editorial Dependencies (D03_RESOLVE_EDITORIAL_DEPENDENCIES).
 * Entry point for workflow stage D03.
 * Hands off the checked editorial manifest without rewriting caveats.
 */
export async function resolveEditorialDependenciesWrapper(input: unknown) {
	return resolveEditorialDependencies(input);
}

export { validateSelectionCompletenessWrapper as validateSelectionCompleteness };
export { resolveEditorialDependenciesWrapper as resolveEditorialDependencies };
