/**
 * Edition discovery regression tests.
 *
 * `editions/edition_2026-11-17/` is a genuinely validated edition that was
 * committed before the daily index and publication package were emitted. It
 * must stay discoverable, and the missing metadata must be reported rather
 * than hidden.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
	getEditionAlternateUrls,
	getEditionUrl,
	loadEditionContent,
	listPublicEditionDates,
} from "./astro-adapter.js";

describe("edition routes", () => {
	afterEach(() => vi.unstubAllEnvs());

	it.each(["/", "/ai-intelligence-blog/"])(
		"links to an edition under base %s",
		(base) => {
			vi.stubEnv("BASE_URL", base);
			expect(getEditionUrl("2026-11-17", "en")).toBe(
				`${base}en/edition/2026-11-17/`,
			);
		},
	);

	it("includes the deployment base in both alternate language URLs", () => {
		vi.stubEnv("BASE_URL", "/ai-intelligence-blog/");
		const site = new URL("https://example.test/");
		expect(getEditionAlternateUrls("2026-11-17", "/", site)).toEqual([
			{
				lang: "en",
				url: "https://example.test/ai-intelligence-blog/en/edition/2026-11-17/",
			},
			{
				lang: "nl",
				url: "https://example.test/ai-intelligence-blog/nl/edition/2026-11-17/",
			},
		]);
	});
});

describe("edition discovery", () => {
	it("lists the validated 2026-11-17 edition", async () => {
		const dates = await listPublicEditionDates();
		expect(dates).toContain("2026-11-17");
	});

	it("loads an edition without a daily index and reports the gap", async () => {
		const edition = await loadEditionContent("2026-11-17");
		expect(edition).not.toBeNull();
		expect(edition?.dailyIndex).toBeNull();
		expect(edition?.canonicalReferences).toBeNull();
		expect(edition?.newsletter).not.toBeNull();
		expect(edition?.editionIdentity.editionId).toBe("edition_2026-11-17");
		expect(
			edition?.missingArtifacts.some(
				(artifact) => artifact.contentType === "daily-index",
			),
		).toBe(true);
	});

	it("loads the demo edition through its daily index", async () => {
		const edition = await loadEditionContent("2025-01-15");
		expect(edition?.dailyIndex).not.toBeNull();
	});
});
