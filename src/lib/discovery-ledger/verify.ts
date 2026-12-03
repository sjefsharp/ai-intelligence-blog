import type { RetrievalStatus } from "./types.js";

interface CoverageObservation {
	sourceId: string;
	status: RetrievalStatus;
}

export function findUncheckedMandatorySources(input: {
	expectedSourceIds: readonly string[];
	observations: readonly CoverageObservation[];
}): string[] {
	const observationsBySource = new Map<string, RetrievalStatus[]>();
	for (const { sourceId, status } of input.observations) {
		const statuses = observationsBySource.get(sourceId) ?? [];
		statuses.push(status);
		observationsBySource.set(sourceId, statuses);
	}

	return input.expectedSourceIds.filter((sourceId) => {
		const statuses = observationsBySource.get(sourceId);
		return (
			statuses?.length !== 1 ||
			(statuses[0] !== "CHECKED_FOUND" && statuses[0] !== "CHECKED_NONE")
		);
	});
}
