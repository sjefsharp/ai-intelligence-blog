import { createHash } from "node:crypto";
import { z } from "astro/zod";
import { getEditorialWindow } from "../../editorial-window.js";
import type { CollectedItem, SourceConfig } from "../types.js";

export const copilotReleaseSourceId = "github-copilot-cli-releases";
export const copilotReleaseRepo = "github/copilot-cli";
const releaseIndex = `https://github.com/${copilotReleaseRepo}/releases`;
const feedCapacity = 10;
export const copilotReleaseFeed = `${releaseIndex}.atom`;
export const copilotReleaseDateLocator =
	'GitHub release page: "released this" relative-time[datetime]';

const utcDate = z.iso.datetime();
const tag = z.string().regex(/^v[0-9][a-zA-Z0-9.-]{0,253}$/);
export const copilotReleaseMetadata = z.object({
	tagName: tag,
	draft: z.literal(false),
	prerelease: z.boolean(),
	atomId: z.string(),
	publicationEvidence: z.object({
		url: z.string(),
		datetime: utcDate,
	}),
});

export function copilotReleaseUrl(tagName: string) {
	return `${releaseIndex}/tag/${tagName}`;
}

export function isCopilotAtomId(id: string, tagName: string) {
	return (
		/^tag:github\.com,2008:Repository\/585860664\/[^/]+$/.test(id) &&
		id.endsWith(`/${tagName}`)
	);
}

export function copilotReleaseId(atomId: string) {
	return `github_web_release_${createHash("sha256").update(atomId).digest("hex")}`;
}

export class CopilotReleaseEvidenceError extends Error {}

export class CopilotReleaseHttpError extends Error {
	constructor(
		readonly url: string,
		readonly status: number,
	) {
		super(`GitHub public release request returned HTTP ${status}: ${url}`);
	}
}

async function getPublicDocument(
	url: string,
	config: Pick<SourceConfig, "userAgent" | "timeoutMs">,
	accept: string,
) {
	const response = await fetch(url, {
		headers: {
			Accept: accept,
			"User-Agent": config.userAgent || "ai-intelligence-blog/1.0",
		},
		redirect: "manual",
		signal: AbortSignal.timeout(config.timeoutMs || 30_000),
	});
	if (response.status !== 200)
		throw new CopilotReleaseHttpError(url, response.status);
	const contentType = response.headers
		.get("content-type")
		?.split(";")[0]
		.trim();
	if (!accept.split(", ").some((type) => type === contentType)) {
		throw new CopilotReleaseEvidenceError(
			`Unexpected GitHub public release content type: ${url}`,
		);
	}
	return response.text();
}

function field(xml: string, name: string) {
	const [value, duplicate] = Array.from(
		xml.matchAll(new RegExp(`<${name}\\b[^>]*>([^<]*)</${name}>`, "g")),
	);
	return duplicate ? undefined : value?.[1].trim();
}

function decodeEntities(text: string) {
	const named: Record<string, string> = {
		amp: "&",
		lt: "<",
		gt: ">",
		quot: '"',
		apos: "'",
		nbsp: " ",
	};
	return text.replace(
		/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi,
		(entity, value: string) => {
			if (!value.startsWith("#")) return named[value] ?? entity;
			const code =
				value[1]?.toLowerCase() === "x"
					? Number.parseInt(value.slice(2), 16)
					: Number.parseInt(value.slice(1), 10);
			return code > 0 && code <= 0x10ffff
				? String.fromCodePoint(code)
				: entity;
		},
	);
}

function parseFeed(xml: string) {
	const document = xml.match(
		/^\s*(?:<\?xml[^?]*\?>\s*)?<feed\b[^>]*\bxmlns="http:\/\/www\.w3\.org\/2005\/Atom"[^>]*>([\s\S]*)<\/feed>\s*$/,
	)?.[1];
	if (!document || /<!--|<!DOCTYPE|<!\[CDATA\[/.test(document))
		throw new CopilotReleaseEvidenceError(
			"Invalid Copilot releases Atom feed",
		);
	const entryPattern = /<entry>([\s\S]*?)<\/entry>/g;
	const entries = [...document.matchAll(entryPattern)];
	const header = document.replace(entryPattern, "");
	if (
		field(header, "id") !== `tag:github.com,2008:${releaseIndex}` ||
		/<\/?entry\b/.test(header) ||
		entries.length === 0 ||
		entries.length > feedCapacity
	) {
		throw new CopilotReleaseEvidenceError(
			"Unexpected Copilot releases Atom feed identity or entry count",
		);
	}
	const identifiers = new Set<string>();
	return entries.map(([, entry]) => {
		const atomId = field(entry, "id");
		const title = field(entry, "title");
		const author = field(entry, "name");
		const updated = utcDate.safeParse(field(entry, "updated"));
		const links = [
			...entry.matchAll(
				/<link\b(?=[^>]*\srel="alternate")(?=[^>]*\shref="([^"]+)")[^>]*\/>/g,
			),
		];
		const url = links[0]?.[1];
		const tagName = tag.safeParse(
			url?.slice(`${releaseIndex}/tag/`.length),
		);
		if (
			/<\/?entry\b/.test(entry) ||
			!atomId ||
			!title ||
			!author ||
			!updated.success ||
			links.length !== 1 ||
			!tagName.success ||
			url !== copilotReleaseUrl(tagName.data) ||
			!isCopilotAtomId(atomId, tagName.data) ||
			identifiers.has(atomId)
		) {
			throw new CopilotReleaseEvidenceError(
				"Invalid or duplicate Copilot release Atom entry",
			);
		}
		identifiers.add(atomId);
		const notes = decodeEntities(field(entry, "content") ?? "");
		return {
			atomId,
			tagName: tagName.data,
			url,
			title: decodeEntities(title),
			author: decodeEntities(author),
			updated: updated.data,
			content: decodeEntities(notes.replace(/<[^>]*>/g, " "))
				.replace(/\s+/g, " ")
				.trim(),
		};
	});
}

function parseReleaseHeader(
	html: string,
	release: { url: string; tagName: string },
	repo = copilotReleaseRepo,
) {
	const url = new URL(release.url);
	const head = html.split("</head>")[0];
	const canonical = [
		...head.matchAll(
			/<meta\b(?=[^>]*\sproperty="og:url")(?=[^>]*\scontent="([^"]+)")[^>]*>/g,
		),
	];
	const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1];
	const bodyStart = main?.search(
		/<div\b[^>]*\sdata-test-selector="body-content"/,
	);
	const header =
		main && bodyStart !== undefined && bodyStart >= 0
			? main.slice(0, bodyStart)
			: "";
	const times = [
		...header.matchAll(
			/<\/a>\s*released this\s*<relative-time\b[^>]*\sdatetime="([^"]+)"[^>]*>/g,
		),
	];
	const datetime = utcDate.safeParse(times[0]?.[1]);
	if (
		canonical.length !== 1 ||
		![url.pathname, url.href].includes(canonical[0][1]) ||
		!header.includes(`href="/${repo}/tree/${release.tagName}"`) ||
		times.length !== 1 ||
		!datetime.success
	) {
		throw new CopilotReleaseEvidenceError(
			`Unverified GitHub release publication timestamp: ${url.href}`,
		);
	}
	return {
		datetime: datetime.data,
		prerelease:
			/<span\b[^>]*\sclass="[^"]*\bLabel--warning\b[^"]*"[^>]*>\s*Pre-release\s*<\/span>/.test(
				header,
			),
	};
}

type DocumentedGraphicsRename = { from: string; to: string };

function documentedGraphicsRename(
	html: string,
): DocumentedGraphicsRename | undefined {
	const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1];
	if (!main) return undefined;
	const notes = [
		...main.matchAll(
			/<div\b[^>]*\sdata-test-selector="body-content"[^>]*>/g,
		),
	];
	if (notes.length !== 1) return undefined;
	const [opening] = notes;
	const body = main.slice(
		opening.index + opening[0].length,
		opening.index + opening[0].length + 32_000,
	);
	// Only inspect a flat notes list. Nested markup or changes in page shape
	// fall back to publication-only evidence rather than guessing at content.
	const list = body.match(
		/^\s*<ul>\s*((?:(?!<\/?(?:div|ul|script|template|style)\b)[\s\S])*)<\/ul>/,
	)?.[1];
	if (!list) return undefined;
	const matches = [
		...list.matchAll(
			/<li>Changed the terminal graphics override environment variable from <code>([A-Z_][A-Z_0-9]{0,63})<\/code> to <code>([A-Z_][A-Z_0-9]{0,63})<\/code>(?=[.; (<])/g,
		),
	];
	if (matches.length !== 1 || matches[0][1] === matches[0][2])
		return undefined;
	return { from: matches[0][1], to: matches[0][2] };
}

/** Inspect publication metadata and supported factual statements about the release notes. */
export async function inspectGitHubReleasePage(repo: string, tagName: string) {
	if (
		!/^[\w.-]+\/[\w.-]+$/.test(repo) ||
		repo.split("/").some((part) => part === "." || part === "..") ||
		!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,254}$/.test(tagName)
	) {
		throw new CopilotReleaseEvidenceError(
			"Invalid GitHub repository or release tag",
		);
	}
	const url = `https://github.com/${repo}/releases/tag/${tagName}`;
	const html = await getPublicDocument(url, {}, "text/html");
	return {
		...parseReleaseHeader(html, { url, tagName }, repo),
		graphicsRename: documentedGraphicsRename(html),
	};
}

export async function collectCopilotReleases(
	config: SourceConfig,
	editionDate?: string,
): Promise<CollectedItem[]> {
	if (
		config.repo !== copilotReleaseRepo ||
		config.url !== copilotReleaseFeed
	) {
		throw new CopilotReleaseEvidenceError(
			"Unexpected configuration for the public Copilot CLI release source",
		);
	}
	const xml = await getPublicDocument(
		config.url,
		config,
		"application/atom+xml, application/xml, text/xml",
	);
	const releases = parseFeed(xml);
	const items = await Promise.all(
		releases.map(
			async (
				release,
			): Promise<CollectedItem & { publishedAt: string }> => {
				const html = await getPublicDocument(
					release.url,
					config,
					"text/html",
				);
				const { datetime, prerelease } = parseReleaseHeader(
					html,
					release,
				);
				return {
					id: copilotReleaseId(release.atomId),
					sourceId: config.sourceId,
					ring: config.ringAffinity[0] || 1,
					publishedAt: datetime,
					firstDisclosedAt: datetime,
					lastModifiedAt: release.updated,
					retrievedAt: new Date().toISOString(),
					sourceTimezone: "UTC",
					timestampConfidence: 0.95,
					url: release.url,
					title: release.title,
					content: release.content,
					summary: release.content.slice(0, 500),
					authors: [release.author],
					contentHash: `sha256:${createHash("sha256")
						.update(
							JSON.stringify([
								release.title,
								release.content,
								release.url,
							]),
						)
						.digest("hex")}`,
					rawMetadata: {
						tagName: release.tagName,
						draft: false,
						prerelease,
						atomId: release.atomId,
						publicationEvidence: { url: release.url, datetime },
					} satisfies z.infer<typeof copilotReleaseMetadata>,
					tags: ["release", prerelease ? "prerelease" : "stable"],
					language: "en",
					researchDomains: config.researchDomains,
					subdomainTags: config.subdomainTags,
				};
			},
		),
	);
	if (editionDate && items.length === feedCapacity) {
		// Pagination on releases.atom repeats page 1. Do not mark a partial window checked.
		const start =
			getEditorialWindow(editionDate).startZoned.epochMilliseconds;
		const timestamps = items.map(({ publishedAt }) =>
			Date.parse(publishedAt),
		);
		if (
			timestamps.some(
				(time, index) => index > 0 && time > timestamps[index - 1],
			) ||
			timestamps[timestamps.length - 1] >= start
		) {
			throw new CopilotReleaseEvidenceError(
				"Copilot releases Atom feed does not reach the edition window start in publication order",
			);
		}
	}
	return items;
}
