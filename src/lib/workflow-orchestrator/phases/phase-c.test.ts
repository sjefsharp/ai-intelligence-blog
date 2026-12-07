import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { getEditorialWindow } from "../../editorial-window.js";
import { verifyCandidateClaims } from "./claim-verification.js";
import { classifyTemporalEligibility } from "./phase-c.js";

const editionDate = "2026-03-29";
const window = getEditorialWindow(editionDate);
const sourceRegistry = fileURLToPath(
	new URL("../../../../data/sources.yml", import.meta.url),
);
const originalCwd = process.cwd();
const candidatePath = `data/candidates/${editionDate}.jsonl`;
const discovery = {
	id: "discovery-release",
	sourceId: "vscode-releases",
	title: "Release notes",
	url: "https://example.test/release",
	publishedAt: "2026-03-28T10:00:00Z",
};
let directory: string;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "temporal-eligibility-"));
	process.chdir(directory);
});

afterEach(async () => {
	process.chdir(originalCwd);
	await rm(directory, { recursive: true, force: true });
});

const stageInput = {
	"consolidated-discovery": "discovery.jsonl",
	"source-registry": sourceRegistry,
	editionContext: {
		editionId: `edition_${editionDate}`,
		editionDate,
		timezone: "Europe/Amsterdam",
		reportingWindow: {
			start: window.start,
			end: window.end,
			startZoned: window.startZoned.toString(),
			endZoned: window.endZoned.toString(),
			durationHours: window.durationHours,
		},
		windowResolvedAt: "2026-03-29T05:00:00Z",
	},
};

async function classifyRows(rows: string[]) {
	await writeFile(stageInput["consolidated-discovery"], rows.join("\n"));
	return classifyTemporalEligibility(stageInput);
}

it("classifies a repeated discovery record only once", async () => {
	await classifyRows([
		JSON.stringify(discovery),
		JSON.stringify({ ...discovery }),
	]);
	const records = (await readFile(candidatePath, "utf8")).trim().split("\n");
	expect(records.map((record) => JSON.parse(record).discoveryId)).toEqual([
		discovery.id,
	]);
});

it("keeps a conflicting RSS timestamp out of the brief without dropping other candidates", async () => {
	const article = {
		...discovery,
		sourceId: "openai-news",
		url: "https://openai.com/index/fixture-article/",
		rawMetadata: { guid: "https://openai.com/index/fixture-article/" },
	};
	const discrepancy = { ...article, publishedAt: "2026-03-29T04:30:00Z" };
	const other = { ...discovery, id: "independent-item" };
	for (const rows of [
		[article, discrepancy, other],
		[discrepancy, article, other],
	]) {
		await classifyRows(rows.map((item) => JSON.stringify(item)));
		const candidates = (await readFile(candidatePath, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(
			candidates.map(({ discoveryId, temporalEligibility }) => [
				discoveryId,
				temporalEligibility.status,
			]),
		).toEqual([
			[article.id, "TIME_UNVERIFIED"],
			[other.id, "NEW_PASS"],
		]);
		expect(candidates[0].temporalEligibility).not.toHaveProperty(
			"publicationTimestampUsed",
		);
	}
});

const arxivDiscovery = {
	...discovery,
	id: "arxiv_2603.12345v1",
	sourceId: "arxiv-cs-cl",
	ring: 1,
	url: "https://arxiv.org/abs/2603.12345v1",
	title: "Example cross-listed preprint",
	retrievedAt: "2026-03-29T05:01:00Z",
	rawMetadata: { arxivId: "2603.12345v1", categories: ["cs.CL", "cs.LG"] },
};
const crossListing = {
	...arxivDiscovery,
	sourceId: "arxiv-cs-lg",
	retrievedAt: "2026-03-29T05:03:00Z",
};

it("keeps one stable candidate and both arXiv sources for a cross-listed version", async () => {
	await classifyRows([JSON.stringify(arxivDiscovery)]);
	const original = JSON.parse(await readFile(candidatePath, "utf8"));
	const rows = [crossListing, arxivDiscovery].map((item) =>
		JSON.stringify(item),
	);
	await classifyRows(rows);
	const candidateContent = await readFile(candidatePath, "utf8");
	expect(candidateContent.trim().split("\n")).toHaveLength(1);
	expect(JSON.parse(candidateContent)).toEqual({
		...original,
		sourceIds: ["arxiv-cs-cl", "arxiv-cs-lg"],
	});
	await expect(readFile("discovery.jsonl", "utf8")).resolves.toBe(
		rows.join("\n"),
	);
});

it("keeps cross-listed arXiv evidence subject to the claim verification gate", async () => {
	await classifyRows(
		[arxivDiscovery, crossListing].map((item) => JSON.stringify(item)),
	);
	await expect(
		verifyCandidateClaims({ ...stageInput, candidates: candidatePath }),
	).rejects.toThrow("No supported structured release evidence for candidate");
});

it.each([
	["publication timestamp", { publishedAt: "2026-03-28T11:00:00Z" }],
	[
		"paper metadata",
		{
			rawMetadata: {
				...arxivDiscovery.rawMetadata,
				updated: "2026-03-29T01:00:00Z",
			},
		},
	],
	["non-arXiv source", { sourceId: "vscode-releases" }],
])(
	"rejects a matching arXiv ID with conflicting %s",
	async (_field, change) => {
		await expect(
			classifyRows([
				JSON.stringify(arxivDiscovery),
				JSON.stringify({ ...crossListing, ...change }),
			]),
		).rejects.toThrow(
			`Conflicting discovery ID ${arxivDiscovery.id} at line 2`,
		);
		await expect(readFile(candidatePath)).rejects.toMatchObject({
			code: "ENOENT",
		});
	},
);

it("rejects conflicting discovery identities before writing candidates", async () => {
	await expect(
		classifyRows([
			JSON.stringify(discovery),
			JSON.stringify({ ...discovery, url: "https://example.test/other" }),
		]),
	).rejects.toThrow(`Conflicting discovery ID ${discovery.id} at line 2`);
	await expect(readFile(candidatePath)).rejects.toMatchObject({
		code: "ENOENT",
	});
});

it("rejects malformed discovery rows before writing candidates", async () => {
	await expect(
		classifyRows([JSON.stringify(discovery), "not JSON"]),
	).rejects.toThrow("Invalid consolidated discovery at line 2");
	await expect(readFile(candidatePath)).rejects.toMatchObject({
		code: "ENOENT",
	});
});
