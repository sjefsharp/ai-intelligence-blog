import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "astro/zod";
import { EditorialOmissionEvidenceSchema } from "../editorial-selection/omission-evidence.js";
import {
	hasBroaderCoverageLimitation,
	isBlockingOmissionGap,
	isBroaderSearch,
} from "../omission-review/coverage-policy.js";
import { NL_COVERAGE_NOTICE } from "../publication/newsletter-generator.js";
import { EditorialSelectionManifestSchema } from "../editorial-selection/schema.js";
import { computeManifestContentHash } from "../editorial-selection/store.js";
import { CanonicalFactDossierSchema } from "../fact-dossier/schema.js";
import { validateFactDossier } from "../fact-dossier/validate.js";
import type { AcceptanceEvaluationInput } from "./evaluator.js";

const runSchema = z.object({
	manifestId: z.string().min(1),
	stages: z.array(z.object({ stageId: z.string() }).passthrough()),
});
const stageSchema = z.object({
	state: z.literal("SUCCEEDED"),
	outputHashes: z.record(z.string(), z.string()),
	outputArtifacts: z.array(
		z.object({ artifactId: z.string(), path: z.string().min(1) }),
	),
});

export function readVerifiedStageOutput(
	manifest: unknown,
	stageId: string,
	artifactId: string,
) {
	const { path, hash, text } = readVerifiedStageText(
		manifest,
		stageId,
		artifactId,
	);
	return { path, hash, payload: JSON.parse(text) as unknown };
}

function readVerifiedStageText(
	manifest: unknown,
	stageId: string,
	artifactId: string,
) {
	const run = runSchema.parse(manifest);
	const stages = run.stages.filter((entry) => entry.stageId === stageId);
	if (stages.length !== 1) throw new Error(`Expected one ${stageId} stage`);
	const stage = stageSchema.parse(stages[0]);
	const matches = stage.outputArtifacts.filter(
		(entry) => entry.artifactId === artifactId,
	);
	if (matches.length !== 1) throw new Error(`Expected one ${artifactId}`);
	const { path } = matches[0];
	const bytes = readFileSync(path);
	const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
	if (hash !== stage.outputHashes[artifactId])
		throw new Error(`Changed ${artifactId}`);
	return {
		path,
		hash,
		text: bytes.toString("utf8"),
	};
}

export function loadOmissionCoverage(
	manifest: unknown,
	editionDate: string,
	dossierId?: string,
) {
	try {
		const artifact = readVerifiedStageOutput(
			manifest,
			"wfs_c04_omission_review",
			"omission-review-report",
		);
		const report = EditorialOmissionEvidenceSchema.parse(artifact.payload);
		if (
			!dossierId ||
			report.context.editionDate !== editionDate ||
			report.finalDossierVersion !== dossierId ||
			report.reviewedDossierVersion !== dossierId
		)
			return undefined;
		const blockingConditions: string[] = [];
		const evidenceReferences = [artifact.path];
		const omissionReviewCompleted =
			!report.remainingCoverageGaps.some(isBlockingOmissionGap) &&
			!(report.alternativeStrategiesExecuted ?? []).some(
				({ strategy, executed }) =>
					!executed &&
					!isBroaderSearch(strategy) &&
					strategy !== "prior-edition-historical-comparison",
			);
		const noUnresolvedCriticalOmissions =
			!report.newlyDiscoveredCandidates.some(
				({ omissionClassification }) =>
					omissionClassification === "CRITICAL_OMISSION" ||
					omissionClassification === "MATERIAL_OMISSION",
			) &&
			!report.criticalAndMaterialOmissionsRepaired.some(
				({ repairAction }) => repairAction === "UNRESOLVED",
			);
		if (hasBroaderCoverageLimitation(report)) {
			try {
				const newsletter = readVerifiedStageText(
					manifest,
					"wfs_e01_generate_nl_newsletter",
					"newsletter-md",
				);
				const intro = newsletter.text
					.split(/^## Inleiding\s*$/m)[1]
					?.split(/^---\s*$/m)[0];
				if (!intro?.trimEnd().endsWith(`\n\n${NL_COVERAGE_NOTICE}`))
					throw new Error("Missing visible coverage disclosure");
				evidenceReferences.push(newsletter.path);
			} catch {
				blockingConditions.push(
					"The Dutch newsletter does not disclose incomplete research coverage.",
				);
			}
		}
		return {
			omissionReviewCompleted,
			noUnresolvedCriticalOmissions,
			blockingConditions,
			evidenceReferences,
		};
	} catch {
		return undefined;
	}
}

/** Bind acceptance to the reviewed artifacts; retain the dossier if selection is unavailable. */
export function loadAcceptanceCandidate(
	manifest: unknown,
	editionDate: string,
): Partial<AcceptanceEvaluationInput> {
	const run = runSchema.safeParse(manifest);
	if (!run.success) return {};
	const result: Partial<AcceptanceEvaluationInput> = {
		workflowRunId: run.data.manifestId,
	};
	try {
		const artifact = readVerifiedStageOutput(
			manifest,
			"wfs_c03_build_fact_dossier",
			"canonical-fact-dossier",
		);
		const dossier = CanonicalFactDossierSchema.parse(artifact.payload);
		if (
			dossier.editionDate !== editionDate ||
			dossier.editionId !== `edition_${editionDate}` ||
			!validateFactDossier(dossier).valid
		)
			return result;
		result.factDossierId = dossier.dossierId;
		result.factDossierHash = dossier.contentHash;
		result.artifactHashes = { "canonical-fact-dossier": artifact.hash };

		const selectionArtifact = readVerifiedStageOutput(
			manifest,
			"wfs_d01_editorial_selection",
			"editorial-selection-manifest",
		);
		const selection = EditorialSelectionManifestSchema.parse(
			selectionArtifact.payload,
		);
		if (
			selection.editionDate !== editionDate ||
			selection.editionId !== dossier.editionId ||
			selection.inputDossier.editionDate !== editionDate ||
			selection.inputDossier.dossierId !== dossier.dossierId ||
			selection.inputDossier.contentHash !== dossier.contentHash ||
			selection.contentHash !== computeManifestContentHash(selection)
		)
			return result;
		result.editorialManifestId = selection.manifestId;
		result.editorialManifestHash = selection.contentHash;
		result.artifactHashes["editorial-selection-manifest"] =
			selectionArtifact.hash;
	} catch {
		// Diagnostics may still run, but cannot validate without these references.
	}
	return result;
}
