import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyMandatoryCoverage } from "./phase-b.js";

const editionDate = "2026-03-29";
const source = {
	tier: 1,
	type: "rss",
	url: "https://example.test/feed.xml",
	tags: ["developer-tools"],
	lang: "en",
	addedDate: "2026-03-01T00:00:00Z",
	lastVerified: "2026-03-01T00:00:00Z",
	status: "active",
	criticality: "mandatory",
	ringAffinity: [1],
};
let directory: string;
let sourceRegistry: string;
let ledger: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "mandatory-coverage-"));
	sourceRegistry = join(directory, "sources.yml");
	ledger = join(directory, "ledger.json");
	await writeFile(
		sourceRegistry,
		JSON.stringify({
			sources: [
				{ ...source, id: "primary" },
				{ ...source, id: "secondary" },
				{ ...source, id: "inactive", status: "deprecated" },
			],
		}),
	);
});

afterEach(async () => rm(directory, { recursive: true, force: true }));

function observed(sourceId: string, status = "CHECKED_NONE") {
	return {
		sourceId,
		sourceFamily: "vendor",
		organization: "Example",
		criticality: "high",
		status,
	};
}

async function checkCoverage(
	sourceRecords: ReturnType<typeof observed>[],
	registryPath = sourceRegistry,
) {
	await writeFile(
		ledger,
		JSON.stringify({
			executionContext: {
				editionDate,
				sourceIds: sourceRecords.map(({ sourceId }) => sourceId),
			},
			sourceRecords,
		}),
	);
	return verifyMandatoryCoverage({
		editionDate,
		"source-registry": registryPath,
		"complete-discovery-ledger": ledger,
	});
}

describe("registry-backed mandatory discovery coverage", () => {
	it("reads the existing mandatory monitoring declarations from the checked-in registry", async () => {
		const mandatorySources = [
			"vscode-releases",
			"github-copilot-cli-releases",
			"github-copilot-vscode",
			"github-copilot-coding-agent",
		];
		const registryPath = join(__dirname, "../../../../data/sources.yml");
		await expect(
			checkCoverage(
				mandatorySources.map((sourceId) => observed(sourceId)),
				registryPath,
			),
		).resolves.toMatchObject({
			verified: true,
			mandatorySourceIds: mandatorySources,
		});
	});
	it("blocks a mandatory source omitted from both the ledger plan and results", async () => {
		await expect(checkCoverage([observed("primary")])).rejects.toThrow(
			/Mandatory coverage verification failed: secondary/,
		);
	});

	it.each(["INACCESSIBLE", "NOT_CHECKED"])(
		"blocks a mandatory source recorded as %s even if the ledger downgrades its criticality",
		async (status) => {
			await expect(
				checkCoverage([
					observed("primary"),
					observed("secondary", status),
				]),
			).rejects.toThrow(
				/Mandatory coverage verification failed: secondary/,
			);
		},
	);

	it("publishes a positive report when both active mandatory sources were checked", async () => {
		await expect(
			checkCoverage([
				observed("primary"),
				observed("secondary", "CHECKED_FOUND"),
			]),
		).resolves.toMatchObject({
			verified: true,
			outputArtifacts: [
				{ artifactId: "mandatory-coverage-report", required: true },
			],
		});
	});

	it("blocks when the registry defines no active mandatory sources", async () => {
		await writeFile(
			sourceRegistry,
			JSON.stringify({
				sources: [{ ...source, id: "primary", criticality: "high" }],
			}),
		);
		await expect(checkCoverage([observed("primary")])).rejects.toThrow(
			/No active mandatory sources/,
		);
	});
});
