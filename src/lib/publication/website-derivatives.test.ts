import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assembleWebsiteDerivatives } from "./index.js";
import { computeContentHash, generateArtifactId } from "./metadata.js";
import {
	PUBLICATION_SCHEMA_VERSION,
	DailyIndexSchema,
	PublicationMetadataSchema,
	type PublicationContentType,
	type PublicationLanguage,
} from "./schema.js";
import {
	claimEditionLock,
	withOwnedEditionLock,
} from "../workflow-orchestrator/edition-lock.js";
import { runWithEditionWriteFence } from "../workflow-orchestrator/write-fence.js";

const editionDate = "2099-01-02";
const editionId = `edition_${editionDate}`;
const articleContent = "# English article\n";
const listeningContent = "# English listening text\n";

let originalCwd: string;
let workspace: string;

beforeEach(() => {
	originalCwd = process.cwd();
	workspace = mkdtempSync(join(tmpdir(), "website-derivatives-"));
	process.chdir(workspace);
});

afterEach(() => {
	process.chdir(originalCwd);
	rmSync(workspace, { recursive: true, force: true });
});

function metadataFor(
	contentType: PublicationContentType,
	language: PublicationLanguage,
	canonicalFilename: string,
	content: string,
	metadataEditionDate = editionDate,
) {
	return PublicationMetadataSchema.parse({
		artifactId: generateArtifactId(),
		editionId: `edition_${metadataEditionDate}`,
		editionDate: metadataEditionDate,
		contentType,
		language,
		canonicalFilename,
		title: "Synthetic derivative",
		description: "Test fixture only.",
		publicationTimestamp: `${metadataEditionDate}T05:00:00Z`,
		sourceReferences: [],
		claimReferences: [],
		topics: [],
		organizations: [],
		lifecycleStatus: "DRAFT",
		validationStatus: "pending",
		validationResults: [],
		relatedVariants: [],
		schemaVersion: PUBLICATION_SCHEMA_VERSION,
		contentHash: computeContentHash(content),
	});
}

function createFixture() {
	const editionDir = `editions/${editionId}`;
	const newsletterPath = `${editionDir}/canonical/publication.md`;
	const listeningNlPath = `${editionDir}/canonical/AI Daily Intelligence — ${editionDate}.md`;
	const researchAuditPath = `${editionDir}/canonical/research-audit.md`;
	const articlePath = `${editionDir}/derivatives/english-articles/article.md`;
	const articleMetadataPath = `${articlePath}.meta.json`;
	const listeningPath = `${editionDir}/derivatives/english-listening/listening.md`;
	const listeningMetadataPath = `${listeningPath}.meta.json`;
	const indexPath = join(workspace, editionDir, "index.md");
	const indexMetadataPath = `${indexPath}.meta.json`;
	const canonicalArtifacts = [
		{
			artifactId: "final-newsletter",
			contentType: "newsletter" as const,
			filename: "publication.md",
			content: "# Synthetic Dutch newsletter\n",
			path: newsletterPath,
		},
		{
			artifactId: "final-listening-nl",
			contentType: "listening-narrative" as const,
			filename: `AI Daily Intelligence — ${editionDate}.md`,
			content: "# Synthetic Dutch listening narrative\n",
			path: listeningNlPath,
		},
		{
			artifactId: "final-research-audit",
			contentType: "research-audit" as const,
			filename: "research-audit.md",
			content: "# Synthetic research audit\n",
			path: researchAuditPath,
		},
	];
	const canonicalInputs: Record<string, string> = {};
	for (const artifact of canonicalArtifacts) {
		mkdirSync(dirname(artifact.path), { recursive: true });
		writeFileSync(artifact.path, artifact.content);
		const metadata = metadataFor(
			artifact.contentType,
			"nl",
			artifact.filename,
			artifact.content,
		);
		const metadataPath = `${artifact.path}.meta.json`;
		writeFileSync(
			metadataPath,
			JSON.stringify({
				...metadata,
				lifecycleStatus: "VALIDATED",
				validationStatus: "passed",
			}),
		);
		canonicalInputs[artifact.artifactId] = artifact.path;
		canonicalInputs[`${artifact.artifactId}-metadata`] = metadataPath;
	}
	const articleMetadata = metadataFor(
		"english-derivative",
		"en",
		"article.md",
		articleContent,
	);
	const listeningMetadata = metadataFor(
		"english-listening",
		"en",
		"listening.md",
		listeningContent,
	);
	for (const filePath of [articlePath, listeningPath]) {
		mkdirSync(dirname(filePath), { recursive: true });
	}
	writeFileSync(articlePath, articleContent);
	writeFileSync(listeningPath, listeningContent);
	writeFileSync(articleMetadataPath, JSON.stringify(articleMetadata));
	writeFileSync(listeningMetadataPath, JSON.stringify(listeningMetadata));

	return {
		articleMetadataPath,
		listeningMetadataPath,
		indexPath,
		indexMetadataPath,
		input: {
			editionDate,
			editionId,
			projectRoot: workspace,
			editionContext: {
				editionId,
				editionDate,
				timezone: "Europe/Amsterdam",
				reportingWindow: {
					start: "2099-01-01T04:00:00Z",
					end: "2099-01-02T04:00:00Z",
					startZoned: "2099-01-01T05:00:00+01:00[Europe/Amsterdam]",
					endZoned: "2099-01-02T05:00:00+01:00[Europe/Amsterdam]",
					durationHours: 24,
				},
			},
			...canonicalInputs,
			"english-articles": articlePath,
			"english-articles-meta": articleMetadataPath,
			"english-listening": listeningPath,
			"english-listening-meta": listeningMetadataPath,
		},
	};
}

describe("website derivative metadata validation", () => {
	it("generates a validated daily index from canonical and English artifacts", async () => {
		const fixture = createFixture();
		const result = await assembleWebsiteDerivatives(fixture.input);
		const index = DailyIndexSchema.parse(
			JSON.parse(readFileSync(fixture.indexMetadataPath, "utf8")),
		);

		expect(result.assembled).toBe(true);
		expect(index.canonicalPublications).toHaveLength(3);
		expect(index.englishDerivatives).toHaveLength(2);
		expect(
			index.canonicalPublications.every(
				(publication) => publication.lifecycleStatus === "VALIDATED",
			),
		).toBe(true);
		expect(
			index.englishDerivatives?.every(
				(derivative) => derivative.lifecycleStatus === "VALIDATED",
			),
		).toBe(true);
		expect(readFileSync(fixture.indexPath, "utf8")).toContain(
			"derivatives/english-articles/article.md",
		);
		expect(
			result.outputArtifacts.map(
				(artifact: { artifactId: string }) => artifact.artifactId,
			),
		).toContain("final-daily-index");
	});

	it("rejects metadata that identifies a different edition", async () => {
		const fixture = createFixture();
		const wrongEditionMetadata = metadataFor(
			"english-derivative",
			"en",
			"article.md",
			articleContent,
			"2099-01-01",
		);
		writeFileSync(
			fixture.articleMetadataPath,
			JSON.stringify(wrongEditionMetadata),
		);

		const result = await assembleWebsiteDerivatives(fixture.input);

		expect(result.assembled).toBe(false);
		expect(result.outputArtifacts).toEqual([]);
		expect(
			JSON.parse(readFileSync(fixture.articleMetadataPath, "utf8")),
		).toMatchObject({
			editionId: "edition_2099-01-01",
			lifecycleStatus: "DRAFT",
			validationStatus: "pending",
		});
	});

	it("rejects metadata whose content hash does not match its derivative", async () => {
		const fixture = createFixture();
		const staleHashMetadata = metadataFor(
			"english-derivative",
			"en",
			"article.md",
			"# Stale content\n",
		);
		writeFileSync(
			fixture.articleMetadataPath,
			JSON.stringify(staleHashMetadata),
		);

		const result = await assembleWebsiteDerivatives(fixture.input);

		expect(result.assembled).toBe(false);
		expect(result.outputArtifacts).toEqual([]);
		expect(
			JSON.parse(readFileSync(fixture.articleMetadataPath, "utf8")),
		).toMatchObject({
			contentHash: computeContentHash("# Stale content\n"),
			lifecycleStatus: "DRAFT",
			validationStatus: "pending",
		});
	});

	it("rejects a stale English listening metadata content hash", async () => {
		const fixture = createFixture();
		const staleHashMetadata = metadataFor(
			"english-listening",
			"en",
			"listening.md",
			"# Stale listening content\n",
		);
		writeFileSync(
			fixture.listeningMetadataPath,
			JSON.stringify(staleHashMetadata),
		);

		const result = await assembleWebsiteDerivatives(fixture.input);

		expect(result.assembled).toBe(false);
		expect(result.outputArtifacts).toEqual([]);
		expect(
			JSON.parse(readFileSync(fixture.listeningMetadataPath, "utf8")),
		).toMatchObject({
			contentHash: computeContentHash("# Stale listening content\n"),
			lifecycleStatus: "DRAFT",
			validationStatus: "pending",
		});
	});

	it("revokes stale VALIDATED metadata after a link validation failure", async () => {
		const fixture = createFixture();
		const articleWithBrokenLink =
			"# English article\n\n[Missing](missing.md)\n";
		writeFileSync(fixture.input["english-articles"], articleWithBrokenLink);
		for (const metadataPath of [
			fixture.articleMetadataPath,
			fixture.listeningMetadataPath,
		]) {
			const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
			metadata.lifecycleStatus = "VALIDATED";
			metadata.validationStatus = "passed";
			if (metadataPath === fixture.articleMetadataPath) {
				metadata.contentHash = computeContentHash(
					articleWithBrokenLink,
				);
			}
			writeFileSync(metadataPath, JSON.stringify(metadata));
		}

		const result = await assembleWebsiteDerivatives(fixture.input);

		expect(result.assembled).toBe(false);
		expect(result.outputArtifacts).toEqual([]);
		for (const metadataPath of [
			fixture.articleMetadataPath,
			fixture.listeningMetadataPath,
		]) {
			expect(
				JSON.parse(readFileSync(metadataPath, "utf8")),
			).toMatchObject({
				lifecycleStatus: "DRAFT",
				validationStatus: "failed",
			});
		}
		expect(() => readFileSync(fixture.indexPath, "utf8")).toThrow();
	});

	it("does not revoke validated derivative metadata after lock takeover", async () => {
		const fixture = createFixture();
		const articleWithBrokenLink =
			"# English article\n\n[Missing](missing.md)\n";
		writeFileSync(fixture.input["english-articles"], articleWithBrokenLink);
		const originalMetadata = new Map<string, string>();
		for (const metadataPath of [
			fixture.articleMetadataPath,
			fixture.listeningMetadataPath,
		]) {
			const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
			metadata.lifecycleStatus = "VALIDATED";
			metadata.validationStatus = "passed";
			if (metadataPath === fixture.articleMetadataPath) {
				metadata.contentHash = computeContentHash(
					articleWithBrokenLink,
				);
			}
			writeFileSync(metadataPath, JSON.stringify(metadata));
			originalMetadata.set(
				metadataPath,
				readFileSync(metadataPath, "utf8"),
			);
		}

		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);
		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() => assembleWebsiteDerivatives(fixture.input),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");

		for (const [metadataPath, contents] of originalMetadata) {
			expect(readFileSync(metadataPath, "utf8")).toBe(contents);
		}
	});
});
