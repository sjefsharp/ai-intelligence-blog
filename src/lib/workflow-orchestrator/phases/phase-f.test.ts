import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { claimEditionLock, withOwnedEditionLock } from "../edition-lock.js";
import { runWithEditionWriteFence } from "../write-fence.js";
import { executeBoundedRepairs } from "./phase-f.js";

const editionDate = "2099-01-02";
const editionId = `edition_${editionDate}`;
const originalCwd = process.cwd();
let workspace: string;

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "phase-f-write-fence-"));
	process.chdir(workspace);
});

afterEach(() => {
	process.chdir(originalCwd);
	rmSync(workspace, { recursive: true, force: true });
});

describe("Phase F output fencing", () => {
	it("does not persist repair outputs after lock takeover", async () => {
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);

		await expect(
			runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() => executeBoundedRepairs({ editionDate }),
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");

		expect(existsSync(join(workspace, "data/quality/repairs"))).toBe(false);
	});
});
