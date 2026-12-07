/**
 * Listening Quality Evaluation — Public API
 *
 * Single entry point for the listening quality evaluation module.
 */

export * from "./schema.js";
export * from "./evaluator.js";
export * from "./audio-evaluator.js";

import {
	evaluateListeningQuality,
	persistEvaluationReport,
} from "./evaluator.js";
import { computeContentHash } from "../publication/metadata.js";
import { PublicationMetadataSchema } from "../publication/schema.js";
import { loadSharedEvaluationInputs } from "../evaluation-inputs.js";
import {
	loadListeningNarrative,
	loadListeningPublicationMetadata,
} from "./inputs.js";
import { readFileSync } from "fs";

/**
 * Coerce LLM output to match strict Zod schemas.
 * Free-tier models often return strings where objects are expected.
 * This normalizes passageReferences, evidence, and other structured fields.
 */
function coerceEvaluationOutput(obj: any): any {
	if (!obj || typeof obj !== "object") return obj;

	// Handle arrays
	if (Array.isArray(obj)) {
		return obj.map(coerceEvaluationOutput);
	}

	// Handle passageReferences - convert strings to PassageReference objects
	if (obj.passageReferences && Array.isArray(obj.passageReferences)) {
		obj.passageReferences = obj.passageReferences.map((ref: any) => {
			if (typeof ref === "string") {
				// Convert string reference to proper object
				return {
					characterOffset: 0,
					lineNumber: 1,
					sectionHeading: undefined,
					quote: ref.slice(0, 500),
					storyId: undefined,
				};
			}
			if (ref && typeof ref === "object") {
				// Ensure required fields exist
				return {
					characterOffset: ref.characterOffset ?? 0,
					lineNumber: ref.lineNumber ?? 1,
					sectionHeading: ref.sectionHeading ?? undefined,
					quote: ref.quote ?? "",
					storyId: ref.storyId ?? undefined,
				};
			}
			return {
				characterOffset: 0,
				lineNumber: 1,
				sectionHeading: undefined,
				quote: "",
				storyId: undefined,
			};
		});
	}

	// Handle evidence array - ensure passageReferences in each evidence item
	if (obj.evidence && Array.isArray(obj.evidence)) {
		obj.evidence = obj.evidence.map((ev: any) => {
			if (ev && typeof ev === "object") {
				if (
					ev.passageReferences &&
					Array.isArray(ev.passageReferences)
				) {
					ev.passageReferences = ev.passageReferences.map(
						(ref: any) => {
							if (typeof ref === "string") {
								return {
									characterOffset: 0,
									lineNumber: 1,
									sectionHeading: undefined,
									quote: ref.slice(0, 500),
									storyId: undefined,
								};
							}
							if (ref && typeof ref === "object") {
								return {
									characterOffset: ref.characterOffset ?? 0,
									lineNumber: ref.lineNumber ?? 1,
									sectionHeading:
										ref.sectionHeading ?? undefined,
									quote: ref.quote ?? "",
									storyId: ref.storyId ?? undefined,
								};
							}
							return {
								characterOffset: 0,
								lineNumber: 1,
								sectionHeading: undefined,
								quote: "",
								storyId: undefined,
							};
						},
					);
				}
			}
			return ev;
		});
	}

	// Handle affectedPassage in repair actions
	if (obj.affectedPassage) {
		if (typeof obj.affectedPassage === "string") {
			obj.affectedPassage = {
				characterOffset: 0,
				lineNumber: 1,
				sectionHeading: undefined,
				quote: obj.affectedPassage.slice(0, 500),
				storyId: undefined,
			};
		} else if (
			obj.affectedPassage &&
			typeof obj.affectedPassage === "object"
		) {
			obj.affectedPassage = {
				characterOffset: obj.affectedPassage.characterOffset ?? 0,
				lineNumber: obj.affectedPassage.lineNumber ?? 1,
				sectionHeading: obj.affectedPassage.sectionHeading ?? undefined,
				quote: obj.affectedPassage.quote ?? "",
				storyId: obj.affectedPassage.storyId ?? undefined,
			};
		}
	}

	// Recursively process all object properties
	for (const key of Object.keys(obj)) {
		if (
			key !== "passageReferences" &&
			key !== "evidence" &&
			key !== "affectedPassage"
		) {
			obj[key] = coerceEvaluationOutput(obj[key]);
		}
	}

	return obj;
}

/**
 * Evaluate Listening Quality Q1-Q10 (F01_Q1Q10_EVALUATION).
 * Entry point for workflow stage F01.
 */
export async function evaluateListeningQualityWrapper(
	input: any,
	{
		outputDirectory = "data/quality/q1q10",
	}: { outputDirectory?: string } = {},
) {
	const editionDate = input.editionDate;
	const editionId = `edition_${editionDate}`;
	const {
		markdown: listeningNarrativeMarkdown,
		artifactId: fallbackArtifactId,
		traceability: listeningNarrativeTraceability,
	} = loadListeningNarrative(input);

	const {
		factDossier,
		editorialManifest,
		historicalRegression,
		buildArticleIdentities,
	} = loadSharedEvaluationInputs(input, editionDate);

	const listeningPath = input["listening-nl-md"];
	const publicationMetadata =
		typeof listeningPath === "string"
			? PublicationMetadataSchema.parse(
					JSON.parse(
						readFileSync(`${listeningPath}.meta.json`, "utf8"),
					),
				)
			: loadListeningPublicationMetadata(input, fallbackArtifactId);
	if (
		typeof listeningPath === "string" &&
		(publicationMetadata.editionId !== editionId ||
			publicationMetadata.editionDate !== editionDate ||
			publicationMetadata.contentType !== "listening-narrative" ||
			publicationMetadata.language !== "nl" ||
			publicationMetadata.contentHash !==
				computeContentHash(listeningNarrativeMarkdown))
	)
		throw new Error(
			"Listening narrative does not match the edition and metadata hash",
		);
	const listeningNarrativeArtifactId = publicationMetadata.artifactId;
	const articleIdentities = buildArticleIdentities();

	// Call the actual evaluation function
	const report = await evaluateListeningQuality({
		editionDate,
		editionId,
		listeningNarrativeMarkdown,
		listeningNarrativeArtifactId,
		listeningNarrativeTraceability,
		factDossier,
		editorialManifest,
		historicalRegression,
		publicationMetadata,
		articleIdentities,
		validationMode: input.validationMode || false,
	});

	// Validation mode uses simulated model output and must not emit workflow evidence.
	if (report.metadata.validationMode)
		return { ...report, outputArtifacts: [] };
	const path = await persistEvaluationReport(
		editionDate,
		report,
		outputDirectory,
	);
	return {
		...report,
		outputArtifacts: [
			{ artifactId: "q1q10-evaluation", path, required: true },
		],
	};
}

/**
 * Evaluate Audio A-G Holistic Listening Quality (F02_AUDIO_A_G_EVALUATION).
 * Entry point for workflow stage F02.
 */
export async function evaluateAudioQualityWrapper(
	input: any,
	{
		outputDirectory = "data/quality/audio-ag",
	}: { outputDirectory?: string } = {},
): Promise<any> {
	const editionDate = input.editionDate;
	const editionId = `edition_${editionDate}`;
	const {
		markdown: listeningNarrativeMarkdown,
		artifactId: fallbackArtifactId,
		traceability: listeningNarrativeTraceability,
	} = loadListeningNarrative(input);

	const {
		factDossier,
		editorialManifest,
		historicalRegression,
		buildArticleIdentities,
	} = loadSharedEvaluationInputs(input, editionDate);

	const listeningPath = input["listening-nl-md"];
	const publicationMetadata =
		typeof listeningPath === "string"
			? PublicationMetadataSchema.parse(
					JSON.parse(
						readFileSync(`${listeningPath}.meta.json`, "utf8"),
					),
				)
			: loadListeningPublicationMetadata(input, fallbackArtifactId);
	if (
		typeof listeningPath === "string" &&
		(publicationMetadata.editionId !== editionId ||
			publicationMetadata.editionDate !== editionDate ||
			publicationMetadata.contentType !== "listening-narrative" ||
			publicationMetadata.language !== "nl" ||
			publicationMetadata.contentHash !==
				computeContentHash(listeningNarrativeMarkdown))
	)
		throw new Error(
			"Listening narrative does not match the edition and metadata hash",
		);
	const listeningNarrativeArtifactId = publicationMetadata.artifactId;
	const articleIdentities = buildArticleIdentities();

	// Load Q1-Q10 evaluation report if available
	const qEvaluationReportArtifact =
		input["q1q10-evaluation"] || input.q1q10Evaluation;
	let qEvaluationReport: any = null;
	if (qEvaluationReportArtifact) {
		if (qEvaluationReportArtifact.path) {
			qEvaluationReport = JSON.parse(
				readFileSync(qEvaluationReportArtifact.path, "utf-8"),
			);
		} else if (typeof qEvaluationReportArtifact === "string") {
			qEvaluationReport = JSON.parse(
				readFileSync(qEvaluationReportArtifact, "utf-8"),
			);
		} else if (
			qEvaluationReportArtifact.criterionEvaluations !== undefined
		) {
			qEvaluationReport = qEvaluationReportArtifact;
		}
	}
	if (
		qEvaluationReport &&
		(qEvaluationReport.editionDate !== editionDate ||
			qEvaluationReport.editionId !== editionId ||
			qEvaluationReport.listeningNarrativeArtifactId !==
				listeningNarrativeArtifactId ||
			qEvaluationReport.factDossierId !== factDossier.dossierId ||
			qEvaluationReport.editorialSelectionManifestId !==
				editorialManifest.manifestId ||
			(qEvaluationReport.metadata?.validationMode &&
				!input.validationMode))
	) {
		throw new Error(
			"Q1–Q10 report does not match the current listening artifact and edition",
		);
	}

	// Call the actual evaluation function
	const { evaluateAudioQuality } = await import("./audio-evaluator.js");
	const result = await evaluateAudioQuality({
		editionDate,
		editionId,
		listeningNarrativeMarkdown,
		listeningNarrativeArtifactId,
		listeningNarrativeTraceability,
		factDossier,
		editorialManifest,
		historicalRegression,
		publicationMetadata,
		articleIdentities,
		validationMode: input.validationMode || false,
		qEvaluationReport,
	});

	// Coerce LLM output to match strict schemas
	const coercedResult = {
		evaluationReport: coerceEvaluationOutput(result.evaluationReport),
		holisticAssessment: coerceEvaluationOutput(result.holisticAssessment),
	};

	if (coercedResult.evaluationReport.metadata.validationMode) {
		return { ...coercedResult, outputArtifacts: [] };
	}
	const path = await persistEvaluationReport(
		editionDate,
		coercedResult.evaluationReport,
		outputDirectory,
	);
	return {
		...coercedResult,
		outputArtifacts: [
			{ artifactId: "audio-ag-evaluation", path, required: true },
		],
	};
}
