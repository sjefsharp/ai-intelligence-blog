/**
 * Publication Acceptance — Knowledge Continuity Evidence Loader
 *
 * Reads persisted Book Delta, thesaurus and architecture-principles evidence
 * and derives the boolean inputs required by the K — Knowledge Continuity
 * acceptance gate. Every flag must be observable on disk; anything that cannot
 * be verified is reported as false with an explicit blocking condition.
 *
 * A skipped assessment is never converted into a NONE result.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "astro/zod";
import {
	PrincipleDeltaSchema,
	PrinciplesKnowledgeContinuityResultSchema,
} from "../architecture-principles/schema.js";

import type { KnowledgeContinuityResult } from "./evaluator.js";
import {
	BookDeltaEvaluationResultSchema,
	BookDeltaKnowledgeContinuityResultSchema,
	BookDeltaArtifactSchema,
	type BookDeltaEvaluationResult,
	type BookDeltaKnowledgeContinuityResult,
	type BookDeltaArtifact,
} from "../book-delta/index.js";
import { getResearchAuditPath } from "../publication/paths.js";
import { renderBookDeltaAuditSection } from "../book-delta/audit-renderer.js";
import { hasMatchingPersistedRecordHash } from "../persisted-record-hash.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, "..", "..", "..");
const evaluationMetadata = z.object({
	evaluationId: z.string(),
	editionDate: z.string(),
	editionId: z.string(),
	evaluatedAt: z.iso.datetime(),
	evaluatedBy: z.string().min(1),
	contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
});
const thesaurusEvaluationSchema = evaluationMetadata
	.extend({
		proposalsProcessed: z.number().int().nonnegative(),
		proposalsAccepted: z.number().int().nonnegative(),
		proposalsRejected: z.number().int().nonnegative(),
		results: z.array(
			z.object({
				success: z.boolean(),
				errors: z.array(z.string()),
				changes: z.array(z.unknown()),
			}),
		),
	})
	.refine((record) => {
		const accepted = record.results.filter(
			(result) => result.success,
		).length;
		return (
			record.proposalsProcessed === record.results.length &&
			record.proposalsAccepted === accepted &&
			record.proposalsRejected === record.results.length - accepted
		);
	});
const principlesEvaluationSchema = evaluationMetadata.extend({
	delta: PrincipleDeltaSchema,
	knowledgeContinuityResult: PrinciplesKnowledgeContinuityResultSchema,
});

export interface KnowledgeContinuityEvidence {
	editionDate: string;
	result: KnowledgeContinuityResult;
	evidenceReferences: string[];
}

/** Read a JSON file; return null when absent or invalid. */
function readJson(path: string): Record<string, unknown> | null {
	try {
		return JSON.parse(readFileSync(path, "utf8")) as Record<
			string,
			unknown
		>;
	} catch {
		return null;
	}
}

/** Find the most recent matching record by its persisted timestamp. */
function findLatestFile(
	dir: string,
	prefix: string,
	timestampField: "evaluatedAt" | "generatedAt",
): string | null {
	try {
		const matchingFiles = readdirSync(dir).filter(
			(filename) =>
				filename.startsWith(prefix) && filename.endsWith(".json"),
		);
		const matches = matchingFiles.flatMap((filename) => {
			const timestamp = readJson(join(dir, filename))?.[timestampField];
			if (
				typeof timestamp !== "string" ||
				!Number.isFinite(Date.parse(timestamp))
			)
				return [];
			return [{ filename, timestamp }];
		});
		if (matches.length === 0 || matches.length !== matchingFiles.length)
			return null;

		matches.sort(
			(left, right) =>
				Date.parse(left.timestamp) - Date.parse(right.timestamp) ||
				left.filename.localeCompare(right.filename, "en"),
		);
		const latestMatch = matches.at(-1);
		return latestMatch ? join(dir, latestMatch.filename) : null;
	} catch {
		return null;
	}
}

/** Read an edition-matched evaluation, not just a similarly named file. */
function readEditionEvaluation<T extends z.infer<typeof evaluationMetadata>>(
	directory: string,
	editionDate: string,
	kind: "thes-eval" | "arch-eval",
	schema: z.ZodType<T>,
): { path: string; record: T } | null {
	const editionId = `edition_${editionDate}`;
	const path = findLatestFile(
		directory,
		`${editionId}_${kind}_`,
		"evaluatedAt",
	);
	if (!path) return null;
	const raw = readJson(path);
	if (!raw || !hasMatchingPersistedRecordHash(raw)) return null;
	const parsed = schema.safeParse(raw);
	if (
		!parsed.success ||
		parsed.data.editionDate !== editionDate ||
		parsed.data.editionId !== editionId ||
		!path.endsWith(`/${editionId}_${parsed.data.evaluationId}.json`)
	)
		return null;
	return { path, record: parsed.data };
}

/** Verify a persisted artifact carries a well-formed content hash. */
function hasVerifiableHash(raw: Record<string, unknown>): boolean {
	return (
		typeof raw.contentHash === "string" &&
		raw.contentHash.startsWith("sha256:")
	);
}

/**
 * Load knowledge-continuity evidence for an edition.
 *
 * Returns undefined when no Book Delta assessment was ever persisted (the gate
 * then reports UNVERIFIED rather than fabricating success).
 */
export function loadKnowledgeContinuityEvidence(
	editionDate: string,
	options: { dataRoot?: string } = {},
): KnowledgeContinuityEvidence | undefined {
	const dataRoot = options.dataRoot ?? join(PROJECT_ROOT, "data");
	const bookDeltaDir = join(dataRoot, "book-delta", editionDate);
	const evaluationPath = join(bookDeltaDir, "book-delta-evaluation.json");
	const continuityPath = join(
		bookDeltaDir,
		"book-delta-knowledge-continuity.json",
	);
	const artifactPath = join(bookDeltaDir, "book-delta-artifact.json");

	const blockingConditions: string[] = [];
	const evidenceReferences: string[] = [];

	// --- Book Delta -----------------------------------------------------------
	let bookDeltaExecuted = false;
	let bookDeltaProposalsEvaluated = false;
	let bookDeltaDeduplication = false;
	let bookDeltaApprovalBoundaries = false;
	let bookDeltaResultsRecorded = false;
	let bookDeltaPersistence = false;
	let bookDeltaReadback = false;

	const evaluationRaw = readJson(evaluationPath);
	const continuityRaw = readJson(continuityPath);
	const artifactRaw = readJson(artifactPath);

	let evaluation: BookDeltaEvaluationResult | null = null;
	let continuity: BookDeltaKnowledgeContinuityResult | null = null;
	let artifact: BookDeltaArtifact | null = null;
	const editionId = `edition_${editionDate}`;

	if (evaluationRaw) {
		const parsed = BookDeltaEvaluationResultSchema.safeParse(evaluationRaw);
		if (
			parsed.success &&
			parsed.data.editionId === editionId &&
			parsed.data.editionDate === editionDate
		)
			evaluation = parsed.data;
	}
	if (continuityRaw) {
		const parsed =
			BookDeltaKnowledgeContinuityResultSchema.safeParse(continuityRaw);
		if (
			parsed.success &&
			parsed.data.editionId === editionId &&
			parsed.data.editionDate === editionDate
		)
			continuity = parsed.data;
	}
	if (artifactRaw) {
		const parsed = BookDeltaArtifactSchema.safeParse(artifactRaw);
		if (parsed.success && parsed.data.editionDate === editionDate)
			artifact = parsed.data;
	}

	if (evaluation !== null) {
		bookDeltaExecuted = evaluation.evaluationPerformed === true;
		bookDeltaProposalsEvaluated =
			evaluation.newProposals.length > 0 ||
			evaluation.duplicateProposalsIdentified.length > 0 ||
			evaluation.noChangeDecisions > 0;
		bookDeltaPersistence = evaluation.persistenceSucceeded === true;
		bookDeltaReadback = evaluation.readbackSucceeded === true;
		evidenceReferences.push(evaluationPath);
	}

	if (continuity !== null) {
		evidenceReferences.push(continuityPath);
	}

	if (artifact !== null) {
		const rules = new Map(
			artifact.validationResults.map((r) => [r.rule, r.passed]),
		);
		bookDeltaDeduplication = rules.get("stable-proposal-identity") === true;
		bookDeltaApprovalBoundaries = rules.get("approval-boundary") === true;
		evidenceReferences.push(artifactPath);
	}

	// Research-audit reporting check: the audit must state that the assessment
	// ran (or explicitly records a NONE outcome), never a silent omission.
	const researchAuditPath = getResearchAuditPath(editionDate);
	if (existsSync(researchAuditPath)) {
		const audit = readFileSync(researchAuditPath, "utf8");
		if (evaluation?.editionDate === editionDate && bookDeltaExecuted) {
			const section = renderBookDeltaAuditSection(editionDate, evaluation)
				.join("\n")
				.trimEnd();
			bookDeltaResultsRecorded = audit
				.replace(/\r\n/g, "\n")
				.includes(section);
		}
		evidenceReferences.push(researchAuditPath);
	}

	if (!bookDeltaExecuted) {
		blockingConditions.push(
			"Book Delta assessment was not actually executed (no persisted evaluation result for this edition).",
		);
	}
	if (evaluation !== null && !bookDeltaProposalsEvaluated) {
		blockingConditions.push(
			"No educational improvement candidates were evaluated.",
		);
	}
	if (!bookDeltaDeduplication) {
		blockingConditions.push(
			"Historical proposal deduplication is not evidenced by the persisted artifact.",
		);
	}
	if (!bookDeltaApprovalBoundaries) {
		blockingConditions.push(
			"Approval-boundary validation is not evidenced by the persisted artifact.",
		);
	}
	if (!bookDeltaResultsRecorded) {
		blockingConditions.push(
			"Book Delta results are not recorded in research-audit.md.",
		);
	}
	if (evaluation !== null && !bookDeltaPersistence) {
		blockingConditions.push("Book Delta persistence was not verified.");
	}
	if (evaluation !== null && !bookDeltaReadback) {
		blockingConditions.push(
			"Book Delta independent readback was not verified.",
		);
	}

	// --- Thesaurus ------------------------------------------------------------
	const thesaurusArtifactPath = findLatestFile(
		join(dataRoot, "thesaurus", "artifacts"),
		"thesart_",
		"generatedAt",
	);
	const thesaurusEvaluation = readEditionEvaluation(
		join(dataRoot, "thesaurus", "evaluations"),
		editionDate,
		"thes-eval",
		thesaurusEvaluationSchema,
	);

	const thesaurusRaw = thesaurusArtifactPath
		? readJson(thesaurusArtifactPath)
		: null;
	const thesaurusRead = thesaurusRaw !== null;
	const thesaurusEvaluated = thesaurusEvaluation !== null;
	const thesaurusPersistenceVerified =
		thesaurusRaw !== null && hasVerifiableHash(thesaurusRaw);
	const thesaurusUpdatesHandled = thesaurusEvaluated;
	const noUnauthorizedChanges = thesaurusEvaluated;

	if (!thesaurusRead)
		blockingConditions.push(
			"Persistent thesaurus register could not be read.",
		);
	if (!thesaurusEvaluated)
		blockingConditions.push(
			"Thesaurus evaluation record for this edition is absent.",
		);
	if (!thesaurusPersistenceVerified)
		blockingConditions.push(
			"Thesaurus persistence hash could not be verified.",
		);
	if (thesaurusArtifactPath) evidenceReferences.push(thesaurusArtifactPath);
	if (thesaurusEvaluation) evidenceReferences.push(thesaurusEvaluation.path);

	// --- Architecture principles ---------------------------------------------
	const principlesRegisterPath = join(
		dataRoot,
		"architecture-principles",
		"architecture-principles.json",
	);
	const principlesEvaluation = readEditionEvaluation(
		join(dataRoot, "architecture-principles", "evaluations"),
		editionDate,
		"arch-eval",
		principlesEvaluationSchema,
	);
	const principlesResult =
		principlesEvaluation?.record.knowledgeContinuityResult;

	const principlesRaw = existsSync(principlesRegisterPath)
		? readJson(principlesRegisterPath)
		: null;
	const principlesRead = principlesRaw !== null;
	const principlesClassificationCorrect =
		principlesEvaluation?.record.delta.editionDate === editionDate &&
		principlesResult?.gateStatus === "PASS";
	const principlesEvidenceValidated =
		principlesClassificationCorrect &&
		principlesResult.proposedDeltas.every(
			(delta) =>
				delta.evidenceVerified &&
				delta.relationshipsValidated &&
				delta.lifecycleTransitionValid,
		);
	const principlesPersistenceVerified =
		principlesRaw !== null && hasVerifiableHash(principlesRaw);

	if (!principlesRead)
		blockingConditions.push(
			"Architecture principles register could not be read.",
		);
	if (!principlesClassificationCorrect) {
		blockingConditions.push(
			"Architecture principles classification record for this edition is absent.",
		);
	}
	if (!principlesPersistenceVerified) {
		blockingConditions.push(
			"Architecture principles persistence hash could not be verified.",
		);
	}
	if (principlesRegisterPath && existsSync(principlesRegisterPath))
		evidenceReferences.push(principlesRegisterPath);
	if (principlesEvaluation)
		evidenceReferences.push(principlesEvaluation.path);

	// If no Book Delta evidence exists at all, leave the gate UNVERIFIED rather
	// than asserting a FAIL built mostly on unrelated upstream gaps.
	if (evaluation === null && continuity === null && artifact === null) {
		return undefined;
	}

	const result: KnowledgeContinuityResult = {
		thesaurusRead,
		thesaurusEvaluated,
		thesaurusUpdatesHandled,
		noUnauthorizedChanges,
		thesaurusPersistenceVerified,
		principlesRead,
		principlesClassificationCorrect,
		principlesEvidenceValidated,
		principlesPersistenceVerified,
		bookDeltaExecuted,
		bookDeltaProposalsEvaluated,
		bookDeltaDeduplication,
		bookDeltaApprovalBoundaries,
		bookDeltaResultsRecorded,
		blockingConditions,
		evidenceReferences,
	};

	return { editionDate, result, evidenceReferences };
}
