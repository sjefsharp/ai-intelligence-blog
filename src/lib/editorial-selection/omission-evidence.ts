import { z } from "astro/zod";
import { OMISSION_REVIEW_VERSION } from "../omission-review/types.js";

// Validate the projection used by editorial selection, not unrelated audit fields.
export const EditorialOmissionEvidenceSchema = z.object({
	version: z.literal(OMISSION_REVIEW_VERSION),
	context: z.object({
		editionDate: z.iso.date(),
		executionId: z.string().min(1),
		startedAt: z.string().min(1),
	}),
	reviewedDossierVersion: z.string().min(1),
	finalDossierVersion: z.string().min(1),
	executionTimestamps: z.object({ reportFinalizedAt: z.string().min(1) }),
	alternativeStrategiesExecuted: z
		.array(z.object({ strategy: z.string(), executed: z.boolean() }))
		.optional(),
	newlyDiscoveredCandidates: z.array(
		z.object({
			id: z.string().min(1),
			omissionClassification: z.enum([
				"CRITICAL_OMISSION",
				"MATERIAL_OMISSION",
				"COVERED",
				"SUBSTANTIVE_UPDATE",
				"DUPLICATE",
				"NOT_NEW",
				"INSUFFICIENT_EVIDENCE",
				"COVERAGE_GAP",
			]),
			repairStatus: z.enum([
				"PENDING",
				"VERIFIED_AND_ADDED",
				"VERIFIED_REJECTED",
				"UNRESOLVED",
				"EVIDENCE_UNAVAILABLE",
			]),
		}),
	),
	substantiveUpdates: z.array(
		z.object({
			existingCandidateId: z.string().min(1),
			updateTitle: z.string(),
			newlyRevealedFacts: z.array(z.string()),
		}),
	),
	criticalAndMaterialOmissionsRepaired: z.array(
		z.object({
			candidateId: z.string().min(1),
			repairAction: z.enum([
				"ADDED_TO_DOSSIER",
				"UPDATED_EXISTING",
				"UNRESOLVED",
			]),
		}),
	),
	remainingCoverageGaps: z.array(
		z.object({
			type: z.string().optional(),
			description: z.string().min(1),
			significance: z.enum(["critical", "high", "medium", "low"]),
			blockingReviewCompleteness: z.boolean().optional(),
		}),
	),
});

export type EditorialOmissionEvidence = Omit<
	z.infer<typeof EditorialOmissionEvidenceSchema>,
	"version"
> & { version: string };
