import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	loadListeningNarrative,
	loadListeningPublicationMetadata,
} from "./inputs.js";

let temporaryDirectory: string | undefined;

afterEach(() => {
	if (temporaryDirectory) {
		rmSync(temporaryDirectory, { recursive: true, force: true });
		temporaryDirectory = undefined;
	}
});

function createTemporaryDirectory(): string {
	temporaryDirectory = mkdtempSync(join(tmpdir(), "listening-evaluation-"));
	return temporaryDirectory;
}

describe("listening evaluation inputs", () => {
	it("loads narrative and publication metadata from a path artifact", () => {
		const directory = createTemporaryDirectory();
		const narrativePath = join(directory, "narrative.md");
		const artifactId = "pubart_0000000000000001";
		const traceability = {
			segments: [{ type: "opening", claimIds: [], sourceIds: [] }],
			claimCoverage: [],
			sourceCoverage: [],
			storyCoverage: [],
		};
		const metadata = {
			artifactId,
			traceability,
			title: "Listening edition",
		};
		const input = {
			editionDate: "2025-01-15",
			"listening-nl-md": { path: narrativePath },
		};

		writeFileSync(narrativePath, "# Listening edition", "utf8");
		writeFileSync(
			`${narrativePath}.meta.json`,
			JSON.stringify(metadata),
			"utf8",
		);

		expect(loadListeningNarrative(input)).toEqual({
			markdown: "# Listening edition",
			artifactId,
			traceability,
		});
		expect(loadListeningPublicationMetadata(input, artifactId)).toEqual(
			metadata,
		);
	});

	it("loads a narrative from a filename string", () => {
		const directory = createTemporaryDirectory();
		const narrativePath = join(directory, "narrative.md");
		writeFileSync(narrativePath, "# String path narrative", "utf8");

		const narrative = loadListeningNarrative({
			"listening-nl-md": narrativePath,
		});

		expect(narrative.markdown).toBe("# String path narrative");
		expect(narrative.artifactId).toMatch(/^pubart_[a-z0-9]{16}$/);
	});

	it("provides defaults for inline content without publication metadata", () => {
		const input = {
			editionDate: "2025-01-15",
			listeningNlMd: { content: "# Inline narrative" },
		};
		const narrative = loadListeningNarrative(input);

		expect(narrative.markdown).toBe("# Inline narrative");
		expect(narrative.artifactId).toMatch(/^pubart_[a-z0-9]{16}$/);
		expect(narrative.traceability).toEqual({
			segments: [],
			claimCoverage: [],
			sourceCoverage: [],
			storyCoverage: [],
		});
		expect(
			loadListeningPublicationMetadata(input, narrative.artifactId),
		).toEqual({
			artifactId: narrative.artifactId,
			editionId: "edition_2025-01-15",
			editionDate: "2025-01-15",
			contentType: "listening-narrative",
			language: "nl",
			canonicalFilename: "",
			title: "",
			description: "",
			lifecycleStatus: "DRAFT",
			validationStatus: "pending",
		});
	});
});
