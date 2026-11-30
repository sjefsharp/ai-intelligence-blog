import { afterAll, describe, expect, it, vi } from "vitest";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { computeContentHash, generateArtifactId } from "./metadata.js";
import {
	getEditionDir,
	getNewsletterPath,
	getResearchAuditPath,
	getListeningNarrativePath,
	getDerivativesDir,
	getEnglishArticlesDir,
} from "./paths.js";
import { persistPublicationArtifact } from "./store.js";
import type { PublicationMetadata } from "./schema.js";
import {
	claimEditionLock,
	withOwnedEditionLock,
} from "../workflow-orchestrator/edition-lock.js";
import { runWithEditionWriteFence } from "../workflow-orchestrator/write-fence.js";

const editionDate = "2099-01-01";
const workspace = mkdtempSync(
	join(process.cwd(), "data", "test-publication-store-"),
);
afterAll(() => rmSync(workspace, { recursive: true, force: true }));

const metadata: PublicationMetadata = {
	artifactId: generateArtifactId(),
	editionId: `edition_${editionDate}`,
	editionDate,
	contentType: "newsletter",
	language: "nl",
	canonicalFilename: "publication.md",
	title: "Test fixture",
	description: "Synthetic publication used only by this test.",
	publicationTimestamp: "2099-01-01T05:00:00Z",
	lastSubstantiveUpdateTimestamp: "2099-01-01T05:00:00Z",
	sourceReferences: [],
	claimReferences: [],
	topics: [],
	organizations: [],
	lifecycleStatus: "DRAFT",
	validationStatus: "pending",
	validationResults: [],
	relatedVariants: [],
	version: 1,
	schemaVersion: "1.0.0",
};

describe("publication persistence boundary", () => {
	it("preserves the bytes and metadata hash at the paths used by publication callers", async () => {
		const root = getEditionDir(editionDate);
		mkdirSync(root);
		try {
			const cases = [
				["newsletter", "nl", getNewsletterPath(editionDate)],
				["research-audit", "nl", getResearchAuditPath(editionDate)],
				[
					"listening-narrative",
					"nl",
					getListeningNarrativePath(editionDate),
				],
				[
					"english-derivative",
					"en",
					`${getDerivativesDir(editionDate)}/english-articles/article.md`,
				],
				[
					"english-listening",
					"en",
					`${getDerivativesDir(editionDate)}/english-listening/listening.md`,
				],
			] as const;
			const markdown =
				"# Synthetic fixture\r\n\r\nVoorbeeld — example.\r\n";
			for (const [contentType, language, destination] of cases) {
				const result = await persistPublicationArtifact(
					editionDate,
					destination,
					markdown,
					{
						...metadata,
						contentType,
						language,
						canonicalFilename: basename(destination),
					},
				);
				expect(readFileSync(destination, "utf8")).toBe(markdown);
				expect(result.contentHash).toBe(computeContentHash(markdown));
				const savedMetadata = readFileSync(
					`${destination}.meta.json`,
					"utf8",
				);
				expect(result.metadataHash).toBe(
					computeContentHash(savedMetadata),
				);
				expect(JSON.parse(savedMetadata)).toMatchObject({
					contentType,
					language,
					contentHash: result.contentHash,
				});
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not overwrite a pre-existing temporary file", async () => {
		const destination = getNewsletterPath(editionDate);
		const projectRoot = mkdtempSync(join(workspace, "exclusive-temp-"));
		const fullDestination = join(projectRoot, destination);
		const fixedTimestamp = 1_700_000_000_000;
		const fixedRandom = 0.5;
		const tempPath = `${fullDestination}.tmp.${fixedTimestamp}.${fixedRandom
			.toString(36)
			.slice(2)}`;
		mkdirSync(dirname(fullDestination), { recursive: true });
		writeFileSync(tempPath, "do not overwrite");
		const now = vi.spyOn(Date, "now").mockReturnValue(fixedTimestamp);
		const random = vi.spyOn(Math, "random").mockReturnValue(fixedRandom);
		try {
			await expect(
				persistPublicationArtifact(
					editionDate,
					destination,
					"# Synthetic fixture\n",
					metadata,
					{ projectRoot },
				),
			).rejects.toThrow(/EEXIST/u);
			expect(readFileSync(tempPath, "utf8")).toBe("do not overwrite");
		} finally {
			now.mockRestore();
			random.mockRestore();
			rmSync(projectRoot, { recursive: true, force: true });
		}
	});

	it("removes its temporary file when the atomic rename fails", async () => {
		const destination = getNewsletterPath(editionDate);
		const projectRoot = mkdtempSync(join(workspace, "rename-failure-"));
		const fullDestination = join(projectRoot, destination);
		mkdirSync(fullDestination, { recursive: true });
		try {
			await expect(
				persistPublicationArtifact(
					editionDate,
					destination,
					"# Synthetic fixture\n",
					metadata,
					{ projectRoot },
				),
			).rejects.toThrow();
			expect(
				readdirSync(dirname(fullDestination)).filter((filename) =>
					filename.startsWith(`${basename(destination)}.tmp.`),
				),
			).toEqual([]);
		} finally {
			rmSync(projectRoot, { recursive: true, force: true });
		}
	});

	it("does not persist a publication after lock takeover", async () => {
		const originalCwd = process.cwd();
		process.chdir(workspace);
		try {
			const editionId = `edition_${editionDate}`;
			const owner = await claimEditionLock(editionId, false);
			await claimEditionLock(editionId, true);
			const destination = getNewsletterPath(editionDate);

			await expect(
				runWithEditionWriteFence(
					(publish) => withOwnedEditionLock(owner, publish),
					() =>
						persistPublicationArtifact(
							editionDate,
							destination,
							"# Stale publication\n",
							metadata,
							{ projectRoot: workspace },
						),
				),
			).rejects.toThrow("CONCURRENT_EXECUTION");
			expect(existsSync(join(workspace, destination))).toBe(false);
			expect(existsSync(join(workspace, dirname(destination)))).toBe(
				false,
			);
		} finally {
			process.chdir(originalCwd);
		}
	});
	it("rejects a destination outside the edition directory", async () => {
		const destination = relative(
			process.cwd(),
			join(workspace, "publication.md"),
		);
		await expect(
			persistPublicationArtifact(
				editionDate,
				destination,
				"# Test fixture\n",
				metadata,
			),
		).rejects.toThrow("Invalid publication destination");
	});

	it("rejects control characters in canonical filenames before writing", async () => {
		const projectRoot = mkdtempSync(join(workspace, "control-filename-"));
		const canonicalFilename = "unsafe\nname.md";
		const destination = `${getEnglishArticlesDir(editionDate)}/${canonicalFilename}`;

		try {
			await expect(
				persistPublicationArtifact(
					editionDate,
					destination,
					"# Synthetic fixture\n",
					{
						...metadata,
						contentType: "english-derivative",
						language: "en",
						canonicalFilename,
					},
					{ projectRoot },
				),
			).rejects.toThrow("Invalid publication destination");
			expect(existsSync(join(projectRoot, destination))).toBe(false);
		} finally {
			rmSync(projectRoot, { recursive: true, force: true });
		}
	});

	it("rejects metadata for a different edition", async () => {
		const destination = relative(
			process.cwd(),
			join(workspace, "publication.md"),
		);
		await expect(
			persistPublicationArtifact(
				"2099-01-02",
				destination,
				"# Test fixture\n",
				metadata,
			),
		).rejects.toThrow("Publication metadata does not match the edition");
	});
});
