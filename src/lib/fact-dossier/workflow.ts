import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "astro/zod";
import { getEditorialWindow } from "../editorial-window.js";
import type { ClaimVerificationRecord } from "../evidence-verification/types.js";
import {
	isUnsupportedOptionalFeed,
	validateVerification,
	verificationExclusion,
} from "../workflow-orchestrator/phases/claim-verification.js";
import { loadRegistries } from "../workflow-orchestrator/phases/phase-a.js";
import {
	classifyCandidate,
	readDistinctCollectedItems,
} from "../workflow-orchestrator/phases/phase-c.js";
import { EditionContextSchema } from "../workflow-orchestrator/schema.js";
import {
	buildDossier as consolidate,
	type CandidateConsolidationInput,
} from "./consolidator.js";
import { FactDossierStore } from "./store.js";
import { validateFactDossier } from "./validate.js";

const path = z.string().min(1);
const stageInput = z.object({
	editionDate: z.iso.date(),
	editionContext: EditionContextSchema,
	candidates: path,
	"verified-claims": path,
	"consolidated-discovery": path,
	"source-registry": path,
	"research-taxonomy": path,
});
const batchSchema = z.strictObject({
	editionDate: z.iso.date(),
	records: z.array(z.unknown()).nonempty(),
	exclusions: z.array(verificationExclusion).default([]),
});

/** C03 joins persisted records without fetching sources or re-verifying claims. */
export async function buildDossier(rawInput: unknown) {
	const input = stageInput.parse(rawInput);
	const { editionDate, editionContext: edition } = input;
	const window = getEditorialWindow(editionDate);
	if (
		edition.editionDate !== editionDate ||
		edition.reportingWindow.start !== window.start ||
		edition.reportingWindow.end !== window.end
	)
		throw new Error(
			"Dossier edition context does not match the editorial window",
		);
	const [candidateContent, claimContent, discoveryContent, registries] =
		await Promise.all([
			readFile(input.candidates, "utf8"),
			readFile(input["verified-claims"], "utf8"),
			readFile(input["consolidated-discovery"], "utf8"),
			loadRegistries(input),
		]);
	const batch = batchSchema.parse(JSON.parse(claimContent));
	if (batch.editionDate !== editionDate)
		throw new Error("Verified claims belong to another edition");
	const registry = registries["validated-source-registry"];
	const observations = readDistinctCollectedItems(discoveryContent, registry);
	const candidates = observations.map((item) =>
		classifyCandidate(item, { edition, registry }),
	);
	const persisted = candidateContent
		.split(/\r?\n/)
		.filter((line) => line.trim())
		.map((line): unknown => JSON.parse(line));
	if (!isDeepStrictEqual(persisted, JSON.parse(JSON.stringify(candidates)))) {
		throw new Error(
			"Candidate artifact does not match classified discovery for this edition",
		);
	}
	const remaining = new Map(
		candidates.flatMap((candidate, index) => {
			const { status } = candidate.temporalEligibility;
			return status === "NEW_PASS" || status === "CATCH_UP"
				? [[candidate.id, observations[index]] as const]
				: [];
		}),
	);
	const claims = new Map<string, ClaimVerificationRecord>();
	for (const record of batch.records) {
		if (!validateVerification(record))
			throw new Error("Invalid verified claim record");
		const item = remaining.get(record.candidateId);
		if (
			!item ||
			record.candidateStableId !== record.candidateId ||
			record.originalSource.url !== item.url ||
			record.originalSource.sourceId !== item.sourceId ||
			record.verificationStatus !== "verified" ||
			record.evidenceClassification !== "VERIFIED_FACT"
		) {
			throw new Error(
				`Unexpected verified claim for ${record.candidateId}`,
			);
		}
		claims.set(record.candidateId, record);
		remaining.delete(record.candidateId);
	}
	for (const exclusion of batch.exclusions) {
		const item = remaining.get(exclusion.candidateId);
		if (
			!item ||
			item.sourceId !== exclusion.sourceId ||
			!isUnsupportedOptionalFeed(item, registry)
		) {
			throw new Error(
				`Invalid claim verification exclusion for ${exclusion.candidateId}`,
			);
		}
		remaining.delete(exclusion.candidateId);
	}
	if (remaining.size)
		throw new Error("Verified claims are missing eligible candidates");
	const inputs = candidates.map(
		(candidate, index): CandidateConsolidationInput => {
			const item = observations[index];
			const discoveredAt = z.iso
				.datetime({ offset: true })
				.parse(item.retrievedAt);
			const claim = claims.get(candidate.id);
			return {
				candidate: {
					...candidate,
					researchDomains: item.researchDomains,
					subdomainTags: item.subdomainTags,
					ringClassificationDistribution: item.ring
						? { [item.ring]: 1 }
						: undefined,
				},
				discovery: {
					...item,
					discoveredAt,
					lastUpdatedAt: item.lastModifiedAt,
				},
				claims: claim ? [claim] : [],
			};
		},
	);
	const dossier = consolidate(editionDate, inputs, {
		editionDate,
		editionWindow: window,
		generatedBy: "c03-build-fact-dossier",
		sourceRegistry: new Map(
			[...registry].map(([id, source]) => [id, { ...source }]),
		),
		taxonomyDomains: new Set(
			registries["validated-research-taxonomy"].domains.map(
				({ id }) => id,
			),
		),
		previousEditions: { availableEditionDates: new Set(), candidates: [] },
	});
	if (
		dossier.status !== "ready-for-omission-review" ||
		dossier.candidates.length !== candidates.length
	) {
		throw new Error("Fact dossier consolidation incomplete");
	}
	const validation = validateFactDossier(dossier);
	if (!validation.valid)
		throw new Error(
			`Invalid fact dossier: ${validation.errors.slice(0, 5).join("; ")}`,
		);
	const saved = await new FactDossierStore().save(dossier);
	return {
		outputArtifacts: [
			{
				artifactId: "canonical-fact-dossier",
				path: saved.path,
				required: true,
			},
		],
	};
}
