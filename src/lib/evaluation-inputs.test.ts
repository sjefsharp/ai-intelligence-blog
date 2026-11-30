import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSharedEvaluationInputs } from "./evaluation-inputs.js";

function writeJsonFixture(path: string, value: unknown): string {
	writeFileSync(path, JSON.stringify(value), "utf8");
	return path;
}

describe("loadSharedEvaluationInputs", () => {
	it("provides defaults when optional artifacts are absent", () => {
		const editionDate = "2026-11-30";
		const evaluationInputs = loadSharedEvaluationInputs({}, editionDate);

		expect(evaluationInputs.factDossier.candidates).toEqual([]);
		expect(evaluationInputs.factDossier.editionDate).toBe(editionDate);
		expect(evaluationInputs.factDossier.editionWindow).toEqual({
			start: "",
			end: "",
			timezone: "Europe/Amsterdam",
		});
		expect(evaluationInputs.factDossier.dossierId).toMatch(
			/^fd_[a-f0-9]{16}$/,
		);
		expect(evaluationInputs.factDossier.contentHash).toMatch(
			/^sha256:[a-f0-9]{64}$/,
		);
		expect(
			evaluationInputs.factDossier.editionSummary.totalCandidates,
		).toBe(0);
		expect(evaluationInputs.editorialManifest.stories).toEqual([]);
		expect(evaluationInputs.editorialManifest.manifestId).toMatch(
			/^esm_[a-f0-9]{16}$/,
		);
		expect(evaluationInputs.editorialManifest.contentHash).toMatch(
			/^sha256:[a-f0-9]{64}$/,
		);
		expect(
			evaluationInputs.editorialManifest.concentrationReview
				.selectedStoryCount,
		).toBe(0);
		expect(evaluationInputs.historicalRegression).toBeNull();
		expect(evaluationInputs.buildArticleIdentities()).toEqual([]);
	});

	it("defers article identity construction until requested", () => {
		let storyReadCount = 0;
		const editorialManifest = {
			manifestId: "esm_test",
			contentHash: "sha256:test",
			concentrationReview: {},
			get stories() {
				storyReadCount += 1;
				return [
					{
						storyId: "story-1",
						sourceReferences: ["source-1"],
						claimIds: ["claim-1"],
						researchDomains: ["domain-1"],
						organizations: ["org-1"],
					},
				];
			},
		};

		const evaluationInputs = loadSharedEvaluationInputs(
			{ "resolved-editorial-manifest": editorialManifest },
			"2026-11-30",
		);

		expect(storyReadCount).toBe(1);
		expect(evaluationInputs.buildArticleIdentities()).toEqual([
			{
				articleId: "story-1",
				sourceReferences: ["source-1"],
				claimIds: ["claim-1"],
				researchDomains: ["domain-1"],
				organizations: ["org-1"],
			},
		]);
		expect(storyReadCount).toBe(2);
	});

	it("loads JSON artifacts from path objects and filename strings", () => {
		const editionDate = "2026-11-30";
		const directory = mkdtempSync(join(tmpdir(), "evaluation-inputs-"));

		try {
			const factDossier = {
				candidates: [],
				editionDate,
				contentHash: "sha256:provided-dossier-hash",
			};
			const editorialManifest = {
				stories: [{ candidateId: "candidate-1", decision: "SELECTED" }],
			};
			const historicalRegression = { reportId: "hr_test", editionDate };
			const factDossierPath = writeJsonFixture(
				join(directory, "fact-dossier.json"),
				factDossier,
			);
			const editorialManifestPath = writeJsonFixture(
				join(directory, "editorial-manifest.json"),
				editorialManifest,
			);
			const historicalRegressionPath = writeJsonFixture(
				join(directory, "historical-regression.json"),
				historicalRegression,
			);
			const artifactVariants = [
				{
					factDossier: { path: factDossierPath },
					editorialManifest: { path: editorialManifestPath },
					historicalRegression: { path: historicalRegressionPath },
				},
				{
					factDossier: factDossierPath,
					editorialManifest: editorialManifestPath,
					historicalRegression: historicalRegressionPath,
				},
			];

			for (const artifactVariant of artifactVariants) {
				const evaluationInputs = loadSharedEvaluationInputs(
					{
						"repaired-fact-dossier": artifactVariant.factDossier,
						"resolved-editorial-manifest":
							artifactVariant.editorialManifest,
						"historical-regression-report":
							artifactVariant.historicalRegression,
					},
					editionDate,
				);

				expect(evaluationInputs.factDossier.candidates).toEqual([]);
				expect(evaluationInputs.factDossier.dossierId).toMatch(
					/^fd_[a-f0-9]{16}$/,
				);
				expect(evaluationInputs.editorialManifest.manifestId).toMatch(
					/^esm_[a-f0-9]{16}$/,
				);
				expect(evaluationInputs.editorialManifest.contentHash).toMatch(
					/^sha256:[a-f0-9]{64}$/,
				);
				expect(
					evaluationInputs.editorialManifest.concentrationReview
						.selectedStoryCount,
				).toBe(1);
				expect(evaluationInputs.buildArticleIdentities()).toEqual([
					{
						articleId: "candidate-1",
						sourceReferences: [],
						claimIds: [],
						researchDomains: [],
						organizations: [],
					},
				]);
				expect(evaluationInputs.historicalRegression).toEqual(
					historicalRegression,
				);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
