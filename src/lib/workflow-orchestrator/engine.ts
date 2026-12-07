/**
 * Workflow Orchestrator — Engine
 *
 * Deterministic execution engine for the AI Daily Intelligence workflow graph.
 * Implements stage sequencing, dependency management, checkpointing, failure handling,
 * resource governance, and safe resumption.
 */

import { constants as fsConstants, promises as fs } from "fs";
import path from "path";
import crypto from "crypto";
import { Temporal } from "@js-temporal/polyfill";

// Fix for NodeJS namespace
declare global {
	namespace NodeJS {
		interface Timeout {}
	}
}

import {
	WORKFLOW_ORCHESTRATOR_SCHEMA_VERSION,
	// Schema values
	ExecutionManifestSchema,
	CliOptionsSchema,
	WorkflowLockSchema,
} from "./schema.js";

import type {
	// Types
	StageDefinition,
	StageExecutionRecord,
	ArtifactRef,
	WorkflowRunOutcome,
	FailureCategory,
	EditionContext,
	ExecutionManifest,
	WorkflowLock,
	WorkflowLockState,
	WorkflowReport,
	CliOptions,
	ResourceBudget,
	RetryPolicy,
} from "./schema.js";

import {
	ALL_STAGES,
	WORKFLOW_GRAPH,
	getTopologicalOrder,
	validateWorkflowGraph,
} from "./graph.js";

import { getEditorialWindow, EDITORIAL_TIMEZONE } from "../editorial-window.js";
import { createFreeLLMClient, FreeLLMClient } from "../free-llm-client.js";
import {
	claimEditionLock,
	editionLockPath,
	transitionOwnedEditionLock,
	withOwnedEditionLock,
} from "./edition-lock.js";
import { runWithEditionWriteFence } from "./write-fence.js";

// ============================================================================
// Constants
// ============================================================================

const DEFAULT_MANIFEST_DIR = "data/execution-manifests";
const HEARTBEAT_INTERVAL_MS = 30000;

// ============================================================================
// Utility Functions
// ============================================================================

function generateId(prefix: string): string {
	return `${prefix}${crypto.randomBytes(8).toString("hex")}`;
}

function generateContentHash(data: unknown): string {
	const content = JSON.stringify(data, Object.keys(data as object).sort());
	return `sha256:${crypto.createHash("sha256").update(content).digest("hex")}`;
}

function hashArtifactContent(content: Buffer | string): string {
	return `sha256:${crypto.createHash("sha256").update(content).digest("hex")}`;
}

function matchesArtifactPath(
	actualPath: string,
	expectedPath: string,
): boolean {
	if (expectedPath.endsWith("/")) {
		const directoryPath = path.resolve(expectedPath);
		const relativePath = path.relative(
			directoryPath,
			path.resolve(actualPath),
		);
		return (
			relativePath === "" ||
			(relativePath !== ".." &&
				!relativePath.startsWith(`..${path.sep}`) &&
				!path.isAbsolute(relativePath))
		);
	}

	const wildcardIndex = expectedPath.indexOf("*");
	if (wildcardIndex < 0) return actualPath === expectedPath;
	if (expectedPath.indexOf("*", wildcardIndex + 1) >= 0) return false;

	const expectedSegments = expectedPath.replaceAll("\\", "/").split("/");
	const actualSegments = actualPath.replaceAll("\\", "/").split("/");
	if (
		expectedSegments.length !== actualSegments.length ||
		actualSegments.some((segment) => segment === "." || segment === "..")
	)
		return false;

	const wildcardSegmentIndex = expectedSegments.findIndex((segment) =>
		segment.includes("*"),
	);
	if (wildcardSegmentIndex < 0) return false;
	const wildcardSegment = expectedSegments[wildcardSegmentIndex];
	const actualSegment = actualSegments[wildcardSegmentIndex];
	const localWildcardIndex = wildcardSegment.indexOf("*");
	const prefix = wildcardSegment.slice(0, localWildcardIndex);
	const suffix = wildcardSegment.slice(localWildcardIndex + 1);
	return (
		expectedSegments.every(
			(segment, index) =>
				index === wildcardSegmentIndex ||
				segment === actualSegments[index],
		) &&
		actualSegment.startsWith(prefix) &&
		actualSegment.endsWith(suffix) &&
		actualSegment.length > prefix.length + suffix.length
	);
}

async function listRegularFiles(directoryPath: string): Promise<string[]> {
	const entries = await fs.readdir(directoryPath, { withFileTypes: true });
	entries.sort((left, right) =>
		left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
	);
	const filePaths: string[] = [];
	for (const entry of entries) {
		const entryPath = path.join(directoryPath, entry.name);
		if (entry.isSymbolicLink())
			throw new Error(
				`Cannot hash symlinked artifact input: ${entryPath}`,
			);
		if (entry.isFile()) filePaths.push(entryPath);
		if (entry.isDirectory())
			filePaths.push(...(await listRegularFiles(entryPath)));
	}
	return filePaths;
}

async function hashRegularFile(
	filePath: string,
	initialStats: Awaited<ReturnType<typeof fs.lstat>>,
): Promise<string | null> {
	// Hash the opened file; O_NOFOLLOW and the inode check reject path swaps.
	// See the Node 22.23.4 fs API: https://nodejs.org/docs/v22.23.4/api/fs.html
	const fileHandle = await fs.open(
		filePath,
		fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0),
	);
	try {
		const openedStats = await fileHandle.stat();
		if (
			!openedStats.isFile() ||
			openedStats.dev !== initialStats.dev ||
			openedStats.ino !== initialStats.ino
		)
			return null;

		const pathStats = await fs.lstat(filePath);
		if (
			!pathStats.isFile() ||
			pathStats.isSymbolicLink() ||
			pathStats.dev !== openedStats.dev ||
			pathStats.ino !== openedStats.ino
		)
			return null;

		return hashArtifactContent(await fileHandle.readFile());
	} finally {
		await fileHandle.close();
	}
}

/**
 * Directory inputs use a deterministic manifest of sorted regular files.
 * Node 22.23.4 lstat/Dirent semantics reject symlinked content.
 * https://nodejs.org/docs/v22.23.4/api/fs.html
 */
async function computeArtifactHash(filePath: string): Promise<string | null> {
	try {
		const stats = await fs.lstat(filePath);
		if (stats.isSymbolicLink()) return null;
		if (stats.isFile()) return await hashRegularFile(filePath, stats);
		if (!stats.isDirectory()) return null;

		const filePaths = await listRegularFiles(filePath);
		if (filePaths.length === 0) return null;
		const fileHashes = [];
		for (const entryPath of filePaths) {
			const contentHash = await computeArtifactHash(entryPath);
			if (!contentHash) return null;
			fileHashes.push({
				path: path
					.relative(filePath, entryPath)
					.split(path.sep)
					.join("/"),
				contentHash,
			});
		}
		return hashArtifactContent(JSON.stringify(fileHashes));
	} catch {
		return null;
	}
}

async function resolveWildcardInputPath(
	patternPath: string,
): Promise<string | null> {
	const patternFilename = path.basename(patternPath);
	const filenameParts = patternFilename.split("*");
	if (filenameParts.length !== 2) return null;
	const [prefix, suffix] = filenameParts;
	const parentDirectory = path.dirname(patternPath);
	try {
		const entries = await fs.readdir(parentDirectory, {
			withFileTypes: true,
		});
		const matches = entries
			.filter(
				(entry) =>
					entry.isFile() &&
					entry.name.startsWith(prefix) &&
					entry.name.endsWith(suffix),
			)
			.map((entry) => path.join(parentDirectory, entry.name));
		return matches.length === 1 ? matches[0] : null;
	} catch {
		return null;
	}
}

function immutableAcquisitionSnapshot(lock: WorkflowLock): WorkflowLock {
	const snapshot = { ...lock };
	delete snapshot.lastHeartbeat;
	return snapshot;
}

function nowISO(): string {
	return new Date().toISOString();
}

// ============================================================================
// Workflow Engine Class
// ============================================================================

export class WorkflowOrchestrator {
	private manifestDir: string;
	private reportDir: string;
	private cliOptions: CliOptions;
	private manifest: ExecutionManifest | null = null;
	private lock: WorkflowLock | null = null;
	private llmClient: FreeLLMClient | null = null;
	private stageModules: Map<string, any> = new Map();
	private heartbeatTimer: NodeJS.Timeout | null = null;

	constructor(cliOptions: CliOptions) {
		this.cliOptions = CliOptionsSchema.parse(cliOptions);
		this.manifestDir = cliOptions.outputDir || DEFAULT_MANIFEST_DIR;
		// Use manifestDir as base for reports to respect --output-dir
		this.reportDir = path.join(this.manifestDir, "workflow-reports");
	}

	// ============================================================================
	// Initialization
	// ============================================================================

	async initialize(): Promise<void> {
		// Validate workflow graph
		const graphValidation = validateWorkflowGraph();
		if (!graphValidation.valid) {
			throw new Error(
				`Workflow graph invalid: ${graphValidation.errors.join("; ")}`,
			);
		}
		if (graphValidation.warnings.length > 0) {
			console.warn(
				"Workflow graph warnings:",
				graphValidation.warnings.join("; "),
			);
		}

		// Initialize LLM client if needed
		if (this.needsInference()) {
			this.llmClient = createFreeLLMClient({
				validateOnly:
					this.cliOptions.mode === "DRY_RUN" ||
					this.cliOptions.mode === "VALIDATE",
				budget: {
					maxRequests: this.getEffectiveBudget().maxModelRequests,
					maxTokens: this.getEffectiveBudget().maxTokens,
					maxCostUsd: 0,
				},
			});

			const validation = await this.llmClient.validate();
			if (!validation.valid) {
				throw new Error(
					`LLM client validation failed: ${validation.errors.join("; ")}`,
				);
			}
			if (validation.warnings.length > 0) {
				console.warn(
					"LLM client warnings:",
					validation.warnings.join("; "),
				);
			}
		}

		// Load stage modules lazily
		this.preloadStageModules();
	}

	private needsInference(): boolean {
		const inferenceStages = ALL_STAGES.filter(
			(s) => s.inferenceRequirements.required,
		);
		return inferenceStages.length > 0 && this.cliOptions.mode !== "PLAN";
	}

	private getEffectiveBudget(): ResourceBudget {
		const baseBudget: ResourceBudget = {
			maxModelRequests: 1000,
			maxTokens: 500000,
			maxSourceRequests: 5000,
			maxStageDurationMs: 1800000,
			maxTotalDurationMs: 7200000,
			maxConcurrentModelCalls: this.cliOptions.maxParallelism,
			maxTemporaryStorageMb: 1024,
			maxArtifactSizeMb: 100,
			maxRetriesPerStage: 3,
			inferenceBudget: {
				maxRequests: 1000,
				maxTokens: 500000,
				maxCostUsd: 0,
			},
		};

		if (this.cliOptions.budgetOverride) {
			try {
				const override = JSON.parse(this.cliOptions.budgetOverride);
				return { ...baseBudget, ...override };
			} catch {
				console.warn("Invalid budget override, using defaults");
			}
		}
		return baseBudget;
	}

	private preloadStageModules(): void {
		// Module paths are declared in stage definitions
		// We'll load them dynamically when executing
	}

	// ============================================================================
	// Lock Management
	// ============================================================================

	async acquireLock(editionContext: EditionContext): Promise<WorkflowLock> {
		const lock = await claimEditionLock(
			editionContext.editionId,
			this.cliOptions.forceResume,
		);
		this.lock = lock;
		this.startHeartbeat();
		console.log(
			`Acquired lock for edition ${lock.editionId} (run ${lock.workflowRunId})`,
		);
		return lock;
	}

	private startHeartbeat(): void {
		this.heartbeatTimer = setInterval(async () => {
			const lock = this.lock;
			if (!lock) return;
			try {
				await transitionOwnedEditionLock(lock, "HELD");
			} catch (error) {
				console.warn(
					`Could not update edition lock for ${lock.editionId}:`,
					error,
				);
			}
		}, HEARTBEAT_INTERVAL_MS);
	}

	private async assertLockOwnership(): Promise<void> {
		if (!this.lock) {
			if (
				this.cliOptions.mode === "EXECUTE" ||
				this.cliOptions.mode === "RESUME"
			) {
				throw new Error(
					"CONCURRENT_EXECUTION: This run has no edition lock",
				);
			}
			return;
		}

		const current = await transitionOwnedEditionLock(this.lock, "HELD");
		if (!current) {
			throw new Error(
				`CONCURRENT_EXECUTION: This run lost ownership of ${this.lock.editionId}`,
			);
		}
		this.lock = current;
	}

	async releaseLock(
		finalState: WorkflowLockState = "FREE",
	): Promise<WorkflowLock | null> {
		const lock = this.lock;
		if (!lock) return null;
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
		const released = await transitionOwnedEditionLock(lock, finalState);
		this.lock = null;
		if (released)
			console.log(
				`Released lock for edition ${lock.editionId} (state: ${finalState})`,
			);
		return released;
	}

	// ============================================================================
	// Manifest Management
	// ============================================================================

	async createManifest(
		editionContext: EditionContext,
	): Promise<ExecutionManifest> {
		const workflowRunId = generateId("wfr_");
		const topologicalOrder = WORKFLOW_GRAPH.topologicalOrder;

		const initialStages: StageExecutionRecord[] = ALL_STAGES.map(
			(stage) => ({
				stageId: stage.stageId,
				attempt: 1,
				state: "PENDING",
				inputArtifacts: [],
				outputArtifacts: [],
				inputHashes: {},
				outputHashes: {},
				resourcesUsed: {
					modelRequests: 0,
					tokensUsed: 0,
					sourceRequests: 0,
					cpuMs: 0,
					memoryPeakMb: 0,
					temporaryStorageMb: 0,
				},
				validationResults: [],
			}),
		);

		this.manifest = {
			manifestId: workflowRunId,
			schemaVersion: WORKFLOW_ORCHESTRATOR_SCHEMA_VERSION,
			workflowGraphVersion: WORKFLOW_GRAPH.version,
			contractVersion: "1.0", // From publication contract
			edition: editionContext,
			executionMode: this.cliOptions.mode,
			requestedAt: nowISO(),
			initiatedBy: `workflow-orchestrator/${process.pid}`,
			configurationRefs: [],
			effectiveBudget: this.getEffectiveBudget(),
			stages: initialStages,
			stageOrder: topologicalOrder,
			dependencyOutcomes: {},
			retryAttempts: {},
			fallbackEvents: [],
			cacheHits: {},
			checkpoints: [],
			resumeHistory: [],
			validationResults: [],
			errors: [],
			limitations: [],
			overallOutcome: "INCOMPLETE",
			nextStageReadiness: {},
		};

		// Persist initial manifest
		await this.persistManifest();
		return this.manifest;
	}

	private executionManifestPath(manifest: ExecutionManifest): string {
		return path.join(
			this.manifestDir,
			`${manifest.edition.editionId}_${manifest.manifestId.slice(0, 8)}.json`,
		);
	}

	async persistManifest(): Promise<void> {
		if (!this.manifest) throw new Error("No manifest to persist");

		this.manifest.contentHash = generateContentHash(this.manifest);
		if (this.cliOptions.noPersist) return;

		const manifestPath = this.executionManifestPath(this.manifest);

		await this.persistUnderEditionFence(async () => {
			await fs.mkdir(this.manifestDir, { recursive: true });
			await fs.writeFile(
				manifestPath,
				JSON.stringify(this.manifest, null, 2),
				"utf-8",
			);
		});
	}

	private persistUnderEditionFence<T>(publish: () => Promise<T>): Promise<T> {
		const owner = this.lock;
		return owner ? withOwnedEditionLock(owner, publish) : publish();
	}

	async loadManifest(
		editionId: string,
		runId?: string,
	): Promise<ExecutionManifest | null> {
		try {
			const files = await fs.readdir(this.manifestDir);
			let targetFile: string | null = null;

			if (runId) {
				targetFile =
					files.find((f) =>
						f.startsWith(`${editionId}_${runId.slice(0, 8)}`),
					) || null;
			} else {
				// Preserve the locale-independent order of persisted identifiers.
				targetFile =
					files
						.filter(
							(f) =>
								f.startsWith(`${editionId}_`) &&
								f.endsWith(".json"),
						)
						.reduce(
							(last, filename) =>
								filename > last ? filename : last,
							"",
						) || null;
			}

			if (!targetFile) return null;

			const content = await fs.readFile(
				path.join(this.manifestDir, targetFile),
				"utf-8",
			);
			return ExecutionManifestSchema.parse(JSON.parse(content));
		} catch {
			return null;
		}
	}

	// ============================================================================
	// Stage Execution
	// ============================================================================

	async executeStage(
		stageDef: StageDefinition,
	): Promise<StageExecutionRecord> {
		if (!this.manifest) throw new Error("Manifest not initialized");

		const stageRecord = this.manifest.stages.find(
			(s) => s.stageId === stageDef.stageId,
		);
		if (!stageRecord)
			throw new Error(`Stage record not found: ${stageDef.stageId}`);

		// Check if already completed successfully
		if (stageRecord.state === "SUCCEEDED" && !this.cliOptions.forceResume) {
			console.log(`Stage ${stageDef.name} already SUCCEEDED, skipping`);
			return stageRecord;
		}

		// Check dependencies
		const depCheck = await this.checkDependencies(stageDef);
		if (!depCheck.satisfied) {
			stageRecord.state = "BLOCKED";
			this.manifest.dependencyOutcomes[stageDef.stageId] = {
				satisfied: false,
				reason: depCheck.reason,
				artifacts: [],
			};
			await this.persistManifest();
			throw new Error(
				`Dependencies not satisfied for ${stageDef.name}: ${depCheck.reason}`,
			);
		}

		this.manifest.dependencyOutcomes[stageDef.stageId] = {
			satisfied: true,
			reason: "All dependencies satisfied",
			artifacts: depCheck.artifacts,
		};
		stageRecord.inputArtifacts = depCheck.inputs;
		stageRecord.inputHashes = depCheck.inputHashes;

		// Update stage state
		stageRecord.state = "RUNNING";
		stageRecord.startedAt = nowISO();
		stageRecord.attempt =
			(this.manifest.retryAttempts[stageDef.stageId] || 0) + 1;
		this.manifest.retryAttempts[stageDef.stageId] = stageRecord.attempt;
		await this.persistManifest();

		console.log(
			`Executing stage: ${stageDef.name} (attempt ${stageRecord.attempt})`,
		);

		try {
			// Execute the stage
			await this.assertLockOwnership();
			const result = await this.runStageModule(stageDef, stageRecord);
			if (stageDef.stageId !== "wfs_h05_release_lock")
				await this.assertLockOwnership();

			// Update record with results
			stageRecord.state = "SUCCEEDED";
			stageRecord.completedAt = nowISO();
			stageRecord.durationMs =
				Date.parse(stageRecord.completedAt) -
				Date.parse(stageRecord.startedAt!);
			stageRecord.outputArtifacts = result.outputArtifacts || [];
			stageRecord.outputHashes = result.outputHashes || {};
			stageRecord.resourcesUsed = {
				...stageRecord.resourcesUsed,
				...result.resourcesUsed,
			};
			stageRecord.validationResults = result.validationResults || [];
			stageRecord.checkpointId = result.checkpointId;

			// Update manifest
			this.manifest.stages = this.manifest.stages.map((s) =>
				s.stageId === stageDef.stageId ? stageRecord : s,
			);

			await this.persistManifest();
			console.log(`Stage ${stageDef.name} SUCCEEDED`);
			return stageRecord;
		} catch (error) {
			return this.handleStageError(stageDef, stageRecord, error);
		}
	}

	private async checkDependencies(stageDef: StageDefinition): Promise<{
		satisfied: boolean;
		reason: string;
		artifacts: ArtifactRef[];
		inputs: ArtifactRef[];
		inputHashes: Record<string, string>;
	}> {
		if (!this.manifest)
			return {
				satisfied: false,
				reason: "No manifest",
				artifacts: [],
				inputs: [],
				inputHashes: {},
			};

		const artifacts: ArtifactRef[] = [];
		const missing: string[] = [];
		const declaredInputs = new Set(
			[
				...stageDef.inputContract.requiredArtifacts,
				...stageDef.inputContract.optionalArtifacts,
			].map(({ artifactId }) => artifactId),
		);
		const inputs = new Map<string, ArtifactRef>();
		const inputHashes = new Map<string, string>();

		for (const dep of stageDef.dependencies) {
			const depRecord = this.manifest.stages.find(
				(s) => s.stageId === dep.stageId,
			);
			if (!depRecord) {
				if (dep.required) missing.push(`${dep.stageId} (no record)`);
				continue;
			}

			if (depRecord.state !== "SUCCEEDED") {
				if (dep.required)
					missing.push(`${dep.stageId} (state: ${depRecord.state})`);
				continue;
			}

			artifacts.push(...dep.artifactRefs);
			for (const output of depRecord.outputArtifacts) {
				const { artifactId } = output;
				if (!declaredInputs.has(artifactId)) continue;
				if (inputs.has(artifactId)) {
					missing.push(
						`${artifactId} (multiple predecessor outputs)`,
					);
					continue;
				}
				const contractInput =
					stageDef.inputContract.requiredArtifacts.find(
						(input) => input.artifactId === artifactId,
					) ??
					stageDef.inputContract.optionalArtifacts.find(
						(input) => input.artifactId === artifactId,
					);
				const expectedPath = contractInput?.path.replaceAll(
					"{edition}",
					this.manifest.edition.editionDate,
				);
				if (
					this.cliOptions.mode !== "PLAN" &&
					expectedPath &&
					!expectedPath.startsWith("memory://") &&
					!matchesArtifactPath(output.path, expectedPath)
				) {
					missing.push(
						`${artifactId} (path differs from required input contract)`,
					);
					continue;
				}
				if (
					(this.cliOptions.mode === "EXECUTE" ||
						this.cliOptions.mode === "RESUME") &&
					contractInput &&
					!output.path.startsWith("memory://") &&
					!Object.hasOwn(depRecord.outputHashes, artifactId)
				) {
					missing.push(
						`${artifactId} (predecessor output hash missing)`,
					);
					continue;
				}
				const outputHash = depRecord.outputHashes[artifactId];
				inputs.set(
					artifactId,
					outputHash
						? { ...output, contentHash: outputHash }
						: output,
				);
				if (outputHash) inputHashes.set(artifactId, outputHash);
			}
		}

		if (missing.length > 0) {
			return {
				satisfied: false,
				reason: `Missing dependencies: ${missing.join(", ")}`,
				artifacts,
				inputs: [],
				inputHashes: {},
			};
		}

		const requiredDependencyOutputs = new Set(
			stageDef.dependencies
				.filter((dependency) => dependency.required)
				.flatMap(
					(dependency) =>
						ALL_STAGES.find(
							(candidate) =>
								candidate.stageId === dependency.stageId,
						)
							?.outputContract.producedArtifacts.filter(
								(artifact) => artifact.required,
							)
							.map((artifact) => artifact.artifactId) ?? [],
				),
		);
		const missingRequiredInputs: string[] = [];
		for (const contractInput of [
			...stageDef.inputContract.requiredArtifacts,
			...stageDef.inputContract.optionalArtifacts,
		]) {
			const { artifactId } = contractInput;
			const isRequired = stageDef.inputContract.requiredArtifacts.some(
				(input) => input.artifactId === artifactId,
			);
			if (inputs.has(artifactId)) continue;
			if (isRequired && requiredDependencyOutputs.has(artifactId)) {
				missingRequiredInputs.push(artifactId);
				continue;
			}

			const inputPath = contractInput.path.replaceAll(
				"{edition}",
				this.manifest.edition.editionDate,
			);
			if (this.cliOptions.mode === "PLAN") {
				inputs.set(artifactId, {
					artifactId,
					path: inputPath,
					required: isRequired,
				});
				continue;
			}
			if (inputPath.startsWith("memory://")) continue;
			const resolvedInputPath = inputPath.includes("*")
				? await resolveWildcardInputPath(inputPath)
				: inputPath;
			if (!resolvedInputPath) {
				if (isRequired) missingRequiredInputs.push(artifactId);
				continue;
			}
			const contentHash = await computeArtifactHash(resolvedInputPath);
			if (!contentHash) {
				const isValidationSimulation =
					this.cliOptions.mode === "VALIDATE" ||
					this.cliOptions.mode === "DRY_RUN";
				const hasVirtualDirectoryOutput =
					isValidationSimulation &&
					inputPath.endsWith("/") &&
					stageDef.dependencies.some((dependency) => {
						const predecessor = this.manifest?.stages.find(
							(record) => record.stageId === dependency.stageId,
						);
						return (
							predecessor?.state === "SUCCEEDED" &&
							predecessor.outputArtifacts.some((output) =>
								matchesArtifactPath(output.path, inputPath),
							)
						);
					});
				if (isRequired && hasVirtualDirectoryOutput) {
					inputs.set(artifactId, {
						artifactId,
						path: inputPath,
						required: true,
					});
					continue;
				}
				if (isRequired) missingRequiredInputs.push(artifactId);
				continue;
			}
			inputs.set(artifactId, {
				artifactId,
				path: resolvedInputPath,
				required: isRequired,
				contentHash,
			});
			inputHashes.set(artifactId, contentHash);
		}
		if (missingRequiredInputs.length > 0) {
			return {
				satisfied: false,
				reason: `Missing required input artifact: ${missingRequiredInputs.join(", ")}`,
				artifacts,
				inputs: [],
				inputHashes: {},
			};
		}

		return {
			satisfied: true,
			reason: "All dependencies satisfied",
			artifacts: [
				...artifacts.filter(
					({ artifactId }) => !inputs.has(artifactId),
				),
				...inputs.values(),
			],
			inputs: [...inputs.values()],
			inputHashes: Object.fromEntries(inputHashes),
		};
	}

	private async runStageModule(
		stageDef: StageDefinition,
		stageRecord: StageExecutionRecord,
	): Promise<{
		outputArtifacts: ArtifactRef[];
		outputHashes: Record<string, string>;
		resourcesUsed: Partial<StageExecutionRecord["resourcesUsed"]>;
		validationResults: StageExecutionRecord["validationResults"];
		checkpointId?: string;
	}> {
		// Prepare input
		const input = await this.prepareStageInput(stageDef, stageRecord);

		// Create checkpoint if enabled (including in DRY_RUN for testing)
		let checkpointId: string | undefined;
		if (stageDef.checkpointPolicy.enabled) {
			checkpointId = generateId("cp_");
			// Persist checkpoint in DRY_RUN mode as well
			if (this.cliOptions.mode === "DRY_RUN") {
				await this.persistCheckpoint(
					checkpointId,
					stageDef,
					stageRecord,
				);
			}
		}

		// Execute based on mode
		let result: any;

		if (
			this.cliOptions.mode === "DRY_RUN" ||
			this.cliOptions.mode === "VALIDATE"
		) {
			// Dry run: validate inputs, return mock outputs
			result = await this.dryRunStage(stageDef, input);
		} else if (this.cliOptions.mode === "PLAN") {
			// Plan mode: just validate contracts - no module loading needed
			result = await this.planStage(stageDef, input);
		} else {
			// Execute mode: load module and run actual stage
			await this.verifyRecordedInputHashes(stageRecord);
			const module = await this.loadStageModule(stageDef.modulePath);
			const entryPoint = module[stageDef.entryPoint];
			if (!entryPoint) {
				throw new Error(
					`Entry point ${stageDef.entryPoint} not found in ${stageDef.modulePath}`,
				);
			}
			await this.assertLockOwnership();
			const owner = this.lock;
			result = owner
				? await runWithEditionWriteFence(
						(publish) => withOwnedEditionLock(owner, publish),
						() => entryPoint(input),
					)
				: await entryPoint(input);
		}

		if (
			stageDef.stageId === "wfs_a05_acquire_lock" &&
			(this.cliOptions.mode === "EXECUTE" ||
				this.cliOptions.mode === "RESUME")
		) {
			const acquisition = WorkflowLockSchema.safeParse(
				result["workflow-lock"],
			);
			const artifact = result.outputArtifacts?.find(
				(item: ArtifactRef) => item.artifactId === "workflow-lock",
			);
			if (
				!acquisition.success ||
				!artifact ||
				!this.manifest ||
				artifact.path !== editionLockPath(acquisition.data.editionId)
			) {
				throw new Error(
					"A05 did not return a verifiable lock acquisition",
				);
			}

			const snapshotPath = `${artifact.path}.owner-${acquisition.data.lockId}.json`;
			const acquisitionSnapshot = immutableAcquisitionSnapshot(
				acquisition.data,
			);
			try {
				await this.persistUnderEditionFence(() =>
					fs.writeFile(
						snapshotPath,
						JSON.stringify(acquisitionSnapshot, null, 2),
						{ encoding: "utf8", flag: "wx" },
					),
				);
			} catch (error) {
				if (
					!(error instanceof Error) ||
					!("code" in error) ||
					error.code !== "EEXIST"
				)
					throw error;
				const persisted = WorkflowLockSchema.parse(
					JSON.parse(await fs.readFile(snapshotPath, "utf8")),
				);
				if (
					persisted.lastHeartbeat !== undefined ||
					JSON.stringify(persisted) !==
						JSON.stringify(acquisitionSnapshot)
				) {
					throw new Error(
						"A05 acquisition snapshot conflicts with the current acquisition",
					);
				}
			}
			result.outputArtifacts = result.outputArtifacts.map(
				(item: ArtifactRef) =>
					item.artifactId === "workflow-lock"
						? { ...item, path: snapshotPath }
						: item,
			);
		}

		// Validate outputs against contract
		const validationResults = await this.validateStageOutputs(
			stageDef,
			result,
		);
		const missingRequiredOutputs = validationResults
			.filter(
				(validation) =>
					validation.rule.startsWith("artifact_") &&
					!validation.passed,
			)
			.map((validation) =>
				validation.rule.replace(/^artifact_(.*)_produced$/, "$1"),
			);
		if (missingRequiredOutputs.length > 0) {
			throw new Error(
				`Required output artifacts not produced: ${missingRequiredOutputs.join(", ")}`,
			);
		}
		// Only execution modes produce verifiable artifact hashes.
		const outputHashes: Record<string, string> = {};
		if (
			this.cliOptions.mode === "EXECUTE" ||
			this.cliOptions.mode === "RESUME"
		) {
			const requiredIds = new Set(
				stageDef.outputContract.producedArtifacts
					.filter((artifact) => artifact.required)
					.map((artifact) => artifact.artifactId),
			);
			for (const artifact of result.outputArtifacts || []) {
				if (artifact.path?.startsWith("memory://")) continue;
				const hash = artifact.path
					? await computeArtifactHash(artifact.path)
					: null;
				if (!hash && requiredIds.has(artifact.artifactId)) {
					throw new Error(
						`Output validation failed for ${artifact.artifactId}: artifact could not be hashed`,
					);
				}
				if (hash) outputHashes[artifact.artifactId] = hash;
			}
		}

		return {
			outputArtifacts: result.outputArtifacts || [],
			outputHashes,
			resourcesUsed: result.resourcesUsed || {},
			validationResults,
			checkpointId,
		};
	}

	private async verifyRecordedInputHashes(
		stageRecord: StageExecutionRecord,
	): Promise<void> {
		for (const {
			artifactId,
			path: artifactPath,
		} of stageRecord.inputArtifacts) {
			if (!Object.hasOwn(stageRecord.inputHashes, artifactId)) continue;
			const actualHash = await computeArtifactHash(artifactPath);
			if (actualHash === null) {
				throw new Error(
					`Input validation failed for ${artifactId}: file is missing or unreadable`,
				);
			}
			if (actualHash !== stageRecord.inputHashes[artifactId]) {
				throw new Error(
					`Input validation failed for ${artifactId}: file hash differs from predecessor output`,
				);
			}
		}
	}

	private async loadStageModule(modulePath: string): Promise<any> {
		if (this.stageModules.has(modulePath)) {
			return this.stageModules.get(modulePath);
		}

		try {
			// Handle both relative and absolute paths
			const resolvedPath =
				modulePath.startsWith(".") || modulePath.startsWith("/")
					? modulePath
					: `../${modulePath}`;

			const module = await import(resolvedPath);
			this.stageModules.set(modulePath, module);
			return module;
		} catch (err) {
			throw new Error(
				`Failed to load module ${modulePath}: ${(err as Error).message}`,
				{ cause: err },
			);
		}
	}

	private async prepareStageInput(
		stageDef: StageDefinition,
		stageRecord: StageExecutionRecord,
	): Promise<any> {
		// Build input from manifest and artifact references
		const input: Record<string, any> = {
			editionDate: this.manifest?.edition.editionDate,
			editionContext: this.manifest?.edition,
			cliOptions: this.cliOptions,
			llmClient: this.llmClient,
			ownedLockId: this.lock?.lockId,
			releaseEditionLock: () => this.releaseLock(),
		};

		// Add artifact paths
		for (const artifact of stageRecord.inputArtifacts) {
			// The engine updates this file after every stage; it is not an immutable artifact.
			if (
				(this.cliOptions.mode === "EXECUTE" ||
					this.cliOptions.mode === "RESUME") &&
				artifact.artifactId === "execution-manifest" &&
				artifact.path === "memory://execution-manifest"
			) {
				if (!this.manifest || this.cliOptions.noPersist) {
					throw new Error(
						"This stage requires the persisted execution manifest",
					);
				}
				input[artifact.artifactId] = this.executionManifestPath(
					this.manifest,
				);
				continue;
			}
			input[artifact.artifactId] = artifact.path;
		}

		return input;
	}

	private async dryRunStage(
		stageDef: StageDefinition,
		input: any,
	): Promise<any> {
		console.log(`  [DRY_RUN] Would execute: ${stageDef.name}`);
		console.log(
			`  [DRY_RUN] Module: ${stageDef.modulePath}.${stageDef.entryPoint}`,
		);
		console.log(`  [DRY_RUN] Input keys: ${Object.keys(input).join(", ")}`);

		// Determine output base path - use rehearsal directory for DRY_RUN
		const isRehearsal =
			this.cliOptions.outputDir?.includes("rehearsal") ?? false;
		const editionPath = isRehearsal
			? `editions/rehearsal/${input.editionDate}`
			: `editions/edition_${input.editionDate}`;

		// Return mock output matching output contract
		const mockOutputs: ArtifactRef[] =
			stageDef.outputContract.producedArtifacts.map((a) => ({
				...a,
				path: a.path
					.replaceAll("{edition}", input.editionDate || "YYYY-MM-DD")
					.replace("editions/edition_${edition}", editionPath)
					.replace("editions/edition_{edition}", editionPath),
			}));

		return {
			outputArtifacts: mockOutputs,
			resourcesUsed: {
				modelRequests: 0,
				tokensUsed: 0,
				sourceRequests: 0,
				cpuMs: 100,
				memoryPeakMb: 50,
				temporaryStorageMb: 10,
			},
			validationResults: [],
		};
	}

	private async planStage(
		stageDef: StageDefinition,
		input: any,
	): Promise<any> {
		console.log(`  [PLAN] Stage: ${stageDef.name}`);
		console.log(`  [PLAN] Phase: ${stageDef.phase}`);
		console.log(
			`  [PLAN] Dependencies: ${stageDef.dependencies.map((d) => d.stageId).join(", ") || "none"}`,
		);
		console.log(
			`  [PLAN] Side effects: ${stageDef.sideEffects.join(", ")}`,
		);
		console.log(
			`  [PLAN] Inference: ${stageDef.inferenceRequirements.required ? "required" : "not required"}`,
		);
		console.log(
			`  [PLAN] Budget: ${stageDef.executionBudget.timeoutMs}ms, ${stageDef.executionBudget.inferenceBudget?.maxRequests || 0} model reqs`,
		);

		return {
			outputArtifacts: stageDef.outputContract.producedArtifacts,
			resourcesUsed: {},
			validationResults: [],
		};
	}

	private async validateStageOutputs(
		stageDef: StageDefinition,
		result: any,
	): Promise<StageExecutionRecord["validationResults"]> {
		const validationResults: StageExecutionRecord["validationResults"] = [];

		// Check all required artifacts produced
		for (const expected of stageDef.outputContract.producedArtifacts) {
			if (expected.required) {
				const produced = result.outputArtifacts?.find(
					(a: ArtifactRef) => a.artifactId === expected.artifactId,
				);
				validationResults.push({
					rule: `artifact_${expected.artifactId}_produced`,
					passed: !!produced,
					details: produced
						? `Produced at ${produced.path}`
						: "Required artifact not produced",
				});
			}
		}

		// Schema names in the graph are documentation, not executed checks.
		return validationResults;
	}

	private async handleStageError(
		stageDef: StageDefinition,
		stageRecord: StageExecutionRecord,
		error: unknown,
	): Promise<StageExecutionRecord> {
		const err = error instanceof Error ? error : new Error(String(error));
		const attempt = stageRecord.attempt;
		const maxRetries = stageDef.retryPolicy.maxAttempts;

		// Classify error
		const category = this.classifyError(err, stageDef);
		const retryable =
			stageDef.retryPolicy.retryableCategories.includes(category) &&
			attempt < maxRetries;

		const errorRecord = {
			category,
			message: err.message,
			details: { stack: err.stack },
			recoverable: retryable || stageDef.recoverable,
			retryEligible: retryable,
			blockingDependencies: [],
			recommendedAction: retryable
				? `Retry (attempt ${attempt + 1}/${maxRetries})`
				: "Manual intervention required",
		};

		stageRecord.error = errorRecord;
		stageRecord.state = retryable ? "PENDING" : "FAILED";

		this.manifest!.errors.push({
			stageId: stageDef.stageId,
			category,
			message: err.message,
			recoverable: retryable || stageDef.recoverable,
			at: nowISO(),
		});

		await this.persistManifest();

		if (retryable) {
			console.warn(
				`Stage ${stageDef.name} failed (attempt ${attempt}/${maxRetries}), will retry: ${err.message}`,
			);
			// Wait for backoff
			const delay = this.calculateBackoff(attempt, stageDef.retryPolicy);
			await new Promise((r) => setTimeout(r, delay));
			return this.executeStage(stageDef);
		}

		// Check failure behavior
		if (stageDef.failureBehavior === "BLOCK_DOWNSTREAM") {
			throw new Error(`Stage ${stageDef.name} failed: ${err.message}`);
		} else if (stageDef.failureBehavior === "ALLOW_PARTIAL") {
			stageRecord.state = "INCOMPLETE";
			console.warn(`Stage ${stageDef.name} INCOMPLETE: ${err.message}`);
			return stageRecord;
		} else if (stageDef.failureBehavior === "SKIP_DOWNSTREAM") {
			stageRecord.state = "SKIPPED";
			console.warn(`Stage ${stageDef.name} SKIPPED: ${err.message}`);
			return stageRecord;
		} else {
			throw new Error(`Stage ${stageDef.name} failed: ${err.message}`);
		}
	}

	private classifyError(
		error: Error,
		stageDef: StageDefinition,
	): FailureCategory {
		const message = error.message.toLowerCase();

		if (
			message.includes("econnrefused") ||
			message.includes("enotfound") ||
			message.includes("timeout")
		) {
			return "NETWORK_FAILURE";
		}
		if (message.includes("429") || message.includes("rate limit")) {
			return "RATE_LIMITED";
		}
		if (
			message.includes("api key") ||
			message.includes("unauthorized") ||
			message.includes("401") ||
			message.includes("403")
		) {
			return "INFERENCE_UNAVAILABLE";
		}
		if (
			message.includes("budget") ||
			message.includes("exhausted") ||
			message.includes("quota")
		) {
			return "RESOURCE_EXHAUSTED";
		}
		if (
			message.includes("validation") ||
			message.includes("schema") ||
			message.includes("contract")
		) {
			return "VALIDATION_FAILED";
		}
		if (
			message.includes("enoent") ||
			message.includes("eacces") ||
			message.includes("permission")
		) {
			return "PERSISTENCE_FAILED";
		}
		if (message.includes("concurrent") || message.includes("lock")) {
			return "CONCURRENT_EXECUTION";
		}
		if (
			message.includes("dependency") ||
			message.includes("not satisfied")
		) {
			return "DEPENDENCY_FAILED";
		}

		// Check if it's a source availability error
		if (
			stageDef.sideEffects.includes("NETWORK_FETCH") &&
			(message.includes("not found") || message.includes("404"))
		) {
			return "SOURCE_UNAVAILABLE";
		}

		return "INTERNAL_ERROR";
	}

	private calculateBackoff(
		attempt: number,
		retryPolicy: RetryPolicy,
	): number {
		const delay = Math.min(
			retryPolicy.baseDelayMs * Math.pow(2, attempt),
			retryPolicy.maxDelayMs,
		);
		const jitter = delay * retryPolicy.jitterFactor * Math.random();
		return Math.floor(delay + jitter);
	}

	// ============================================================================
	// Workflow Execution
	// ============================================================================

	async run(editionDate?: string): Promise<WorkflowReport> {
		// Resolve edition date
		const targetEditionDate =
			editionDate ||
			this.cliOptions.edition ||
			this.getDefaultEditionDate();
		console.log(
			`Starting workflow for edition ${targetEditionDate} in ${this.cliOptions.mode} mode`,
		);

		// Create edition context
		const editionContext = this.createEditionContext(targetEditionDate);

		// Acquire lock (skip in PLAN/VALIDATE/DRY_RUN)
		if (
			this.cliOptions.mode === "EXECUTE" ||
			this.cliOptions.mode === "RESUME"
		) {
			await this.acquireLock(editionContext);
		}

		let report: WorkflowReport | undefined;
		let workflowFailed = false;
		let workflowError: unknown;
		try {
			// Create or load manifest
			if (
				this.cliOptions.mode === "RESUME" &&
				this.cliOptions.resumeFrom
			) {
				this.manifest = await this.loadManifest(
					editionContext.editionId,
					this.cliOptions.resumeFrom,
				);
				if (!this.manifest) {
					throw new Error(
						`No manifest found to resume for edition ${editionContext.editionId}`,
					);
				}
				console.log(
					`Resuming from manifest ${this.manifest.manifestId}`,
				);
			} else {
				await this.createManifest(editionContext);
			}

			// Execute stages in topological order
			const stagesToRun = this.getStagesToRun();

			for (const stageDef of stagesToRun) {
				await this.assertLockOwnership();
				// Check if stage should be skipped
				if (this.cliOptions.skipStages.includes(stageDef.stageId)) {
					console.log(
						`Skipping stage ${stageDef.name} (--skip-stages)`,
					);
					const record = this.manifest!.stages.find(
						(s) => s.stageId === stageDef.stageId,
					)!;
					record.state = "SKIPPED";
					await this.persistManifest();
					continue;
				}

				if (
					this.cliOptions.onlyStages.length > 0 &&
					!this.cliOptions.onlyStages.includes(stageDef.stageId)
				) {
					continue;
				}

				// Check if already complete
				const record = this.manifest!.stages.find(
					(s) => s.stageId === stageDef.stageId,
				)!;
				if (
					record.state === "SUCCEEDED" &&
					this.cliOptions.mode !== "RESUME"
				) {
					console.log(
						`Stage ${stageDef.name} already complete, skipping`,
					);
					continue;
				}

				// Execute stage
				await this.executeStage(stageDef);
			}

			// Finalize
			this.manifest!.completedAt = nowISO();
			this.manifest!.overallOutcome = this.computeOverallOutcome();
			await this.persistManifest();

			// Generate report
			report = await this.generateReport();
			await this.persistReport(report);
		} catch (error) {
			workflowFailed = true;
			workflowError = error;
		}

		if (this.lock) {
			try {
				await this.releaseLock(
					this.manifest?.overallOutcome === "SUCCESS"
						? "FREE"
						: "STALE",
				);
			} catch (cleanupError) {
				if (!workflowFailed) throw cleanupError;
				console.error(
					"Workflow cleanup also failed after the primary error:",
					cleanupError,
				);
			}
		}

		if (workflowFailed) throw workflowError;
		if (!report) throw new Error("Workflow completed without a report");
		return report;
	}

	private getDefaultEditionDate(): string {
		// Default to tomorrow's edition (reported at 07:00 for previous day 05:00-05:00)
		const now = Temporal.Now.zonedDateTimeISO(EDITORIAL_TIMEZONE);
		const editionDate =
			now.hour >= 5
				? now.toPlainDate()
				: now.subtract({ days: 1 }).toPlainDate();
		return editionDate.toString();
	}

	private createEditionContext(editionDate: string): EditionContext {
		const window = getEditorialWindow(editionDate);
		const editionId = `edition_${editionDate}`;

		return {
			editionId,
			editionDate,
			timezone: EDITORIAL_TIMEZONE,
			reportingWindow: {
				start: window.start,
				end: window.end,
				startZoned: window.startZoned.toString(),
				endZoned: window.endZoned.toString(),
				durationHours: window.durationHours,
			},
			windowResolvedAt: nowISO(),
			scheduledExecutionTime: Temporal.PlainDate.from(editionDate)
				.toPlainDateTime({ hour: 7, minute: 0 })
				.toZonedDateTime(EDITORIAL_TIMEZONE)
				.toString(),
		};
	}

	private getStagesToRun(): StageDefinition[] {
		const mode = this.cliOptions.mode;

		// Get stages in topological order
		const topologicalOrder = getTopologicalOrder();
		const stagesInOrder = topologicalOrder
			.map((id) => ALL_STAGES.find((s) => s.stageId === id))
			.filter((s): s is StageDefinition => s !== undefined);

		if (mode === "PLAN" || mode === "VALIDATE") {
			// Return all stages for inspection
			return stagesInOrder;
		}

		if (mode === "DRY_RUN") {
			return stagesInOrder;
		}

		if (mode === "RESUME") {
			// Only run incomplete/failed stages
			if (!this.manifest) return stagesInOrder;
			const incompleteIds = this.manifest.stages
				.filter((s) =>
					[
						"PENDING",
						"READY",
						"RUNNING",
						"FAILED",
						"BLOCKED",
						"INCOMPLETE",
					].includes(s.state),
				)
				.map((s) => s.stageId);
			return stagesInOrder.filter((s) =>
				incompleteIds.includes(s.stageId),
			);
		}

		// EXECUTE mode
		return stagesInOrder;
	}

	private computeOverallOutcome(): WorkflowRunOutcome {
		if (!this.manifest) return "FAILED";

		const states = this.manifest.stages.map((s) => s.state);
		const hasFailed = states.includes("FAILED");
		const hasBlocked = states.includes("BLOCKED");
		const hasIncomplete = states.includes("INCOMPLETE");
		const allSucceeded = states.every(
			(s) => s === "SUCCEEDED" || s === "SKIPPED",
		);

		if (this.cliOptions.mode === "PLAN") return "PLAN_ONLY";
		if (this.cliOptions.mode === "VALIDATE") return "VALIDATION_ONLY";
		if (this.cliOptions.mode === "DRY_RUN") return "DRY_RUN_COMPLETE";

		if (hasFailed) return "FAILED";
		if (hasBlocked) return "BLOCKED";
		if (hasIncomplete) return "PARTIAL_SUCCESS";
		if (allSucceeded) return "SUCCESS";

		return "INCOMPLETE";
	}

	// ============================================================================
	// Reporting
	// ============================================================================

	async generateReport(): Promise<WorkflowReport> {
		if (!this.manifest) throw new Error("No manifest to report on");

		const report: WorkflowReport = {
			reportId: generateId("rpt_"),
			manifestId: this.manifest.manifestId,
			editionId: this.manifest.edition.editionId,
			editionDate: this.manifest.edition.editionDate,
			executionMode: this.manifest.executionMode,
			workflowGraphVersion: this.manifest.workflowGraphVersion,
			contractVersion: this.manifest.contractVersion,
			startedAt: this.manifest.requestedAt,
			completedAt: this.manifest.completedAt,
			totalDurationMs: this.manifest.completedAt
				? Date.parse(this.manifest.completedAt) -
					Date.parse(this.manifest.requestedAt)
				: undefined,

			overallStatus: this.manifest.overallOutcome,
			stagesExecuted: this.manifest.stages.filter(
				(s) => s.state !== "PENDING",
			).length,
			stagesSucceeded: this.manifest.stages.filter(
				(s) => s.state === "SUCCEEDED",
			).length,
			stagesFailed: this.manifest.stages.filter(
				(s) => s.state === "FAILED",
			).length,
			stagesBlocked: this.manifest.stages.filter(
				(s) => s.state === "BLOCKED",
			).length,
			stagesSkipped: this.manifest.stages.filter(
				(s) => s.state === "SKIPPED",
			).length,
			stagesIncomplete: this.manifest.stages.filter(
				(s) => s.state === "INCOMPLETE",
			).length,

			// Aggregate metrics from stage records
			resources: this.aggregateResources(),
			retries: this.aggregateRetries(),
			evidenceClassification: this.classifyEvidence(),
			checkpointInfo: this.summarizeCheckpoints(),
			unresolvedDefects: this.collectUnresolvedDefects(),
			blockingFailures: this.collectBlockingFailures(),

			// Phase-specific summaries (would be populated from actual stage outputs)
			discoveryCoverage: undefined,
			temporalEligibility: undefined,
			verification: undefined,
			omissionReview: undefined,
			historicalRegression: undefined,
			editorialSelection: undefined,
			publication: undefined,
			qualityEvaluation: undefined,
			knowledgeContinuity: undefined,
		};

		return report;
	}

	private aggregateResources(): WorkflowReport["resources"] {
		if (!this.manifest) {
			return {
				modelRequests: 0,
				tokensUsed: 0,
				sourceRequests: 0,
				totalCpuMs: 0,
				peakMemoryMb: 0,
				fallbackCount: 0,
				providersExhausted: false,
			};
		}

		return this.manifest.stages.reduce(
			(acc, s) => ({
				modelRequests:
					acc.modelRequests + s.resourcesUsed.modelRequests,
				tokensUsed: acc.tokensUsed + s.resourcesUsed.tokensUsed,
				sourceRequests:
					acc.sourceRequests + s.resourcesUsed.sourceRequests,
				totalCpuMs: acc.totalCpuMs + s.resourcesUsed.cpuMs,
				peakMemoryMb: Math.max(
					acc.peakMemoryMb,
					s.resourcesUsed.memoryPeakMb,
				),
				fallbackCount: acc.fallbackCount, // Would track from LLM client
				providersExhausted: acc.providersExhausted,
			}),
			{
				modelRequests: 0,
				tokensUsed: 0,
				sourceRequests: 0,
				totalCpuMs: 0,
				peakMemoryMb: 0,
				fallbackCount: 0,
				providersExhausted: false,
			},
		);
	}

	private aggregateRetries(): WorkflowReport["retries"] {
		if (!this.manifest) {
			return {
				totalAttempts: 0,
				successfulRetries: 0,
				failedRetries: 0,
				byCategory: {},
			};
		}

		let totalAttempts = 0;
		let successfulRetries = 0;
		let failedRetries = 0;
		const byCategory: Record<string, number> = {};

		for (const stage of this.manifest.stages) {
			if (stage.attempt > 1) {
				totalAttempts += stage.attempt - 1;
				if (stage.state === "SUCCEEDED")
					successfulRetries += stage.attempt - 1;
				else failedRetries += stage.attempt - 1;
			}
			if (stage.error) {
				byCategory[stage.error.category] =
					(byCategory[stage.error.category] || 0) + 1;
			}
		}

		return { totalAttempts, successfulRetries, failedRetries, byCategory };
	}

	private classifyEvidence(): WorkflowReport["evidenceClassification"] {
		// This would be populated from actual evaluation results
		return {
			executed: 0,
			validated: 0,
			modelAssessed: 0,
			independentlyVerified: 0,
			unverified: 0,
			notExecuted: 0,
		};
	}

	private summarizeCheckpoints(): WorkflowReport["checkpointInfo"] {
		if (!this.manifest) {
			return {
				checkpointsCreated: 0,
				checkpointsValid: 0,
				resumePossible: false,
			};
		}

		const validCheckpoints = this.manifest.checkpoints.filter(
			(c) => c.valid,
		).length;
		const lastValid = this.manifest.checkpoints
			.filter((c) => c.valid)
			.sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];

		return {
			checkpointsCreated: this.manifest.checkpoints.length,
			checkpointsValid: validCheckpoints,
			resumePossible: validCheckpoints > 0,
			lastValidCheckpoint: lastValid?.checkpointId,
		};
	}

	private async persistCheckpoint(
		checkpointId: string,
		stageDef: StageDefinition,
		stageRecord: StageExecutionRecord,
	): Promise<void> {
		if (!this.manifest || this.cliOptions.noPersist) return;

		const checkpointDir = path.join(this.manifestDir, "checkpoints");

		const checkpoint = {
			checkpointId,
			stageId: stageDef.stageId,
			stageName: stageDef.name,
			step: this.manifest.stageOrder.indexOf(stageDef.stageId),
			timestamp: nowISO(),
			stageRecord: {
				stageId: stageRecord.stageId,
				attempt: stageRecord.attempt,
				state: stageRecord.state,
				inputArtifacts: stageRecord.inputArtifacts,
				outputArtifacts: stageRecord.outputArtifacts,
				resourcesUsed: stageRecord.resourcesUsed,
				validationResults: stageRecord.validationResults,
			},
			valid: true,
		};

		const checkpointPath = path.join(
			checkpointDir,
			`${this.manifest.edition.editionId}_${checkpointId}.json`,
		);

		await this.persistUnderEditionFence(async () => {
			await fs.mkdir(checkpointDir, { recursive: true });
			await fs.writeFile(
				checkpointPath,
				JSON.stringify(checkpoint, null, 2),
				"utf-8",
			);
		});

		// Add to manifest checkpoints
		this.manifest.checkpoints.push(checkpoint);
		await this.persistManifest();

		console.log(
			`  [CHECKPOINT] Created: ${checkpointId} for ${stageDef.name}`,
		);
	}

	private collectUnresolvedDefects(): WorkflowReport["unresolvedDefects"] {
		if (!this.manifest) return [];

		return this.manifest.stages
			.filter(
				(s) =>
					s.state === "FAILED" ||
					s.state === "INCOMPLETE" ||
					s.state === "BLOCKED",
			)
			.map((s) => ({
				stageId: s.stageId,
				description:
					s.error?.message || "Stage did not complete successfully",
				severity:
					s.state === "FAILED"
						? "CRITICAL"
						: s.state === "BLOCKED"
							? "MAJOR"
							: "MINOR",
				blocking: s.state !== "INCOMPLETE",
			}));
	}

	private collectBlockingFailures(): WorkflowReport["blockingFailures"] {
		if (!this.manifest) return [];

		return this.manifest.errors
			.filter((e) => e.recoverable === false)
			.map((e) => ({
				stageId: e.stageId || "unknown",
				category: e.category,
				message: e.message,
			}));
	}

	async persistReport(report: WorkflowReport): Promise<void> {
		if (this.cliOptions.noPersist) return;

		const reportPath = path.join(
			this.reportDir,
			`${report.editionId}_${report.reportId.slice(0, 8)}.json`,
		);
		await this.persistUnderEditionFence(async () => {
			await fs.mkdir(this.reportDir, { recursive: true });
			await fs.writeFile(
				reportPath,
				JSON.stringify(report, null, 2),
				"utf-8",
			);
		});
		console.log(`Report persisted: ${reportPath}`);
	}

	// ============================================================================
	// Cleanup
	// ============================================================================

	async shutdown(): Promise<void> {
		if (this.heartbeatTimer) {
			clearInterval(this.heartbeatTimer);
		}
		if (this.llmClient) {
			// LLM client doesn't need explicit shutdown
		}
		if (this.manifest && !this.manifest.completedAt) {
			await this.persistManifest();
		}
	}
}

// ============================================================================
// Factory Function
// ============================================================================

export async function createWorkflowOrchestrator(
	cliOptions: CliOptions,
): Promise<WorkflowOrchestrator> {
	const orchestrator = new WorkflowOrchestrator(cliOptions);
	await orchestrator.initialize();
	return orchestrator;
}
