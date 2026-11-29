/**
 * Book Delta — Engine Integration Tests
 *
 * These tests execute the deterministic Book Delta engine end to end against
 * synthetic fixtures and the repository's representative fact dossier. They
 * verify proposal creation, persistence, independent readback, NONE outcomes,
 * historical deduplication, blocked reintroduction, target-document handling,
 * approval boundaries, research-audit rendering and K-gate evidence loading.
 *
 * All fixtures are synthetic test data. No real daily edition is generated and
 * no canonical knowledge register is modified: every run is isolated in a
 * temporary BOOK_DELTA_DATA_DIR.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	CanonicalFactDossierSchema,
	type CanonicalFactDossier,
	type CanonicalCandidate,
	type ConsolidatedClaim,
} from "../fact-dossier/schema.js";
import { BookDeltaEngine, type BookDeltaEngineConfig } from "./engine.js";
import { evaluateBookDelta, loadThesaurusEntries } from "./evaluate.js";
import {
	BookDeltaArtifactSchema,
	BookDeltaEvaluationResultSchema,
	BookDeltaKnowledgeContinuityResultSchema,
} from "./schema.js";
import {
	checkBookDeltaArtifactsExist,
	getEvaluationResultPath,
	listBookDeltaProposals,
	listBookDeltaEditions,
	persistBookDeltaProposal,
	readAllProposalsAcrossEditions,
	readBookDeltaArtifact,
	readBookDeltaEvaluationResult,
	readBookDeltaKnowledgeContinuityResult,
} from "./store.js";
import { renderBookDeltaAuditSection } from "./audit-renderer.js";
import { loadKnowledgeContinuityEvidence } from "../publication-acceptance/knowledge-continuity-evidence.js";
import {
	computeContentHash,
	generateArtifactId,
} from "../publication/metadata.js";
import {
	getListeningNarrativePath,
	getNewsletterPath,
	getResearchAuditPath,
} from "../publication/paths.js";
import {
	PUBLICATION_SCHEMA_VERSION,
	PublicationMetadataSchema,
} from "../publication/schema.js";
import { getStageById } from "../workflow-orchestrator/graph.js";
import { WorkflowOrchestrator } from "../workflow-orchestrator/engine.js";
import {
	ArtifactRefSchema,
	CliOptionsSchema,
	type EditionContext,
} from "../workflow-orchestrator/schema.js";

const MODULE_DIR = fileURLToPath(new URL(".", import.meta.url));
const PROJECT_ROOT = join(MODULE_DIR, "..", "..", "..");
const EDITION_DATE = "2025-01-15";

/** Representative dossier shipped with the repository (synthetic research data). */
const BASE_DOSSIER = CanonicalFactDossierSchema.parse(
	JSON.parse(
		readFileSync(
			join(
				PROJECT_ROOT,
				"data",
				"fact-dossiers",
				`edition_${EDITION_DATE}.json`,
			),
			"utf8",
		),
	),
);

/**
 * Canonical thesaurus entries loaded from the repository artifact. This
 * regression-tests that the persistent thesaurus artifact validates against
 * the canonical TerminologyEntrySchema and is actually consultable.
 */
const THESAURUS_ENTRIES = loadThesaurusEntries(
	join(
		PROJECT_ROOT,
		"data",
		"thesaurus",
		"artifacts",
		"thesart_a1b2c3d4e5f67890.json",
	),
);

// ============================================================================
// Fixture helpers
// ============================================================================

/** Clone the representative candidate so every required field stays valid. */
function makeCandidate(
	overrides: Partial<CanonicalCandidate> = {},
): CanonicalCandidate {
	const source = BASE_DOSSIER.candidates[1];
	return {
		...source,
		candidateId: "cand_0000000000000002",
		editionId: `edition_${EDITION_DATE}`,
		editionDate: EDITION_DATE,
		claims: [makeClaim()],
		...overrides,
	};
}

/** Clone the representative consolidated claim. */
function makeClaim(
	overrides: Partial<ConsolidatedClaim> = {},
): ConsolidatedClaim {
	return {
		...BASE_DOSSIER.candidates[1].claims[0],
		claimId: "claim_0000000000000002",
		candidateId: "cand_0000000000000002",
		...overrides,
	};
}

/** Build a minimal dossier around synthetic candidates. */
function makeDossier(candidates: CanonicalCandidate[]): CanonicalFactDossier {
	return {
		...BASE_DOSSIER,
		editionId: `edition_${EDITION_DATE}`,
		editionDate: EDITION_DATE,
		candidates,
	};
}

/** A finding with enduring educational value and no project-local target. */
function enduringCandidate(statement: string): CanonicalCandidate {
	return makeCandidate({
		factualHeadline: statement,
		exactStatement: statement,
		researchDomains: ["models-inference-scientific"],
		technologies: [],
		claims: [
			makeClaim({
				claimStatement: statement,
				claimType: "scientific-research",
				evidenceClassification: "RESEARCH_FINDING",
				confidence: 0.9,
				verificationStatus: "verified",
				verificationLevel: "L2",
				limitingEvidence: [],
			}),
		],
	});
}

function makeEngine(
	dossier: CanonicalFactDossier,
	overrides: Partial<BookDeltaEngineConfig> = {},
): BookDeltaEngine {
	return new BookDeltaEngine({
		editionDate: EDITION_DATE,
		factDossier: dossier,
		thesaurusEntries: [],
		architecturePrinciples: [],
		enableModelAssistedDiscovery: false,
		enableTargetDocumentInspection: true,
		minConfidenceForProposal: 0.65,
		maxProposalsPerEdition: 10,
		...overrides,
	});
}

// ============================================================================
// Isolated temporary persistence
// ============================================================================

let tempDir: string;

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "book-delta-engine-test-"));
	// The engine treats BOOK_DELTA_DATA_DIR as the Book Delta root; the K gate
	// treats dataRoot as the project data root (it appends book-delta/<edition>).
	process.env.BOOK_DELTA_DATA_DIR = join(tempDir, "book-delta");
});

afterEach(() => {
	delete process.env.BOOK_DELTA_DATA_DIR;
	rmSync(tempDir, { recursive: true, force: true });
});

function writeFixtureIfMissing(
	fixturePath: string,
	write = (path: string, content: string): void =>
		writeFileSync(path, content, { encoding: "utf8", flag: "wx" }),
): void {
	try {
		write(fixturePath, "{}\n");
	} catch (error) {
		if (
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			error.code === "EEXIST"
		)
			return;
		throw error;
	}
}

describe("workflow artifact fixture creation", () => {
	it("preserves a fixture created by a competing writer", () => {
		const fixturePath = join(tempDir, "racing-fixture.json");
		const competingContent = "created by another writer\n";
		const competingWriter = (path: string, content: string): void => {
			writeFileSync(path, competingContent);
			writeFileSync(path, content, { encoding: "utf8", flag: "wx" });
		};

		expect(() =>
			writeFixtureIfMissing(fixturePath, competingWriter),
		).not.toThrow();
		expect(readFileSync(fixturePath, "utf8")).toBe(competingContent);
	});
});

describe("Book Delta edition listing", () => {
	it("returns valid edition directories in ascending date order", async () => {
		const editionDates = [
			"2099-01-02",
			"2025-10-01",
			"2026-02-28",
			"2025-01-15",
		];

		for (const editionDate of editionDates) {
			mkdirSync(join(tempDir, "book-delta", editionDate), {
				recursive: true,
			});
		}
		mkdirSync(join(tempDir, "book-delta", "not-an-edition"));

		expect(await listBookDeltaEditions()).toEqual([
			"2025-01-15",
			"2025-10-01",
			"2026-02-28",
			"2099-01-02",
		]);
	});
});

describe("Book Delta proposal listing", () => {
	it("returns proposal identifiers in stable ascending order", async () => {
		const proposalDirectory = join(tempDir, "book-delta", EDITION_DATE);
		mkdirSync(proposalDirectory, { recursive: true });
		writeFileSync(
			join(proposalDirectory, "bdp_ffffffffffffffff.json"),
			"{}",
		);
		writeFileSync(
			join(proposalDirectory, "bdp_0000000000000000.json"),
			"{}",
		);

		expect(await listBookDeltaProposals(EDITION_DATE)).toEqual([
			"bdp_0000000000000000",
			"bdp_ffffffffffffffff",
		]);
	});
});

// ============================================================================
// Proposal creation, persistence and readback
// ============================================================================

describe("Book Delta engine — proposal creation and persistence", () => {
	it("creates a CANDIDATE proposal, persists it and verifies independent readback", async () => {
		const statement =
			"Xylophonist misconception persists in routing literature.";
		const engine = makeEngine(makeDossier([enduringCandidate(statement)]));

		const result = await engine.run();

		expect(result.proposals).toHaveLength(1);
		const proposal = result.proposals[0];
		expect(proposal.category).not.toBe("NONE");
		expect(proposal.lifecycleStatus).toBe("CANDIDATE");
		expect(proposal.supportingClaimIds).toContain("claim_0000000000000002");
		expect(proposal.originalSources.length).toBeGreaterThan(0);
		expect(proposal.acceptanceCriteria.length).toBeGreaterThan(0);
		expect(proposal.schemaVersion).toBe("1.0.0");

		// The engine never grants approval, implementation or validation.
		expect(proposal.lifecycleStatus).not.toBe("APPROVED");
		expect(proposal.lifecycleStatus).not.toBe("IMPLEMENTED");
		expect(proposal.lifecycleStatus).not.toBe("VALIDATED");

		// Artifact and evaluation results validate against their schemas.
		expect(() =>
			BookDeltaArtifactSchema.parse(result.artifact),
		).not.toThrow();
		expect(() =>
			BookDeltaEvaluationResultSchema.parse(result.evaluationResult),
		).not.toThrow();
		expect(() =>
			BookDeltaKnowledgeContinuityResultSchema.parse(
				result.knowledgeContinuityResult,
			),
		).not.toThrow();

		expect(result.evaluationResult.evaluationPerformed).toBe(true);
		expect(result.evaluationResult.persistenceSucceeded).toBe(true);
		expect(result.evaluationResult.readbackSucceeded).toBe(true);
		expect(result.evaluationResult.noChangeDecisions).toBe(0);
		expect(result.knowledgeContinuityResult.gateStatus).toBe("PASS");
		expect(result.knowledgeContinuityResult.editionId).toBe(
			`edition_${EDITION_DATE}`,
		);
		expect(result.knowledgeContinuityResult.editionDate).toBe(EDITION_DATE);

		// Files exist on disk and read back through the store.
		const existence = await checkBookDeltaArtifactsExist(EDITION_DATE);
		expect(existence.artifactExists).toBe(true);
		expect(existence.evaluationExists).toBe(true);
		expect(existence.knowledgeContinuityExists).toBe(true);
		expect(existence.proposalCount).toBe(1);

		const storedArtifact = await readBookDeltaArtifact(EDITION_DATE);
		expect(storedArtifact.proposals.map((p) => p.proposalId)).toContain(
			proposal.proposalId,
		);

		const storedEvaluation =
			await readBookDeltaEvaluationResult(EDITION_DATE);
		expect(storedEvaluation.newProposals).toContain(proposal.proposalId);

		const storedContinuity =
			await readBookDeltaKnowledgeContinuityResult(EDITION_DATE);
		expect(storedContinuity.gateStatus).toBe("PASS");
	});

	it("records the approval-boundary validation rule as passed", async () => {
		const engine = makeEngine(
			makeDossier([
				enduringCandidate(
					"Xylophonist misconception persists in routing literature.",
				),
			]),
		);
		const result = await engine.run();

		const rule = result.artifact.validationResults.find(
			(r) => r.rule === "approval-boundary",
		);
		expect(rule?.passed).toBe(true);
	});

	it("rejects a persisted evaluation from a different edition at the requested path", async () => {
		await makeEngine(makeDossier([])).run();
		const evaluation = await readBookDeltaEvaluationResult(EDITION_DATE);
		writeFileSync(
			getEvaluationResultPath(EDITION_DATE),
			JSON.stringify({ ...evaluation, editionId: "edition_2025-01-16" }),
		);
		await expect(
			readBookDeltaEvaluationResult(EDITION_DATE),
		).rejects.toThrow(
			"Book Delta evaluation does not match edition 2025-01-15",
		);
	});

	it("consults the thesaurus without raising a ReferenceError and records the claim reference", async () => {
		// The claim contains "Agent", which matches the representative thesaurus
		// entry. This exercises the terminology-reference code path.
		const statement = "Agent misconception persists in routing literature.";
		const engine = makeEngine(makeDossier([enduringCandidate(statement)]), {
			thesaurusEntries: THESAURUS_ENTRIES,
		});

		const result = await engine.run();

		expect(THESAURUS_ENTRIES.length).toBe(1);
		expect(result.proposals).toHaveLength(1);
		const terminology = result.proposals[0].terminologyReferences;
		expect(terminology.length).toBeGreaterThan(0);
		expect(terminology[0].entryId).toBe("thes_a1b2c3d4e5f67890");
		expect(terminology[0].note).toContain("claim_0000000000000002");
	});
});

// ============================================================================
// NONE outcome
// ============================================================================

describe("Book Delta engine — explicit NONE outcome", () => {
	it("records NONE when no finding has enduring educational value", async () => {
		const transient = makeCandidate({
			factualHeadline:
				"Vendor announces new software release version 2.3.1 now available",
			exactStatement:
				"Vendor announces new software release version 2.3.1 now available",
			researchDomains: ["cross-cutting"],
			claims: [
				makeClaim({
					claimStatement:
						"Vendor announces new software release version 2.3.1 now available",
					claimType: "software-release",
					evidenceClassification: "VENDOR_CLAIM",
					confidence: 0.9,
					verificationStatus: "verified",
					verificationLevel: "L2",
				}),
			],
		});

		const engine = makeEngine(makeDossier([transient]));
		const result = await engine.run();

		expect(result.proposals).toHaveLength(1);
		expect(result.proposals[0].category).toBe("NONE");
		expect(result.evaluationResult.noChangeDecisions).toBe(1);
		expect(result.evaluationResult.newProposals).toHaveLength(0);
		expect(
			result.evaluationResult.duplicateProposalsIdentified,
		).toHaveLength(0);
		expect(result.knowledgeContinuityResult.gateStatus).toBe("PASS");
		expect(result.knowledgeContinuityResult.evaluationRan).toBe(true);
	});

	it("renders a NONE outcome distinctly from a non-executed assessment", () => {
		const noneLines = renderBookDeltaAuditSection(EDITION_DATE, {
			editionId: `edition_${EDITION_DATE}`,
			editionDate: EDITION_DATE,
			evaluatedAt: new Date().toISOString(),
			evaluatedBy: "test",
			evaluationPerformed: true,
			factDossierConsidered: true,
			thesaurusConsulted: false,
			architecturePrinciplesConsulted: false,
			historicalProposalsInspected: true,
			targetDocumentsInspected: false,
			newProposals: [],
			updatedHistoricalProposals: [],
			duplicateProposalsIdentified: [],
			noChangeDecisions: 1,
			unresolvedEvidenceGaps: [],
			targetDocumentAccessLimitations: [],
			reviewRequirements: [],
			persistenceSucceeded: true,
			readbackSucceeded: true,
			inferenceUsed: false,
		});

		const notExecutedLines = renderBookDeltaAuditSection(
			EDITION_DATE,
			null,
		);

		expect(noneLines.join("\n")).toContain("NONE");
		expect(notExecutedLines.join("\n")).toContain("NIET UITGEVOERD");
		expect(notExecutedLines.join("\n")).toContain("NONE-resultaat");
	});

	it("renders proposal identifiers when proposals were produced", async () => {
		const engine = makeEngine(
			makeDossier([
				enduringCandidate(
					"Xylophonist misconception persists in routing literature.",
				),
			]),
		);
		const result = await engine.run();

		const lines = renderBookDeltaAuditSection(
			EDITION_DATE,
			result.evaluationResult,
		).join("\n");
		expect(lines).toContain("UITGEVOERD");
		for (const proposalId of result.evaluationResult.newProposals) {
			expect(lines).toContain(proposalId);
		}
	});
});

// ============================================================================
// Historical deduplication and proposal continuity
// ============================================================================

describe("Book Delta engine — historical continuity", () => {
	it("keeps one stable proposal identifier across editions and strengthens it instead of duplicating", async () => {
		const statement =
			"Xylophonist misconception persists in routing literature.";
		const first = await makeEngine(
			makeDossier([enduringCandidate(statement)]),
		).run();
		const proposalId = first.proposals[0].proposalId;

		// A later edition adds a second verified claim to the same concept.
		const strengthenedCandidate = enduringCandidate(statement);
		strengthenedCandidate.claims = [
			...strengthenedCandidate.claims,
			{
				...strengthenedCandidate.claims[0],
				claimId: "claim_0000000000000003",
			},
		];
		const second = await makeEngine(
			makeDossier([strengthenedCandidate]),
		).run();

		expect(second.proposals[0].proposalId).toBe(proposalId);
		expect(second.evaluationResult.newProposals).not.toContain(proposalId);
		expect(second.evaluationResult.updatedHistoricalProposals).toContain(
			proposalId,
		);

		const all = await readAllProposalsAcrossEditions();
		const matching = all.filter((p) => p.proposalId === proposalId);
		expect(matching).toHaveLength(1);
		expect(matching[0].supportingClaimIds).toHaveLength(2);
		expect(matching[0].revisionHistory.length).toBe(1);

		const existence = await checkBookDeltaArtifactsExist(EDITION_DATE);
		expect(existence.proposalCount).toBe(1);
	});

	it("blocks silent reintroduction of a rejected proposal without new justification", async () => {
		const statement =
			"Xylophonist misconception persists in routing literature.";
		const first = await makeEngine(
			makeDossier([enduringCandidate(statement)]),
		).run();
		const proposalId = first.proposals[0].proposalId;

		// Simulate a human review decision: the proposal is rejected.
		const rejected: (typeof first.proposals)[0] = {
			...first.proposals[0],
			lifecycleStatus: "REJECTED",
			updatedAt: new Date(Date.now() + 1000).toISOString(),
		};
		await persistBookDeltaProposal(EDITION_DATE, rejected);

		const second = await makeEngine(
			makeDossier([enduringCandidate(statement)]),
		).run();

		expect(second.evaluationResult.newProposals).not.toContain(proposalId);
		expect(
			second.evaluationResult.unresolvedEvidenceGaps.some((gap) =>
				gap.includes("rejected proposal"),
			),
		).toBe(true);
		expect(
			second.evaluationResult.unresolvedEvidenceGaps.some((gap) =>
				gap.includes(
					"reintroduced without documented new justification",
				),
			),
		).toBe(true);
	});
});

// ============================================================================
// Target document handling
// ============================================================================

describe("Book Delta engine — target document handling", () => {
	it("leaves an unmatched destination explicitly unidentified and performs no comparison", async () => {
		const engine = makeEngine(
			makeDossier([
				enduringCandidate(
					"Xylophonist misconception persists in routing literature.",
				),
			]),
		);
		const result = await engine.run();

		const target = result.proposals[0].targetDocument!;
		expect(target.accessibility).toBe("unidentified");
		expect(target.comparisonPerformed).toBe(false);
		expect(target.comparisonResult).toBe("not-performed");
		expect(target.accessNote).toContain(
			"no comparison with existing material was performed",
		);
	});

	it("marks a lexical match as accessed but never confirms a defect from string matching alone", async () => {
		// "Historical regression" is present in docs/historical-regression.md.
		const engine = makeEngine(
			makeDossier([
				enduringCandidate(
					"Historical regression research improves editorial selection outcomes.",
				),
			]),
		);
		const result = await engine.run();

		const target = result.proposals[0].targetDocument!;
		expect(target.accessibility).toBe("accessed");
		expect(target.comparisonPerformed).toBe(true);
		expect(target.comparisonResult).toBe("inconclusive");
		expect(target.accessNote).toContain(
			"semantic coverage was not established",
		);
	});

	it("reports an explicitly disabled inspection without claiming a comparison", async () => {
		const engine = makeEngine(
			makeDossier([
				enduringCandidate(
					"Xylophonist misconception persists in routing literature.",
				),
			]),
			{
				enableTargetDocumentInspection: false,
			},
		);
		const result = await engine.run();

		const target = result.proposals[0].targetDocument!;
		expect(target.accessibility).toBe("unidentified");
		expect(target.comparisonPerformed).toBe(false);
		expect(target.accessNote).toContain("disabled by configuration");
	});
});

// ============================================================================
// Failure and interruption states
// ============================================================================

describe("Book Delta engine — failure states", () => {
	it("rejects when persistence cannot complete", async () => {
		// Replace the data root with a regular file so atomic writes fail.
		const blockedPath = join(tempDir, "not-a-directory");
		writeFileSync(blockedPath, "blocked", "utf8");
		process.env.BOOK_DELTA_DATA_DIR = blockedPath;

		const engine = makeEngine(
			makeDossier([
				enduringCandidate(
					"Xylophonist misconception persists in routing literature.",
				),
			]),
		);
		await expect(engine.run()).rejects.toThrow();
	});
});

// ============================================================================
// Knowledge-continuity gate integration
// ============================================================================

describe("Book Delta engine — knowledge continuity evidence", () => {
	it("records the persisted Book Delta evaluation in the audit during H01 assembly", async () => {
		const dossier = makeDossier([]);
		await makeEngine(dossier).run();
		const originalCwd = process.cwd();
		let workflow: WorkflowOrchestrator | undefined;
		try {
			process.chdir(tempDir);
			const dossierPath = `data/fact-dossiers/edition_${EDITION_DATE}.json`;
			mkdirSync(dirname(dossierPath), { recursive: true });
			writeFileSync(dossierPath, JSON.stringify(dossier));
			const auditPath = getResearchAuditPath(EDITION_DATE);
			mkdirSync(dirname(auditPath), { recursive: true });
			const docs = [
				[
					getNewsletterPath(EDITION_DATE),
					"newsletter",
					"# Synthetic newsletter\n",
				],
				[
					getListeningNarrativePath(EDITION_DATE),
					"listening-narrative",
					"# Synthetic listening narrative\n",
				],
				[
					auditPath,
					"research-audit",
					[
						"# Synthetic audit",
						"",
						...renderBookDeltaAuditSection(EDITION_DATE, null),
					].join("\n"),
				],
			] as const;
			for (const [path, contentType, content] of docs) {
				writeFileSync(path, content);
				writeFileSync(
					`${path}.meta.json`,
					JSON.stringify(
						PublicationMetadataSchema.parse({
							artifactId: generateArtifactId(),
							editionId: `edition_${EDITION_DATE}`,
							editionDate: EDITION_DATE,
							contentType,
							canonicalFilename: basename(path),
							language: "nl",
							title: "Synthetic fixture",
							description: "Test data only",
							publicationTimestamp: `${EDITION_DATE}T05:00:00Z`,
							lifecycleStatus: "DRAFT",
							validationStatus: "pending",
							sourceReferences: [],
							claimReferences: [],
							topics: [],
							organizations: [],
							validationResults: [],
							relatedVariants: [],
							schemaVersion: PUBLICATION_SCHEMA_VERSION,
						}),
					),
				);
			}
			const initialAudit = readFileSync(auditPath);
			const load = () =>
				loadKnowledgeContinuityEvidence(EDITION_DATE, {
					dataRoot: tempDir,
				});
			expect(load()?.result.bookDeltaResultsRecorded).toBe(false);
			const stage = getStageById("wfs_h01_assemble_canonical_documents");
			if (!stage) throw new Error("H01 is not registered");
			workflow = new WorkflowOrchestrator(
				CliOptionsSchema.parse({ mode: "EXECUTE", outputDir: tempDir }),
			);
			const editionId = `edition_${EDITION_DATE}`;
			const editionContext: EditionContext = {
				editionId,
				editionDate: EDITION_DATE,
				timezone: "Europe/Amsterdam",
				reportingWindow: {
					start: "2025-01-14T05:00:00+01:00",
					end: "2025-01-15T05:00:00+01:00",
					startZoned: "2025-01-14T05:00:00+01:00[Europe/Amsterdam]",
					endZoned: "2025-01-15T05:00:00+01:00[Europe/Amsterdam]",
					durationHours: 24,
				},
				windowResolvedAt: "2025-01-15T04:00:00Z",
			};
			await workflow.acquireLock(editionContext);
			const manifest = await workflow.createManifest(editionContext);
			// This isolated stage test does not execute the upstream stages.
			for (const dependency of stage.dependencies.filter(
				(dep) => dep.required,
			)) {
				const record = manifest.stages.find(
					(entry) => entry.stageId === dependency.stageId,
				);
				if (!record)
					throw new Error(
						`Missing fixture stage ${dependency.stageId}`,
					);
				record.state = "SUCCEEDED";
			}
			for (const requiredInput of stage.inputContract.requiredArtifacts) {
				const contractPath = requiredInput.path.replaceAll(
					"{edition}",
					EDITION_DATE,
				);
				if (contractPath.startsWith("memory://")) continue;
				if (contractPath.endsWith("/")) {
					mkdirSync(contractPath, { recursive: true });
					writeFileSync(
						join(contractPath, "test-fixture.json"),
						"{}\n",
					);
					continue;
				}
				const fixturePath = contractPath.replaceAll(
					"*",
					"test-fixture",
				);
				mkdirSync(dirname(fixturePath), { recursive: true });
				writeFixtureIfMissing(fixturePath);
				const dependency = stage.dependencies.find((candidate) =>
					getStageById(
						candidate.stageId,
					)?.outputContract.producedArtifacts.some(
						(artifact) =>
							artifact.artifactId === requiredInput.artifactId,
					),
				);
				if (!dependency)
					throw new Error(
						`Missing producer for fixture ${requiredInput.artifactId}`,
					);
				const record = manifest.stages.find(
					(entry) => entry.stageId === dependency.stageId,
				);
				if (!record)
					throw new Error(
						`Missing fixture stage ${dependency.stageId}`,
					);
				record.outputArtifacts = [
					...record.outputArtifacts.filter(
						(artifact) =>
							artifact.artifactId !== requiredInput.artifactId,
					),
					{
						artifactId: requiredInput.artifactId,
						path: fixturePath,
						required: true,
					},
				];
				record.outputHashes = {
					...record.outputHashes,
					[requiredInput.artifactId]: computeContentHash(
						readFileSync(fixturePath, "utf8"),
					),
				};
			}
			const result = await workflow.executeStage(stage);
			expect(result.state).toBe("SUCCEEDED");
			for (const requiredInput of stage.inputContract.requiredArtifacts) {
				if (requiredInput.path.startsWith("memory://")) continue;
				const boundInput = result.inputArtifacts.find(
					(input) => input.artifactId === requiredInput.artifactId,
				);
				expect(boundInput).toBeDefined();
				expect(boundInput?.contentHash).toBe(
					result.inputHashes[requiredInput.artifactId],
				);
				if (requiredInput.path.includes("*"))
					expect(boundInput?.path).not.toContain("*");
			}
			const saved = await workflow.loadManifest(editionId);
			const savedStage = saved?.stages.find(
				(entry) => entry.stageId === stage.stageId,
			);
			expect(savedStage?.outputArtifacts).toEqual(result.outputArtifacts);
			expect(savedStage?.outputHashes).toEqual(result.outputHashes);
			const refs = ArtifactRefSchema.array().parse(
				result.outputArtifacts,
			);
			const expected = stage.outputContract.producedArtifacts.map(
				(ref) => ({
					artifactId: ref.artifactId,
					path: ref.path.replaceAll("{edition}", EDITION_DATE),
				}),
			);
			expect(refs).toHaveLength(6);
			expect(refs).toEqual(
				expect.arrayContaining(
					expected.map((ref) => expect.objectContaining(ref)),
				),
			);
			for (const ref of refs) {
				const expectedHash = computeContentHash(
					readFileSync(ref.path, "utf8"),
				);
				expect(ref.contentHash).toBe(expectedHash);
				expect(result.outputHashes[ref.artifactId]).toBe(expectedHash);
				expect(result.validationResults).toContainEqual(
					expect.objectContaining({
						rule: `artifact_${ref.artifactId}_produced`,
						passed: true,
					}),
				);
			}
			expect(load()?.result.bookDeltaResultsRecorded).toBe(true);
			const metadata = PublicationMetadataSchema.parse(
				JSON.parse(readFileSync(`${auditPath}.meta.json`, "utf8")),
			);
			expect(metadata.contentHash).toBe(
				computeContentHash(readFileSync(auditPath, "utf8")),
			);
			const successor = getStageById(
				"wfs_h02_assemble_website_derivatives",
			);
			if (!successor) throw new Error("H02 is not registered");
			for (const dependency of successor.dependencies) {
				if (
					!dependency.required ||
					dependency.stageId === stage.stageId
				)
					continue;
				const record = manifest.stages.find(
					(entry) => entry.stageId === dependency.stageId,
				);
				if (!record)
					throw new Error(
						`Missing fixture stage ${dependency.stageId}`,
					);
				record.state = "SUCCEEDED";
			}
			const derivativeFixtures = [
				{
					stageId: "wfs_e03_generate_en_articles",
					artifactId: "english-articles",
					metadataId: "english-articles-meta",
					path: `editions/edition_${EDITION_DATE}/derivatives/english-articles/article.md`,
				},
				{
					stageId: "wfs_e04_generate_en_listening",
					artifactId: "english-listening",
					metadataId: "english-listening-meta",
					path: `editions/edition_${EDITION_DATE}/derivatives/english-listening/listening.md`,
				},
			];
			for (const fixture of derivativeFixtures) {
				const record = manifest.stages.find(
					(entry) => entry.stageId === fixture.stageId,
				);
				if (!record)
					throw new Error(`Missing fixture stage ${fixture.stageId}`);
				const content = `# ${fixture.artifactId}\n`;
				mkdirSync(dirname(fixture.path), { recursive: true });
				writeFileSync(fixture.path, content);
				const metadata = PublicationMetadataSchema.parse({
					artifactId: generateArtifactId(),
					editionId: `edition_${EDITION_DATE}`,
					editionDate: EDITION_DATE,
					contentType:
						fixture.artifactId === "english-articles"
							? "english-derivative"
							: "english-listening",
					language: "en",
					canonicalFilename: basename(fixture.path),
					title: "Synthetic English derivative",
					description: "Fixture content for H02 integration tests.",
					publicationTimestamp: `${EDITION_DATE}T05:00:00Z`,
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
				writeFileSync(
					`${fixture.path}.meta.json`,
					JSON.stringify(metadata),
				);
				const artifacts = [
					{
						artifactId: fixture.artifactId,
						path: fixture.path,
						required: true,
					},
					{
						artifactId: fixture.metadataId,
						path: `${fixture.path}.meta.json`,
						required: true,
					},
				];
				record.outputArtifacts = artifacts;
				record.outputHashes = Object.fromEntries(
					artifacts.map((artifact) => [
						artifact.artifactId,
						computeContentHash(readFileSync(artifact.path, "utf8")),
					]),
				);
			}
			const indexPath = `editions/edition_${EDITION_DATE}/index.md`;
			const indexContent = "# Synthetic daily index\n";
			writeFileSync(indexPath, indexContent);
			const indexMetadataPath = `${indexPath}.meta.json`;
			const indexMetadataContent = JSON.stringify(
				PublicationMetadataSchema.parse({
					artifactId: generateArtifactId(),
					editionId: `edition_${EDITION_DATE}`,
					editionDate: EDITION_DATE,
					contentType: "daily-index",
					language: "nl",
					canonicalFilename: "index.md",
					title: "Synthetic daily index",
					description:
						"Fixture navigation data for H02 integration tests.",
					publicationTimestamp: `${EDITION_DATE}T05:00:00Z`,
					sourceReferences: [],
					claimReferences: [],
					topics: [],
					organizations: [],
					lifecycleStatus: "DRAFT",
					validationStatus: "pending",
					validationResults: [],
					relatedVariants: [],
					schemaVersion: PUBLICATION_SCHEMA_VERSION,
					contentHash: computeContentHash(indexContent),
				}),
			);
			writeFileSync(indexMetadataPath, indexMetadataContent);
			const originalAudit = readFileSync(auditPath);
			writeFileSync(auditPath, "# Changed after H01\n");
			await expect(workflow.executeStage(successor)).rejects.toThrow(
				"Input validation failed for final-research-audit: file hash differs from predecessor output",
			);
			rmSync(auditPath);
			await expect(workflow.executeStage(successor)).rejects.toThrow(
				"Input validation failed for final-research-audit: file is missing or unreadable",
			);
			writeFileSync(auditPath, originalAudit);

			const articleFixture = derivativeFixtures.find(
				(fixture) => fixture.artifactId === "english-articles",
			);
			const listeningFixture = derivativeFixtures.find(
				(fixture) => fixture.artifactId === "english-listening",
			);
			const articleRecord = manifest.stages.find(
				(entry) => entry.stageId === "wfs_e03_generate_en_articles",
			);
			const failedAssemblyRecord = manifest.stages.find(
				(entry) => entry.stageId === successor.stageId,
			);
			if (
				!articleFixture ||
				!listeningFixture ||
				!articleRecord ||
				!failedAssemblyRecord
			)
				throw new Error("Missing H02 link-validation fixture records");
			const originalArticleContent = readFileSync(
				articleFixture.path,
				"utf8",
			);
			const originalArticleHash =
				articleRecord.outputHashes[articleFixture.artifactId];
			if (!originalArticleHash)
				throw new Error("Missing English article fixture hash");
			const invalidArticleContent = `${originalArticleContent}\n[Missing target](../../canonical/missing-test-target.md)\n`;
			writeFileSync(articleFixture.path, invalidArticleContent);
			articleRecord.outputHashes[articleFixture.artifactId] =
				computeContentHash(invalidArticleContent);
			failedAssemblyRecord.state = "PENDING";
			failedAssemblyRecord.outputArtifacts = [];
			failedAssemblyRecord.outputHashes = {};

			await expect(workflow.executeStage(successor)).rejects.toThrow(
				"Required output artifacts not produced",
			);
			const brokenLinkManifest = await workflow.loadManifest(editionId);
			expect(
				brokenLinkManifest?.stages.find(
					(entry) => entry.stageId === successor.stageId,
				)?.state,
			).toBe("FAILED");
			for (const metadataPath of [
				`${articleFixture.path}.meta.json`,
				`${listeningFixture.path}.meta.json`,
				indexMetadataPath,
			]) {
				const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
				expect(metadata.lifecycleStatus).toBe("DRAFT");
				expect(metadata.validationStatus).not.toBe("passed");
			}

			writeFileSync(articleFixture.path, originalArticleContent);
			articleRecord.outputHashes[articleFixture.artifactId] =
				originalArticleHash;
			failedAssemblyRecord.state = "PENDING";
			failedAssemblyRecord.outputArtifacts = [];
			failedAssemblyRecord.outputHashes = {};
			delete failedAssemblyRecord.error;
			await workflow.persistManifest();
			const successorResult = await workflow.executeStage(successor);
			expect(successorResult.state).toBe("SUCCEEDED");
			const h02Outputs = ArtifactRefSchema.array().parse(
				successorResult.outputArtifacts,
			);
			expect(h02Outputs.map((ref) => ref.artifactId)).toEqual([
				"final-english-articles",
				"final-english-articles-metadata",
				"final-english-listening",
				"final-english-listening-metadata",
				"final-daily-index",
				"final-daily-index-metadata",
			]);
			for (const ref of h02Outputs) {
				const hash = computeContentHash(readFileSync(ref.path, "utf8"));
				expect(ref.contentHash).toBe(hash);
				expect(successorResult.outputHashes[ref.artifactId]).toBe(hash);
			}
			const canonicalInputs = refs;
			const derivativeInputs = derivativeFixtures.flatMap((fixture) => {
				const record = manifest.stages.find(
					(entry) => entry.stageId === fixture.stageId,
				);
				const artifacts = record?.outputArtifacts.filter(
					(ref) =>
						ref.artifactId === fixture.artifactId ||
						ref.artifactId === fixture.metadataId,
				);
				if (!artifacts || artifacts.length !== 2)
					throw new Error(
						`Missing fixture outputs ${fixture.artifactId}`,
					);
				return artifacts.map((artifact) => ({
					...artifact,
					contentHash: record?.outputHashes[artifact.artifactId],
				}));
			});
			const expectedInputs = [...canonicalInputs, ...derivativeInputs];
			expect(successorResult.inputArtifacts).toEqual(expectedInputs);
			expect(successorResult.inputHashes).toEqual(
				Object.fromEntries(
					expectedInputs.map((ref) => [
						ref.artifactId,
						manifest.stages.find((entry) =>
							entry.outputArtifacts.some(
								(output) =>
									output.artifactId === ref.artifactId,
							),
						)?.outputHashes[ref.artifactId] ?? ref.contentHash,
					]),
				),
			);

			const h01Record = manifest.stages.find(
				(entry) => entry.stageId === stage.stageId,
			);
			const h02Record = manifest.stages.find(
				(entry) => entry.stageId === successor.stageId,
			);
			if (!h01Record || !h02Record)
				throw new Error("Missing H01/H02 fixture records");
			const auditOutput = h01Record.outputArtifacts.find(
				(ref) => ref.artifactId === "final-research-audit",
			);
			const auditOutputHash =
				h01Record.outputHashes["final-research-audit"];
			if (!auditOutput || !auditOutputHash)
				throw new Error("Missing required H01 audit fixture output");

			h02Record.state = "PENDING";
			h02Record.outputArtifacts = [];
			h02Record.outputHashes = {};
			h01Record.outputArtifacts = h01Record.outputArtifacts.map((ref) =>
				ref.artifactId === "final-research-audit"
					? { ...ref, path: `${ref.path}.unexpected` }
					: ref,
			);
			await expect(workflow.executeStage(successor)).rejects.toThrow(
				"final-research-audit (path differs from required input contract)",
			);
			h01Record.outputArtifacts = h01Record.outputArtifacts.map((ref) =>
				ref.artifactId === "final-research-audit" ? auditOutput : ref,
			);

			delete h01Record.outputHashes["final-research-audit"];
			await expect(workflow.executeStage(successor)).rejects.toThrow(
				"final-research-audit (predecessor output hash missing)",
			);
			h01Record.outputHashes["final-research-audit"] = auditOutputHash;

			h01Record.outputArtifacts = h01Record.outputArtifacts.filter(
				(ref) => ref.artifactId !== "final-research-audit",
			);
			delete h01Record.outputHashes["final-research-audit"];
			h02Record.state = "PENDING";
			h02Record.outputArtifacts = [];
			h02Record.outputHashes = {};
			await workflow.persistManifest();

			await expect(workflow.executeStage(successor)).rejects.toThrow(
				"Missing required input artifact: final-research-audit",
			);

			const newsletterPath = getNewsletterPath(EDITION_DATE);
			const newsletterMetadataPath = `${newsletterPath}.meta.json`;
			h01Record.state = "PENDING";
			h01Record.outputArtifacts = result.outputArtifacts;
			h01Record.outputHashes = result.outputHashes;
			delete h01Record.error;
			// H01's upstream hash refers to the original E02b audit bytes.
			writeFileSync(auditPath, initialAudit);
			writeFileSync(newsletterMetadataPath, "{}");
			await workflow.persistManifest();
			await expect(workflow.executeStage(stage)).rejects.toThrow(
				"Required output artifacts not produced: final-newsletter",
			);
			const failedManifest = await workflow.loadManifest(editionId);
			expect(
				failedManifest?.stages.find(
					(entry) => entry.stageId === stage.stageId,
				)?.state,
			).toBe("FAILED");
		} finally {
			if (workflow) await workflow.releaseLock();
			process.chdir(originalCwd);
		}
	});

	it("produces evidence the K gate can observe without fabricating unrelated success", async () => {
		const engine = makeEngine(
			makeDossier([
				enduringCandidate(
					"Xylophonist misconception persists in routing literature.",
				),
			]),
		);
		await engine.run();

		const evidence = loadKnowledgeContinuityEvidence(EDITION_DATE, {
			dataRoot: tempDir,
		});
		expect(evidence).toBeDefined();
		expect(evidence?.result.bookDeltaExecuted).toBe(true);
		expect(evidence?.result.bookDeltaProposalsEvaluated).toBe(true);
		expect(evidence?.result.bookDeltaDeduplication).toBe(true);
		expect(evidence?.result.bookDeltaApprovalBoundaries).toBe(true);
		// The temporary root has no thesaurus or architecture-principles evidence,
		// so the gate must report blocking conditions rather than a clean PASS.
		expect(evidence?.result.blockingConditions.length).toBeGreaterThan(0);
	});

	it("returns undefined when no Book Delta evidence exists at all", () => {
		const emptyDir = mkdtempSync(join(tmpdir(), "book-delta-empty-"));
		try {
			const evidence = loadKnowledgeContinuityEvidence(EDITION_DATE, {
				dataRoot: emptyDir,
			});
			expect(evidence).toBeUndefined();
		} finally {
			rmSync(emptyDir, { recursive: true, force: true });
		}
	});
});

// ============================================================================
// Workflow entry point
// ============================================================================

describe("Book Delta workflow entry point", () => {
	it("runs deterministically without inference credentials and reports zero inference usage", async () => {
		const output = await evaluateBookDelta({
			editionDate: EDITION_DATE,
		});

		expect(output.evaluationPerformed).toBe(true);
		expect(output.resourcesUsed.modelRequests).toBe(0);
		expect(output.resourcesUsed.tokensUsed).toBe(0);
		expect(output.outputArtifacts.length).toBe(3);

		for (const artifact of output.outputArtifacts) {
			expect(existsSync(artifact.path)).toBe(true);
		}

		const artifact = JSON.parse(
			readFileSync(output.outputArtifacts[0].path, "utf8"),
		);
		expect(() => BookDeltaArtifactSchema.parse(artifact)).not.toThrow();
	});
});
