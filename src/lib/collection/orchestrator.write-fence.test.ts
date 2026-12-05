import {
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	claimEditionLock,
	withOwnedEditionLock,
} from "../workflow-orchestrator/edition-lock.js";
import { runWithEditionWriteFence } from "../workflow-orchestrator/write-fence.js";
import { CollectionOrchestrator } from "./orchestrator.js";

const originalCwd = process.cwd();
const editionId = "edition_2026-03-29";
let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "collection-write-fence-"));
	process.chdir(root);
});

afterEach(async () => {
	vi.unstubAllGlobals();
	process.chdir(originalCwd);
	await rm(root, { recursive: true, force: true });
});

async function createCollector() {
	await writeFile(
		"sources.yml",
		JSON.stringify({
			sources: [
				{
					id: "fixture",
					type: "rss",
					url: "https://example.test/feed",
					status: "active",
					ringAffinity: [1],
				},
			],
		}),
	);
	await mkdir("history");
	const orchestrator = new CollectionOrchestrator({
		sourceRegistryPath: "sources.yml",
		outputDir: "history",
		checkpointDir: "checkpoints",
		defaultTimeoutMs: 2000,
		defaultRateLimit: 60,
		maxConcurrency: 1,
		userAgent: "test",
	});
	await orchestrator.initialize();
	return orchestrator;
}

function fetchFixtureFeed(items: { slug: string; publishedAt: string }[]) {
	const entries = items.map(
		({ slug, publishedAt }) =>
			`<item><title>${slug}</title><link>https://example.test/${slug}</link><pubDate>${publishedAt}</pubDate></item>`,
	);
	return new Response(
		`<rss version="2.0"><channel><title>Fixture</title>${entries.join("")}</channel></rss>`,
		{
			headers: { "content-type": "application/rss+xml" },
		},
	);
}

it("stores the newest item in the checkpoint for an authorized run", async () => {
	const orchestrator = await createCollector();
	const owner = await claimEditionLock(editionId, false);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () =>
			fetchFixtureFeed([
				{ slug: "older", publishedAt: "Sat, 28 Mar 2026 10:00:00 GMT" },
				{
					slug: "newest",
					publishedAt: "Sat, 28 Mar 2026 12:00:00 GMT",
				},
				{
					slug: "middle",
					publishedAt: "Sat, 28 Mar 2026 11:00:00 GMT",
				},
			]),
		),
	);

	const result = await runWithEditionWriteFence(
		(publish) => withOwnedEditionLock(owner, publish),
		() =>
			orchestrator.runJob({
				jobId: "fixture",
				name: "Fixture",
				sourceIds: [],
				rings: [1],
				outputDir: "history",
			}),
	);
	const newest = result.results[0]?.items.find(
		({ title }) => title === "newest",
	);
	expect(newest).toBeDefined();
	expect(
		JSON.parse(await readFile(join("checkpoints", "fixture.json"), "utf8")),
	).toMatchObject({
		cursor: newest?.id,
		lastProcessedAt: "2026-03-28T12:00:00.000Z",
		itemsProcessed: 3,
	});
});

it("does not create a source checkpoint for an empty feed", async () => {
	const orchestrator = await createCollector();
	const owner = await claimEditionLock(editionId, false);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => fetchFixtureFeed([])),
	);

	const result = await runWithEditionWriteFence(
		(publish) => withOwnedEditionLock(owner, publish),
		() =>
			orchestrator.runJob({
				jobId: "fixture",
				name: "Fixture",
				sourceIds: [],
				rings: [1],
				outputDir: "history",
			}),
	);

	expect(result.results[0]?.status).toBe("CHECKED_NONE");
	expect(await readdir("checkpoints")).toEqual([]);
});

it("does not persist discovery history or checkpoints after takeover during retrieval", async () => {
	const orchestrator = await createCollector();
	const previousHistory =
		JSON.stringify({
			id: "previous",
			sourceId: "fixture",
			contentHash: "old",
		}) + "\n";
	const historyFile = `${new Date().toISOString().slice(0, 10)}.jsonl`;
	await writeFile(join("history", historyFile), previousHistory);
	const owner = await claimEditionLock(editionId, false);
	const fetchFeed = vi.fn(async () => {
		await claimEditionLock(editionId, true);
		return new Response(
			`<rss version="2.0"><channel><title>Fixture</title><item>
			<title>New item</title><link>https://example.test/item</link>
			<description>Fixture description</description><pubDate>Sat, 28 Mar 2026 10:00:00 GMT</pubDate>
		</item></channel></rss>`,
			{ headers: { "content-type": "application/rss+xml" } },
		);
	});
	vi.stubGlobal("fetch", fetchFeed);

	const run = runWithEditionWriteFence(
		(publish) => withOwnedEditionLock(owner, publish),
		() =>
			orchestrator.runJob({
				jobId: "fixture",
				name: "Fixture",
				sourceIds: [],
				rings: [1],
				outputDir: "history",
			}),
	);

	await expect(run).rejects.toThrow("lost ownership");
	expect(fetchFeed).toHaveBeenCalledOnce();
	expect(await readdir("history")).toEqual([historyFile]);
	expect(await readFile(join("history", historyFile), "utf8")).toBe(
		previousHistory,
	);
	await expect(readdir("checkpoints")).rejects.toMatchObject({
		code: "ENOENT",
	});
});
