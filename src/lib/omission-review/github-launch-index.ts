import { isInEditorialWindow } from "../editorial-window.js";

export const GITHUB_UNIVERSE_ARCHIVE =
	"https://blog.github.com/tag/github-universe/";

interface LaunchIndexInput {
	html: string;
	publisherUrl: string;
	editionDate: string;
	sectionId: string;
	dossierUrls: readonly string[];
}

export function compareGitHubLaunchIndex({
	html,
	publisherUrl,
	editionDate,
	sectionId,
	dossierUrls,
}: LaunchIndexInput): Array<{ url: string; alreadyReferenced: boolean }> {
	const canonical = html.match(
		/<meta\s+property="og:url"\s+content="([^"]+)"[^>]*>/,
	)?.[1];
	const page = githubRoundupUrl(publisherUrl);
	if (
		!page ||
		page.hash ||
		!canonical ||
		githubRoundupUrl(canonical)?.href !== page.href
	) {
		throw new Error(
			"GitHub launch roundup canonical URL does not match the requested page",
		);
	}
	const published = html.match(
		/<meta\s+property="article:published_time"\s+content="([^"]+)"[^>]*>/,
	)?.[1];
	if (
		!published ||
		!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(published) ||
		!Number.isFinite(Date.parse(published))
	) {
		throw new Error(
			"GitHub launch roundup lacks a usable publisher timestamp",
		);
	}
	if (!isInEditorialWindow(published, editionDate)) return [];
	const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1];
	const headings = Array.from(
		(main ?? "").matchAll(/<h([23])\b([^>]*)>([\s\S]*?)<\/h\1>/g),
	);
	const headingId = (attrs: string) =>
		attrs.match(/\sid="([a-z0-9-]+)"/)?.[1];
	const section = headings.findIndex(
		([, level, attrs]) => level === "2" && headingId(attrs) === sectionId,
	);
	const anchors = new Set<string>();
	for (const [, level, attrs, body] of section < 0
		? []
		: headings.slice(section + 1)) {
		if (level === "2") break;
		const id = headingId(attrs);
		if (
			id &&
			Array.from(body.matchAll(/<a\b[^>]*\shref="#([a-z0-9-]+)"/g)).some(
				([, anchor]) => anchor === id,
			)
		)
			anchors.add(id);
	}
	if (anchors.size === 0)
		throw new Error(
			"GitHub launch roundup announcement section has no usable anchors",
		);
	const known = new Set(
		dossierUrls.map((url) => githubRoundupUrl(url)?.href),
	);
	return Array.from(anchors, (anchor) => {
		const url = `${page.href}#${anchor}`;
		return { url, alreadyReferenced: known.has(url) };
	});
}

export function githubRoundupUrl(value: string): URL | undefined {
	try {
		const url = new URL(value);
		if (
			url.protocol !== "https:" ||
			!["github.blog", "blog.github.com"].includes(url.hostname) ||
			url.username ||
			url.password ||
			url.port ||
			!/^\/news-insights\/(?:company-news|product-news)\/github-universe-[a-z0-9-]+\/$/.test(
				url.pathname,
			)
		)
			return;
		url.hostname = "blog.github.com";
		url.search = "";
		return url;
	} catch {
		return undefined;
	}
}

export async function retrieveGitHubLaunchIndex(
	input: Omit<LaunchIndexInput, "html" | "sectionId">,
) {
	const page = githubRoundupUrl(input.publisherUrl);
	if (!page || page.hash)
		throw new Error("Unrecognized GitHub launch roundup URL");
	return compareGitHubLaunchIndex({
		...input,
		html: await fetchGitHubLaunchHtml(page.href),
		sectionId: "new-features-and-products-that-move-the-work-forward",
	});
}

export async function searchGitHubUniverseArchive(
	editionDate: string,
): Promise<string[]> {
	const html = await fetchGitHubLaunchHtml(GITHUB_UNIVERSE_ARCHIVE);
	const canonical = html.match(
		/<meta\s+property="og:url"\s+content="([^"]+)"[^>]*>/,
	)?.[1];
	const main = html.match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1];
	if (canonical !== GITHUB_UNIVERSE_ARCHIVE || !main)
		throw new Error("Unrecognized GitHub Universe archive page");
	const roundups = new Set<string>();
	let datedCards = 0;
	for (const [, card] of main.matchAll(
		/<article\b[^>]*>([\s\S]*?)<\/article>/g,
	)) {
		const published = card.match(/<time\b[^>]*\sdatetime="([^"]+)"/)?.[1];
		if (
			!published ||
			!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(
				published,
			) ||
			!Number.isFinite(Date.parse(published))
		)
			continue;
		datedCards += 1;
		if (!isInEditorialWindow(published, editionDate)) continue;
		const href = card.match(
			/<h3\b[^>]*>\s*<a\b[^>]*\shref="([^"<>]+)"/,
		)?.[1];
		if (!href || !href.startsWith("/news-insights/")) continue;
		const roundup = githubRoundupUrl(
			new URL(href, GITHUB_UNIVERSE_ARCHIVE).href,
		);
		if (roundup && !roundup.hash) roundups.add(roundup.href);
	}
	if (datedCards === 0)
		throw new Error(
			"GitHub Universe archive contains no recognizable dated article cards",
		);
	return [...roundups];
}

async function fetchGitHubLaunchHtml(url: string): Promise<string> {
	const response = await fetch(url, {
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
		headers: { Accept: "text/html" },
	});
	const mediaType = response.headers
		.get("content-type")
		?.split(";")[0]
		.trim()
		.toLowerCase();
	if (!response.ok || mediaType !== "text/html" || !response.body) {
		await response.body?.cancel();
		throw new Error(
			`Unexpected launch roundup response (HTTP ${response.status})`,
		);
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let bytes = 0;
	let html = "";
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			bytes += chunk.value.byteLength;
			if (bytes > 512 * 1024)
				throw new Error(
					"Launch roundup exceeds the response size limit",
				);
			html += decoder.decode(chunk.value, { stream: true });
		}
		html += decoder.decode();
	} finally {
		reader.releaseLock();
		await response.body.cancel().catch(() => undefined);
	}
	return html;
}
