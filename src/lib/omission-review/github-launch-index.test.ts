import { describe, expect, it } from "vitest";
import { compareGitHubLaunchIndex } from "./github-launch-index.js";

const publisherUrl =
	"https://blog.github.com/news-insights/company-news/github-universe-2026-example/";
const roundup = `<html><head><meta property="og:url" content="${publisherUrl}"><meta property="article:published_time" content="2026-10-28T16:09:28.000Z"></head><body><main>
<h2 id="product-announcements">Product announcements</h2>
<h3 id="covered"><a href="#covered">Covered</a></h3>
<h3 id="missing"><a href="#missing">Missing</a></h3>
<h2 id="unrelated">Unrelated</h2><h3 id="decorative">Decorative</h3>
</main></body></html>`;

describe("GitHub Universe publisher roundup", () => {
	it("rejects a response that does not identify the requested publisher page", () => {
		expect(() =>
			compareGitHubLaunchIndex({
				html: roundup.replace(publisherUrl, "https://example.test/"),
				publisherUrl,
				editionDate: "2026-10-29",
				sectionId: "product-announcements",
				dossierUrls: [],
			}),
		).toThrow(/canonical/);
	});

	it("does not present a different edition's roundup as a lead", () => {
		expect(
			compareGitHubLaunchIndex({
				html: roundup,
				publisherUrl,
				editionDate: "2026-12-06",
				sectionId: "product-announcements",
				dossierUrls: [],
			}),
		).toEqual([]);
	});

	it("compares individual announcement anchors, not just the parent article", () => {
		expect(
			compareGitHubLaunchIndex({
				html: roundup,
				publisherUrl,
				editionDate: "2026-10-29",
				sectionId: "product-announcements",
				dossierUrls: [publisherUrl, `${publisherUrl}#covered`],
			}),
		).toEqual([
			{ url: `${publisherUrl}#covered`, alreadyReferenced: true },
			{ url: `${publisherUrl}#missing`, alreadyReferenced: false },
		]);
	});
});
