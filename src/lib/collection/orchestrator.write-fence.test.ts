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

it("does not persist discovery history or checkpoints after takeover during retrieval", async () => {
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
	const previousHistory =
		JSON.stringify({
			id: "previous",
			sourceId: "fixture",
			contentHash: "old",
		}) + "\n";
	const historyFile = `${new Date().toISOString().slice(0, 10)}.jsonl`;
	await writeFile(join("history", historyFile), previousHistory);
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
