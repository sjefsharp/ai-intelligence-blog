import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "astro/zod";
import { CanonicalFactDossierSchema } from "../fact-dossier/schema.js";
import { verifyDossierContentHash } from "../fact-dossier/canonical.js";
import { EditorialSelectionManifestSchema } from "../editorial-selection/schema.js";
import { computeManifestContentHash } from "../editorial-selection/store.js";
import { validateCrossLanguageConsistency } from "./cross-language-validator.js";
import { computeContentHash } from "./metadata.js";
import { PublicationMetadataSchema } from "./schema.js";

const pathInput = z.string().min(1);
const stageInput = z.object({
	editionDate: z.iso.date(),
	"repaired-fact-dossier": pathInput,
	"resolved-editorial-manifest": pathInput,
	"newsletter-md": pathInput,
	"listening-nl-md": pathInput,
	"research-audit-md": pathInput,
	"english-articles": pathInput,
	"english-listening": pathInput,
});

export async function validatePublicationArtifacts(rawInput: unknown) {
	const input = stageInput.parse(rawInput);
	const editionId = `edition_${input.editionDate}`;
	const [factDossier, editorialManifest] = await Promise.all([
		readFile(input["repaired-fact-dossier"], "utf8").then((bytes) =>
			CanonicalFactDossierSchema.parse(JSON.parse(bytes)),
		),
		readFile(input["resolved-editorial-manifest"], "utf8").then((bytes) =>
			EditorialSelectionManifestSchema.parse(JSON.parse(bytes)),
		),
	]);
	if (
		factDossier.editionDate !== input.editionDate ||
		editorialManifest.editionDate !== input.editionDate ||
		factDossier.editionId !== editionId ||
		editorialManifest.editionId !== editionId ||
		!verifyDossierContentHash(factDossier) ||
		editorialManifest.contentHash !==
			computeManifestContentHash(editorialManifest) ||
		factDossier.dossierId !== editorialManifest.inputDossier.dossierId ||
		factDossier.contentHash !==
			editorialManifest.inputDossier.contentHash ||
		editorialManifest.readinessStatus === "BLOCKED" ||
		editorialManifest.candidates.some(
			({ decision }) => decision === "REVIEW_REQUIRED",
		)
	)
		throw new Error(
			"Publication validation requires the matching dossier and unblocked selection",
		);

	const artifacts = [
		["newsletter-md", "newsletter", "nl", "publication.md"],
		[
			"listening-nl-md",
			"listening-narrative",
			"nl",
			`AI Daily Intelligence — ${input.editionDate}.md`,
		],
		["research-audit-md", "research-audit", "nl", "research-audit.md"],
		["english-articles", "english-derivative", "en", "article.md"],
		["english-listening", "english-listening", "en", "listening.md"],
	] as const;
	const [newsletter, listening, audit, article, englishListening] =
		await Promise.all(
			artifacts.map(async ([id, type, language, filename]) => {
				try {
					const path = input[id];
					const [markdownBytes, metadataBytes] = await Promise.all([
						readFile(path),
						readFile(`${path}.meta.json`),
					]);
					const decoder = new TextDecoder("utf-8", {
						fatal: true,
						ignoreBOM: true,
					});
					const markdown = decoder.decode(markdownBytes);
					const metadataText = decoder.decode(metadataBytes);
					const metadata = PublicationMetadataSchema.parse(
						JSON.parse(metadataText),
					);
					if (!markdown.trim()) throw new Error("empty Markdown");
					if (metadata.contentHash !== computeContentHash(markdown))
						throw new Error("content hash mismatch");
					if (
						basename(path) !== filename ||
						metadata.canonicalFilename !== filename ||
						metadata.editionId !== editionId ||
						metadata.editionDate !== input.editionDate ||
						metadata.contentType !== type ||
						metadata.language !== language ||
						metadata.lifecycleStatus !== "DRAFT" ||
						metadata.validationStatus !== "pending"
					) {
						throw new Error(
							"wrong filename, edition, type, language or draft state",
						);
					}
					return {
						id,
						markdown,
						metadata,
						metadataHash: computeContentHash(metadataText),
					};
				} catch (error) {
					throw new Error(
						`${id}: ${error instanceof Error ? error.message : String(error)}`,
						{ cause: error },
					);
				}
			}),
		);
	const noSegmentTrace = {
		segments: [],
		claimCoverage: [],
		sourceCoverage: [],
		storyCoverage: [],
	};
	const consistency = await validateCrossLanguageConsistency(
		{
			dutchNewsletterMarkdown: newsletter.markdown,
			dutchNewsletterArtifactId: newsletter.metadata.artifactId,
			dutchNewsletterTraceability: noSegmentTrace,
			dutchListeningMarkdown: listening.markdown,
			dutchListeningArtifactId: listening.metadata.artifactId,
			dutchListeningTraceability: noSegmentTrace,
			englishArticleMarkdown: article.markdown,
			englishArticleArtifactId: article.metadata.artifactId,
			englishArticleTraceability: noSegmentTrace,
			englishListeningMarkdown: englishListening.markdown,
			englishListeningArtifactId: englishListening.metadata.artifactId,
			englishListeningTraceability: noSegmentTrace,
		},
		factDossier,
		editorialManifest,
	);
	if (
		consistency.overallStatus !== "consistent" ||
		consistency.claimMappings.some(
			(mapping) => mapping.consistencyStatus !== "consistent",
		)
	) {
		throw new Error(
			`Publication cross-language validation failed: ${consistency.overallStatus}, ${JSON.stringify(consistency.summary)}`,
		);
	}
	const report = {
		...consistency,
		validated: true,
		validatedArtifacts: [
			newsletter,
			listening,
			audit,
			article,
			englishListening,
		].map(({ id, metadata, metadataHash }) => ({
			id,
			contentHash: metadata.contentHash,
			metadataHash,
		})),
	};
	return {
		...report,
		"publication-validation-report": report,
		outputArtifacts: [
			{
				artifactId: "publication-validation-report",
				path: "memory://publication-validation-report",
				required: true,
			},
		],
	};
}
