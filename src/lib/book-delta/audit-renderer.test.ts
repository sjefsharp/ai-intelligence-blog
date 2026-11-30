import { describe, expect, it } from "vitest";
import type { BookDeltaEvaluationResult } from "./schema.js";
import {
	renderBookDeltaAuditSection,
	updateBookDeltaAuditSection,
} from "./audit-renderer.js";

const editionDate = "2025-01-15";
const evaluation: BookDeltaEvaluationResult = {
	editionId: `edition_${editionDate}`,
	editionDate,
	evaluatedAt: "2025-01-15T05:00:00.000Z",
	evaluatedBy: "test-fixture",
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

describe("Book Delta audit section updates", () => {
	it("replaces stale assessment text while preserving following audit evidence", () => {
		const staleSection = renderBookDeltaAuditSection(
			editionDate,
			null,
		).join("\n");
		const original = `# Research audit\n\n${staleSection}\n## Source log\n\nPrimary source evidence.\n`;
		const updated = updateBookDeltaAuditSection(
			original,
			editionDate,
			evaluation,
		);
		expect(updated).toContain("**Book Delta evaluatie:** UITGEVOERD.");
		expect(updated).not.toContain("NIET UITGEVOERD");
		expect(updated).toContain("## Source log\n\nPrimary source evidence.");
		expect(
			updateBookDeltaAuditSection(updated, editionDate, evaluation),
		).toBe(updated);
	});
});
