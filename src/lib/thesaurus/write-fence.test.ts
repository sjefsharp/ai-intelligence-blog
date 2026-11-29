import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { promises as fsPromises } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	claimEditionLock,
	withOwnedEditionLock,
} from "../workflow-orchestrator/edition-lock.js";
import { runWithEditionWriteFence } from "../workflow-orchestrator/write-fence.js";
import { evaluateThesaurus } from "./index.js";
import {
	createThesaurusArtifact,
	loadThesaurusArtifact,
	createChangeProposal,
	loadChangeProposals,
	saveThesaurusArtifact,
	saveChangeProposal,
	saveCheckpoint,
	writeThesaurusMarkdown,
} from "./store.js";

const editionDate = "2099-01-02";
const editionId = `edition_${editionDate}`;
const originalCwd = process.cwd();
let workspace: string;

function spyOnThesaurusDirectoryCreation() {
	const attemptedDirectories: string[] = [];
	const originalMkdir = fsPromises.mkdir.bind(fsPromises);
	const mkdirSpy = vi
		.spyOn(fsPromises, "mkdir")
		.mockImplementation((path, options) => {
			const pathString = String(path);
			if (pathString.includes(join("data", "thesaurus"))) {
				attemptedDirectories.push(pathString);
				return Promise.resolve(undefined);
			}
			return originalMkdir(path, options);
		});
	return { attemptedDirectories, mkdirSpy };
}

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "thesaurus-write-fence-"));
	process.chdir(workspace);
});

afterEach(() => {
	process.chdir(originalCwd);
	rmSync(workspace, { recursive: true, force: true });
	vi.restoreAllMocks();
});

describe("thesaurus workflow write fencing", () => {
	it("does not create directories when loading proposals", async () => {
		const { attemptedDirectories, mkdirSpy } =
			spyOnThesaurusDirectoryCreation();

		try {
			await loadChangeProposals();
			expect(attemptedDirectories).toEqual([]);
		} finally {
			mkdirSpy.mockRestore();
		}
	});

	it("does not persist its evaluation after lock takeover", async () => {
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);
		const { attemptedDirectories } = spyOnThesaurusDirectoryCreation();

		let failure: unknown;
		try {
			await runWithEditionWriteFence(
				(publish) => withOwnedEditionLock(owner, publish),
				() => evaluateThesaurus({ editionDate }),
			);
		} catch (error) {
			failure = error;
		}

		const evaluationDirectory = join(
			workspace,
			"data/thesaurus/evaluations",
		);
		expect(existsSync(evaluationDirectory)).toBe(false);
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toContain("CONCURRENT_EXECUTION");
		expect(attemptedDirectories).toEqual([]);
	});

	it("does not initialize thesaurus directories for artifacts after lock takeover", async () => {
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);
		const { attemptedDirectories, mkdirSpy } =
			spyOnThesaurusDirectoryCreation();
		const artifact = await createThesaurusArtifact([], { editionDate });

		try {
			await expect(
				runWithEditionWriteFence(
					(publish) => withOwnedEditionLock(owner, publish),
					() => saveThesaurusArtifact(artifact),
				),
			).rejects.toThrow("CONCURRENT_EXECUTION");
			expect(attemptedDirectories).toEqual([]);
		} finally {
			mkdirSpy.mockRestore();
		}
	});

	it("does not initialize thesaurus directories for Markdown after lock takeover", async () => {
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);
		const { attemptedDirectories, mkdirSpy } =
			spyOnThesaurusDirectoryCreation();

		try {
			await expect(
				runWithEditionWriteFence(
					(publish) => withOwnedEditionLock(owner, publish),
					() => writeThesaurusMarkdown([]),
				),
			).rejects.toThrow("CONCURRENT_EXECUTION");
			expect(attemptedDirectories).toEqual([]);
		} finally {
			mkdirSpy.mockRestore();
		}
	});

	it("does not initialize thesaurus directories for proposals after lock takeover", async () => {
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);
		const { attemptedDirectories, mkdirSpy } =
			spyOnThesaurusDirectoryCreation();
		const proposal = createChangeProposal(
			editionId,
			"ADD",
			[
				{
					sourceId: "test-source",
					url: "https://example.com/source",
					title: "Test source",
					tier: 1,
					accessedAt: "2026-01-01T00:00:00.000Z",
					retrievalStatus: "CHECKED_FOUND",
					confidence: 1,
				},
			],
			"Test proposal justification",
			"test",
		);

		try {
			await expect(
				runWithEditionWriteFence(
					(publish) => withOwnedEditionLock(owner, publish),
					() => saveChangeProposal(proposal),
				),
			).rejects.toThrow("CONCURRENT_EXECUTION");
			expect(attemptedDirectories).toEqual([]);
		} finally {
			mkdirSpy.mockRestore();
		}
	});

	it("does not initialize thesaurus directories for checkpoints after lock takeover", async () => {
		const owner = await claimEditionLock(editionId, false);
		await claimEditionLock(editionId, true);
		const { attemptedDirectories, mkdirSpy } =
			spyOnThesaurusDirectoryCreation();

		try {
			await expect(
				runWithEditionWriteFence(
					(publish) => withOwnedEditionLock(owner, publish),
					() =>
						saveCheckpoint("test-checkpoint", {
							status: "pending",
						}),
				),
			).rejects.toThrow("CONCURRENT_EXECUTION");
			expect(attemptedDirectories).toEqual([]);
		} finally {
			mkdirSpy.mockRestore();
		}
	});
});

describe("current thesaurus artifact selection", () => {
	it("selects by generatedAt instead of random artifact ID", async () => {
		const storedFiles = new Map<string, string>();
		const mkdirSpy = vi
			.spyOn(fsPromises, "mkdir")
			.mockResolvedValue(undefined as never);
		const writeSpy = vi
			.spyOn(fsPromises, "writeFile")
			.mockImplementation(async (filePath, data) => {
				storedFiles.set(String(filePath), String(data));
				return undefined as never;
			});
		const renameSpy = vi
			.spyOn(fsPromises, "rename")
			.mockImplementation(async (source, destination) => {
				const content = storedFiles.get(String(source));
				if (content === undefined)
					throw new Error("Missing temporary file");
				storedFiles.delete(String(source));
				storedFiles.set(String(destination), content);
			});
		const readSpy = vi
			.spyOn(fsPromises, "readFile")
			.mockImplementation(async (filePath) => {
				const content = storedFiles.get(String(filePath));
				if (content === undefined)
					throw new Error("Missing fixture file");
				return content as never;
			});
		const readdirSpy = vi
			.spyOn(fsPromises, "readdir")
			.mockImplementation(
				async () =>
					[...storedFiles.keys()].map(
						(filePath) => filePath.split("/").at(-1) ?? "",
					) as never,
			);

		try {
			const olderArtifact = await createThesaurusArtifact([], {
				editionDate,
			});
			const newerArtifact = await createThesaurusArtifact([], {
				editionDate,
			});
			await saveThesaurusArtifact({
				...olderArtifact,
				artifactId: "thesart_ffffffffffffffff",
				generatedAt: "2026-01-01T00:00:00.000Z",
			});
			await saveThesaurusArtifact({
				...newerArtifact,
				artifactId: "thesart_0000000000000000",
				generatedAt: "2026-01-02T00:00:00.000Z",
			});

			expect((await loadThesaurusArtifact())?.artifactId).toBe(
				"thesart_0000000000000000",
			);
		} finally {
			mkdirSpy.mockRestore();
			writeSpy.mockRestore();
			renameSpy.mockRestore();
			readSpy.mockRestore();
			readdirSpy.mockRestore();
		}
	});
});
