/** Phase G — Knowledge Continuity Validation */

import { mkdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "path";
import { randomBytes, createHash } from "crypto";
import { fencedWrite } from "../write-fence.js";
import { ArchitecturePrinciplesRegisterSchema } from "../../architecture-principles/schema.js";
import { BookDeltaArtifactSchema } from "../../book-delta/schema.js";
import { computeObjectHash as computeBookDeltaObjectHash } from "../../book-delta/validate.js";
import { ThesaurusArtifactSchema } from "../../thesaurus/schema.js";
import { compareEnglishStrings } from "../../string-order.js";

interface ArtifactRef {
	path?: string;
	[key: string]: unknown;
}

interface KnowledgeContinuityResult {
	validationId: string;
	editionDate: string;
	editionId: string;
	thesaurus: {
		persisted: boolean;
		readbackValid: boolean;
		entryCount: number;
		contentHash: string;
	};
	architecturePrinciples: {
		persisted: boolean;
		readbackValid: boolean;
		principleCount: number;
		contentHash: string;
	};
	bookDelta: {
		persisted: boolean;
		readbackValid: boolean;
		proposalCount: number;
		contentHash: string;
	};
	historicalContinuity: {
		thesaurusContinuity: boolean;
		principlesContinuity: boolean;
		bookDeltaContinuity: boolean;
		details: string;
	};
	overallValid: boolean;
	validatedAt: string;
	validatedBy: string;
	contentHash: string;
}

interface PhaseGInput {
	editionDate: string;
	thesaurus?: ArtifactRef | string;
	"architecture-principles"?: ArtifactRef | string;
	"book-delta"?: ArtifactRef | string;
}

function readJsonArtifact(
	artifact: ArtifactRef | string | undefined,
): Record<string, unknown> | null {
	const path = typeof artifact === "string" ? artifact : artifact?.path;
	if (!path) return null;

	try {
		const value: unknown = JSON.parse(readFileSync(path, "utf-8"));
		return typeof value === "object" &&
			value !== null &&
			!Array.isArray(value)
			? (value as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function hashContent(content: string): string {
	return `sha256:${createHash("sha256").update(content, "utf-8").digest("hex")}`;
}

function isValidThesaurusArtifact(
	artifact: Record<string, unknown>,
	editionDate: string,
): boolean {
	const parsed = ThesaurusArtifactSchema.safeParse(artifact);
	if (!parsed.success) return false;
	if (parsed.data.editionDate && parsed.data.editionDate !== editionDate)
		return false;

	const {
		contentHash: _contentHash,
		previousVersionHash: _previousVersionHash,
		...payload
	} = artifact;
	const expectedHash = hashContent(
		JSON.stringify(
			payload,
			Object.keys(payload).sort(compareEnglishStrings),
		),
	);
	return parsed.data.contentHash === expectedHash;
}

function isValidPrinciplesRegister(
	artifact: Record<string, unknown>,
	editionDate: string,
): boolean {
	const parsed = ArchitecturePrinciplesRegisterSchema.safeParse(artifact);
	if (!parsed.success) return false;
	if (parsed.data.editionDate && parsed.data.editionDate !== editionDate)
		return false;

	const { contentHash: _contentHash, ...payload } = artifact;
	return (
		parsed.data.contentHash ===
		hashContent(JSON.stringify(payload, null, 2))
	);
}

async function isValidBookDeltaArtifact(
	artifact: Record<string, unknown>,
	editionDate: string,
): Promise<boolean> {
	const parsed = BookDeltaArtifactSchema.safeParse(artifact);
	if (!parsed.success) return false;
	if (parsed.data.editionDate && parsed.data.editionDate !== editionDate)
		return false;

	const { contentHash: _contentHash, ...payload } = artifact;
	return (
		parsed.data.contentHash === (await computeBookDeltaObjectHash(payload))
	);
}

/**
 * Validate Persistent Knowledge State & Historical Continuity (G04_VALIDATE_KNOWLEDGE_STATE).
 * Entry point for workflow stage G04.
 */
export async function validateKnowledgeState(input: PhaseGInput): Promise<any> {
	const editionDate = input.editionDate;

	// Load and validate thesaurus
	const thesaurusArtifact = readJsonArtifact(input["thesaurus"]);
	let thesaurusResult = {
		persisted: false,
		readbackValid: false,
		entryCount: 0,
		contentHash: "",
	};
	if (thesaurusArtifact) {
		const entries = thesaurusArtifact.entries;
		thesaurusResult = {
			persisted: true,
			readbackValid: isValidThesaurusArtifact(
				thesaurusArtifact,
				editionDate,
			),
			entryCount: Array.isArray(entries) ? entries.length : 0,
			contentHash:
				typeof thesaurusArtifact.contentHash === "string"
					? thesaurusArtifact.contentHash
					: "",
		};
	}

	// Load and validate architecture principles
	const archPrinciplesArtifact = readJsonArtifact(
		input["architecture-principles"],
	);
	let archPrinciplesResult = {
		persisted: false,
		readbackValid: false,
		principleCount: 0,
		contentHash: "",
	};
	if (archPrinciplesArtifact) {
		const principles = archPrinciplesArtifact.principles;
		archPrinciplesResult = {
			persisted: true,
			readbackValid: isValidPrinciplesRegister(
				archPrinciplesArtifact,
				editionDate,
			),
			principleCount: Array.isArray(principles) ? principles.length : 0,
			contentHash:
				typeof archPrinciplesArtifact.contentHash === "string"
					? archPrinciplesArtifact.contentHash
					: "",
		};
	}

	// Load and validate book delta
	const bookDeltaArtifact = readJsonArtifact(input["book-delta"]);
	let bookDeltaResult = {
		persisted: false,
		readbackValid: false,
		proposalCount: 0,
		contentHash: "",
	};
	if (bookDeltaArtifact) {
		const proposals = bookDeltaArtifact.proposals;
		bookDeltaResult = {
			persisted: true,
			readbackValid: await isValidBookDeltaArtifact(
				bookDeltaArtifact,
				editionDate,
			),
			proposalCount: Array.isArray(proposals) ? proposals.length : 0,
			contentHash:
				typeof bookDeltaArtifact.contentHash === "string"
					? bookDeltaArtifact.contentHash
					: "",
		};
	}

	// Check historical continuity
	const thesaurusContinuity =
		thesaurusResult.persisted && thesaurusResult.readbackValid;
	const principlesContinuity =
		archPrinciplesResult.persisted && archPrinciplesResult.readbackValid;
	const bookDeltaContinuity =
		bookDeltaResult.persisted && bookDeltaResult.readbackValid;

	const result: KnowledgeContinuityResult = {
		validationId: `kcv_${randomBytes(8).toString("hex")}`,
		editionDate,
		editionId: `edition_${editionDate}`,
		thesaurus: thesaurusResult,
		architecturePrinciples: archPrinciplesResult,
		bookDelta: bookDeltaResult,
		historicalContinuity: {
			thesaurusContinuity,
			principlesContinuity,
			bookDeltaContinuity,
			details: `Thesaurus: ${thesaurusContinuity ? "OK" : "FAIL"}, Principles: ${principlesContinuity ? "OK" : "FAIL"}, Book Delta: ${bookDeltaContinuity ? "OK" : "FAIL"}`,
		},
		overallValid:
			thesaurusContinuity && principlesContinuity && bookDeltaContinuity,
		validatedAt: new Date().toISOString(),
		validatedBy: "knowledge-continuity-validator",
		contentHash: `sha256:${createHash("sha256")
			.update(
				JSON.stringify({
					thesaurus: thesaurusResult,
					architecturePrinciples: archPrinciplesResult,
					bookDelta: bookDeltaResult,
				}),
			)
			.digest("hex")}`,
	};

	const outputPath = join(
		"data/quality/knowledge-continuity",
		`edition_${editionDate}_knowledge-continuity.json`,
	);
	await fencedWrite(async () => {
		mkdirSync(join(outputPath, ".."), { recursive: true });
		await writeFile(outputPath, JSON.stringify(result, null, 2), "utf-8");
	});
	if (!result.overallValid) {
		throw new Error(
			`Knowledge continuity validation failed: ${result.historicalContinuity.details}`,
		);
	}

	return {
		...result,
		outputArtifacts: [
			{
				artifactId: "knowledge-continuity-result",
				path: outputPath,
				description: "Persisted KnowledgeContinuityResult",
				required: true,
			},
		],
	};
}
