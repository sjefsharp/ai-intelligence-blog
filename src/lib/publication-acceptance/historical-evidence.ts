import { EditorialSelectionManifestSchema } from "../editorial-selection/schema.js";
import { computeManifestContentHash } from "../editorial-selection/store.js";
import { HistoricalRegressionReportSchema } from "../historical-regression/schema.js";
import { computeRegressionReportContentHash } from "../historical-regression/store.js";
import { getHistoricalComparisonDates } from "../historical-regression/window.js";
import type { HistoricalRegressionResult } from "./evaluator.js";

import { readVerifiedStageOutput } from "./workflow-evidence.js";

export function loadHistoricalEvidence(
	manifest: unknown,
	editionDate: string,
): HistoricalRegressionResult | undefined {
	try {
		const historyArtifact = readVerifiedStageOutput(
			manifest,
			"wfs_c05_historical_regression",
			"historical-regression-report",
		);
		const selectionArtifact = readVerifiedStageOutput(
			manifest,
			"wfs_d01_editorial_selection",
			"editorial-selection-manifest",
		);
		const history = HistoricalRegressionReportSchema.parse(
			historyArtifact.payload,
		);
		const selection = EditorialSelectionManifestSchema.parse(
			selectionArtifact.payload,
		);
		const reference = selection.historicalRegression;
		if (
			history.editionDate !== editionDate ||
			history.editionId !== `edition_${editionDate}` ||
			selection.editionDate !== editionDate ||
			selection.editionId !== history.editionId ||
			history.contentHash !==
				computeRegressionReportContentHash(history) ||
			selection.contentHash !== computeManifestContentHash(selection) ||
			selection.inputDossier.dossierId !==
				history.currentDossierVersion ||
			selection.inputDossier.contentHash !==
				history.currentDossierContentHash ||
			!reference.referenced ||
			reference.reportId !== history.reportId ||
			reference.contentHash !== history.contentHash ||
			reference.finalStatus !== history.finalStatus ||
			reference.relationshipsReferenced !== history.relationships.length
		)
			return undefined;

		const dates = getHistoricalComparisonDates(editionDate);
		const candidates = new Map(
			selection.candidates.map((candidate) => [
				candidate.candidateId,
				candidate,
			]),
		);
		const relationshipIds = new Set(
			history.relationships.map(({ candidateId }) => candidateId),
		);
		if (
			history.historicalWindow.editionDates.join() !== dates.join() ||
			history.historicalEditions
				.map(({ editionDate }) => editionDate)
				.join() !== dates.join() ||
			selection.inputDossier.candidateCount !== candidates.size ||
			selection.candidates.length !== candidates.size ||
			candidates.size !== history.candidatesEvaluated ||
			history.relationships.length !== relationshipIds.size ||
			relationshipIds.size !== candidates.size ||
			history.relationships.some(
				({ candidateId, classification }) =>
					candidates.get(candidateId)?.eligibility
						.historicalRelationship !== classification,
			)
		)
			return undefined;

		const noArchive =
			history.finalStatus === "UNAVAILABLE" &&
			history.historicalEditions.every(
				(edition) =>
					edition.status === "UNAVAILABLE" && !edition.exists,
			) &&
			history.relationships.every(
				({ classification }) => classification === "HISTORY_UNVERIFIED",
			);
		const hasGaps = history.missingHistoricalEvidence.length > 0;
		const limitationsReported =
			!hasGaps ||
			selection.caveats.some((caveat) =>
				caveat.startsWith(
					`Historical regression could not access ${history.missingHistoricalEvidence.length} historical record(s);`,
				),
			);
		const catchUpHandlingExplicit = selection.stories.every(
			({ decision, candidateId }) => {
				const temporalStatus =
					candidates.get(candidateId)?.eligibility.temporalStatus;
				return decision === "CATCH_UP_SELECTED"
					? !hasGaps && temporalStatus === "CATCH_UP"
					: temporalStatus === "NEW_PASS";
			},
		);
		const compared =
			history.finalStatus === "COMPLETE" ||
			history.finalStatus === "PARTIAL";
		return {
			comparisonCompleted: compared,
			historicalRecordsConsulted: history.historicalEditions.some(
				({ status }) => status === "AVAILABLE" || status === "PARTIAL",
			),
			previouslyReportedIdentified: compared,
			substantiveChangesClassified: compared,
			duplicateReportingClassified: compared,
			catchUpHandlingExplicit,
			unresolvedLimitationsReported: limitationsReported,
			archiveUnavailable:
				noArchive &&
				history.missingHistoricalEvidence.length === dates.length,
			residualUncertainty: hasGaps
				? history.missingHistoricalEvidence.join(" ")
				: undefined,
			blockingConditions: [],
			evidenceReferences: [historyArtifact.path, selectionArtifact.path],
		};
	} catch {
		return undefined;
	}
}
