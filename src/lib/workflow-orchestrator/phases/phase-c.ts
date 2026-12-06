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
	rawMetadata: z.unknown().optional(),
});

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

export function readDistinctCollectedItems(content: string) {
	const observations = new Map<string, unknown>();
	return content.split(/\r?\n/).flatMap((line, index) => {
		if (!line.trim()) return [];
		const lineNumber = index + 1;
		const { raw, item } = readCollectedItem(line, lineNumber);
		if (observations.has(item.id)) {
			if (!isDeepStrictEqual(observations.get(item.id), raw)) {
				throw new Error(
					`Conflicting discovery ID ${item.id} at line ${lineNumber}`,
				);
			}
			return [];
		}
		observations.set(item.id, raw);
		return [item];
	});
}

function classifyCandidate(
	item: z.infer<typeof collectedItem>,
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
		sourceIds: [item.sourceId],
		proposedType: "daily-brief",
		tier,
		triageDate: edition.windowResolvedAt,
		triageBy: "temporal-eligibility",
		status: "proposed",
		temporalEligibility: {
			status: deriveTemporalEligibilityStatus(noveltyClassification),
			rationale: noveltyClassification.reasoning,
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
	const candidates = readDistinctCollectedItems(content).map((item) =>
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
