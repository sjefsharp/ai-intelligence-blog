/**
 * Canonical Daily Publication — Public API
 *
 * Single entry point for the publication module.
 * Re-exports all schemas, utilities, and functions.
 */

// Schema layer
export * from "./schema.js";

// Path conventions
export * from "./paths.js";

// Metadata management
export * from "./metadata.js";

// Persistence & store
export * from "./store.js";

// Newsletter generation (Dutch canonical)
export * from "./newsletter-generator.js";

// Listening narrative generation (Dutch canonical)
export * from "./listening-narrative-generator.js";

// English article generation (derivative)
export * from "./english-article-generator.js";

// English listening narrative generation (derivative)
export * from "./english-listening-narrative-generator.js";

// Cross-language consistency validation
export * from "./cross-language-validator.js";

// Astro adapter for static website rendering
export * from "./astro-adapter.js";

// Research audit generation (third canonical publication)
export * from "./research-audit-generator.js";

// Resolve ambiguous re-exports between canonical and derivative generators.
export { computeContentHash } from "./metadata.js";
export {
	parseTemporalTimestamp,
	formatWindowListening,
	getMaxVerificationLevelListening,
	computeContentHashListening,
	countWordsListening,
} from "./listening-narrative-generator.js";
export { countWords } from "./english-article-generator.js";

import {
	generateNewsletterMarkdown,
	loadNewsletterGenerationInput,
} from "./newsletter-generator.js";
import {
	generateListeningNarrativeMarkdown,
	loadListeningNarrativeGenerationInput,
} from "./listening-narrative-generator.js";
import {
	generateEnglishArticleMarkdown,
	loadEnglishArticleGenerationInput,
} from "./english-article-generator.js";
import {
	generateEnglishListeningNarrativeMarkdown,
	loadEnglishListeningNarrativeGenerationInput,
} from "./english-listening-narrative-generator.js";
import { validateCrossLanguageConsistency } from "./cross-language-validator.js";
import { compareEnglishStrings } from "../string-order.js";
import {
	generateResearchAudit,
	loadResearchAuditGenerationInput,
} from "./research-audit-generator.js";
import {
	DailyIndexSchema,
	EditionIdentitySchema,
	PublicationMetadataSchema,
	type CanonicalReferences,
	type DailyIndex,
	type EditionIdentity,
	type PublicationMetadata,
} from "./schema.js";
import { createDailyIndex, computeContentHash } from "./metadata.js";
import { persistDailyIndex } from "./store.js";
import { getResearchAuditPath } from "./paths.js";
import { updateBookDeltaAuditSection } from "../book-delta/audit-renderer.js";
import { readBookDeltaEvaluationResult } from "../book-delta/store.js";
import type { ArtifactRef } from "../workflow-orchestrator/schema.js";
import { fencedWrite } from "../workflow-orchestrator/write-fence.js";

/**
 * Generate Dutch Technical Newsletter (E01_GENERATE_NL_NEWSLETTER).
 * Entry point for workflow stage E01.
 */
export async function generateNewsletterMarkdownWrapper(
	input: any,
): Promise<any> {
	// Use the existing loader that loads everything from filesystem
	const loadedInput = await loadNewsletterGenerationInput(
		input.editionDate,
		"data",
	);

	const markdown = generateNewsletterMarkdown(loadedInput);

	// Create proper publication metadata
	const { createCanonicalPublicationMetadata, computeContentHash } =
		await import("./metadata.js");

	const editionIdentity: EditionIdentity = {
		editionId: `edition_${input.editionDate}`,
		editionDate: input.editionDate,
		editionWindow: {
			editionDate: input.editionDate,
			start:
				loadedInput.editionWindow?.start ||
				`${input.editionDate}T05:00:00+01:00[Europe/Amsterdam]`,
			end:
				loadedInput.editionWindow?.end ||
				`${input.editionDate}T05:00:00+01:00[Europe/Amsterdam]`,
			timezone: "Europe/Amsterdam",
			durationHours:
				loadedInput.factDossier.editionWindow.durationHours || 24,
		},
		reportingWindow: {
			start:
				loadedInput.editionWindow?.start ||
				`${input.editionDate}T05:00:00+01:00[Europe/Amsterdam]`,
			end:
				loadedInput.editionWindow?.end ||
				`${input.editionDate}T05:00:00+01:00[Europe/Amsterdam]`,
			timezone: "Europe/Amsterdam",
		},
	};

	const canonicalReferences: CanonicalReferences = {
		factDossier: {
			dossierId: loadedInput.factDossier.dossierId || "",
			editionId: loadedInput.factDossier.editionId || "",
			contentHash: loadedInput.factDossier.contentHash || "",
		},
		editorialSelection: {
			manifestId: loadedInput.editorialManifest.manifestId || "",
			editionId: loadedInput.editorialManifest.editionId || "",
			contentHash: loadedInput.editorialManifest.contentHash || "",
		},
		historicalRegression: loadedInput.historicalRegression
			? {
					reportId: loadedInput.historicalRegression.reportId || "",
					editionId: loadedInput.historicalRegression.editionId || "",
					contentHash:
						loadedInput.historicalRegression.contentHash || "",
					referenced: true,
				}
			: {
					reportId: "",
					editionId: "",
					contentHash: "",
					referenced: false,
				},
		omissionReview: {
			reportId: "",
			executionId: "",
			referenced: false,
		},
	};

	const metadata = createCanonicalPublicationMetadata(
		editionIdentity,
		canonicalReferences,
		"newsletter",
		null, // edition-level digest, no single article
		`AI Intelligence — ${input.editionDate}`,
		"Dutch technical newsletter for AI Intelligence",
		"newsletter-generator",
		{
			lifecycleStatus: "DRAFT",
			validationStatus: "pending",
			readingTimeMinutes: Math.ceil(markdown.split(/\s+/).length / 200),
		},
	);

	// Persist the artifact
	const artifactPath = `editions/edition_${input.editionDate}/canonical/publication.md`;
	const { persistPublicationArtifact } = await import("./store.js");
	await persistPublicationArtifact(
		input.editionDate,
		artifactPath,
		markdown,
		metadata,
	);

	return {
		markdown,
		metadata: {
			...metadata,
			contentHash: computeContentHash(markdown),
		},
	};
}

/**
 * Generate Dutch Listening Narrative (E02_GENERATE_NL_LISTENING).
 * Entry point for workflow stage E02.
 */
export async function generateListeningNarrativeMarkdownWrapper(
	input: any,
): Promise<any> {
	// Load input using the existing loader (loads from filesystem)
	const loadedInput = await loadListeningNarrativeGenerationInput(
		input.editionDate,
		"data",
	);

	const result = await generateListeningNarrativeMarkdown(loadedInput);
	const markdown = result.markdown;

	// Create proper publication metadata
	const { createCanonicalPublicationMetadata, computeContentHash } =
		await import("./metadata.js");

	const editionIdentity: EditionIdentity = {
		editionId: `edition_${input.editionDate}`,
		editionDate: input.editionDate,
		editionWindow: {
			editionDate: input.editionDate,
			start:
				loadedInput.editionWindow?.start ||
				`${input.editionDate}T05:00:00+01:00[Europe/Amsterdam]`,
			end:
				loadedInput.editionWindow?.end ||
				`${input.editionDate}T05:00:00+01:00[Europe/Amsterdam]`,
			timezone: "Europe/Amsterdam",
			durationHours:
				loadedInput.factDossier.editionWindow.durationHours || 24,
		},
		reportingWindow: {
			start:
				loadedInput.editionWindow?.start ||
				`${input.editionDate}T05:00:00+01:00[Europe/Amsterdam]`,
			end:
				loadedInput.editionWindow?.end ||
				`${input.editionDate}T05:00:00+01:00[Europe/Amsterdam]`,
			timezone: "Europe/Amsterdam",
		},
	};

	const canonicalReferences: CanonicalReferences = {
		factDossier: {
			dossierId: loadedInput.factDossier.dossierId || "",
			editionId: loadedInput.factDossier.editionId || "",
			contentHash: loadedInput.factDossier.contentHash || "",
		},
		editorialSelection: {
			manifestId: loadedInput.editorialManifest.manifestId || "",
			editionId: loadedInput.editorialManifest.editionId || "",
			contentHash: loadedInput.editorialManifest.contentHash || "",
		},
		historicalRegression: loadedInput.historicalRegression
			? {
					reportId: loadedInput.historicalRegression.reportId || "",
					editionId: loadedInput.historicalRegression.editionId || "",
					contentHash:
						loadedInput.historicalRegression.contentHash || "",
					referenced: true,
				}
			: {
					reportId: "",
					editionId: "",
					contentHash: "",
					referenced: false,
				},
		omissionReview: {
			reportId: "",
			executionId: "",
			referenced: false,
		},
	};

	const metadata = createCanonicalPublicationMetadata(
		editionIdentity,
		canonicalReferences,
		"listening-narrative",
		null, // edition-level digest, no single article
		`AI Daily Intelligence — ${input.editionDate}`,
		"Dutch independent listening narrative for AI Intelligence",
		"listening-narrative-generator",
		{
			lifecycleStatus: "DRAFT",
			validationStatus: "pending",
			estimatedListeningDurationMinutes: Math.ceil(
				markdown.split(/\s+/).length / 130,
			),
		},
	);

	// Persist the artifact
	const artifactPath = `editions/edition_${input.editionDate}/canonical/AI Daily Intelligence — ${input.editionDate}.md`;
	const { persistPublicationArtifact } = await import("./store.js");
	await persistPublicationArtifact(
		input.editionDate,
		artifactPath,
		markdown,
		metadata,
	);

	return {
		markdown,
		metadata: {
			...metadata,
			contentHash: computeContentHash(markdown),
		},
	};
}

/**
 * Generate Research Audit (E02b_GENERATE_RESEARCH_AUDIT).
 * Entry point for workflow stage E02b.
 * Generates research-audit.md — Technical evidence & editorial accountability.
 */
export async function generateResearchAuditWrapper(input: any): Promise<any> {
	// Load input using the existing loader (loads from filesystem)
	const loadedInput = await loadResearchAuditGenerationInput(
		input.editionDate,
		"data",
	);

	const result = await generateResearchAudit(loadedInput);

	// The generateResearchAudit function already persists the artifact
	// and returns the result with metadata
	return result;
}

/**
 * Generate English Articles (E03_GENERATE_EN_ARTICLES).
 * Entry point for workflow stage E03.
 */
export async function generateEnglishArticles(input: any): Promise<any> {
	// Load input using the existing loader (loads from filesystem)
	const loadedInput = await loadEnglishArticleGenerationInput(
		input.editionDate,
		"data",
	);

	// Generate all English articles
	const result = await generateEnglishArticleMarkdown(loadedInput);
	const markdown = result.markdown;

	// Create proper publication metadata for English derivative
	const { generateArticleId, generateArtifactId, computeContentHash } =
		await import("./metadata.js");

	const metadata = {
		artifactId: generateArtifactId(),
		editionId: `edition_${input.editionDate}`,
		editionDate: input.editionDate,
		contentType: "english-derivative" as const,
		language: "en" as const,
		canonicalFilename: "article.md",
		title: `AI Intelligence — ${input.editionDate} (English)`,
		description: "English readable articles for AI Intelligence",
		articleId: generateArticleId(),
		publicationTimestamp: new Date().toISOString(),
		lastSubstantiveUpdateTimestamp: new Date().toISOString(),
		readingTimeMinutes: Math.ceil(markdown.split(/\s+/).length / 200),
		sourceReferences: [],
		claimReferences: [],
		topics: [],
		organizations: [],
		lifecycleStatus: "DRAFT" as const,
		validationStatus: "pending" as const,
		validationResults: [],
		relatedVariants: [],
		version: 1,
		schemaVersion: "1.0.0" as const,
		contentHash: computeContentHash(markdown),
	};

	// Persist the artifact
	const artifactPath = `editions/edition_${input.editionDate}/derivatives/english-articles/article.md`;
	const { persistPublicationArtifact } = await import("./store.js");
	await persistPublicationArtifact(
		input.editionDate,
		artifactPath,
		markdown,
		metadata as any,
	);
	const metadataPath = `${artifactPath}.meta.json`;

	return {
		markdown,
		metadata,
		outputArtifacts: [
			{
				artifactId: "english-articles",
				path: artifactPath,
				required: true,
			},
			{
				artifactId: "english-articles-meta",
				path: metadataPath,
				required: true,
			},
		],
		generatedAt: new Date().toISOString(),
		editionDate: input.editionDate,
	};
}

/**
 * Generate English Listening Narratives (E04_GENERATE_EN_LISTENING).
 * Entry point for workflow stage E04.
 */
export async function generateEnglishListeningNarratives(
	input: any,
): Promise<any> {
	// Load input using the existing loader (loads from filesystem)
	const loadedInput = await loadEnglishListeningNarrativeGenerationInput(
		input.editionDate,
		"data",
	);

	// Generate all English listening narratives
	const result = await generateEnglishListeningNarrativeMarkdown(loadedInput);
	const markdown = result.markdown;

	// Create proper publication metadata for English listening derivative
	const { generateArticleId, generateArtifactId, computeContentHash } =
		await import("./metadata.js");

	const metadata = {
		artifactId: generateArtifactId(),
		editionId: `edition_${input.editionDate}`,
		editionDate: input.editionDate,
		contentType: "english-listening" as const,
		language: "en" as const,
		canonicalFilename: "listening.md",
		title: `AI Daily Intelligence — ${input.editionDate} (English)`,
		description:
			"English independent listening narrative for AI Intelligence",
		articleId: generateArticleId(),
		publicationTimestamp: new Date().toISOString(),
		lastSubstantiveUpdateTimestamp: new Date().toISOString(),
		estimatedListeningDurationMinutes: Math.ceil(
			markdown.split(/\s+/).length / 130,
		),
		sourceReferences: [],
		claimReferences: [],
		topics: [],
		organizations: [],
		lifecycleStatus: "DRAFT" as const,
		validationStatus: "pending" as const,
		validationResults: [],
		relatedVariants: [],
		version: 1,
		schemaVersion: "1.0.0" as const,
		contentHash: computeContentHash(markdown),
	};

	// Persist the artifact
	const artifactPath = `editions/edition_${input.editionDate}/derivatives/english-listening/listening.md`;
	const { persistPublicationArtifact } = await import("./store.js");
	await persistPublicationArtifact(
		input.editionDate,
		artifactPath,
		markdown,
		metadata as any,
	);
	const metadataPath = `${artifactPath}.meta.json`;

	return {
		markdown,
		metadata,
		outputArtifacts: [
			{
				artifactId: "english-listening",
				path: artifactPath,
				required: true,
			},
			{
				artifactId: "english-listening-meta",
				path: metadataPath,
				required: true,
			},
		],
		generatedAt: new Date().toISOString(),
		editionDate: input.editionDate,
	};
}

/**
 * Validate Publication Artifacts (E06_VALIDATE_PUBLICATION_ARTIFACTS).
 * Entry point for workflow stage E06.
 */
export async function validatePublicationArtifacts(input: any): Promise<any> {
	const artifacts = input.artifacts || input;
	const editionDate = input.editionDate;

	// Read fact dossier and editorial manifest from standard locations
	const { readFileSync, readdirSync } = await import("fs");
	const { join } = await import("path");

	let factDossier =
		input["canonical-fact-dossier"] || input.canonicalFactDossier || input;
	let editorialManifest =
		input["resolved-editorial-manifest"] ||
		input.resolvedEditorialManifest ||
		input;

	// Helper to load JSON from file if input is an artifact reference or string path
	const loadFromFile = (obj: any, defaultPath: string): any => {
		if (!obj) return null;
		// If it's an artifact object with path, load from file
		if (obj.path && typeof obj.path === "string") {
			try {
				return JSON.parse(readFileSync(obj.path, "utf-8"));
			} catch {
				return null;
			}
		}
		// If it's a string path, load from file
		if (typeof obj === "string") {
			try {
				return JSON.parse(readFileSync(obj, "utf-8"));
			} catch {
				return null;
			}
		}
		// If it's already a plain object with candidates/stories, use as-is
		if (obj.candidates !== undefined || obj.stories !== undefined) {
			return obj;
		}
		// Otherwise try default path
		try {
			return JSON.parse(readFileSync(defaultPath, "utf-8"));
		} catch {
			return null;
		}
	};

	factDossier = loadFromFile(
		factDossier,
		join("data", "fact-dossiers", `edition_${editionDate}.json`),
	);
	editorialManifest = loadFromFile(
		editorialManifest,
		(() => {
			try {
				const editorialDir = join("data", "editorial-selection");
				const files = readdirSync(editorialDir)
					.filter(
						(f) =>
							f.startsWith(`${editionDate}_`) &&
							f.endsWith(".json"),
					)
					.sort(compareEnglishStrings);
				if (files.length > 0) {
					return join(editorialDir, files[files.length - 1]);
				}
			} catch {}
			return "";
		})(),
	);

	// Ensure we have valid objects with required arrays
	factDossier = factDossier || {
		candidates: [],
		editionDate,
		editionWindow: { start: "", end: "", timezone: "Europe/Amsterdam" },
	};
	editorialManifest = editorialManifest || {
		stories: [],
		candidates: [],
		editionDate,
	};

	// Debug logging
	console.log(
		`[validatePublicationArtifacts] factDossier.candidates: ${factDossier.candidates?.length ?? "undefined"}`,
	);
	console.log(
		`[validatePublicationArtifacts] editorialManifest.stories: ${editorialManifest.stories?.length ?? "undefined"}`,
	);

	// Read artifact content from file paths
	const getContent = (artifact: any): string => {
		if (!artifact) return "";
		// If artifact has a path property, read from file
		if (artifact.path && typeof artifact.path === "string") {
			try {
				return readFileSync(artifact.path, "utf-8");
			} catch {
				return "";
			}
		}
		// If artifact is a string path, read from file
		if (typeof artifact === "string") {
			try {
				return readFileSync(artifact, "utf-8");
			} catch {
				return "";
			}
		}
		// If artifact has markdown/content property
		return artifact.markdown || artifact.content || "";
	};

	const dutchNewsletter = getContent(
		artifacts["newsletter-md"] || artifacts.newsletterMd,
	);
	const dutchListening = getContent(
		artifacts["listening-nl-md"] || artifacts.listeningNlMd,
	);
	const englishArticles = getContent(
		artifacts["english-articles"] || artifacts.englishArticles,
	);
	const englishListening = getContent(
		artifacts["english-listening"] || artifacts.englishListening,
	);

	// Create minimal traceability objects
	const emptyTraceability = {
		segments: [],
		claimCoverage: [],
		sourceCoverage: [],
		storyCoverage: [],
	};

	// Validate cross-language consistency
	try {
		const validation = await validateCrossLanguageConsistency(
			{
				dutchNewsletterMarkdown: dutchNewsletter,
				dutchNewsletterArtifactId: "",
				dutchNewsletterTraceability: emptyTraceability,
				dutchListeningMarkdown: dutchListening,
				dutchListeningArtifactId: "",
				dutchListeningTraceability: emptyTraceability,
				englishArticleMarkdown: englishArticles,
				englishArticleArtifactId: "",
				englishArticleTraceability: emptyTraceability,
				englishListeningMarkdown: englishListening,
				englishListeningArtifactId: "",
				englishListeningTraceability: emptyTraceability,
			},
			factDossier,
			editorialManifest,
		);

		return {
			...validation,
			validated: validation.overallStatus === "consistent",
			validationTimestamp: new Date().toISOString(),
		};
	} catch (err) {
		console.error(
			"[validatePublicationArtifacts] Error in validateCrossLanguageConsistency:",
			err,
		);
		throw err;
	}
}

/**
 * Assemble Three Canonical Daily Publications (H01_ASSEMBLE_CANONICAL_DOCUMENTS).
 * Entry point for workflow stage H01.
 * Finalizes publication.md, research-audit.md, and "AI Daily Intelligence — YYYY-MM-DD.md"
 * with validated content, correct metadata, and stable references.
 */
export async function assembleCanonicalDocuments(input: any): Promise<any> {
	const editionDate = input.editionDate;
	const editionId = `edition_${editionDate}`;

	// Load the three canonical publications
	const { readFileSync, writeFileSync } = await import("fs");
	const { computeContentHash } = await import("./metadata.js");

	// Load newsletter (publication.md)
	const newsletterPath = `editions/edition_${editionDate}/canonical/publication.md`;
	const newsletterMetaPath = `${newsletterPath}.meta.json`;
	let newsletterContent = "";
	let newsletterMeta: any = {};
	try {
		newsletterContent = readFileSync(newsletterPath, "utf-8");
		newsletterMeta = JSON.parse(readFileSync(newsletterMetaPath, "utf-8"));
	} catch {}

	// Load listening narrative
	const listeningPath = `editions/edition_${editionDate}/canonical/AI Daily Intelligence — ${editionDate}.md`;
	const listeningMetaPath = `${listeningPath}.meta.json`;
	let listeningContent = "";
	let listeningMeta: any = {};
	try {
		listeningContent = readFileSync(listeningPath, "utf-8");
		listeningMeta = JSON.parse(readFileSync(listeningMetaPath, "utf-8"));
	} catch {}

	// The initial audit is written before Book Delta, so finalize that section here.
	const auditPath = getResearchAuditPath(editionDate);
	const auditMetaPath = `${auditPath}.meta.json`;
	const evaluation = await readBookDeltaEvaluationResult(editionDate);
	const auditContent = updateBookDeltaAuditSection(
		readFileSync(auditPath, "utf8"),
		editionDate,
		evaluation,
	);
	const auditMeta = {
		...JSON.parse(readFileSync(auditMetaPath, "utf8")),
		lifecycleStatus: "VALIDATED" as const,
		validationStatus: "passed" as const,
		lastSubstantiveUpdateTimestamp: new Date().toISOString(),
	};
	const { persistPublicationArtifact } = await import("./store.js");
	await persistPublicationArtifact(
		editionDate,
		auditPath,
		auditContent,
		auditMeta,
		{ projectRoot: process.cwd() },
	);

	// Update metadata to VALIDATED status
	const now = new Date().toISOString();

	if (newsletterMeta.artifactId) {
		newsletterMeta.lifecycleStatus = "VALIDATED";
		newsletterMeta.validationStatus = "passed";
		newsletterMeta.lastSubstantiveUpdateTimestamp = now;
		newsletterMeta.contentHash = computeContentHash(newsletterContent);
		await fencedWrite(() =>
			writeFileSync(
				newsletterMetaPath,
				JSON.stringify(newsletterMeta, null, 2),
				"utf-8",
			),
		);
	}

	if (listeningMeta.artifactId) {
		listeningMeta.lifecycleStatus = "VALIDATED";
		listeningMeta.validationStatus = "passed";
		listeningMeta.lastSubstantiveUpdateTimestamp = now;
		listeningMeta.contentHash = computeContentHash(listeningContent);
		await fencedWrite(() =>
			writeFileSync(
				listeningMetaPath,
				JSON.stringify(listeningMeta, null, 2),
				"utf-8",
			),
		);
	}

	// The audit metadata was validated and written by the store above.
	const allValidated =
		newsletterMeta.lifecycleStatus === "VALIDATED" &&
		listeningMeta.lifecycleStatus === "VALIDATED" &&
		auditMeta.lifecycleStatus === "VALIDATED";

	const outputArtifacts: ArtifactRef[] = allValidated
		? [
				["final-newsletter", newsletterPath],
				["final-listening-nl", listeningPath],
				["final-research-audit", auditPath],
			].flatMap(([artifactId, path]) => {
				const metadataPath = `${path}.meta.json`;
				return [
					{
						artifactId,
						path,
						required: true,
						contentHash: computeContentHash(
							readFileSync(path, "utf8"),
						),
					},
					{
						artifactId: `${artifactId}-metadata`,
						path: metadataPath,
						required: true,
						contentHash: computeContentHash(
							readFileSync(metadataPath, "utf8"),
						),
					},
				];
			})
		: [];

	return {
		outputArtifacts,
		assembled: allValidated,
		editionDate,
		editionId,
		canonicalDocuments: [
			{
				artifactId: newsletterMeta.artifactId,
				path: newsletterPath,
				status: newsletterMeta.lifecycleStatus,
			},
			{
				artifactId: listeningMeta.artifactId,
				path: listeningPath,
				status: listeningMeta.lifecycleStatus,
			},
			{
				artifactId: auditMeta.artifactId,
				path: auditPath,
				status: auditMeta.lifecycleStatus,
			},
		],
		assembledAt: new Date().toISOString(),
		assembledBy: "canonical-assembler",
	};
}

/**
 * Assemble & Verify Permitted Website Derivatives (H02_ASSEMBLE_WEBSITE_DERIVATIVES).
 * Entry point for workflow stage H02.
 * Finalizes English articles, English listening narratives, daily index.md;
 * verifies cross-references and relative link integrity.
 */
function renderDailyIndexMarkdown(index: DailyIndex): string {
	const canonicalLabels = {
		newsletter: "Dutch newsletter",
		"research-audit": "Research audit",
		"listening-narrative": "Dutch listening narrative",
	};
	const derivativeLabels = {
		"english-derivative": "English article",
		"english-listening": "English listening narrative",
	};
	const lines = [
		`# Daily publications for ${index.editionDate}`,
		"",
		"## Dutch publications",
		...index.canonicalPublications.map(
			(publication) =>
				`- [${canonicalLabels[publication.contentType]}](${encodeURI(publication.relativePath)})`,
		),
		"",
		"## English derivatives",
		...(index.englishDerivatives ?? []).map(
			(derivative) =>
				`- [${derivativeLabels[derivative.contentType]}](${encodeURI(derivative.relativePath)})`,
		),
	];

	return `${lines.join("\n")}\n`;
}

export async function assembleWebsiteDerivatives(input: any): Promise<any> {
	const editionDate = input.editionDate;
	const editionId = `edition_${editionDate}`;

	// Load the website derivatives
	const { readFileSync, writeFileSync } = await import("fs");
	const { dirname, join } = await import("path");
	const projectRoot = input.projectRoot ?? process.cwd();
	const getRequiredInputPath = (artifactId: string): string => {
		const artifactPath = input[artifactId];
		if (typeof artifactPath !== "string")
			throw new Error(`Missing required H02 input: ${artifactId}`);
		return artifactPath;
	};

	// Load English articles
	const englishArticlePath = getRequiredInputPath("english-articles");
	const englishArticlesDir = dirname(englishArticlePath);
	const englishArticlesContent = readFileSync(englishArticlePath, "utf-8");
	const englishArticlesMetaPath = getRequiredInputPath(
		"english-articles-meta",
	);
	const englishArticlesMeta = JSON.parse(
		readFileSync(englishArticlesMetaPath, "utf-8"),
	);

	// Load English listening narratives
	const englishListeningPath = getRequiredInputPath("english-listening");
	const englishListeningDir = dirname(englishListeningPath);
	const englishListeningContent = readFileSync(englishListeningPath, "utf-8");
	const englishListeningMetaPath = getRequiredInputPath(
		"english-listening-meta",
	);
	const englishListeningMeta = JSON.parse(
		readFileSync(englishListeningMetaPath, "utf-8"),
	);

	const canonicalDocuments = [
		{
			artifactId: "final-newsletter",
			metadataArtifactId: "final-newsletter-metadata",
			contentType: "newsletter" as const,
			canonicalFilename: "publication.md",
		},
		{
			artifactId: "final-listening-nl",
			metadataArtifactId: "final-listening-nl-metadata",
			contentType: "listening-narrative" as const,
			canonicalFilename: `AI Daily Intelligence — ${editionDate}.md`,
		},
		{
			artifactId: "final-research-audit",
			metadataArtifactId: "final-research-audit-metadata",
			contentType: "research-audit" as const,
			canonicalFilename: "research-audit.md",
		},
	].map((artifact) => {
		const path = getRequiredInputPath(artifact.artifactId);
		const metadataPath = getRequiredInputPath(artifact.metadataArtifactId);
		return {
			...artifact,
			path,
			content: readFileSync(path, "utf-8"),
			metadata: JSON.parse(readFileSync(metadataPath, "utf-8")),
		};
	});
	const indexPath = `editions/edition_${editionDate}/index.md`;
	const indexMetadataPath = `${indexPath}.meta.json`;

	// Verify cross-references and relative link integrity
	// (Simple check: ensure all relative links point to existing files)
	const verifyLinks = (content: string, baseDir: string): boolean => {
		const linkRegex = /\[([^\]]+)\]\(([^)]+)\)/g;
		let match;
		let allValid = true;
		while ((match = linkRegex.exec(content)) !== null) {
			const link = match[2];
			if (
				link.startsWith("http://") ||
				link.startsWith("https://") ||
				link.startsWith("mailto:") ||
				link.startsWith("#")
			) {
				continue; // External or anchor links are OK
			}
			// Check relative link
			try {
				const targetPath = join(baseDir, decodeURI(link));
				readFileSync(targetPath, "utf-8");
			} catch {
				console.warn(`Broken link: ${link} in ${baseDir}`);
				allValid = false;
			}
		}
		return allValid;
	};

	const metadataMatchesArtifact = ({
		metadata,
		content,
		contentType,
		canonicalFilename,
		language,
	}: {
		metadata: unknown;
		content: string;
		contentType:
			| "newsletter"
			| "research-audit"
			| "listening-narrative"
			| "english-derivative"
			| "english-listening";
		canonicalFilename: string;
		language?: "en" | "nl";
	}): boolean => {
		const parsed = PublicationMetadataSchema.safeParse(metadata);
		return (
			parsed.success &&
			parsed.data.editionId === editionId &&
			parsed.data.editionDate === editionDate &&
			parsed.data.contentType === contentType &&
			parsed.data.canonicalFilename === canonicalFilename &&
			(language === undefined || parsed.data.language === language) &&
			parsed.data.contentHash === computeContentHash(content)
		);
	};
	const parsedCanonicalMetadata = canonicalDocuments.map((artifact) =>
		PublicationMetadataSchema.safeParse(artifact.metadata),
	);
	const canonicalMetadata = parsedCanonicalMetadata.flatMap((result) =>
		result.success ? [result.data] : [],
	);
	const canonicalMetadataCanBeValidated = canonicalDocuments.every(
		(artifact, index) => {
			const result = parsedCanonicalMetadata[index];
			return (
				result.success &&
				result.data.lifecycleStatus === "VALIDATED" &&
				result.data.validationStatus === "passed" &&
				metadataMatchesArtifact({
					metadata: result.data,
					content: artifact.content,
					contentType: artifact.contentType,
					canonicalFilename: artifact.canonicalFilename,
					language: "nl",
				})
			);
		},
	);
	const englishArticlesCanBeValidated = metadataMatchesArtifact({
		metadata: englishArticlesMeta,
		content: englishArticlesContent,
		contentType: "english-derivative",
		canonicalFilename: "article.md",
		language: "en",
	});
	const englishListeningCanBeValidated = metadataMatchesArtifact({
		metadata: englishListeningMeta,
		content: englishListeningContent,
		contentType: "english-listening",
		canonicalFilename: "listening.md",
		language: "en",
	});
	const sourceMetadataCanBeValidated =
		canonicalMetadataCanBeValidated &&
		englishArticlesCanBeValidated &&
		englishListeningCanBeValidated;
	const editionContext = input.editionContext;
	const editionIdentityResult = EditionIdentitySchema.safeParse({
		editionId,
		editionDate,
		editionWindow: {
			editionDate,
			start: editionContext?.reportingWindow?.startZoned,
			end: editionContext?.reportingWindow?.endZoned,
			timezone: editionContext?.timezone,
			durationHours: editionContext?.reportingWindow?.durationHours,
		},
		reportingWindow: {
			start: editionContext?.reportingWindow?.start,
			end: editionContext?.reportingWindow?.end,
			timezone: editionContext?.timezone,
		},
	});
	const groupArticleIds = (
		getValues: (metadata: PublicationMetadata) => string[],
	): Array<{ label: string; articleIds: string[] }> => {
		const groupedArticleIds = new Map<string, Set<string>>();
		for (const metadata of canonicalMetadata) {
			if (!metadata.articleId) continue;
			for (const label of getValues(metadata)) {
				const articleIds =
					groupedArticleIds.get(label) ?? new Set<string>();
				articleIds.add(metadata.articleId);
				groupedArticleIds.set(label, articleIds);
			}
		}
		return [...groupedArticleIds.entries()]
			.sort(([firstLabel], [secondLabel]) =>
				firstLabel.localeCompare(secondLabel),
			)
			.map(([label, articleIds]) => ({
				label,
				articleIds: [...articleIds].sort(compareEnglishStrings),
			}));
	};
	const availableNavigation = {
		byTopic: groupArticleIds((metadata) => metadata.topics).map(
			({ label, articleIds }) => ({ topic: label, articleIds }),
		),
		bySource: [],
		byOrganization: groupArticleIds(
			(metadata) => metadata.organizations,
		).map(({ label, articleIds }) => ({ organization: label, articleIds })),
		byResearchDomain: [],
	};
	const dailyIndex =
		sourceMetadataCanBeValidated &&
		editionIdentityResult.success &&
		canonicalMetadata.length === canonicalDocuments.length
			? DailyIndexSchema.parse(
					createDailyIndex(
						editionIdentityResult.data,
						canonicalDocuments.map((artifact, index) => {
							const metadata = canonicalMetadata[index];
							return {
								contentType: artifact.contentType,
								artifactId: metadata.artifactId,
								title: metadata.title,
								description: metadata.description,
								lifecycleStatus: metadata.lifecycleStatus,
								readingTimeMinutes: metadata.readingTimeMinutes,
								estimatedListeningDurationMinutes:
									metadata.estimatedListeningDurationMinutes,
							};
						}),
						[
							{
								contentType: "english-derivative",
								artifactId: englishArticlesMeta.artifactId,
								filename: "article.md",
								title: englishArticlesMeta.title,
								description: englishArticlesMeta.description,
								lifecycleStatus: "VALIDATED",
								sourceArtifactId:
									canonicalMetadata[0].artifactId,
							},
							{
								contentType: "english-listening",
								artifactId: englishListeningMeta.artifactId,
								filename: "listening.md",
								title: englishListeningMeta.title,
								description: englishListeningMeta.description,
								lifecycleStatus: "VALIDATED",
								sourceArtifactId:
									canonicalMetadata[1].artifactId,
							},
						],
						availableNavigation,
						[],
						"website-derivatives-assembler",
					),
				)
			: null;
	const indexContent = dailyIndex ? renderDailyIndexMarkdown(dailyIndex) : "";
	const linksValid =
		!!dailyIndex &&
		verifyLinks(englishArticlesContent, englishArticlesDir) &&
		verifyLinks(englishListeningContent, englishListeningDir) &&
		verifyLinks(indexContent, `editions/edition_${editionDate}`);
	const metadataCanBeValidated = sourceMetadataCanBeValidated && linksValid;
	const invalidatePreviouslyValidatedMetadata = async (
		metadata: unknown,
		metadataPath: string,
	): Promise<void> => {
		if (
			!metadata ||
			typeof metadata !== "object" ||
			Array.isArray(metadata)
		) {
			return;
		}

		const metadataRecord = metadata as Record<string, unknown>;
		if (metadataRecord.lifecycleStatus !== "VALIDATED") return;
		const invalidatedMetadata = {
			...metadataRecord,
			lifecycleStatus: "DRAFT",
			validationStatus: "failed",
		};
		await fencedWrite(() =>
			writeFileSync(
				metadataPath,
				JSON.stringify(invalidatedMetadata, null, 2),
				"utf-8",
			),
		);
		Object.assign(metadataRecord, invalidatedMetadata);
	};

	let dailyIndexValidated = false;
	if (metadataCanBeValidated && dailyIndex) {
		const persistence = await persistDailyIndex(
			editionDate,
			indexContent,
			dailyIndex,
			{ projectRoot },
		);
		const persistedIndex = DailyIndexSchema.safeParse(
			JSON.parse(readFileSync(indexMetadataPath, "utf-8")),
		);
		dailyIndexValidated =
			persistedIndex.success &&
			persistedIndex.data.editionId === editionId &&
			persistedIndex.data.editionDate === editionDate &&
			persistedIndex.data.contentHash === persistence.contentHash;
		if (!dailyIndexValidated)
			throw new Error(
				"Persisted daily index failed schema or hash verification",
			);
	}

	if (metadataCanBeValidated && dailyIndexValidated) {
		const now = new Date().toISOString();
		englishArticlesMeta.lifecycleStatus = "VALIDATED";
		englishArticlesMeta.validationStatus = "passed";
		englishArticlesMeta.lastSubstantiveUpdateTimestamp = now;
		englishListeningMeta.lifecycleStatus = "VALIDATED";
		englishListeningMeta.validationStatus = "passed";
		englishListeningMeta.lastSubstantiveUpdateTimestamp = now;
		await fencedWrite(() => {
			writeFileSync(
				englishArticlesMetaPath,
				JSON.stringify(englishArticlesMeta, null, 2),
				"utf-8",
			);
			writeFileSync(
				englishListeningMetaPath,
				JSON.stringify(englishListeningMeta, null, 2),
				"utf-8",
			);
		});
	} else {
		await invalidatePreviouslyValidatedMetadata(
			englishArticlesMeta,
			englishArticlesMetaPath,
		);
		await invalidatePreviouslyValidatedMetadata(
			englishListeningMeta,
			englishListeningMetaPath,
		);
	}

	// The daily index is navigational metadata, so H02's workflow validation
	// result records its status instead of adding lifecycle fields to its schema.
	const allValidated =
		metadataCanBeValidated &&
		dailyIndexValidated &&
		englishArticlesMeta.lifecycleStatus === "VALIDATED" &&
		englishListeningMeta.lifecycleStatus === "VALIDATED";
	const outputArtifacts: ArtifactRef[] = allValidated
		? [
				["final-english-articles", englishArticlePath],
				["final-english-articles-metadata", englishArticlesMetaPath],
				["final-english-listening", englishListeningPath],
				["final-english-listening-metadata", englishListeningMetaPath],
				["final-daily-index", indexPath],
				["final-daily-index-metadata", indexMetadataPath],
			].map(([artifactId, path]) => ({
				artifactId,
				path,
				required: true,
				contentHash: computeContentHash(readFileSync(path, "utf8")),
			}))
		: [];

	return {
		outputArtifacts,
		assembled: allValidated,
		editionDate,
		editionId,
		websiteDerivatives: [
			{
				artifactId: englishArticlesMeta.artifactId,
				path: `editions/edition_${editionDate}/derivatives/english-articles/`,
				status: englishArticlesMeta.lifecycleStatus,
			},
			{
				artifactId: englishListeningMeta.artifactId,
				path: `editions/edition_${editionDate}/derivatives/english-listening/`,
				status: englishListeningMeta.lifecycleStatus,
			},
			{
				artifactId: "daily-index",
				path: `editions/edition_${editionDate}/index.md`,
				status: dailyIndexValidated ? "VALIDATED" : "MISSING",
			},
		],
		linksValid,
		validationResults: [
			{
				gate: "daily-index-schema-and-readback",
				passed: dailyIndexValidated,
				details: dailyIndexValidated
					? "Daily index schema and content hash verified after persistence."
					: "Daily index was not persisted and verified.",
			},
		],
		assembledAt: new Date().toISOString(),
		assembledBy: "website-derivatives-assembler",
	};
}
