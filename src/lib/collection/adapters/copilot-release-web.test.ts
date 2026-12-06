import { afterEach, expect, it, vi } from "vitest";
import type { SourceConfig } from "../types.js";
import { GitHubAdapter } from "./github.js";

const repo = "github/copilot-cli";
const releases = `https://github.com/${repo}/releases`;
const source: SourceConfig = {
	sourceId: "github-copilot-cli-releases",
	type: "github",
	repo,
	url: `${releases}.atom`,
	ringAffinity: [1],
	researchDomains: [],
	subdomainTags: [],
};
const tag = "v1.2.3-1";
const tagPath = `/${repo}/releases/tag/${tag}`;
const updated = "2026-03-29T04:30:00Z";
const published = "2026-03-28T10:00:00Z";

function entry(version = tag, url = `${releases}/tag/${version}`) {
	return `<entry><id>tag:github.com,2008:Repository/585860664/${version}</id><title>${version}</title><updated>${updated}</updated><link rel="alternate" href="${url}"/><author><name>fixture[bot]</name></author></entry>`;
}

function feed(entries = entry()) {
	return new Response(
		`<feed xmlns="http://www.w3.org/2005/Atom">
		<id>tag:github.com,2008:${releases}</id>${entries}</feed>`,
		{
			headers: { "content-type": "application/atom+xml" },
		},
	);
}

function releasePage({
	version = tag,
	datetime = published,
	label = "released this",
} = {}) {
	return new Response(
		`<!DOCTYPE html><html><head><meta property="og:url" content="/${repo}/releases/tag/${version}"></head><body><main>
		<span class="Label Label--warning">Pre-release</span>
		<a href="/apps/fixture">fixture</a> ${label} <relative-time datetime="${datetime}">28 Mar</relative-time>
		<a href="/${repo}/tree/${version}">${version}</a><div data-test-selector="body-content">
		<a href="/apps/fixture">fixture</a> released this <relative-time datetime="${updated}">29 Mar</relative-time>
		</div></main></body></html>`,
		{ headers: { "content-type": "text/html" } },
	);
}

afterEach(() => vi.unstubAllGlobals());

it("validates publicly even if a REST token and request headers are configured", async () => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(feed())
		.mockResolvedValueOnce(releasePage());
	vi.stubGlobal("fetch", fetch);
	const result = await new GitHubAdapter("fixture-token").validate({
		...source,
		headers: { Authorization: "fixture-header" },
	});
	expect(result).toMatchObject({ accessible: true, sampleItemCount: 1 });
	expect(fetch.mock.calls.map(([url]) => url)).toEqual([
		source.url,
		`https://github.com${tagPath}`,
	]);
	for (const [, options] of fetch.mock.calls) {
		expect(new Headers(options.headers).has("Authorization")).toBe(false);
		expect(options.redirect).toBe("manual");
	}
});

it.each([
	["unlabelled page timestamp", () => releasePage({ label: "tagged this" })],
	[
		"invalid labelled timestamp",
		() => releasePage({ datetime: "2026-02-31T10:00:00Z" }),
	],
	["wrong canonical tag", () => releasePage({ version: "v1.2.4" })],
	["redirect", () => Response.redirect("https://example.test/unexpected")],
	["unavailable tag", () => new Response(null, { status: 404 })],
] as const)(
	"reports ERROR for %s without substituting Atom updated",
	async (_scenario, page) => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(feed())
			.mockResolvedValueOnce(page());
		vi.stubGlobal("fetch", fetch);
		const result = await new GitHubAdapter().retrieve(source);
		expect(result).toMatchObject({
			status: "ERROR",
			items: [],
			newItemCount: 0,
		});
		expect(result.errors).toHaveLength(1);
		expect(fetch).toHaveBeenCalledTimes(2);
	},
);

it.each([
	["foreign link", () => feed(entry(tag, `https://example.test${tagPath}`))],
	["duplicate entry", () => feed(entry() + entry())],
	["truncated entry", () => feed(entry() + "<entry>")],
	["empty feed", () => feed("")],
	[
		"non-Atom response",
		() =>
			new Response("<html>not an Atom feed</html>", {
				headers: { "content-type": "text/html" },
			}),
	],
] as const)(
	"rejects %s before any tag request",
	async (_scenario, document) => {
		const fetch = vi.fn().mockResolvedValueOnce(document());
		vi.stubGlobal("fetch", fetch);
		const result = await new GitHubAdapter().retrieve(source);
		expect(result.status).toBe("ERROR");
		expect(result.items).toEqual([]);
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			source.url,
			expect.anything(),
		);
	},
);

it("does not report coverage when the saturated feed starts inside the edition window", async () => {
	const versions = Array.from({ length: 10 }, (_, index) => `v1.2.${index}`);
	const fetch = vi.fn(async (url: string) => {
		if (url === source.url)
			return feed(versions.map((version) => entry(version)).join(""));
		return releasePage({ version: url.split("/").at(-1) });
	});
	vi.stubGlobal("fetch", fetch);
	const result = await new GitHubAdapter().retrieve(source, undefined, {
		editionDate: "2026-03-29",
	});
	expect(result).toMatchObject({
		status: "ERROR",
		items: [],
		errors: [
			{
				message: expect.stringContaining(
					"does not reach the edition window start",
				),
			},
		],
	});
});
