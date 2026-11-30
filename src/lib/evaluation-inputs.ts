import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

export function loadSharedEvaluationInputs(input: any, editionDate: string) {
	const factDossierArtifact =
		input["repaired-fact-dossier"] ||
		input["canonical-fact-dossier"] ||
		input.canonicalFactDossier;
	let factDossier: any = {
		candidates: [],
		editionDate,
		editionWindow: { start: "", end: "", timezone: "Europe/Amsterdam" },
		contentHash: "",
		dossierId: `fd_${randomBytes(8).toString("hex")}`,
	};
	if (factDossierArtifact) {
		if (factDossierArtifact.path) {
			factDossier = JSON.parse(
				readFileSync(factDossierArtifact.path, "utf-8"),
			);
		} else if (typeof factDossierArtifact === "string") {
			factDossier = JSON.parse(
				readFileSync(factDossierArtifact, "utf-8"),
			);
		} else if (factDossierArtifact.candidates !== undefined) {
			factDossier = factDossierArtifact;
		}
	}

	if (!factDossier.dossierId && factDossier.contentHash) {
		factDossier.dossierId = `fd_${randomBytes(8).toString("hex")}`;
	}
	if (!factDossier.contentHash) {
		factDossier.contentHash = `sha256:${createHash("sha256")
			.update(JSON.stringify(factDossier))
			.digest("hex")}`;
	}
	if (!factDossier.editionSummary) {
		factDossier.editionSummary = {
			totalCandidates: factDossier.candidates?.length || 0,
			totalClaims: 0,
			byResearchDomain: {},
			byTemporalEligibility: {},
			byEvidenceClassification: {},
			byVerificationStatus: {},
			candidatesWithEvidenceGaps: 0,
			claimsWithCounterevidence: 0,
			claimsWithUnresolvedUncertainties: 0,
			strategicResearchCandidates: 0,
			technicalCandidates: 0,
			averageClaimConfidence: 0,
		};
	}

	const editorialManifestArtifact =
		input["resolved-editorial-manifest"] || input.resolvedEditorialManifest;
	let editorialManifest: any = {
		stories: [],
		candidates: [],
		editionDate,
		manifestId: `esm_${randomBytes(8).toString("hex")}`,
		contentHash: "",
	};
	if (editorialManifestArtifact) {
		if (editorialManifestArtifact.path) {
			editorialManifest = JSON.parse(
				readFileSync(editorialManifestArtifact.path, "utf-8"),
			);
		} else if (typeof editorialManifestArtifact === "string") {
			editorialManifest = JSON.parse(
				readFileSync(editorialManifestArtifact, "utf-8"),
			);
		} else if (editorialManifestArtifact.stories !== undefined) {
			editorialManifest = editorialManifestArtifact;
		}
	}

	if (!editorialManifest.manifestId) {
		editorialManifest.manifestId = `esm_${randomBytes(8).toString("hex")}`;
	}
	if (!editorialManifest.contentHash) {
		editorialManifest.contentHash = `sha256:${createHash("sha256")
			.update(JSON.stringify(editorialManifest))
			.digest("hex")}`;
	}
	if (!editorialManifest.concentrationReview) {
		editorialManifest.concentrationReview = {
			findings: [],
			correctionsApplied: [],
			reviewedAt: new Date().toISOString(),
			ringDistribution: {},
			organizationDistribution: {},
			claimTypeDistribution: {},
			rankingInconsistenciesFound: 0,
			residualRisks: [],
			modelAssisted: false,
			note: "No concentration review performed.",
			selectedStoryCount:
				editorialManifest.stories?.filter(
					(story: any) =>
						story.decision === "SELECTED" ||
						story.decision === "CATCH_UP_SELECTED",
				).length || 0,
			consistencyChecks: [],
		};
	}

	const historicalRegressionArtifact =
		input["historical-regression-report"] ||
		input.historicalRegressionReport;
	let historicalRegression: any = null;
	if (historicalRegressionArtifact) {
		if (historicalRegressionArtifact.path) {
			historicalRegression = JSON.parse(
				readFileSync(historicalRegressionArtifact.path, "utf-8"),
			);
		} else if (typeof historicalRegressionArtifact === "string") {
			historicalRegression = JSON.parse(
				readFileSync(historicalRegressionArtifact, "utf-8"),
			);
		} else if (historicalRegressionArtifact.reportId !== undefined) {
			historicalRegression = historicalRegressionArtifact;
		}
	}

	const buildArticleIdentities = () =>
		editorialManifest.stories?.map((story: any) => ({
			articleId: story.storyId || story.candidateId || "",
			sourceReferences: story.sourceReferences || [],
			claimIds: story.claimIds || [],
			researchDomains: story.researchDomains || [],
			organizations: story.organizations || [],
		})) || [];

	return {
		factDossier,
		editorialManifest,
		historicalRegression,
		buildArticleIdentities,
	};
}
