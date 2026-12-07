/**
 * Historical Regression — Module Exports
 *
 * Rolling seven-calendar-day historical regression stage. Compares the current
 * canonical fact dossier against accessible previous editions and their
 * supporting evidence, producing structured findings for editorial selection.
 *
 * This stage does not redefine novelty classification, evidence verification,
 * omission detection or editorial ranking, and it never modifies previously
 * published editions.
 */

export * from "./schema.js";
export * from "./window.js";
export * from "./matching.js";
export * from "./classifier.js";
export * from "./edition-store.js";
export * from "./semantic.js";
export * from "./store.js";
export * from "./engine.js";

import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { z } from "astro/zod";
import { CanonicalFactDossierSchema } from "../fact-dossier/schema.js";
import { validateFactDossier } from "../fact-dossier/validate.js";
import { runHistoricalRegression } from "./engine.js";

const stageInput = z.object({
	editionDate: z.iso.date(),
	"canonical-fact-dossier": z.string().min(1),
});

/** Execute C05 against the current dossier and return its persisted report. */
export async function executeHistoricalRegression(rawInput: unknown) {
	const input = stageInput.parse(rawInput);
	const { editionDate } = input;
	const dossierPath = input["canonical-fact-dossier"];
	const dossierDirectory = dirname(dossierPath);
	if (basename(dossierDirectory) !== "fact-dossiers") {
		throw new Error(
			"C05 requires a dossier from the fact-dossiers directory",
		);
	}
	const canonicalDossier = CanonicalFactDossierSchema.parse(
		JSON.parse(await readFile(dossierPath, "utf8")),
	);
	if (
		canonicalDossier.editionDate !== editionDate ||
		canonicalDossier.editionId !== `edition_${editionDate}`
	) {
		throw new Error(
			"Historical regression dossier belongs to another edition",
		);
	}
	const validation = validateFactDossier(canonicalDossier);
	if (!validation.valid) {
		throw new Error(
			`Invalid historical regression dossier: ${validation.errors.join("; ")}`,
		);
	}
	const { saveResult } = await runHistoricalRegression({
		editionDate,
		canonicalDossier,
		dataDir: dirname(dossierDirectory),
		persist: true,
	});
	if (!saveResult)
		throw new Error("Historical regression report was not persisted");
	return {
		outputArtifacts: [
			{
				artifactId: "historical-regression-report",
				path: saveResult.path,
				required: true,
			},
		],
	};
}
