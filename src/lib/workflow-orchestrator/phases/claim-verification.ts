import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Temporal } from "@js-temporal/polyfill";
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
	inspectGitHubReleasePage,
	isCopilotAtomId,
} from "../../collection/adapters/copilot-release-web.js";
import { verifyClaims } from "../../evidence-verification/engine.js";
import type {
	ClaimVerificationInput,
	ClaimVerificationRecord,
} from "../../evidence-verification/types.js";
import { EditionContextSchema } from "../schema.js";
import { fencedWrite } from "../write-fence.js";
import { loadSourceRegistry } from "./phase-a.js";
import { readDistinctCollectedItems, validateCandidate } from "./phase-c.js";

const validator = new Ajv({ formats: { "date-time": true, uri: true } });
export const validateVerification =
	validator.compile<ClaimVerificationRecord>(verificationSchema);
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
const antigravityRepo = "google-antigravity/antigravity-cli";
const githubReleasePath =
	/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/tag\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,254})$/;

type SourceRegistry = Awaited<ReturnType<typeof loadSourceRegistry>>;
type DiscoveryItem = ReturnType<typeof readDistinctCollectedItems>[number];
type DiscoveryIndex = Map<string, DiscoveryItem>;

export const verificationExclusion = z.strictObject({
	candidateId: z.string().regex(/^cand_[a-z0-9]{16}$/),
	sourceId: z.string().min(1),
	reason: z.literal("unsupported-optional-rss-evidence"),
});
type VerificationExclusion = z.infer<typeof verificationExclusion>;
type InspectedPage = Awaited<ReturnType<typeof inspectGitHubReleasePage>> & {
	retrievedAt: string;
};

export function isUnsupportedOptionalFeed(
	item: DiscoveryItem,
	registry: SourceRegistry,
) {
	const source = registry.get(item.sourceId);
	// This applies to unsupported evidence types only, not a failed check of a
	// release that the verifier knows how to inspect.
	return (
		source?.status === "active" &&
		source.type === "rss" &&
		source.criticality !== "mandatory" &&
		new URL(item.url).hostname !== "github.com"
	);
}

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

async function prepareCandidateClaim(
	candidate: z.infer<typeof candidateReference>,
	context: {
		discovery: DiscoveryIndex;
		registry: SourceRegistry;
		publisherRepos: ReadonlySet<string>;
		inspectedPages: Map<string, InspectedPage>;
	},
): Promise<ClaimVerificationInput | VerificationExclusion> {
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
	const match = githubReleasePath.exec(item.url);
	if (
		source.type === "rss" &&
		match?.[0] === item.url &&
		(context.publisherRepos.has(match[1]) ||
			(match[1] === antigravityRepo &&
				/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(match[2])))
	) {
		const [, repo, tagName] = match;
		const feedTimestamp = sourceDate.parse(item.publishedAt);
		let page = context.inspectedPages.get(item.url);
		if (!page) {
			page = {
				...(await inspectGitHubReleasePage(repo, tagName)),
				retrievedAt: new Date().toISOString(),
			};
			context.inspectedPages.set(item.url, page);
		}
		if (Temporal.Instant.compare(feedTimestamp, page.datetime) !== 0) {
			throw new Error(
				`Public release timestamp disagrees with discovery for candidate ${candidate.id}`,
			);
		}
		return releaseClaim({
			candidateId: candidate.id,
			sourceId: item.sourceId,
			url: item.url,
			tier: source.tier,
			repo,
			tagName,
			publicationTimestamp: page.datetime,
			retrievedAt: page.retrievedAt,
			sourceTitle: `${repo} ${tagName}`,
			sourcePublisher: repo,
			publicPage: true,
			graphicsRename: page.graphicsRename,
		});
	}
	if (isUnsupportedOptionalFeed(item, context.registry)) {
		return verificationExclusion.parse({
			candidateId: candidate.id,
			sourceId: item.sourceId,
			reason: "unsupported-optional-rss-evidence",
		});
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
	return releaseClaim({
		candidateId: candidate.id,
		sourceId: item.sourceId,
		url: item.url,
		tier: source.tier,
		repo: source.repo,
		tagName: metadata.data.tagName,
		publicationTimestamp: sourceDate.parse(item.publishedAt),
		retrievedAt: sourceDate.parse(item.retrievedAt),
		sourceTitle: item.title,
		publicPage: isPublicRelease,
	});
}

function releaseClaim({
	candidateId,
	sourceId,
	url,
	tier,
	repo,
	tagName,
	publicationTimestamp,
	retrievedAt,
	sourceTitle,
	sourcePublisher,
	publicPage,
	graphicsRename,
}: {
	candidateId: string;
	sourceId: string;
	url: string;
	tier: ClaimVerificationInput["supportingEvidence"][number]["tier"];
	repo: string;
	tagName: string;
	publicationTimestamp: string;
	retrievedAt: string;
	sourceTitle: string;
	sourcePublisher?: string;
	publicPage: boolean;
	graphicsRename?: InspectedPage["graphicsRename"];
}): ClaimVerificationInput {
	const documentedChange =
		graphicsRename &&
		`Its release notes document a terminal graphics configuration rename from ${graphicsRename.from} to ${graphicsRename.to}.`;
	return {
		candidateId,
		candidateStableId: candidateId,
		claim: `${repo} published GitHub release ${tagName}.${documentedChange ? ` ${documentedChange}` : ""}`,
		claimType: "software-release",
		sourceId,
		sourceUrl: url,
		sourceTitle,
		sourcePublisher,
		publicationTimestamp,
		retrievedAt,
		supportingEvidence: [
			{
				sourceId,
				classification: "VERIFIED_FACT",
				url,
				locator: publicPage
					? copilotReleaseDateLocator
					: "GitHub Releases API: tag_name, draft, published_at",
				extractedText: JSON.stringify(
					publicPage
						? {
								tag: tagName,
								datetime: publicationTimestamp,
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
				tier,
				evidenceRole: "primary",
				applicableMethods: ["primary-source-inspection"],
			},
			...(graphicsRename
				? [
						{
							sourceId,
							url,
							tier,
							classification: "VERIFIED_FACT" as const,
							locator:
								"GitHub release notes: terminal graphics configuration rename",
							extractedText: `Changed the terminal graphics override environment variable from ${graphicsRename.from} to ${graphicsRename.to}`,
							timestamp: publicationTimestamp,
							timestampType: "original-publication" as const,
							confidence: 1,
							evidenceRole: "primary" as const,
							applicableMethods: [
								"primary-source-inspection" as const,
							],
						},
					]
				: []),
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
	const publisherRepos = new Set(
		[...registry.values()].flatMap((source) =>
			source.status === "active" &&
			source.type === "github" &&
			source.repo
				? [source.repo]
				: [],
		),
	);
	const inspectedPages = new Map<string, InspectedPage>();
	const claims: ClaimVerificationInput[] = [];
	const exclusions: VerificationExclusion[] = [];
	for (const candidate of readVerificationCandidates(
		candidateContent,
		editionDate,
	)) {
		const { status } = candidate.temporalEligibility;
		if (status !== "NEW_PASS" && status !== "CATCH_UP") continue;
		const result = await prepareCandidateClaim(candidate, {
			discovery,
			registry,
			publisherRepos,
			inspectedPages,
		});
		if ("reason" in result) exclusions.push(result);
		else claims.push(result);
	}
	if (claims.length === 0) throw new Error("No eligible claims to verify");
	const records = await verifyClaims(claims);
	for (const record of records) {
		if (!validateVerification(record))
			throw new Error(
				`Invalid verification record: ${validator.errorsText(validateVerification.errors)}`,
			);
	}
	const directory = `data/evidence-verification/${editionDate}`;
	const path = `${directory}/${randomUUID()}.json`;
	await fencedWrite(async () => {
		await mkdir(directory, { recursive: true });
		await writeFile(
			path,
			`${JSON.stringify({ editionDate, records, ...(exclusions.length && { exclusions }) }, null, 2)}\n`,
			{ flag: "wx" },
		);
	});
	return {
		outputArtifacts: [
			{ artifactId: "verified-claims", path, required: true },
		],
	};
}
