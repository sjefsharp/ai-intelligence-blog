// Missing breadth is not proof of a missed story. Preserve review-completeness
// flags in the report; use this narrower predicate for editorial release.
export function isBlockingOmissionGap(gap: {
	type?: string;
	blockingReviewCompleteness?: boolean;
}): boolean {
	return (
		gap.blockingReviewCompleteness === true &&
		gap.type !== "SOURCE_UNAVAILABLE" &&
		gap.type !== "STRATEGIC_RESEARCH_GAP"
	);
}

export const COVERAGE_LIMITATION = "Broader research coverage was incomplete.";

export function hasBroaderCoverageLimitation(report: {
	remainingCoverageGaps: ReadonlyArray<{ type?: string }>;
	alternativeStrategiesExecuted?: ReadonlyArray<{
		strategy: string;
		executed: boolean;
	}>;
}): boolean {
	return (
		report.remainingCoverageGaps.some(
			({ type }) =>
				type === "SOURCE_UNAVAILABLE" ||
				type === "STRATEGIC_RESEARCH_GAP",
		) ||
		(report.alternativeStrategiesExecuted ?? []).some(
			({ strategy, executed }) => !executed && isBroaderSearch(strategy),
		)
	);
}

export function isBroaderSearch(strategy: string): boolean {
	return (
		strategy === "topic-driven-search" ||
		strategy === "event-centric-search" ||
		strategy === "major-launch-sub-announcement-crosscheck"
	);
}
