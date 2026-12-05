import { promises as fs } from "node:fs";
import path from "node:path";
import { fencedWrite } from "../workflow-orchestrator/write-fence.js";
import { CollectionOrchestrator } from "../collection/orchestrator.js";
import type { CollectionJob, DiscoveryRing } from "../collection/types.js";

interface RingDiscoveryInput {
	editionDate: string;
	"source-registry": string;
}

interface DiscoveryArtifact {
	artifactId: string;
	path: string;
	description: string;
	required: boolean;
}

interface DiscoveryStageResult {
	[key: string]: unknown;
	outputArtifacts: DiscoveryArtifact[];
}

type RingDiscoveryResult = DiscoveryStageResult;

async function runRingDiscovery(
	input: RingDiscoveryInput,
	ring: DiscoveryRing,
): Promise<RingDiscoveryResult> {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(input.editionDate)) {
		throw new Error("Invalid discovery edition date");
	}
	const sourceRegistryPath = input["source-registry"];
	if (sourceRegistryPath.startsWith("memory://")) {
		throw new Error(
			"Ring discovery requires a readable source registry path",
		);
	}

	const discoveredDirectory = "data/discovered";
	const sourceHistoryDirectory = path.join(
		discoveredDirectory,
		"sources",
		`ring${ring}`,
	);
	const collectionOrchestrator = new CollectionOrchestrator({
		sourceRegistryPath,
		outputDir: sourceHistoryDirectory,
		checkpointDir: "data/checkpoints",
		defaultTimeoutMs: 30_000,
		defaultRateLimit: 60,
		maxConcurrency: 3,
		userAgent:
			"ai-intelligence-blog/1.0 (+https://github.com/sjefsharp/ai-intelligence-blog)",
		ledgerDir: "data/discovery-ledger",
	});
	await collectionOrchestrator.initialize();

	const job: CollectionJob = {
		jobId: `edition_${input.editionDate}_ring${ring}`,
		name: `Edition ${input.editionDate} Ring ${ring} discovery`,
		sourceIds: [],
		editionDate: input.editionDate,
		rings: [ring],
		maxItemsPerSource: 100,
		concurrency: 3,
		outputDir: sourceHistoryDirectory,
		writeLedger: true,
	};
	const result = await collectionOrchestrator.runJob(job);
	if (result.sourcesAttempted === 0) {
		throw new Error(`No active sources are classified for Ring ${ring}`);
	}
	if (
		!result.results.some(
			({ status }) =>
				status === "CHECKED_FOUND" || status === "CHECKED_NONE",
		)
	) {
		throw new Error(`No Ring ${ring} source checks succeeded`);
	}
	if (!result.ledgerPath) {
		throw new Error(
			`Ring ${ring} discovery did not persist its source ledger`,
		);
	}

	const items = result.results.flatMap((sourceResult) => sourceResult.items);
	const discoveredPath = path.join(
		discoveredDirectory,
		`ring${ring}_${input.editionDate}.jsonl`,
	);
	const content = items.map((item) => JSON.stringify(item)).join("\n");
	await fencedWrite(async () => {
		await fs.mkdir(discoveredDirectory, { recursive: true });
		await fs.writeFile(
			discoveredPath,
			content ? `${content}\n` : "",
			"utf8",
		);
	});

	return {
		outputArtifacts: [
			{
				artifactId: `ring${ring}-discovered`,
				path: discoveredPath,
				description: `Discovered items from Ring ${ring} sources`,
				required: true,
			},
			{
				artifactId: `ring${ring}-ledger`,
				path: result.ledgerPath,
				description: `Ring ${ring} source monitoring records`,
				required: true,
			},
		],
	};
}

/**
 * Run Ring 1 — First-Party Discovery
 * Entry point for workflow stage B01_RING1_DISCOVERY
 */
export async function runRing1Discovery(
	input: RingDiscoveryInput,
): Promise<RingDiscoveryResult> {
	return runRingDiscovery(input, 1);
}

/**
 * Run Ring 2 — Independent Research Discovery
 * Entry point for workflow stage B02_RING2_DISCOVERY
 */
export async function runRing2Discovery(
	input: RingDiscoveryInput,
): Promise<RingDiscoveryResult> {
	return runRingDiscovery(input, 2);
}

/**
 * Run Ring 3 — Expert & Community Signal Discovery
 * Entry point for workflow stage B03_RING3_DISCOVERY
 */
export async function runRing3Discovery(
	input: RingDiscoveryInput,
): Promise<RingDiscoveryResult> {
	return runRingDiscovery(input, 3);
}
