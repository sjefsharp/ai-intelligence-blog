import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { getEditorialWindow } from "../../editorial-window.js";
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

async function classifyRows(rows: string[]) {
	const discoveryPath = "discovery.jsonl";
	await writeFile(discoveryPath, rows.join("\n"));
	return classifyTemporalEligibility({
		"consolidated-discovery": discoveryPath,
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
	});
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
