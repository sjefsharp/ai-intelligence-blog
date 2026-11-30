import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDailyIndex } from "../../publication/metadata.js";
import { DailyIndexSchema } from "../../publication/schema.js";
import { claimEditionLock, withOwnedEditionLock } from "../edition-lock.js";
import { runWithEditionWriteFence } from "../write-fence.js";
import { aggregateEvidence, produceCompletionReport } from "./phase-h.js";

const editionDate = "2099-01-02";
const editionId = `edition_${editionDate}`;
let originalCwd: string;
let workspace: string;

beforeEach(() => {
	originalCwd = process.cwd();
	workspace = mkdtempSync(join(tmpdir(), "phase-h-daily-index-"));
	process.chdir(workspace);
});

afterEach(() => {
	process.chdir(originalCwd);
	rmSync(workspace, { recursive: true, force: true });
});

async function aggregateWithH02State(state: string): Promise<string> {
	const manifestPath = join(workspace, "execution-manifest.json");
	writeFileSync(
		manifestPath,
		JSON.stringify({
			stages: [
				{
					stageId: "wfs_h02_assemble_website_derivatives",
					state,
				},
			],
		}),
	);

	const result = await aggregateEvidence({
		editionDate,
		"execution-manifest": manifestPath,
	});
	const evidencePackage = JSON.parse(
		readFileSync(result.outputArtifacts[0].path, "utf8"),
	);
	return evidencePackage.publicationEvidence.websiteDerivatives[2].status;
}

async function completionReportWithH02State(state: string) {
	const artifactPaths = {
		newsletter: join(workspace, "publication.md"),
		listening: join(workspace, "listening.md"),
		researchAudit: join(workspace, "research-audit.md"),
		dailyIndex: join(workspace, "index.md"),
	};
	for (const [name, path] of Object.entries(artifactPaths)) {
		writeFileSync(path, `# Synthetic ${name}\n`);
		writeFileSync(
			`${path}.meta.json`,
			JSON.stringify({ lifecycleStatus: "VALIDATED" }),
		);
	}

	const dailyIndex = DailyIndexSchema.parse(
		createDailyIndex(
			{
				editionId: `edition_${editionDate}`,
				editionDate,
				editionWindow: {
					editionDate,
					start: "2099-01-01T05:00:00+01:00[Europe/Amsterdam]",
					end: "2099-01-02T05:00:00+01:00[Europe/Amsterdam]",
					timezone: "Europe/Amsterdam",
					durationHours: 24,
				},
				reportingWindow: {
					start: "2099-01-01T04:00:00Z",
					end: "2099-01-02T04:00:00Z",
					timezone: "Europe/Amsterdam",
				},
			},
			[
				{
					contentType: "newsletter",
					artifactId: "pubart_0000000000000001",
					title: "Newsletter",
					description: "Synthetic fixture.",
					lifecycleStatus: "VALIDATED",
				},
				{
					contentType: "listening-narrative",
					artifactId: "pubart_0000000000000002",
					title: "Listening narrative",
					description: "Synthetic fixture.",
					lifecycleStatus: "VALIDATED",
					estimatedListeningDurationMinutes: 10,
				},
				{
					contentType: "research-audit",
					artifactId: "pubart_0000000000000003",
					title: "Research audit",
					description: "Synthetic fixture.",
					lifecycleStatus: "VALIDATED",
				},
			],
			[],
			{
				byTopic: [],
				bySource: [],
				byOrganization: [],
				byResearchDomain: [],
			},
			[],
			"phase-h-test",
		),
	);
	writeFileSync(
		`${artifactPaths.dailyIndex}.meta.json`,
		JSON.stringify(dailyIndex),
	);

	const executionManifestPath = join(workspace, "completion-manifest.json");
	writeFileSync(
		executionManifestPath,
		JSON.stringify({
			editionDate,
			stages: [
				{
					stageId: "wfs_h02_assemble_website_derivatives",
					state,
					resourcesUsed: {},
				},
			],
			resourcesUsed: {},
		}),
	);
	const evidencePackagePath = join(workspace, "completion-evidence.json");
	writeFileSync(
		evidencePackagePath,
		JSON.stringify({ packageId: "test-package" }),
	);

	return produceCompletionReport({
		editionDate,
		"execution-manifest": executionManifestPath,
		"evidence-package": evidencePackagePath,
		"final-newsletter": artifactPaths.newsletter,
		"final-listening-nl": artifactPaths.listening,
		"final-research-audit": artifactPaths.researchAudit,
		"final-daily-index": artifactPaths.dailyIndex,
	});
}

describe("Phase H daily-index validation evidence", () => {
	it("records the exact discovery ledger bound by the workflow engine", async () => {
		const ledgerPath = join(workspace, "complete-discovery-ledger.json");
		writeFileSync(ledgerPath, JSON.stringify({ editionDate }));

		const result = await aggregateEvidence({
			editionDate,
			"complete-discovery-ledger": ledgerPath,
		});
		const evidencePackage = JSON.parse(
			readFileSync(result.outputArtifacts[0].path, "utf8"),
		);

		expect(evidencePackage.sourceEvidence.discoveryLedgerPath).toBe(
			ledgerPath,
		);
	});

	it("does not report an index as validated when H02 failed", async () => {
		await expect(aggregateWithH02State("FAILED")).resolves.toBe("FAILED");
	});

	it("reports an index as validated only after H02 succeeds", async () => {
		await expect(aggregateWithH02State("SUCCEEDED")).resolves.toBe(
			"VALIDATED",
		);
	});

	it("does not persist the aggregate package after lock takeover", async () => {
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);

		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() => aggregateWithH02State("SUCCEEDED"),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");
		expect(existsSync(join(workspace, "data/evidence-packages"))).toBe(
			false,
		);
	});

	it("uses H02 workflow evidence instead of a lifecycle field on the index", async () => {
		const result = await completionReportWithH02State("SUCCEEDED");

		expect(result.report.finalArtifacts.dailyIndex.status).toBe(
			"VALIDATED",
		);
		expect(result.acceptanceInputs.finalArtifacts.dailyIndex.status).toBe(
			"VALIDATED",
		);
	});

	it("does not persist the completion report after lock takeover", async () => {
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);

		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() => completionReportWithH02State("SUCCEEDED"),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");
		expect(existsSync(join(workspace, "data/workflow-reports"))).toBe(
			false,
		);
		expect(existsSync(join(workspace, "data/acceptance-gate"))).toBe(false);
	});
});
