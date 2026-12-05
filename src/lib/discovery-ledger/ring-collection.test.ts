import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	runRing1Discovery,
	runRing2Discovery,
	runRing3Discovery,
} from "./index.js";

const originalCwd = process.cwd();
const editionDate = "2026-03-29";
let root: string;

beforeEach(async () => {
	vi.setSystemTime(new Date("2026-03-29T05:00:00Z"));
	root = await mkdtemp(join(tmpdir(), "ring-collection-"));
	process.chdir(root);
	await mkdir("data");
	await writeFile(
		"data/sources.yml",
		JSON.stringify({
			sources: [1, 2, 3].map((ring) => ({
				id: `ring-${ring}`,
				status: "active",
				type: "rss",
				url: `https://example.test/ring-${ring}`,
				ringAffinity: [ring],
			})),
		}),
	);
});

afterEach(async () => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	process.chdir(originalCwd);
	await rm(root, { recursive: true, force: true });
});

it("rejects an invalid edition before reading the registry", async () => {
	await expect(
		runRing1Discovery({
			editionDate: "../other",
			"source-registry": "data/sources.yml",
		}),
	).rejects.toThrow("Invalid discovery edition date");
});

it("requires a readable registry path", async () => {
	await expect(
		runRing1Discovery({
			editionDate,
			"source-registry": "memory://source-registry",
		}),
	).rejects.toThrow("readable source registry path");
});

it("rejects a ring with no configured sources", async () => {
	await writeFile("data/sources.yml", "sources: []");
	await expect(
		runRing3Discovery({
			editionDate,
			"source-registry": "data/sources.yml",
		}),
	).rejects.toThrow("No active sources are classified for Ring 3");
});

it("does not report coverage when the only source is unavailable", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(null, { status: 403 })),
	);
	await expect(
		runRing2Discovery({
			editionDate,
			"source-registry": "data/sources.yml",
		}),
	).rejects.toThrow("No Ring 2 source checks succeeded");
});

it.each([
	[1, runRing1Discovery],
	[2, runRing2Discovery],
	[3, runRing3Discovery],
] as const)(
	"persists the selected Ring %i observations for the requested edition",
	async (ring, run) => {
		const fetchFeed = vi.fn(
			async (_input: RequestInfo | URL) =>
				new Response(
					`<rss version="2.0"><channel><title>Fixture</title><item><title>Release</title><link>https://example.test/release</link><pubDate>Sat, 28 Mar 2026 10:00:00 GMT</pubDate></item></channel></rss>`,
					{
						headers: { "content-type": "application/rss+xml" },
					},
				),
		);
		vi.stubGlobal("fetch", fetchFeed);
		const result = await run({
			editionDate,
			"source-registry": "data/sources.yml",
		});
		const [discovered, ledger] = result.outputArtifacts;
		expect(fetchFeed).toHaveBeenCalledOnce();
		expect(String(fetchFeed.mock.calls[0]?.[0])).toBe(
			`https://example.test/ring-${ring}`,
		);
		expect(discovered.artifactId).toBe(`ring${ring}-discovered`);
		expect(ledger.artifactId).toBe(`ring${ring}-ledger`);
		expect(
			JSON.parse(await readFile(discovered.path, "utf8")),
		).toMatchObject({ ring, sourceId: `ring-${ring}` });
		expect(JSON.parse(await readFile(ledger.path, "utf8"))).toMatchObject({
			executionContext: {
				editionDate,
				rings: [ring],
				sourceIds: [`ring-${ring}`],
			},
			sourceRecords: [
				{ sourceId: `ring-${ring}`, status: "CHECKED_FOUND" },
			],
		});
	},
);
