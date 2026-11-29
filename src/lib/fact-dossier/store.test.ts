/** Fact dossier persistence tests. */

import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FactDossierStore } from "./store.js";

describe("FactDossierStore.listEditions", () => {
	let testDirectory: string | undefined;

	afterEach(async () => {
		if (testDirectory) {
			await fs.rm(testDirectory, { recursive: true, force: true });
			testDirectory = undefined;
		}
	});

	it("lists persisted edition dates in ascending order", async () => {
		const testRoot = await fs.mkdtemp(
			path.join(tmpdir(), "fact-dossier-editions-"),
		);
		testDirectory = testRoot;
		const editionDates = ["2026-03-01", "2025-02-14", "2024-12-31"];

		await Promise.all(
			editionDates.map((editionDate) =>
				fs.writeFile(
					path.join(testRoot, `edition_${editionDate}.json`),
					"{}",
				),
			),
		);
		await fs.writeFile(path.join(testRoot, "unrelated.json"), "{}");

		expect(await new FactDossierStore(testRoot).listEditions()).toEqual([
			"2024-12-31",
			"2025-02-14",
			"2026-03-01",
		]);
	});
});
