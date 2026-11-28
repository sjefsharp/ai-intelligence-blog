import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	ArchitecturePrinciplesRegisterSchema,
	ARCHITECTURE_PRINCIPLES_SCHEMA_VERSION,
} from "../../architecture-principles/schema.js";
import {
	BookDeltaArtifactSchema,
	BOOK_DELTA_SCHEMA_VERSION,
} from "../../book-delta/schema.js";
import { computeObjectHash as computeBookDeltaObjectHash } from "../../book-delta/validate.js";
import {
	THESAURUS_SCHEMA_VERSION,
	ThesaurusArtifactSchema,
} from "../../thesaurus/schema.js";
import { validateKnowledgeState } from "./phase-g.js";
import { claimEditionLock, withOwnedEditionLock } from "../edition-lock.js";
import { runWithEditionWriteFence } from "../write-fence.js";

const editionDate = "2099-01-02";
let originalCwd: string;
let workspace: string;

beforeEach(() => {
	originalCwd = process.cwd();
	workspace = mkdtempSync(join(tmpdir(), "phase-g-knowledge-state-"));
	process.chdir(workspace);
});

afterEach(() => {
	process.chdir(originalCwd);
	rmSync(workspace, { recursive: true, force: true });
});

function writeRegister(path: string, contents: object): string {
	const fullPath = join(workspace, path);
	mkdirSync(join(fullPath, ".."), { recursive: true });
	writeFileSync(fullPath, JSON.stringify(contents));
	return fullPath;
}

function sha256(content: string): string {
	return `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`;
}

function computeThesaurusHash(record: Record<string, unknown>): string {
	const {
		contentHash: _contentHash,
		previousVersionHash: _previousVersionHash,
		...payload
	} = record;
	return sha256(JSON.stringify(payload, Object.keys(payload).sort()));
}

function computePrinciplesHash(record: Record<string, unknown>): string {
	const { contentHash: _contentHash, ...payload } = record;
	return sha256(JSON.stringify(payload, null, 2));
}

async function computeBookDeltaHash(
	record: Record<string, unknown>,
): Promise<string> {
	const { contentHash: _contentHash, ...payload } = record;
	return computeBookDeltaObjectHash(payload);
}

async function createRegisterPaths() {
	const thesaurus: Record<string, unknown> = {
		artifactId: "thesart_0123456789abcdef",
		schemaVersion: THESAURUS_SCHEMA_VERSION,
		editionDate,
		generatedAt: "2099-01-02T05:00:00.000Z",
		generatedBy: "phase-g-test",
		entries: [],
		contentHash: "",
		previousVersionHash: null,
		stats: {
			totalEntries: 0,
			byLifecycleStatus: {
				CANDIDATE: 0,
				VERIFIED: 0,
				ESTABLISHED: 0,
				REVISED: 0,
				DEPRECATED: 0,
				SUPERSEDED: 0,
			},
			byDomain: {},
			verifiedEntries: 0,
			establishedEntries: 0,
			candidateEntries: 0,
			deprecatedEntries: 0,
			supersededEntries: 0,
			bilingualEntries: 0,
			entriesWithRelationships: 0,
		},
		validationResults: [],
	};
	thesaurus.contentHash = computeThesaurusHash(thesaurus);
	ThesaurusArtifactSchema.parse(thesaurus);

	const principles: Record<string, unknown> = {
		artifactId: "apr_0123456789abcdef",
		schemaVersion: ARCHITECTURE_PRINCIPLES_SCHEMA_VERSION,
		editionDate,
		generatedAt: "2099-01-02T05:00:00.000Z",
		generatedBy: "phase-g-test",
		principles: [],
		contentHash: "",
		stats: {
			totalPrinciples: 0,
			byLifecycleStatus: {
				CANDIDATE: 0,
				ESTABLISHED: 0,
				REVISED: 0,
				SUPERSEDED: 0,
			},
			byDomain: {},
			candidatePrinciples: 0,
			establishedPrinciples: 0,
			revisedPrinciples: 0,
			supersededPrinciples: 0,
			principlesWithTestableConsequences: 0,
			principlesWithStandardsAlignment: 0,
			crossReferences: 0,
		},
		validationResults: [],
	};
	principles.contentHash = computePrinciplesHash(principles);
	ArchitecturePrinciplesRegisterSchema.parse(principles);

	const bookDelta: Record<string, unknown> = {
		artifactId: "bdart_0123456789abcdef",
		schemaVersion: BOOK_DELTA_SCHEMA_VERSION,
		editionDate,
		generatedAt: "2099-01-02T05:00:00.000Z",
		generatedBy: "phase-g-test",
		proposals: [],
		contentHash: "",
		stats: {
			totalProposals: 0,
			byCategory: {
				ADD: 0,
				REFINE: 0,
				CORRECT: 0,
				EXTEND: 0,
				RESTRUCTURE: 0,
				DEPRECATE: 0,
				NONE: 0,
			},
			byLifecycleStatus: {
				CANDIDATE: 0,
				READY_FOR_REVIEW: 0,
				APPROVED: 0,
				REJECTED: 0,
				SUPERSEDED: 0,
				IMPLEMENTED: 0,
				VALIDATED: 0,
			},
			byDomain: {},
			candidateProposals: 0,
			readyForReviewProposals: 0,
			approvedProposals: 0,
			rejectedProposals: 0,
			supersededProposals: 0,
			implementedProposals: 0,
			validatedProposals: 0,
			noneProposals: 0,
			proposalsWithTargetDocument: 0,
			proposalsWithoutTargetDocument: 0,
			uniqueProposals: 0,
			strengtheningProposals: 0,
			supersedingProposals: 0,
		},
		validationResults: [],
	};
	bookDelta.contentHash = await computeBookDeltaHash(bookDelta);
	BookDeltaArtifactSchema.parse(bookDelta);

	return {
		thesaurus: writeRegister(
			"data/thesaurus/artifacts/thesart_test.json",
			thesaurus,
		),
		principles: writeRegister(
			"data/architecture-principles/architecture-principles.json",
			principles,
		),
		bookDelta: writeRegister(
			`data/book-delta/${editionDate}/book-delta-artifact.json`,
			bookDelta,
		),
	};
}

describe("Phase G knowledge continuity", () => {
	it("loads each register from the path strings supplied by the workflow engine", async () => {
		const registerPaths = await createRegisterPaths();

		const result = await validateKnowledgeState({
			editionDate,
			thesaurus: registerPaths.thesaurus,
			"architecture-principles": registerPaths.principles,
			"book-delta": registerPaths.bookDelta,
		});

		expect(result.thesaurus.persisted).toBe(true);
		expect(result.architecturePrinciples.persisted).toBe(true);
		expect(result.bookDelta.persisted).toBe(true);
		expect(result.overallValid).toBe(true);
	});

	it("persists the continuity result as a concrete workflow artifact", async () => {
		const registerPaths = await createRegisterPaths();
		const result = await validateKnowledgeState({
			editionDate,
			thesaurus: registerPaths.thesaurus,
			"architecture-principles": registerPaths.principles,
			"book-delta": registerPaths.bookDelta,
		});

		const [artifact] = result.outputArtifacts;
		const persistedResult = JSON.parse(readFileSync(artifact.path, "utf8"));

		expect(artifact.artifactId).toBe("knowledge-continuity-result");
		expect(persistedResult).toMatchObject({
			validationId: result.validationId,
			editionDate,
			overallValid: true,
		});
	});

	it("does not persist a result after its lock owner is replaced", async () => {
		const registerPaths = await createRegisterPaths();
		const editionId = `edition_${editionDate}`;
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);
		const outputPath = join(
			workspace,
			"data/quality/knowledge-continuity",
			`edition_${editionDate}_knowledge-continuity.json`,
		);

		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() =>
					validateKnowledgeState({
						editionDate,
						thesaurus: registerPaths.thesaurus,
						"architecture-principles": registerPaths.principles,
						"book-delta": registerPaths.bookDelta,
					}),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");

		expect(existsSync(outputPath)).toBe(false);
		expect(
			existsSync(join(workspace, "data/quality/knowledge-continuity")),
		).toBe(false);
	});

	it("rejects schema-incomplete knowledge registers", async () => {
		const registerPaths = await createRegisterPaths();
		const thesaurus = JSON.parse(
			readFileSync(registerPaths.thesaurus, "utf8"),
		) as Record<string, unknown>;
		thesaurus.entries = [{ entryId: "term_test" }];
		thesaurus.contentHash = computeThesaurusHash(thesaurus);
		writeFileSync(registerPaths.thesaurus, JSON.stringify(thesaurus));

		const principles = JSON.parse(
			readFileSync(registerPaths.principles, "utf8"),
		) as Record<string, unknown>;
		principles.principles = [{ principleId: "AP-001" }];
		principles.contentHash = computePrinciplesHash(principles);
		writeFileSync(registerPaths.principles, JSON.stringify(principles));

		const bookDelta = JSON.parse(
			readFileSync(registerPaths.bookDelta, "utf8"),
		) as Record<string, unknown>;
		bookDelta.proposals = [{ proposalId: "bdp_0123456789abcdef" }];
		bookDelta.contentHash = await computeBookDeltaHash(bookDelta);
		writeFileSync(registerPaths.bookDelta, JSON.stringify(bookDelta));

		await expect(
			validateKnowledgeState({
				editionDate,
				thesaurus: registerPaths.thesaurus,
				"architecture-principles": registerPaths.principles,
				"book-delta": registerPaths.bookDelta,
			}),
		).rejects.toThrow("Knowledge continuity validation failed");
		const persistedResult = JSON.parse(
			readFileSync(
				join(
					"data/quality/knowledge-continuity",
					`edition_${editionDate}_knowledge-continuity.json`,
				),
				"utf8",
			),
		);
		expect(persistedResult.thesaurus.readbackValid).toBe(false);
		expect(persistedResult.architecturePrinciples.readbackValid).toBe(
			false,
		);
		expect(persistedResult.bookDelta.readbackValid).toBe(false);
		expect(persistedResult.overallValid).toBe(false);
	});

	it("rejects registers whose persisted hashes do not match their content", async () => {
		const cases = [
			{ pathKey: "thesaurus", resultKey: "thesaurus" },
			{ pathKey: "principles", resultKey: "architecturePrinciples" },
			{ pathKey: "bookDelta", resultKey: "bookDelta" },
		] as const;

		for (const testCase of cases) {
			const registerPaths = await createRegisterPaths();
			const registerPath = registerPaths[testCase.pathKey];
			const register = JSON.parse(
				readFileSync(registerPath, "utf8"),
			) as Record<string, unknown>;
			register.generatedBy = "tampered-after-persist";
			writeFileSync(registerPath, JSON.stringify(register));

			await expect(
				validateKnowledgeState({
					editionDate,
					thesaurus: registerPaths.thesaurus,
					"architecture-principles": registerPaths.principles,
					"book-delta": registerPaths.bookDelta,
				}),
			).rejects.toThrow("Knowledge continuity validation failed");
			const persistedResult = JSON.parse(
				readFileSync(
					join(
						"data/quality/knowledge-continuity",
						`edition_${editionDate}_knowledge-continuity.json`,
					),
					"utf8",
				),
			);

			expect(persistedResult[testCase.resultKey].readbackValid).toBe(
				false,
			);
			expect(persistedResult.overallValid).toBe(false);
		}
	});
});
