import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BookDeltaEvaluationResult } from "../book-delta/schema.js";
import {
	renderBookDeltaAuditSection,
	updateBookDeltaAuditSection,
} from "../book-delta/audit-renderer.js";
import { getResearchAuditPath } from "../publication/paths.js";
import { computePersistedRecordHash } from "../persisted-record-hash.js";
import { loadKnowledgeContinuityEvidence } from "./knowledge-continuity-evidence.js";

const editionDate = "2025-01-15";
const evaluation: BookDeltaEvaluationResult = {
	editionId: `edition_${editionDate}`,
	editionDate,
	evaluatedAt: "2025-01-15T05:00:00.000Z",
	evaluatedBy: "acceptance-test-fixture",
	evaluationPerformed: true,
	factDossierConsidered: true,
	thesaurusConsulted: false,
	architecturePrinciplesConsulted: false,
	historicalProposalsInspected: true,
	targetDocumentsInspected: true,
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
};

function withTemporaryEvidence(run: (root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), "continuity-evidence-integrity-"));
	const originalCwd = process.cwd();
	try {
		process.chdir(root);
		const evaluationDir = join(root, "data", "book-delta", editionDate);
		mkdirSync(evaluationDir, { recursive: true });
		writeFileSync(
			join(evaluationDir, "book-delta-evaluation.json"),
			JSON.stringify(evaluation),
		);
		run(root);
	} finally {
		process.chdir(originalCwd);
		rmSync(root, { recursive: true, force: true });
	}
}

describe("edition-scoped continuity evidence", () => {
	it("does not count an evaluation copied from a different edition", () => {
		withTemporaryEvidence((root) => {
			const path = join(
				root,
				"data",
				"book-delta",
				editionDate,
				"book-delta-evaluation.json",
			);
			writeFileSync(
				path,
				JSON.stringify({
					...evaluation,
					editionId: "edition_2025-01-16",
				}),
			);
			const evidence = loadKnowledgeContinuityEvidence(editionDate, {
				dataRoot: join(root, "data"),
			});
			expect(evidence).toBeUndefined();
		});
	});

	it("requires the audit to record the exact persisted result", () => {
		withTemporaryEvidence((root) => {
			const auditPath = getResearchAuditPath(editionDate);
			mkdirSync(
				join(root, "editions", `edition_${editionDate}`, "canonical"),
				{
					recursive: true,
				},
			);
			const earlier = {
				...evaluation,
				noChangeDecisions: 2,
			};
			writeFileSync(
				auditPath,
				[
					"# Research audit",
					"",
					...renderBookDeltaAuditSection(editionDate, earlier),
				].join("\n"),
			);
			const options = { dataRoot: join(root, "data") };
			expect(
				loadKnowledgeContinuityEvidence(editionDate, options)?.result
					.bookDeltaResultsRecorded,
			).toBe(false);

			const oldAudit = `# Research audit\n\n${renderBookDeltaAuditSection(editionDate, null).join("\n")}`;
			writeFileSync(
				auditPath,
				updateBookDeltaAuditSection(oldAudit, editionDate, evaluation),
			);
			expect(
				loadKnowledgeContinuityEvidence(editionDate, options)?.result
					.bookDeltaResultsRecorded,
			).toBe(true);
		});
	});

	it("loads only a valid thesaurus evaluation for the requested edition", () => {
		withTemporaryEvidence((root) => {
			const evaluationId = "thes-eval_0123456789abcdef";
			const evaluationDirectory = join(
				root,
				"data",
				"thesaurus",
				"evaluations",
			);
			mkdirSync(evaluationDirectory, { recursive: true });
			const path = join(
				evaluationDirectory,
				`edition_${editionDate}_${evaluationId}.json`,
			);
			const thesaurusEvaluation = {
				evaluationId,
				editionDate,
				editionId: `edition_${editionDate}`,
				evaluatedAt: evaluation.evaluatedAt,
				evaluatedBy: "thesaurus-evaluation-engine",
				contentHash: "",
				proposalsProcessed: 0,
				proposalsAccepted: 0,
				proposalsRejected: 0,
				results: [],
			};
			thesaurusEvaluation.contentHash =
				computePersistedRecordHash(thesaurusEvaluation);
			writeFileSync(path, JSON.stringify(thesaurusEvaluation));
			let evidence = loadKnowledgeContinuityEvidence(editionDate, {
				dataRoot: join(root, "data"),
			});
			expect(evidence?.result.thesaurusEvaluated).toBe(true);
			expect(evidence?.evidenceReferences).toContain(path);

			writeFileSync(path, "{}");
			evidence = loadKnowledgeContinuityEvidence(editionDate, {
				dataRoot: join(root, "data"),
			});
			expect(evidence?.result.thesaurusEvaluated).toBe(false);
			expect(evidence?.evidenceReferences).not.toContain(path);
		});
	});

	it("selects the most recently evaluated matching record", () => {
		withTemporaryEvidence((root) => {
			const evaluationDirectory = join(
				root,
				"data",
				"thesaurus",
				"evaluations",
			);
			mkdirSync(evaluationDirectory, { recursive: true });
			const records = [
				{
					evaluationId: "thes-eval_ffffffffffffffff",
					evaluatedAt: "2025-01-15T04:00:00.000Z",
				},
				{
					evaluationId: "thes-eval_0000000000000000",
					evaluatedAt: "2025-01-15T05:00:00.000Z",
				},
			].map(({ evaluationId, evaluatedAt }) => {
				const record = {
					evaluationId,
					editionDate,
					editionId: `edition_${editionDate}`,
					evaluatedAt,
					evaluatedBy: "thesaurus-evaluation-engine",
					contentHash: "",
					proposalsProcessed: 0,
					proposalsAccepted: 0,
					proposalsRejected: 0,
					results: [],
				};
				record.contentHash = computePersistedRecordHash(record);
				const recordPath = join(
					evaluationDirectory,
					`edition_${editionDate}_${evaluationId}.json`,
				);
				writeFileSync(recordPath, JSON.stringify(record));
				return { evaluationId, path: recordPath };
			});

			const evidence = loadKnowledgeContinuityEvidence(editionDate, {
				dataRoot: join(root, "data"),
			});

			expect(evidence?.evidenceReferences).toContain(records[1].path);
			expect(evidence?.evidenceReferences).not.toContain(records[0].path);
		});
	});

	it("selects the most recently generated thesaurus artifact", () => {
		withTemporaryEvidence((root) => {
			const artifactDirectory = join(
				root,
				"data",
				"thesaurus",
				"artifacts",
			);
			mkdirSync(artifactDirectory, { recursive: true });
			const artifacts = [
				{
					artifactId: "thesart_ffffffffffffffff",
					generatedAt: "2025-01-15T04:00:00.000Z",
				},
				{
					artifactId: "thesart_0000000000000000",
					generatedAt: "2025-01-15T05:00:00.000Z",
				},
			].map(({ artifactId, generatedAt }) => {
				const artifactPath = join(
					artifactDirectory,
					`${artifactId}.json`,
				);
				writeFileSync(
					artifactPath,
					JSON.stringify({
						artifactId,
						generatedAt,
						contentHash: `sha256:${"a".repeat(64)}`,
					}),
				);
				return artifactPath;
			});

			const evidence = loadKnowledgeContinuityEvidence(editionDate, {
				dataRoot: join(root, "data"),
			});

			expect(evidence?.evidenceReferences).toContain(artifacts[1]);
			expect(evidence?.evidenceReferences).not.toContain(artifacts[0]);
		});
	});

	it("rejects a changed principles result that retains its old content hash", () => {
		withTemporaryEvidence((root) => {
			const evaluationId = "arch-eval_0123456789abcdef";
			const evaluationDirectory = join(
				root,
				"data",
				"architecture-principles",
				"evaluations",
			);
			mkdirSync(evaluationDirectory, { recursive: true });
			const evaluationPath = join(
				evaluationDirectory,
				`edition_${editionDate}_${evaluationId}.json`,
			);
			const delta = {
				deltaId: "apd_0123456789abcdef",
				editionDate,
				generatedAt: evaluation.evaluatedAt,
				generatedBy: "architecture-principles-engine",
				proposedChanges: [],
				validationResults: [],
				contentHash: `sha256:${"b".repeat(64)}`,
			};
			const legacyDeltaHash = `sha256:${createHash("sha256")
				.update(JSON.stringify(delta))
				.digest("hex")}`;
			writeFileSync(
				evaluationPath,
				JSON.stringify({
					evaluationId,
					editionDate,
					editionId: `edition_${editionDate}`,
					delta,
					knowledgeContinuityResult: {
						gateStatus: "PASS",
						registerAvailable: true,
						existingPrinciplesRead: 0,
						proposedDeltas: [
							{
								changeClassification: "NONE",
								evidenceVerified: true,
								relationshipsValidated: true,
								lifecycleTransitionValid: true,
							},
						],
						persistenceVerified: true,
						independentReadbackVerified: true,
						unresolvedHypotheses: [],
						failedUpdates: [],
						details: "Fixture continuity assessment",
						evaluatedAt: evaluation.evaluatedAt,
						evaluatedBy: "architecture-principles-engine",
					},
					evaluatedAt: evaluation.evaluatedAt,
					evaluatedBy: "architecture-principles-engine",
					contentHash: legacyDeltaHash,
				}),
			);

			const evidence = loadKnowledgeContinuityEvidence(editionDate, {
				dataRoot: join(root, "data"),
			});

			expect(evidence?.result.principlesClassificationCorrect).toBe(
				false,
			);
			expect(evidence?.result.principlesEvidenceValidated).toBe(false);
			expect(evidence?.evidenceReferences).not.toContain(evaluationPath);
		});
	});

	it("accepts a valid edition-scoped principles evaluation", () => {
		withTemporaryEvidence((root) => {
			const evaluationId = "arch-eval_0123456789abcdef";
			const evaluationDirectory = join(
				root,
				"data",
				"architecture-principles",
				"evaluations",
			);
			mkdirSync(evaluationDirectory, { recursive: true });
			const evaluationPath = join(
				evaluationDirectory,
				`edition_${editionDate}_${evaluationId}.json`,
			);
			const delta = {
				deltaId: "apd_0123456789abcdef",
				editionDate,
				generatedAt: evaluation.evaluatedAt,
				generatedBy: "architecture-principles-engine",
				proposedChanges: [],
				validationResults: [],
				contentHash: "",
			};
			delta.contentHash = computePersistedRecordHash(delta);
			const continuityResult = {
				gateStatus: "PASS" as const,
				registerAvailable: true,
				existingPrinciplesRead: 0,
				proposedDeltas: [
					{
						changeClassification: "NONE" as const,
						evidenceVerified: true,
						relationshipsValidated: true,
						lifecycleTransitionValid: true,
					},
				],
				persistenceVerified: true,
				independentReadbackVerified: true,
				unresolvedHypotheses: [],
				failedUpdates: [],
				details: "Fixture continuity assessment",
				evaluatedAt: evaluation.evaluatedAt,
				evaluatedBy: "architecture-principles-engine",
			};
			const principlesEvaluation = {
				evaluationId,
				editionDate,
				editionId: `edition_${editionDate}`,
				delta,
				knowledgeContinuityResult: continuityResult,
				evaluatedAt: evaluation.evaluatedAt,
				evaluatedBy: "architecture-principles-engine",
				contentHash: "",
			};
			principlesEvaluation.contentHash =
				computePersistedRecordHash(principlesEvaluation);
			writeFileSync(evaluationPath, JSON.stringify(principlesEvaluation));

			const evidence = loadKnowledgeContinuityEvidence(editionDate, {
				dataRoot: join(root, "data"),
			});

			expect(evidence?.result.principlesClassificationCorrect).toBe(true);
			expect(evidence?.result.principlesEvidenceValidated).toBe(true);
			expect(evidence?.evidenceReferences).toContain(evaluationPath);
		});
	});
});
