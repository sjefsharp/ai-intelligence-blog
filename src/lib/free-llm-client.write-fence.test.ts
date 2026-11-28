import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	CacheManager,
	CheckpointManager,
	type CacheEntry,
} from "./free-llm-client.js";
import {
	claimEditionLock,
	withOwnedEditionLock,
} from "./workflow-orchestrator/edition-lock.js";
import { runWithEditionWriteFence } from "./workflow-orchestrator/write-fence.js";

const editionId = "edition_2099-02-14";
const originalCwd = process.cwd();
let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "free-llm-write-fence-"));
	process.chdir(root);
});

afterEach(() => {
	process.chdir(originalCwd);
	rmSync(root, { recursive: true, force: true });
});

describe("LLM persistent state write fencing", () => {
	it("does not create cache or checkpoint directories during loading", () => {
		const cacheDir = join(root, "cache");
		const checkpointDir = join(root, "checkpoints");

		new CacheManager(cacheDir);
		new CheckpointManager(checkpointDir);

		expect(existsSync(cacheDir)).toBe(false);
		expect(existsSync(checkpointDir)).toBe(false);
	});

	it("rejects a cache write after edition-lock takeover", async () => {
		const cacheDir = join(root, "cache");
		const cache = new CacheManager(cacheDir);
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);
		const cacheEntry: CacheEntry = {
			response: "cached response",
			tokensUsed: 12,
			timestamp: 1,
			requestHash: "request-hash",
		};

		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() => cache.set(cacheEntry.requestHash, cacheEntry),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");
		expect(existsSync(cacheDir)).toBe(false);
	});

	it("rejects a cache clear after edition-lock takeover", async () => {
		const cacheDir = join(root, "cache");
		const cache = new CacheManager(cacheDir);
		const cacheEntry: CacheEntry = {
			response: "cached response",
			tokensUsed: 12,
			timestamp: 1,
			requestHash: "request-hash",
		};
		await cache.set(cacheEntry.requestHash, cacheEntry);
		const cachePath = join(cacheDir, `${cacheEntry.requestHash}.json`);
		const originalCacheEntry = readFileSync(cachePath, "utf-8");
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);

		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() => cache.clear(),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");
		expect(readFileSync(cachePath, "utf-8")).toBe(originalCacheEntry);
	});

	it("rejects checkpoint creation after edition-lock takeover", async () => {
		const checkpointDir = join(root, "checkpoints");
		const checkpoints = new CheckpointManager(checkpointDir);
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);

		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() => checkpoints.create("request-1", "test", 2),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");
		expect(existsSync(checkpointDir)).toBe(false);
	});

	it("rejects a checkpoint update after edition-lock takeover", async () => {
		const checkpointDir = join(root, "checkpoints");
		const checkpoints = new CheckpointManager(checkpointDir);
		const checkpoint = await checkpoints.create("request-1", "test", 2);
		const checkpointPath = join(checkpointDir, `${checkpoint.id}.json`);
		const originalCheckpoint = readFileSync(checkpointPath, "utf-8");
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);

		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() => checkpoints.update(checkpoint.id, 1, { stale: true }),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");
		expect(readFileSync(checkpointPath, "utf-8")).toBe(originalCheckpoint);
	});

	it("rejects checkpoint completion after edition-lock takeover", async () => {
		const checkpointDir = join(root, "checkpoints");
		const checkpoints = new CheckpointManager(checkpointDir);
		const checkpoint = await checkpoints.create("request-1", "test", 2);
		const checkpointPath = join(checkpointDir, `${checkpoint.id}.json`);
		const originalCheckpoint = readFileSync(checkpointPath, "utf-8");
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);

		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() => checkpoints.complete(checkpoint.id, { stale: true }),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");
		expect(readFileSync(checkpointPath, "utf-8")).toBe(originalCheckpoint);
	});

	it("rejects checkpoint deletion after edition-lock takeover", async () => {
		const checkpointDir = join(root, "checkpoints");
		const checkpoints = new CheckpointManager(checkpointDir);
		const checkpoint = await checkpoints.create("request-1", "test", 2);
		const checkpointPath = join(checkpointDir, `${checkpoint.id}.json`);
		const originalCheckpoint = readFileSync(checkpointPath, "utf-8");
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);

		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() => checkpoints.delete(checkpoint.id),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");
		expect(readFileSync(checkpointPath, "utf-8")).toBe(originalCheckpoint);
	});
});
