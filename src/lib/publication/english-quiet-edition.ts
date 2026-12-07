import type { EditorialSelectionManifest } from "../editorial-selection/schema.js";
import { COVERAGE_LIMITATION } from "../omission-review/coverage-policy.js";

export function describeQuietEdition(
	manifest: EditorialSelectionManifest,
): string {
	if (
		manifest.stories.length !== 0 ||
		manifest.readinessStatus === "BLOCKED"
	) {
		throw new Error(
			"An incomplete or blocked selection is not a quiet edition",
		);
	}
	const caveat = manifest.caveats.includes(COVERAGE_LIMITATION)
		? " Research coverage was incomplete. The research audit explains what we could and could not check."
		: "";
	return `No developments were selected for this edition.${caveat}`;
}
