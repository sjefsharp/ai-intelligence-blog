import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Ajv } from "ajv";
import { z } from "astro/zod";
import verificationSchema from "../../../../data/schemas/evidence-verification.json" with { type: "json" };
import {
	copilotReleaseDateLocator,
	copilotReleaseFeed,
	copilotReleaseId,
	copilotReleaseMetadata,
	copilotReleaseRepo,
	copilotReleaseSourceId,
	copilotReleaseUrl,
	isCopilotAtomId,
} from "../../collection/adapters/copilot-release-web.js";
import { verifyClaims } from "../../evidence-verification/engine.js";
import type { ClaimVerificationInput } from "../../evidence-verification/types.js";
import { EditionContextSchema } from "../schema.js";
import { fencedWrite } from "../write-fence.js";
import { loadSourceRegistry } from "./phase-a.js";
import { readDistinctCollectedItems, validateCandidate } from "./phase-c.js";

const validator = new Ajv({ formats: { "date-time": true, uri: true } });
const validateVerification = validator.compile(verificationSchema);
const candidateReference = z.object({
	id: z.string(),
	discoveryId: z.string(),
	sourceIds: z.array(z.string()),
	tier: z.literal([1, 2, 3]),
	temporalEligibility: z.object({
		status: z.enum(["NEW_PASS", "NEW_FAIL", "TIME_UNVERIFIED", "CATCH_UP"]),
		noveltyClassification: z.object({ editionDate: z.string() }),
	}),
});
const releaseMetadata = z.object({
	tagName: z.string().min(1).max(255),
	draft: z.literal(false),
});
const sourceDate = z.iso.datetime({ offset: true });

type SourceRegistry = Awaited<ReturnType<typeof loadSourceRegistry>>;
type DiscoveryIndex = Map<
	string,
	ReturnType<typeof readDistinctCollectedItems>[number]
>;

function readVerificationCandidates(content: string, editionDate: string) {
	const identifiers = new Set<string>();
	return content.split(/\r?\n/).flatMap((line, index) => {
		if (!line.trim()) return [];
		try {
			const raw: unknown = JSON.parse(line);
			if (!validateCandidate(raw))
				throw new Error("Record does not match the candidate schema");
			const candidate = candidateReference.parse(raw);
			if (
				candidate.temporalEligibility.noveltyClassification
					.editionDate !== editionDate ||
				identifiers.has(candidate.id)
			) {
				throw new Error("Wrong edition or duplicate candidate ID");
			}
			identifiers.add(candidate.id);
			return [candidate];
		} catch (cause) {
			throw new Error(`Invalid candidate artifact at line ${index + 1}`, {
				cause,
			});
		}
	});
}

function prepareReleaseClaim(
	candidate: z.infer<typeof candidateReference>,
	context: { discovery: DiscoveryIndex; registry: SourceRegistry },
): ClaimVerificationInput {
	const item = context.discovery.get(candidate.discoveryId);
	const source = item && context.registry.get(item.sourceId);
	if (
		!item ||
		source?.status !== "active" ||
		candidate.tier !== source.tier ||
		!candidate.sourceIds.includes(item.sourceId)
	) {
		throw new Error(
			`No matching discovery and registry source for candidate ${candidate.id}`,
		);
	}
	const metadata = releaseMetadata.safeParse(item.rawMetadata);
	const releaseUrl = new URL(item.url);
	const web = copilotReleaseMetadata.safeParse(item.rawMetadata);
	const isCopilot = item.sourceId === copilotReleaseSourceId;
	const isPublicRelease =
		isCopilot &&
		web.success &&
		source.repo === copilotReleaseRepo &&
		source.url === copilotReleaseFeed &&
		item.url === copilotReleaseUrl(web.data.tagName) &&
		isCopilotAtomId(web.data.atomId, web.data.tagName) &&
		item.id === copilotReleaseId(web.data.atomId) &&
		web.data.publicationEvidence.url === item.url &&
		web.data.publicationEvidence.datetime === item.publishedAt;
	if (
		source.type !== "github" ||
		!source.repo ||
		!metadata.success ||
		(isCopilot
			? !isPublicRelease
			: !/^github_release_\d+$/.test(item.id) ||
				releaseUrl.origin !== "https://github.com" ||
				decodeURIComponent(releaseUrl.pathname) !==
					`/${source.repo}/releases/tag/${metadata.data.tagName}`)
	) {
		throw new Error(
			`No supported structured release evidence for candidate ${candidate.id}`,
		);
	}
	const { tagName } = metadata.data;
	const publicationTimestamp = sourceDate.parse(item.publishedAt);
	return {
		candidateId: candidate.id,
		candidateStableId: candidate.id,
		claim: `${source.repo} published GitHub release ${tagName}.`,
		claimType: "software-release",
		sourceId: item.sourceId,
		sourceUrl: item.url,
		sourceTitle: item.title,
		publicationTimestamp,
		retrievedAt: sourceDate.parse(item.retrievedAt),
		supportingEvidence: [
			{
				sourceId: item.sourceId,
				classification: "VERIFIED_FACT",
				url: item.url,
				locator: isPublicRelease
					? copilotReleaseDateLocator
					: "GitHub Releases API: tag_name, draft, published_at",
				extractedText: JSON.stringify(
					isPublicRelease
						? {
								tag: tagName,
								datetime: web.data.publicationEvidence.datetime,
							}
						: {
								tag_name: tagName,
								draft: false,
								published_at: publicationTimestamp,
							},
				),
				timestamp: publicationTimestamp,
				timestampType: "original-publication",
				confidence: 1,
				tier: source.tier,
				evidenceRole: "primary",
				applicableMethods: ["primary-source-inspection"],
			},
		],
	};
}

export async function verifyCandidateClaims(input: {
	editionContext: unknown;
	candidates: string;
	"consolidated-discovery": string;
	"source-registry": string;
}) {
	const { editionDate } = EditionContextSchema.parse(input.editionContext);
	const [candidateContent, discoveryContent, registry] = await Promise.all([
		readFile(input.candidates, "utf8"),
		readFile(input["consolidated-discovery"], "utf8"),
		loadSourceRegistry(input["source-registry"]),
	]);
	const discovery = new Map(
		readDistinctCollectedItems(discoveryContent, registry).map((item) => [
			item.id,
			item,
		]),
	);
	const claims = readVerificationCandidates(candidateContent, editionDate)
		.filter(
			({ temporalEligibility }) =>
				temporalEligibility.status === "NEW_PASS" ||
				temporalEligibility.status === "CATCH_UP",
		)
		.map((candidate) =>
			prepareReleaseClaim(candidate, { discovery, registry }),
		);
	if (claims.length === 0) throw new Error("No eligible claims to verify");
	const records = await verifyClaims(claims);
	for (const record of records) {
		if (!validateVerification(record))
			throw new Error(
				`Invalid verification record for ${record.candidateId}: ${validator.errorsText(validateVerification.errors)}`,
			);
	}
	const directory = `data/evidence-verification/${editionDate}`;
	const path = `${directory}/${randomUUID()}.json`;
	await fencedWrite(async () => {
		await mkdir(directory, { recursive: true });
		await writeFile(
			path,
			`${JSON.stringify({ editionDate, records }, null, 2)}\n`,
			{ flag: "wx" },
		);
	});
	return {
		outputArtifacts: [
			{ artifactId: "verified-claims", path, required: true },
		],
	};
}
