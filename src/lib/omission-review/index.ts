/**
 * Omission Review — Module Exports
 *
 * Second discovery and omission-detection stage for the AI Intelligence pipeline.
 */

export * from "./types.js";
export * from "./engine.js";

import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "astro/zod";
import {
	createOmissionReviewEngine,
	hasOnlyMissingPriorDossiers,
} from "./engine.js";
import type { OmissionReviewInput } from "./types.js";
import { isBlockingOmissionGap, isBroaderSearch } from "./coverage-policy.js";
import {
	DISCOVERY_LEDGER_VERSION,
	SOURCE_FAMILIES,
} from "../discovery-ledger/types.js";
import { CanonicalFactDossierSchema } from "../fact-dossier/schema.js";
import { validateFactDossier } from "../fact-dossier/validate.js";
import { getHistoricalComparisonDates } from "../historical-regression/window.js";
import { loadSourceRegistry } from "../workflow-orchestrator/phases/phase-a.js";

const artifactPath = z.string().min(1);
const stageInput = z.object({
	editionDate: z.iso.date(),
	"canonical-fact-dossier": artifactPath,
	"complete-discovery-ledger": artifactPath,
	"source-registry": artifactPath,
	"previous-edition-dossiers": artifactPath.optional(),
});
const ring = z.literal([1, 2, 3]);
const sourceObservation = z.object({
	sourceId: z.string().min(1),
	canonicalUrl: z.string().min(1),
	editionDate: z.iso.date(),
	rings: z.array(ring).nonempty(),
	status: z.enum([
		"CHECKED_FOUND",
		"CHECKED_NONE",
		"NOT_CHECKED",
		"INACCESSIBLE",
		"ERROR",
	]),
	researchDomains: z.array(z.string()),
	sourceUrls: z.array(z.string()).optional(),
	sourceFamily: z.enum(SOURCE_FAMILIES),
	organization: z.string().min(1),
	criticality: z.enum(["mandatory", "high", "standard", "supplementary"]),
	cadence: z.enum([
		"continuous",
		"daily",
		"weekly",
		"bi-weekly",
		"monthly",
		"quarterly",
		"manual",
	]),
});
const completeLedger = z.object({
	version: z.literal(DISCOVERY_LEDGER_VERSION),
	executionContext: z.object({
		editionDate: z.iso.date(),
		rings: z.array(ring),
	}),
	sourceRecords: z.array(sourceObservation).nonempty(),
});

async function loadDossierHistory(editionDate: string, directory?: string) {
	const dates = getHistoricalComparisonDates(editionDate);
	const observations = await Promise.all(
		dates.map(async (date) => {
			if (!directory) return { date, status: "missing" } as const;
			let content: string;
			try {
				content = await readFile(
					join(directory, `edition_${date}.json`),
					"utf8",
				);
			} catch (error) {
				const missing =
					error instanceof Error &&
					"code" in error &&
					error.code === "ENOENT";
				return {
					date,
					status: missing ? "missing" : "unreadable",
				} as const;
			}
			let value: unknown;
			try {
				value = JSON.parse(content);
			} catch {
				return { date, status: "invalid" } as const;
			}
			const dossier = CanonicalFactDossierSchema.safeParse(value);
			if (
				!dossier.success ||
				dossier.data.editionDate !== date ||
				dossier.data.editionId !== `edition_${date}` ||
				!validateFactDossier(dossier.data).valid
			) {
				return { date, status: "invalid" } as const;
			}
			return {
				date,
				status: "available",
				dossier: dossier.data,
			} as const;
		}),
	);
	return {
		previousEditionDossiers: observations.flatMap((row) =>
			row.status === "available" ? [row.dossier] : [],
		),
		historyLimitations: observations.flatMap((row) =>
			row.status === "available"
				? []
				: [{ date: row.date, status: row.status }],
		),
	};
}

/** Run C04 against the exact predecessor files selected by the orchestrator. */
export async function executeOmissionReview(rawInput: unknown) {
	const input = stageInput.parse(rawInput);
	const { editionDate } = input;
	const dossierPath = input["canonical-fact-dossier"];
	const dossierDirectory = dirname(dossierPath);
	if (basename(dossierDirectory) !== "fact-dossiers") {
		throw new Error(
			"C04 requires a dossier from the fact-dossiers directory",
		);
	}
	const [dossierJson, ledgerJson, registry] = await Promise.all([
		readFile(dossierPath, "utf8"),
		readFile(input["complete-discovery-ledger"], "utf8"),
		loadSourceRegistry(input["source-registry"]),
	]);
	const canonicalDossier = CanonicalFactDossierSchema.parse(
		JSON.parse(dossierJson),
	);
	if (
		canonicalDossier.editionDate !== editionDate ||
		canonicalDossier.editionId !== `edition_${editionDate}`
	) {
		throw new Error("Omission review dossier belongs to another edition");
	}
	const validation = validateFactDossier(canonicalDossier);
	if (!validation.valid)
		throw new Error(
			`Invalid omission review dossier: ${validation.errors.join("; ")}`,
		);

	const ledger = completeLedger.parse(JSON.parse(ledgerJson));
	if (
		ledger.executionContext.editionDate !== editionDate ||
		ledger.sourceRecords.some(
			(record) => record.editionDate !== editionDate,
		)
	) {
		throw new Error("Omission review ledger belongs to another edition");
	}
	if (new Set(ledger.executionContext.rings).size !== 3)
		throw new Error(
			"Omission review requires a three-ring discovery ledger",
		);

	// Registry identity and tier are authoritative. The discovery ledger carries
	// the monitoring classification used for this run, even for failed checks.
	const sourceRegistry: OmissionReviewInput["sourceRegistry"] = new Map();
	for (const record of ledger.sourceRecords) {
		const source = registry.get(record.sourceId);
		if (source?.status !== "active" || source.url !== record.canonicalUrl) {
			throw new Error(
				`Omission review ledger source does not match the active registry: ${record.sourceId}`,
			);
		}
		const previous = sourceRegistry.get(source.id);
		sourceRegistry.set(source.id, {
			...source,
			ringAffinity: [
				...new Set([
					...(previous?.ringAffinity ?? []),
					...record.rings,
				]),
			],
			researchDomains: [
				...new Set([
					...(previous?.researchDomains ?? []),
					...record.researchDomains,
				]),
			],
			sourceFamily: record.sourceFamily,
			organization: record.organization,
			criticality:
				source.criticality === "mandatory"
					? "mandatory"
					: record.criticality,
			cadence: record.cadence,
		});
	}

	const history = await loadDossierHistory(
		editionDate,
		input["previous-edition-dossiers"],
	);
	const reportDirectory = join(dirname(dossierDirectory), "omission-reviews");
	const result = await createOmissionReviewEngine(reportDirectory).execute({
		...history,
		editionDate,
		canonicalDossier,
		discoveryLedgerRecords: ledger.sourceRecords,
		sourceRegistry,
		reviewerId: "workflow-omission-review",
	});
	const unexecuted = result.report.alternativeStrategiesExecuted.filter(
		(strategy) =>
			!strategy.executed &&
			!isBroaderSearch(strategy.strategy) &&
			!(
				strategy.strategy === "prior-edition-historical-comparison" &&
				hasOnlyMissingPriorDossiers(history)
			),
	);
	const blocking = result.report.remainingCoverageGaps.filter(
		isBlockingOmissionGap,
	);
	const missingMandatory = [...registry.values()].filter(
		(source) =>
			source.status === "active" &&
			source.criticality === "mandatory" &&
			!ledger.sourceRecords.some(
				(record) =>
					record.sourceId === source.id &&
					(record.status === "CHECKED_FOUND" ||
						record.status === "CHECKED_NONE"),
			),
	);
	if (unexecuted.length || blocking.length || missingMandatory.length) {
		throw new Error(
			`Omission review incomplete: ${unexecuted.map((strategy) => strategy.strategy).join(", ") || "no blocking strategy failures"}; ${blocking.length} blocking gaps; ${missingMandatory.length} failed or missing mandatory source checks. Report: ${result.reportPath}`,
		);
	}
	// The current engine reports proposed repairs without applying them. Do not
	// label the original dossier as repaired when a change is required.
	if (
		result.addedCandidates.length ||
		result.updatedCandidates.length ||
		result.report.criticalAndMaterialOmissionsRepaired.length
	) {
		throw new Error(
			`Omission review repairs have not been applied. Report: ${result.reportPath}`,
		);
	}
	return {
		outputArtifacts: [
			{
				artifactId: "omission-review-report",
				path: result.reportPath,
				required: true,
			},
			{
				artifactId: "repaired-fact-dossier",
				path: dossierPath,
				required: true,
			},
		],
	};
}
