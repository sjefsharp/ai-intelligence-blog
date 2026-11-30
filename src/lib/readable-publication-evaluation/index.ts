/**
 * Readable Publication Quality Evaluation — Public API
 *
 * Single entry point for the readable publication quality evaluation module.
 * Re-exports all schemas, utilities, and functions.
 */

// Schema layer
export * from "./schema.js";

// Core evaluator
export * from "./evaluator.js";

import { evaluateReadableQuality } from "./evaluator.js";
import { loadSharedEvaluationInputs } from "../evaluation-inputs.js";
import { readFileSync } from "fs";
import { randomBytes } from "crypto";

/**
 * Evaluate Readable Publication Quality (F03_READABLE_QUALITY_EVALUATION).
 * Entry point for workflow stage F03.
 */
export async function evaluateReadablePublication(input: any): Promise<any> {
	const editionDate = input.editionDate;
	const editionId = `edition_${editionDate}`;

	// Load Dutch publication markdown (newsletter)
	const newsletterArtifact = input["newsletter-md"] || input.newsletterMd;
	let dutchPublicationMarkdown = "";
	let dutchPublicationArtifactId = "";

	if (newsletterArtifact) {
		if (newsletterArtifact.path) {
			dutchPublicationMarkdown = readFileSync(
				newsletterArtifact.path,
				"utf-8",
			);
			dutchPublicationArtifactId = newsletterArtifact.artifactId || "";
		} else if (typeof newsletterArtifact === "string") {
			dutchPublicationMarkdown = readFileSync(
				newsletterArtifact,
				"utf-8",
			);
		} else {
			dutchPublicationMarkdown =
				newsletterArtifact.markdown || newsletterArtifact.content || "";
			dutchPublicationArtifactId = newsletterArtifact.artifactId || "";
		}
	}

	// Load research audit markdown
	const researchAuditArtifact =
		input["research-audit-md"] || input.researchAuditMd;
	let englishPublicationMarkdown = "";
	let englishPublicationArtifactId = "";

	if (researchAuditArtifact) {
		if (researchAuditArtifact.path) {
			englishPublicationMarkdown = readFileSync(
				researchAuditArtifact.path,
				"utf-8",
			);
			englishPublicationArtifactId =
				researchAuditArtifact.artifactId || "";
		} else if (typeof researchAuditArtifact === "string") {
			englishPublicationMarkdown = readFileSync(
				researchAuditArtifact,
				"utf-8",
			);
		} else {
			englishPublicationMarkdown =
				researchAuditArtifact.markdown ||
				researchAuditArtifact.content ||
				"";
			englishPublicationArtifactId =
				researchAuditArtifact.artifactId || "";
		}
	}

	// Ensure artifactIds match required pattern
	if (
		!dutchPublicationArtifactId ||
		!/^pubart_[a-z0-9]{16}$/.test(dutchPublicationArtifactId)
	) {
		dutchPublicationArtifactId = `pubart_${randomBytes(8).toString("hex")}`;
	}
	if (
		!englishPublicationArtifactId ||
		!/^pubart_[a-z0-9]{16}$/.test(englishPublicationArtifactId)
	) {
		englishPublicationArtifactId = `pubart_${randomBytes(8).toString("hex")}`;
	}

	const {
		factDossier,
		editorialManifest,
		historicalRegression,
		buildArticleIdentities,
	} = loadSharedEvaluationInputs(input, editionDate);

	// Load publication metadata
	const publicationMetadataArtifact =
		input["newsletter-md"] || input.newsletterMd;
	let publicationMetadata: any = {
		artifactId: dutchPublicationArtifactId,
		editionId,
		editionDate,
		contentType: "newsletter",
		language: "nl",
		canonicalFilename: "",
		title: "",
		description: "",
		lifecycleStatus: "DRAFT",
		validationStatus: "pending",
	};
	if (publicationMetadataArtifact?.path) {
		try {
			const metaPath = publicationMetadataArtifact.path + ".meta.json";
			publicationMetadata = JSON.parse(readFileSync(metaPath, "utf-8"));
		} catch {}
	}

	// Ensure publicationMetadata has required artifactId
	if (
		!publicationMetadata.artifactId ||
		!/^pubart_[a-z0-9]{16}$/.test(publicationMetadata.artifactId)
	) {
		publicationMetadata.artifactId = dutchPublicationArtifactId;
	}

	const articleIdentities = buildArticleIdentities();

	// Load visualizations (optional)
	const visualizationsArtifact = input["visual-assets"] || input.visualAssets;
	let visualizations: any[] = [];
	if (visualizationsArtifact) {
		// If it's a directory path, we'd load files from it
		// For now, pass empty array
		visualizations = [];
	}

	// Call the actual evaluation function
	const report = await evaluateReadableQuality({
		editionDate,
		editionId,
		dutchPublicationMarkdown,
		dutchPublicationArtifactId,
		dutchPublicationTraceability: {
			segments: [],
			claimCoverage: [],
			sourceCoverage: [],
			storyCoverage: [],
		},
		englishPublicationMarkdown,
		englishPublicationArtifactId,
		englishPublicationTraceability: {
			segments: [],
			claimCoverage: [],
			sourceCoverage: [],
			storyCoverage: [],
		},
		factDossier,
		editorialManifest,
		historicalRegression,
		publicationMetadata,
		articleIdentities,
		visualizations,
		validationMode: input.validationMode || false,
	});

	return report;
}
