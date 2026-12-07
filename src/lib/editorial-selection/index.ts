/**
 * Editorial Selection — Module Exports
 *
 * Evidence-driven, vendor-neutral editorial ranking and selection stage.
 * Consumes the canonical fact dossier, omission review and historical
 * regression, and produces the structured editorial selection manifest for
 * downstream publication generators.
 *
 * This stage does not re-implement source retrieval, temporal classification,
 * evidence verification, omission detection or historical regression. It does
 * not generate articles or publish content.
 */

export * from "./schema.js";
export * from "./config.js";
export * from "./similarity.js";
export * from "./eligibility.js";
export * from "./dimensions.js";
export * from "./merging.js";
export * from "./decisions.js";
export * from "./review.js";
export * from "./ordering.js";
export * from "./semantic.js";
export * from "./store.js";
export * from "./engine.js";

import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { z } from "astro/zod";
import { CanonicalFactDossierSchema } from "../fact-dossier/schema.js";
import { isBlockingOmissionGap } from "../omission-review/coverage-policy.js";
import { validateFactDossier } from "../fact-dossier/validate.js";
import { HistoricalRegressionReportSchema } from "../historical-regression/schema.js";
import { computeRegressionReportContentHash } from "../historical-regression/store.js";
import { EditorialOmissionEvidenceSchema } from "./omission-evidence.js";
import { runEditorialSelection } from "./engine.js";
import { EditorialSelectionManifestSchema } from "./schema.js";
import {
	computeManifestContentHash,
	persistResolvedManifest,
} from "./store.js";

const stageInput = z.object({
	editionDate: z.iso.date(),
	"canonical-fact-dossier": z.string().min(1),
	"omission-review-report": z.string().min(1),
	"historical-regression-report": z.string().min(1),
});

/** Execute D01 against the predecessor files selected by the orchestrator. */
export async function executeEditorialSelection(rawInput: unknown) {
	const input = stageInput.parse(rawInput);
	const { editionDate } = input;
	const dossierPath = input["canonical-fact-dossier"];
	const dossierDirectory = dirname(dossierPath);
	if (basename(dossierDirectory) !== "fact-dossiers") {
		throw new Error(
			"D01 requires a dossier from the fact-dossiers directory",
		);
	}
	const [dossierJson, omissionJson, historyJson] = await Promise.all([
		readFile(dossierPath, "utf8"),
		readFile(input["omission-review-report"], "utf8"),
		readFile(input["historical-regression-report"], "utf8"),
	]);
	const canonicalDossier = CanonicalFactDossierSchema.parse(
		JSON.parse(dossierJson),
	);
	const validation = validateFactDossier(canonicalDossier);
	if (!validation.valid) {
		throw new Error(
			`Invalid editorial selection dossier: ${validation.errors.join("; ")}`,
		);
	}
	if (
		canonicalDossier.editionDate !== editionDate ||
		canonicalDossier.editionId !== `edition_${editionDate}`
	) {
		throw new Error(
			"Editorial selection dossier belongs to another edition",
		);
	}
	const omissionReview = EditorialOmissionEvidenceSchema.parse(
		JSON.parse(omissionJson),
	);
	if (
		omissionReview.context.editionDate !== editionDate ||
		omissionReview.finalDossierVersion !== canonicalDossier.dossierId
	) {
		throw new Error(
			"Omission review does not match the editorial selection dossier",
		);
	}
	if (
		omissionReview.remainingCoverageGaps.some(isBlockingOmissionGap) ||
		omissionReview.newlyDiscoveredCandidates.some(
			({ omissionClassification }) =>
				omissionClassification === "CRITICAL_OMISSION" ||
				omissionClassification === "MATERIAL_OMISSION",
		) ||
		omissionReview.criticalAndMaterialOmissionsRepaired.some(
			({ repairAction }) => repairAction === "UNRESOLVED",
		)
	) {
		throw new Error("Omission review has blocking coverage gaps");
	}
	const historicalRegression = HistoricalRegressionReportSchema.parse(
		JSON.parse(historyJson),
	);
	if (
		historicalRegression.contentHash !==
		computeRegressionReportContentHash(historicalRegression)
	) {
		throw new Error("Historical regression report hash mismatch");
	}
	if (
		historicalRegression.editionDate !== editionDate ||
		historicalRegression.editionId !== canonicalDossier.editionId ||
		historicalRegression.currentDossierVersion !==
			canonicalDossier.dossierId ||
		historicalRegression.currentDossierContentHash !==
			canonicalDossier.contentHash
	) {
		throw new Error(
			"Historical regression does not match the editorial selection dossier",
		);
	}
	const { saveResult } = await runEditorialSelection({
		editionDate,
		dataDir: dirname(dossierDirectory),
		canonicalDossier,
		omissionReview,
		historicalRegression,
	});
	if (!saveResult)
		throw new Error("Editorial selection manifest was not persisted");
	return {
		outputArtifacts: [
			{
				artifactId: "editorial-selection-manifest",
				path: saveResult.path,
				required: true,
			},
		],
	};
}

/**
 * Validate selection completeness and evidence readiness.
 * Entry point for workflow stage D02_VALIDATE_SELECTION_COMPLETENESS.
 */
export async function validateSelectionCompleteness(rawInput: unknown) {
	const input = z
		.object({
			editionDate: z.iso.date(),
			"editorial-selection-manifest": z.string().min(1),
			"repaired-fact-dossier": z.string().min(1),
		})
		.parse(rawInput);
	const [selection, canonical] = await Promise.all([
		readFile(input["editorial-selection-manifest"], "utf8"),
		readFile(input["repaired-fact-dossier"], "utf8"),
	]);
	const manifest = parseCheckedSelection(selection, input.editionDate);
	const dossier = CanonicalFactDossierSchema.parse(JSON.parse(canonical));
	if (
		dossier.editionDate !== input.editionDate ||
		manifest.editionId !== dossier.editionId ||
		manifest.inputDossier.editionDate !== dossier.editionDate ||
		manifest.inputDossier.dossierId !== dossier.dossierId ||
		manifest.inputDossier.contentHash !== dossier.contentHash ||
		manifest.inputDossier.candidateCount !== dossier.candidates.length ||
		!validateFactDossier(dossier).valid
	) {
		throw new Error(
			"Editorial selection does not match a valid dossier for this edition",
		);
	}
	const candidates = new Map(
		dossier.candidates.map((candidate) => [
			candidate.candidateId,
			candidate,
		]),
	);
	const assessments = new Map(
		manifest.candidates.map((assessment) => [
			assessment.candidateId,
			assessment,
		]),
	);
	if (
		assessments.size !== candidates.size ||
		assessments.size !== manifest.candidates.length ||
		[...assessments.keys()].some((id) => !candidates.has(id))
	) {
		throw new Error(
			"Editorial selection does not account for every dossier candidate",
		);
	}

	const selected = new Set(
		manifest.candidates
			.filter(
				({ decision }) =>
					decision === "SELECTED" || decision === "CATCH_UP_SELECTED",
			)
			.map(({ candidateId }) => candidateId),
	);
	for (const story of manifest.stories) {
		const assessment = assessments.get(story.candidateId);
		const primary = candidates.get(story.candidateId);
		if (
			!selected.delete(story.candidateId) ||
			!assessment ||
			!primary ||
			story.decision !== assessment.decision
		) {
			throw new Error(
				`Story ${story.storyId} does not match a selected candidate`,
			);
		}
		const expectedTemporal =
			story.decision === "CATCH_UP_SELECTED" ? "CATCH_UP" : "NEW_PASS";
		const related = [primary];
		for (const id of story.mergedCandidateIds) {
			const merged = candidates.get(id);
			if (!merged || assessments.get(id)?.decision !== "MERGED")
				throw new Error(`Invalid merged candidate ${id}`);
			related.push(merged);
		}
		const claimIds = new Set(
			related.flatMap((candidate) =>
				candidate.claims.map((claim) => claim.claimId),
			),
		);
		if (
			assessment.eligibility.evidenceSufficiency === "WEAK" ||
			assessment.eligibility.hasBlockingUncertainty ||
			primary.temporalEligibility.status !== expectedTemporal ||
			assessment.eligibility.temporalStatus !== expectedTemporal ||
			!story.claimIds.length ||
			story.claimIds.some((id) => !claimIds.has(id))
		) {
			throw new Error(
				`Story ${story.storyId} lacks eligible, traceable evidence`,
			);
		}
	}
	if (selected.size)
		throw new Error(
			"Editorial manifest does not account for every selected candidate",
		);
	return {
		validated: true,
		storiesSelected: manifest.stories.length,
		readinessStatus: manifest.readinessStatus,
	};
}

/**
 * Resolve editorial dependencies.
 * Entry point for workflow stage D03_RESOLVE_EDITORIAL_DEPENDENCIES.
 */
export async function resolveEditorialDependencies(rawInput: unknown) {
	const input = z
		.object({
			editionDate: z.iso.date(),
			"editorial-selection-manifest": z.string().min(1),
		})
		.parse(rawInput);
	const sourcePath = input["editorial-selection-manifest"];
	const bytes = await readFile(sourcePath, "utf8");
	const manifest = parseCheckedSelection(bytes, input.editionDate);
	// D01 accounts for omissions and history; D02 blocks unresolved decisions.
	// Hand off the exact selection instead of treating caveats as editorial repairs.
	const path = await persistResolvedManifest(
		dirname(sourcePath),
		manifest,
		bytes,
	);
	return {
		outputArtifacts: [
			{ artifactId: "resolved-editorial-manifest", path, required: true },
		],
	};
}

function parseCheckedSelection(bytes: string, editionDate: string) {
	const manifest = EditorialSelectionManifestSchema.parse(JSON.parse(bytes));
	if (manifest.contentHash !== computeManifestContentHash(manifest)) {
		throw new Error("Editorial selection manifest hash mismatch");
	}
	if (
		manifest.editionDate !== editionDate ||
		manifest.editionId !== `edition_${editionDate}`
	) {
		throw new Error(
			"Editorial selection manifest belongs to another edition",
		);
	}
	if (
		manifest.readinessStatus === "BLOCKED" ||
		manifest.candidates.some(
			({ decision }) => decision === "REVIEW_REQUIRED",
		)
	) {
		throw new Error(
			"Editorial selection still requires a blocking editorial decision",
		);
	}
	return manifest;
}
