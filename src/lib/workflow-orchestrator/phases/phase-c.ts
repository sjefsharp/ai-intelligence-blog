import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { Ajv } from "ajv";
import { z } from "astro/zod";
import candidateNewsSchema from "../../../../data/schemas/candidate-news.json" with { type: "json" };
import factDossierSchema from "../../../../data/schemas/canonical-fact-dossier.json" with { type: "json" };
import { deriveTemporalEligibilityStatus } from "../../fact-dossier/consolidator.js";
import { classifyNovelty } from "../../novelty-classification.js";
import { EditionContextSchema, type EditionContext } from "../schema.js";
import { fencedWrite } from "../write-fence.js";
import { loadSourceRegistry } from "./phase-a.js";

const collectedItem = z.object({
	id: z.string().min(1),
	sourceId: z.string().min(1),
	url: z.url({ protocol: /^https?$/ }),
	title: z.string().min(1),
	summary: z.string().optional(),
	publishedAt: z.string().optional(),
	firstDisclosedAt: z.string().optional(),
	retrievedAt: z.string().optional(),
	eventDate: z.string().optional(),
	lastModifiedAt: z.string().optional(),
	ring: z.literal([1, 2, 3]).optional(),
	researchDomains: z.array(z.string()).optional(),
	subdomainTags: z.array(z.string()).optional(),
	rawMetadata: z.unknown().optional(),
});

const arxivObservation = z.looseObject({
	id: z.string(),
	sourceId: z.string(),
	ring: z.literal([1, 2, 3]),
	retrievedAt: z.iso.datetime({ offset: true }),
	researchDomains: z.array(z.string()).optional(),
	subdomainTags: z.array(z.string()).optional(),
	rawMetadata: z.looseObject({ arxivId: z.string().regex(/v[1-9]\d*$/) }),
});
const datedFeedObservation = z.looseObject({
	publishedAt: z.iso.datetime({ offset: true }),
	firstDisclosedAt: z.undefined().optional(),
	rawMetadata: z.looseObject({ guid: z.string().min(1) }),
});
const collectionFields = new Set([
	"sourceId",
	"ring",
	"retrievedAt",
	"researchDomains",
	"subdomainTags",
]);

const validator = new Ajv({ formats: { "date-time": true, uri: true } });
validator.addSchema(factDossierSchema);
export const validateCandidate = validator.compile(candidateNewsSchema);

type SourceRegistry = Awaited<ReturnType<typeof loadSourceRegistry>>;

function readCollectedItem(line: string, lineNumber: number) {
	try {
		const raw: unknown = JSON.parse(line);
		return { raw, item: collectedItem.parse(raw) };
	} catch (cause) {
		throw new Error(
			`Invalid consolidated discovery at line ${lineNumber}`,
			{ cause },
		);
	}
}

function arxivPaperEvidence(raw: unknown, registry: SourceRegistry) {
	const result = arxivObservation.safeParse(raw);
	if (!result.success) return undefined;
	const evidence = result.data;
	const source = registry.get(evidence.sourceId);
	if (
		source?.type !== "arxiv" ||
		source.status !== "active" ||
		evidence.id !== `arxiv_${evidence.rawMetadata.arxivId}`
	)
		return undefined;

	// Category queries can observe the same version. Compare all fields except
	// collection provenance; the original rows remain in the discovery artifact.
	return {
		paper: Object.fromEntries(
			Object.entries(evidence).filter(
				([field]) => !collectionFields.has(field),
			),
		),
		tier: source.tier,
	};
}

function feedRecordWithoutPublicationTime(raw: unknown) {
	const result = datedFeedObservation.safeParse(raw);
	if (!result.success) return undefined;
	const { publishedAt: _observedTime, ...identityAndContent } = result.data;
	return identityAndContent;
}

export function readDistinctCollectedItems(
	content: string,
	registry: SourceRegistry,
) {
	const observations = new Map<
		string,
		ReturnType<typeof readCollectedItem> & {
			sourceIds: Set<string>;
			publicationTimeConflict?: boolean;
		}
	>();
	for (const [index, line] of content.split(/\r?\n/).entries()) {
		if (!line.trim()) continue;
		const lineNumber = index + 1;
		const { raw, item } = readCollectedItem(line, lineNumber);
		const previous = observations.get(item.id);
		if (!previous) {
			observations.set(item.id, {
				raw,
				item,
				sourceIds: new Set([item.sourceId]),
			});
			continue;
		}
		if (isDeepStrictEqual(previous.raw, raw)) continue;
		const source = registry.get(item.sourceId);
		if (
			source?.type === "rss" &&
			source.status === "active" &&
			previous.item.sourceId === item.sourceId
		) {
			const original = feedRecordWithoutPublicationTime(previous.raw);
			const duplicate = feedRecordWithoutPublicationTime(raw);
			if (
				original &&
				duplicate &&
				isDeepStrictEqual(original, duplicate)
			) {
				// The feed supplied two dates for the same record. Retain the raw
				// observations but do not use either date for eligibility.
				previous.item = { ...previous.item, publishedAt: undefined };
				previous.publicationTimeConflict = true;
				continue;
			}
		}
		const currentEvidence = arxivPaperEvidence(raw, registry);
		const previousEvidence = arxivPaperEvidence(previous.raw, registry);
		if (
			!currentEvidence ||
			!previousEvidence ||
			!isDeepStrictEqual(previousEvidence.paper, currentEvidence.paper)
		) {
			throw new Error(
				`Conflicting discovery ID ${item.id} at line ${lineNumber}`,
			);
		}
		previous.sourceIds.add(item.sourceId);
		if (
			currentEvidence.tier < previousEvidence.tier ||
			(currentEvidence.tier === previousEvidence.tier &&
				item.sourceId < previous.item.sourceId)
		) {
			observations.set(item.id, {
				raw,
				item,
				sourceIds: previous.sourceIds,
			});
		}
	}
	return [...observations.values()].map(
		({ item, sourceIds, publicationTimeConflict }) => ({
			...item,
			publicationTimeConflict,
			sourceIds: [...sourceIds].sort((left, right) =>
				left.localeCompare(right, "en"),
			),
		}),
	);
}

export function classifyCandidate(
	item: ReturnType<typeof readDistinctCollectedItems>[number],
	context: { edition: EditionContext; registry: SourceRegistry },
) {
	const { edition, registry } = context;
	const source = registry.get(item.sourceId);
	if (source?.status !== "active") {
		throw new Error(
			`Discovery source is not active in the registry: ${item.sourceId}`,
		);
	}
	const { tier } = source;
	const noveltyClassification = classifyNovelty({
		title: item.title,
		summary: item.summary ?? "",
		proposedPublicationTimestamp: item.publishedAt ?? "",
		sourceUrls: [item.url],
		sourceTier: tier,
		editionDate: edition.editionDate,
	});
	const candidate = {
		id: `cand_${createHash("sha256").update(item.id).digest("hex").slice(0, 16)}`,
		discoveryId: item.id,
		title: item.title.slice(0, 200),
		summary: (item.summary ?? "").slice(0, 500),
		sourceIds: item.sourceIds,
		proposedType: "daily-brief",
		tier,
		triageDate: edition.windowResolvedAt,
		triageBy: "temporal-eligibility",
		status: "proposed",
		temporalEligibility: {
			status: deriveTemporalEligibilityStatus(noveltyClassification),
			rationale: item.publicationTimeConflict
				? "The feed reports conflicting publication timestamps for the same item."
				: noveltyClassification.reasoning,
			noveltyClassification,
			editionBoundary: {
				start: edition.reportingWindow.startZoned,
				end: edition.reportingWindow.endZoned,
				timezone: edition.timezone,
			},
			publicationTimestampUsed: item.publishedAt,
			firstDisclosureTimestampUsed: item.firstDisclosedAt,
			derivedFrom: "novelty-classification",
			derivedAt: edition.windowResolvedAt,
		},
	};
	if (!validateCandidate(candidate)) {
		throw new Error(
			`Invalid candidate for ${item.id}: ${validator.errorsText(validateCandidate.errors)}`,
		);
	}
	return candidate;
}

export async function classifyTemporalEligibility(input: {
	editionContext: unknown;
	"consolidated-discovery": string;
	"source-registry": string;
}) {
	const edition = EditionContextSchema.parse(input.editionContext);
	const [content, registry] = await Promise.all([
		readFile(input["consolidated-discovery"], "utf8"),
		loadSourceRegistry(input["source-registry"]),
	]);
	const candidates = readDistinctCollectedItems(content, registry).map(
		(item) =>
			JSON.stringify(classifyCandidate(item, { edition, registry })),
	);
	const path = `data/candidates/${edition.editionDate}.jsonl`;
	await fencedWrite(async () => {
		await mkdir("data/candidates", { recursive: true });
		await writeFile(
			path,
			candidates.length ? `${candidates.join("\n")}\n` : "",
			"utf8",
		);
	});
	return {
		outputArtifacts: [{ artifactId: "candidates", path, required: true }],
	};
}
