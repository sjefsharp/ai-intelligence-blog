import {
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	persistDiscoveryEvidence,
	runRing1Discovery,
	runRing2Discovery,
	runRing3Discovery,
} from "./index.js";

import { WorkflowOrchestrator } from "../workflow-orchestrator/engine.js";
import { evaluateEligibility } from "../editorial-selection/eligibility.js";
import { buildDossier } from "../fact-dossier/workflow.js";
import { ALL_STAGES } from "../workflow-orchestrator/graph.js";
import { CliOptionsSchema } from "../workflow-orchestrator/schema.js";

import { parse } from "yaml";

it("declares an active source for each production ring without promoting comparative sources", async () => {
	const registry = parse(
		await readFile(
			new URL("../../../data/sources.yml", import.meta.url),
			"utf8",
		),
	) as {
		sources: {
			id: string;
			status: string;
			criticality?: string;
			ringAffinity?: number[];
		}[];
	};
	const active = registry.sources.filter(({ status }) => status === "active");
	expect(
		active
			.filter(({ criticality }) => criticality === "mandatory")
			.map(({ id }) => id),
	).toEqual([
		"vscode-releases",
		"github-copilot-cli-releases",
		"github-copilot-vscode",
		"github-copilot-coding-agent",
	]);
	expect(
		new Set(
			active.flatMap(
				({ ringAffinity }) => ringAffinity?.slice(0, 1) ?? [],
			),
		),
	).toEqual(new Set([1, 2, 3]));
});

const originalCwd = process.cwd();
const editionDate = "2026-03-29";
let root: string;

beforeEach(async () => {
	vi.setSystemTime(new Date("2026-03-29T05:00:00Z"));
	root = await mkdtemp(join(tmpdir(), "ring-collection-"));
	process.chdir(root);
	await mkdir("data");
	await writeFile(
		"data/sources.yml",
		JSON.stringify({
			sources: [1, 2, 3].map((ring) => ({
				id: `ring-${ring}`,
				status: "active",
				type: "rss",
				url: `https://example.test/ring-${ring}`,
				ringAffinity: [ring],
			})),
		}),
	);
});

afterEach(async () => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	process.chdir(originalCwd);
	await rm(root, { recursive: true, force: true });
});

const copilotRepo = "github/copilot-cli";
const copilotFeed = `https://github.com/${copilotRepo}/releases.atom`;
const copilotTag = `https://github.com/${copilotRepo}/releases/tag/v1.2.3`;

it.each([
	"structured release",
	"public release",
	"release lead",
	"conflicting release date",
	"unsupported signal",
	"mandatory unsupported signal",
])(
	"handles %s evidence after both coverage gates offline",
	async (scenario) => {
		await writeFile(
			"data/research-taxonomy.yml",
			"domains: [{ id: testing }]",
		);
		const publicRelease = scenario === "public release";
		const unsupported = scenario.includes("unsupported signal");
		const releaseLead =
			scenario === "release lead" ||
			scenario === "conflicting release date";
		const leadRepo = "google-antigravity/antigravity-cli";
		const leadUrl = `https://github.com/${leadRepo}/releases/tag/1.5.25`;
		const sourceId = publicRelease
			? "github-copilot-cli-releases"
			: "ring-1";
		const repo = publicRelease ? copilotRepo : "example/tool";
		await writeFile(
			"data/sources.yml",
			JSON.stringify({
				sources: [1, 2, 3].map((ring) => ({
					id: ring === 1 ? sourceId : `ring-${ring}`,
					status: "active",
					type: ring === 1 ? "github" : "rss",
					repo: ring === 1 ? repo : undefined,
					url:
						ring === 1
							? `https://github.com/${repo}/releases.atom`
							: `https://example.test/ring-${ring}`,
					ringAffinity: [ring],
					tier: 2,
					lang: "en",
					tags: ["testing"],
					addedDate: "2026-03-01T00:00:00Z",
					lastVerified: "2026-03-01T00:00:00Z",
					criticality:
						ring === 1 ||
						(ring === 2 &&
							scenario === "mandatory unsupported signal")
							? "mandatory"
							: "standard",
				})),
			}),
		);
		const fetchFeed = vi.fn(async (request: RequestInfo | URL) => {
			const url = String(request);
			if (releaseLead && url === leadUrl) {
				const timestamp =
					scenario === "conflicting release date"
						? "2026-03-28T11:00:00Z"
						: "2026-03-28T10:00:00Z";
				return new Response(
					`<head><meta property="og:url" content="${leadUrl}" /></head><main>
					<a href="/apps/fixture">fixture</a> released this
					<relative-time datetime="${timestamp}">28 Mar</relative-time>
					<a href="/${leadRepo}/tree/1.5.25">1.5.25</a>
					<div data-test-selector="body-content"><ul><li>Changed the terminal graphics override environment variable from <code>OLD_GRAPHICS</code> to <code>NEW_GRAPHICS</code>; <code>OLD_GRAPHICS</code> is no longer read.</li><li>Twice as fast</li></ul></div>
					<li>Changed the terminal graphics override environment variable from <code>OUTSIDE_OLD</code> to <code>OUTSIDE_NEW</code>.</li></main>`,
					{ headers: { "content-type": "text/html" } },
				);
			}
			if (publicRelease && url === copilotFeed) {
				return new Response(
					`<feed xmlns="http://www.w3.org/2005/Atom">
					<id>tag:github.com,2008:https://github.com/${copilotRepo}/releases</id>
					<title>Release notes from copilot-cli</title>
					<entry><id>tag:github.com,2008:Repository/585860664/v1.2.3</id>
					<updated>2026-03-29T04:30:00Z</updated>
					<link rel="alternate" type="text/html" href="${copilotTag}" />
					<title>Tool release</title><content type="html">&lt;p&gt;Vendor benchmark: twice as fast.&lt;/p&gt;</content>
					<author><name>fixture[bot]</name></author></entry></feed>`,
					{ headers: { "content-type": "application/atom+xml" } },
				);
			}
			if (publicRelease && url === copilotTag) {
				return new Response(
					`<!DOCTYPE html><html><head><meta property="og:url" content="/${copilotRepo}/releases/tag/v1.2.3" /></head><body><main>
					<a href="/apps/fixture">fixture</a> released this
					<relative-time class="no-wrap" prefix="" datetime="2026-03-28T10:00:00Z">28 Mar</relative-time>
					<a href="/${copilotRepo}/tree/v1.2.3">v1.2.3</a>
					<div data-test-selector="body-content">Release notes</div></main></body></html>`,
					{ headers: { "content-type": "text/html" } },
				);
			}
			if (
				url.startsWith(
					"https://api.github.com/repos/example/tool/releases?",
				)
			) {
				const release = {
					id: 42,
					tag_name: "v1.2.3",
					name: "Tool release",
					body: "Vendor benchmark: twice as fast.",
					draft: false,
					prerelease: false,
					created_at: "2026-03-28T09:00:00Z",
					published_at: "2026-03-28T10:00:00Z",
					html_url:
						"https://github.com/example/tool/releases/tag/v1.2.3",
					author: { login: "example" },
					assets: [],
				};
				return Response.json([
					release,
					{ ...release, id: 43, draft: true, published_at: null },
				]);
			}
			if (
				url.startsWith(
					"https://api.github.com/repos/example/tool/commits?",
				)
			)
				return Response.json([]);
			if (!/^https:\/\/example\.test\/ring-[123]$/.test(url))
				throw new Error(`Unexpected fetch ${url}`);
			if (url.endsWith("ring-3")) {
				return new Response(
					`<feed xmlns="http://www.w3.org/2005/Atom"><title>Fixture</title>
				<entry><title>At cutoff</title><link href="${url}/cutoff"/><published>2026-03-29T03:00:00Z</published></entry>
				<entry><title>Edited during window</title><link href="${url}/edited"/><updated>2026-03-28T10:00:00Z</updated></entry>
				</feed>`,
					{ headers: { "content-type": "application/atom+xml" } },
				);
			}
			const title = releaseLead
				? "Antigravity CLI release 1.5.25"
				: unsupported
					? "New research finding"
					: "Release recap";
			const publicationDate = "Sat, 28 Mar 2026 10:00:00 GMT";
			return new Response(
				`<rss version="2.0"><channel><title>Fixture</title><item><title>${title}</title><link>${releaseLead ? leadUrl : `${url}/release`}</link><pubDate>${publicationDate}</pubDate></item></channel></rss>`,
				{
					headers: { "content-type": "application/rss+xml" },
				},
			);
		});
		vi.stubGlobal("fetch", fetchFeed);
		const stages = ALL_STAGES.filter(
			({ phase, stageId }) =>
				phase === "PHASE_A_EDITION_INIT" ||
				phase === "PHASE_B_RESEARCH_DISCOVERY" ||
				stageId === "wfs_c01_temporal_eligibility" ||
				stageId === "wfs_c02_claim_verification" ||
				stageId === "wfs_c03_build_fact_dossier",
		);
		const run = new WorkflowOrchestrator(
			CliOptionsSchema.parse({
				mode: "EXECUTE",
				outputDir: "manifests",
				onlyStages: stages.map(({ stageId }) => stageId),
			}),
		).run(editionDate);
		if (scenario === "mandatory unsupported signal") {
			await expect(run).rejects.toThrow(
				"No supported structured release evidence for candidate",
			);
			await expect(
				readdir(`data/evidence-verification/${editionDate}`),
			).rejects.toMatchObject({ code: "ENOENT" });
			return;
		}
		if (scenario === "conflicting release date") {
			await expect(run).rejects.toThrow(
				"Public release timestamp disagrees with discovery",
			);
			await expect(
				readdir(`data/evidence-verification/${editionDate}`),
			).rejects.toMatchObject({ code: "ENOENT" });
			return;
		}
		await run;
		expect(fetchFeed).toHaveBeenCalledTimes(releaseLead ? 5 : 4);
		if (publicRelease) {
			expect(
				fetchFeed.mock.calls.map(([url]) => String(url)).sort(),
			).toEqual(
				[
					copilotFeed,
					copilotTag,
					"https://example.test/ring-2",
					"https://example.test/ring-3",
				].sort(),
			);
		}
		const filenames = (await readdir("manifests")).filter((name) =>
			name.endsWith(".json"),
		);
		expect(filenames).toHaveLength(1);
		const manifest = JSON.parse(
			await readFile(join("manifests", filenames[0]), "utf8"),
		);
		for (const { stageId } of stages) {
			expect(manifest.stages).toContainEqual(
				expect.objectContaining({ stageId, state: "SUCCEEDED" }),
			);
		}
		const items = (
			await readFile(`data/discovered/${editionDate}.jsonl`, "utf8")
		)
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(items.map(({ sourceId }) => sourceId)).toEqual([
			sourceId,
			"ring-2",
			"ring-3",
			"ring-3",
		]);
		if (publicRelease) {
			expect(items[0]).toMatchObject({
				id: expect.stringMatching(/^github_web_release_[a-f0-9]{64}$/),
				url: copilotTag,
				publishedAt: "2026-03-28T10:00:00Z",
				lastModifiedAt: "2026-03-29T04:30:00Z",
				authors: ["fixture[bot]"],
				rawMetadata: {
					tagName: "v1.2.3",
					draft: false,
					prerelease: false,
					atomId: "tag:github.com,2008:Repository/585860664/v1.2.3",
				},
			});
		}
		expect(
			items.find(({ title }) => title === "Edited during window"),
		).toEqual(
			expect.objectContaining({
				lastModifiedAt: "2026-03-28T10:00:00.000Z",
			}),
		);
		expect(
			items.find(({ title }) => title === "Edited during window"),
		).not.toHaveProperty("publishedAt");
		const candidatePath = `data/candidates/${editionDate}.jsonl`;
		expect(manifest.stages).toContainEqual(
			expect.objectContaining({
				stageId: "wfs_c01_temporal_eligibility",
				outputArtifacts: expect.arrayContaining([
					expect.objectContaining({
						artifactId: "candidates",
						path: candidatePath,
					}),
				]),
			}),
		);
		const candidates = (await readFile(candidatePath, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(candidates).toEqual(
			items.map((item, index) =>
				expect.objectContaining({
					id: expect.stringMatching(/^cand_[a-z0-9]{16}$/),
					discoveryId: item.id,
					sourceIds: [item.sourceId],
					tier: 2,
					temporalEligibility: expect.objectContaining({
						status: [
							"NEW_PASS",
							releaseLead || unsupported
								? "NEW_PASS"
								: "NEW_FAIL",
							"TIME_UNVERIFIED",
							"TIME_UNVERIFIED",
						][index],
						noveltyClassification: expect.objectContaining({
							classification:
								index === 0 ||
								(index === 1 && (releaseLead || unsupported))
									? "NEW"
									: "TIME_UNVERIFIED",
							editionDate,
							evidence:
								index === 3
									? []
									: expect.arrayContaining([
											expect.objectContaining({
												reference: item.url,
											}),
										]),
						}),
					}),
				}),
			),
		);
		const verification = manifest.stages.find(
			({ stageId }: { stageId: string }) =>
				stageId === "wfs_c02_claim_verification",
		);
		const artifact = verification.outputArtifacts.find(
			({ artifactId }: { artifactId: string }) =>
				artifactId === "verified-claims",
		);
		const batch = JSON.parse(await readFile(artifact.path, "utf8"));
		expect(batch.editionDate).toBe(editionDate);
		expect(batch.records).toEqual([
			expect.objectContaining({
				candidateId: candidates[0].id,
				claim: `${repo} published GitHub release v1.2.3.`,
				verificationLevel: "L0",
				supportingEvidence: [
					expect.objectContaining({
						sourceId,
						url: items[0].url,
						locator: publicRelease
							? 'GitHub release page: "released this" relative-time[datetime]'
							: "GitHub Releases API: tag_name, draft, published_at",
						extractedText: expect.stringContaining("v1.2.3"),
						retrievalMetadata: expect.objectContaining({
							retrievedAt: items[0].retrievedAt,
						}),
					}),
				],
			}),
			...(releaseLead
				? [
						expect.objectContaining({
							candidateId: candidates[1].id,
							claim: `${leadRepo} published GitHub release 1.5.25. Its release notes document a terminal graphics configuration rename from OLD_GRAPHICS to NEW_GRAPHICS.`,
							verificationLevel: "L0",
							supportingEvidence: [
								expect.objectContaining({
									url: leadUrl,
									locator:
										'GitHub release page: "released this" relative-time[datetime]',
								}),
								expect.objectContaining({
									url: leadUrl,
									locator:
										"GitHub release notes: terminal graphics configuration rename",
									extractedText:
										expect.stringContaining("OLD_GRAPHICS"),
								}),
							],
						}),
					]
				: []),
		]);
		expect(JSON.stringify(batch.records).toLowerCase()).not.toContain(
			"twice as fast",
		);
		expect(JSON.stringify(batch.records)).not.toContain("OUTSIDE_OLD");
		if (unsupported) {
			expect(batch.exclusions).toEqual([
				{
					candidateId: candidates[1].id,
					sourceId: items[1].sourceId,
					reason: "unsupported-optional-rss-evidence",
				},
			]);
		}
		const dossier = JSON.parse(
			await readFile(
				`data/fact-dossiers/edition_${editionDate}.json`,
				"utf8",
			),
		);
		expect(dossier).toMatchObject({
			editionDate,
			status: "ready-for-omission-review",
		});
		expect(dossier.candidates).toHaveLength(candidates.length);
		if (releaseLead) {
			expect(dossier.candidates).toContainEqual(
				expect.objectContaining({
					candidateId: candidates[1].id,
					exactStatement: expect.stringContaining(
						"Its release notes document a terminal graphics configuration rename from OLD_GRAPHICS to NEW_GRAPHICS.",
					),
				}),
			);
		}
		if (unsupported) {
			expect(dossier.candidates).toContainEqual(
				expect.objectContaining({
					candidateId: candidates[1].id,
					claims: [],
				}),
			);
			const held = dossier.candidates.find(
				({ candidateId }: { candidateId: string }) =>
					candidateId === candidates[1].id,
			);
			expect(
				evaluateEligibility(held, {
					allCandidates: dossier.candidates,
					historicalRelationships: new Map(),
					historyHasGaps: true,
					omissionReview: null,
				}),
			).toMatchObject({ state: "INELIGIBLE_EVIDENCE" });
			const alteredBatch = "altered-batch.json";
			const dossierInput = {
				editionDate,
				editionContext: manifest.edition,
				candidates: candidatePath,
				"verified-claims": alteredBatch,
				"consolidated-discovery": `data/discovered/${editionDate}.jsonl`,
				"source-registry": "data/sources.yml",
				"research-taxonomy": "data/research-taxonomy.yml",
			};
			await writeFile(
				alteredBatch,
				JSON.stringify({ ...batch, exclusions: [] }),
			);
			await expect(buildDossier(dossierInput)).rejects.toThrow(
				"Verified claims are missing eligible candidates",
			);
			await writeFile(
				alteredBatch,
				JSON.stringify({
					...batch,
					exclusions: [{ ...batch.exclusions[0], sourceId }],
				}),
			);
			await expect(buildDossier(dossierInput)).rejects.toThrow(
				"Invalid claim verification exclusion",
			);
		}
		for (const record of batch.records) {
			expect(JSON.stringify(dossier.candidates)).toContain(record.id);
		}
	},
	25_000,
);

it.each(["swapped ledger", "unobserved source"])(
	"rejects consolidation with a %s",
	async (defect) => {
		await mkdir("data/discovery-ledger");
		await mkdir("data/discovered");
		for (const ring of [1, 2, 3]) {
			await writeFile(
				`data/discovery-ledger/${ring}.json`,
				JSON.stringify({
					executionContext: {
						editionDate,
						rings: [ring],
						sourceIds: [`ring-${ring}`],
					},
					sourceRecords: [
						{
							sourceId: `ring-${ring}`,
							status: "CHECKED_FOUND",
							rings: [ring],
						},
					],
				}),
			);
			await writeFile(
				`data/discovered/${ring}.jsonl`,
				JSON.stringify({
					id: `item-${ring}`,
					sourceId:
						ring === 1 && defect === "unobserved source"
							? "unknown"
							: `ring-${ring}`,
					ring,
				}),
			);
		}
		await expect(
			persistDiscoveryEvidence({
				editionDate,
				"ring1-ledger": `data/discovery-ledger/${defect === "swapped ledger" ? 2 : 1}.json`,
				"ring2-ledger": "data/discovery-ledger/2.json",
				"ring3-ledger": "data/discovery-ledger/3.json",
				"ring1-discovered": "data/discovered/1.jsonl",
				"ring2-discovered": "data/discovered/2.jsonl",
				"ring3-discovered": "data/discovered/3.jsonl",
			}),
		).rejects.toThrow(
			defect === "swapped ledger"
				? /Ledger does not belong/
				: /no matching Ring 1 source observation/,
		);
		await expect(
			readFile(`data/discovered/${editionDate}.jsonl`),
		).rejects.toMatchObject({ code: "ENOENT" });
	},
);

it("rejects an invalid edition before reading the registry", async () => {
	await expect(
		runRing1Discovery({
			editionDate: "../other",
			"source-registry": "data/sources.yml",
		}),
	).rejects.toThrow("Invalid discovery edition date");
});

it("requires a readable registry path", async () => {
	await expect(
		runRing1Discovery({
			editionDate,
			"source-registry": "memory://source-registry",
		}),
	).rejects.toThrow("readable source registry path");
});

it("rejects a ring with no configured sources", async () => {
	await writeFile("data/sources.yml", "sources: []");
	await expect(
		runRing3Discovery({
			editionDate,
			"source-registry": "data/sources.yml",
		}),
	).rejects.toThrow("No active sources are classified for Ring 3");
});

it("collects verified publisher feeds at their unchanged registry URLs through Ring 1", async () => {
	const publisherIds = [
		"openai-news",
		"deepmind-blog",
		"google-ai-blog",
		"microsoft-research-blog",
		"nvidia-blog",
		"nvidia-developer-blog",
		"meta-engineering-blog",
		"mckinsey-insights",
		"forrester-blogs",
		"mit-technology-review-ai",
		"allen-institute-ai",
		"mila-quebec-ai",
	];
	const registry = parse(
		await readFile(
			new URL("../../../data/sources.yml", import.meta.url),
			"utf8",
		),
	) as { sources: { id: string; url: string }[] };
	const sources = registry.sources.filter(({ id }) =>
		publisherIds.includes(id),
	);
	expect(sources.map(({ id }) => id).sort()).toEqual(
		[...publisherIds].sort(),
	);
	await writeFile("data/sources.yml", JSON.stringify({ sources }));
	const fetcher = vi.fn(async (input: RequestInfo | URL) => {
		const url = String(input);
		const source = sources.find((source) => source.url === url);
		if (!source) throw new Error(`Unexpected request: ${url}`);
		if (source.id === "nvidia-developer-blog") {
			return new Response(
				`<feed xmlns="http://www.w3.org/2005/Atom"><title>Fixture</title><entry><id>${url}#release</id><title>Release</title><link href="${new URL("/updates/example", url)}"/><published>2026-03-28T10:00:00Z</published></entry></feed>`,
				{ headers: { "content-type": "application/atom+xml" } },
			);
		}
		return new Response(
			`<rss version="2.0"><channel><title>Fixture</title><item><title>Release</title><link>${new URL("/updates/example", url)}</link><pubDate>Sat, 28 Mar 2026 10:00:00 GMT</pubDate></item></channel></rss>`,
			{ headers: { "content-type": "application/xml" } },
		);
	});
	vi.stubGlobal("fetch", fetcher);
	const {
		outputArtifacts: [, ledger],
	} = await runRing1Discovery({
		editionDate,
		"source-registry": "data/sources.yml",
	});
	expect(fetcher.mock.calls.map(([url]) => String(url)).sort()).toEqual(
		sources.map(({ url }) => url).sort(),
	);
	const persisted = JSON.parse(await readFile(ledger.path, "utf8"));
	expect(persisted.sourceRecords).toEqual(
		expect.arrayContaining(
			sources.map(({ id }) =>
				expect.objectContaining({
					sourceId: id,
					status: "CHECKED_FOUND",
				}),
			),
		),
	);
});

it("does not report coverage when the only source is unavailable", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(null, { status: 403 })),
	);
	await expect(
		runRing2Discovery({
			editionDate,
			"source-registry": "data/sources.yml",
		}),
	).rejects.toThrow("No Ring 2 source checks succeeded");
});

it.each([
	[1, runRing1Discovery],
	[2, runRing2Discovery],
	[3, runRing3Discovery],
] as const)(
	"persists the selected Ring %i observations for the requested edition",
	async (ring, run) => {
		const fetchFeed = vi.fn(
			async (_input: RequestInfo | URL) =>
				new Response(
					`<rss version="2.0"><channel><title>Fixture</title><item><title>Release</title><link>https://example.test/release</link><pubDate>Sat, 28 Mar 2026 10:00:00 GMT</pubDate></item></channel></rss>`,
					{
						headers: { "content-type": "application/rss+xml" },
					},
				),
		);
		vi.stubGlobal("fetch", fetchFeed);
		const result = await run({
			editionDate,
			"source-registry": "data/sources.yml",
		});
		const [discovered, ledger] = result.outputArtifacts;
		expect(fetchFeed).toHaveBeenCalledOnce();
		expect(String(fetchFeed.mock.calls[0]?.[0])).toBe(
			`https://example.test/ring-${ring}`,
		);
		expect(discovered.artifactId).toBe(`ring${ring}-discovered`);
		expect(ledger.artifactId).toBe(`ring${ring}-ledger`);
		expect(
			JSON.parse(await readFile(discovered.path, "utf8")),
		).toMatchObject({ ring, sourceId: `ring-${ring}` });
		expect(JSON.parse(await readFile(ledger.path, "utf8"))).toMatchObject({
			executionContext: {
				editionDate,
				rings: [ring],
				sourceIds: [`ring-${ring}`],
			},
			sourceRecords: [
				{ sourceId: `ring-${ring}`, status: "CHECKED_FOUND" },
			],
		});
	},
);
