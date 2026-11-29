import {
	mkdir,
	mkdtemp,
	rename,
	readFile,
	readdir,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getEditorialWindow,
	validateKnowledgeRegisters,
} from "../editorial-window.js";
import {
	claimEditionLock,
	editionLockPath,
	readEditionLock,
} from "./edition-lock.js";
import { createWorkflowOrchestrator, WorkflowOrchestrator } from "./engine.js";
import { fencedWrite } from "./write-fence.js";
import { aggregateEvidence, releaseLock } from "./phases/phase-h.js";
import { ALL_STAGES, getStageById } from "./graph.js";
import { CliOptionsSchema, type EditionContext } from "./schema.js";

const editionDate = "2026-11-20";
const editionId = `edition_${editionDate}`;
const originalCwd = process.cwd();
let root: string;
let engine: WorkflowOrchestrator;

function editionContext(): EditionContext {
	const window = getEditorialWindow(editionDate);
	return {
		editionId,
		editionDate,
		timezone: "Europe/Amsterdam",
		reportingWindow: {
			start: window.start,
			end: window.end,
			startZoned: window.startZoned.toString(),
			endZoned: window.endZoned.toString(),
			durationHours: window.durationHours,
		},
		windowResolvedAt: window.end,
	};
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "workflow-lock-integration-"));
	process.chdir(root);
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({ outputDir: join(root, "manifests") }),
	);
});

afterEach(async () => {
	try {
		await engine.releaseLock();
	} finally {
		process.chdir(originalCwd);
		await rm(root, { recursive: true, force: true });
	}
});

describe("Workflow checkpoint lock fencing", () => {
	it("does not create checkpoint directories after lock takeover", async () => {
		const manifestDir = join(root, "manifests");
		await mkdir(manifestDir, { recursive: true });
		await engine.acquireLock(editionContext());
		const manifest = await engine.createManifest(editionContext());
		const checkpointStage = ALL_STAGES.find(
			(stage) => stage.checkpointPolicy.enabled,
		);
		if (!checkpointStage) throw new Error("No checkpointed workflow stage");
		const stageRecord = manifest.stages.find(
			(stage) => stage.stageId === checkpointStage.stageId,
		);
		if (!stageRecord) throw new Error("Checkpoint stage record is missing");

		await claimEditionLock(editionId, true);
		const persistCheckpoint = Reflect.get(engine, "persistCheckpoint") as (
			checkpointId: string,
			stage: (typeof ALL_STAGES)[number],
			record: (typeof manifest.stages)[number],
		) => Promise<void>;

		await expect(
			persistCheckpoint.call(
				engine,
				"cp_stale_owner",
				checkpointStage,
				stageRecord,
			),
		).rejects.toThrow("CONCURRENT_EXECUTION");
		expect(await readdir(manifestDir)).not.toContain("checkpoints");
	});
});

describe("Workflow output directory initialization", () => {
	it("defers output directory creation until a persistence write", async () => {
		const outputDir = join(root, "deferred-output");
		const uninitializedEngine = new WorkflowOrchestrator(
			CliOptionsSchema.parse({
				mode: "VALIDATE",
				edition: "2099-01-15",
				outputDir,
			}),
		);

		await uninitializedEngine.initialize();

		expect(await readdir(root)).toEqual([]);
	});
});

describe("Workflow no-persist mode", () => {
	it("does not write manifests or workflow reports", async () => {
		const outputDir = join(root, "no-persist-output");
		const noPersistEngine = await createWorkflowOrchestrator(
			CliOptionsSchema.parse({
				mode: "VALIDATE",
				edition: "2099-01-15",
				outputDir,
				noPersist: true,
				onlyStages: ["wfs_a01_resolve_edition"],
			}),
		);

		const report = await noPersistEngine.run();

		expect(report.overallStatus).toBe("VALIDATION_ONLY");
		expect(await readdir(root)).not.toContain("no-persist-output");
		expect(await readdir(root)).not.toContain("data");
	});

	it("does not write DRY_RUN checkpoints", async () => {
		const outputDir = join(root, "dry-run-no-persist-output");
		engine = await createWorkflowOrchestrator(
			CliOptionsSchema.parse({
				mode: "DRY_RUN",
				edition: editionDate,
				outputDir,
				noPersist: true,
			}),
		);
		const manifest = await engine.createManifest(editionContext());
		const checkpointStage = ALL_STAGES.find(
			(stage) => stage.checkpointPolicy.enabled,
		);
		if (!checkpointStage) throw new Error("No checkpointed workflow stage");
		const stageRecord = manifest.stages.find(
			(stage) => stage.stageId === checkpointStage.stageId,
		);
		if (!stageRecord) throw new Error("Checkpoint stage record is missing");
		const persistCheckpoint = Reflect.get(engine, "persistCheckpoint") as (
			checkpointId: string,
			stage: (typeof ALL_STAGES)[number],
			record: (typeof manifest.stages)[number],
		) => Promise<void>;

		await persistCheckpoint.call(
			engine,
			"cp_dry_run_no_persist",
			checkpointStage,
			stageRecord,
		);

		expect(await readdir(root)).not.toContain("dry-run-no-persist-output");
	});
});

describe("Workflow graph artifact hand-off", () => {
	function unboundRequiredInputs(stageId: string): string[] {
		const stage = getStageById(stageId);
		if (!stage) throw new Error(`Stage ${stageId} is not registered`);
		const directDependencies = new Set(
			stage.dependencies.map((dependency) => dependency.stageId),
		);
		return stage.inputContract.requiredArtifacts
			.map((requiredArtifact) => {
				const producer = ALL_STAGES.find((candidate) =>
					candidate.outputContract.producedArtifacts.some(
						(outputArtifact) =>
							outputArtifact.artifactId ===
								requiredArtifact.artifactId &&
							outputArtifact.path === requiredArtifact.path,
					),
				);
				return !producer || !directDependencies.has(producer.stageId)
					? requiredArtifact.artifactId
					: null;
			})
			.filter((artifactId): artifactId is string => artifactId !== null);
	}

	it("binds each H03 required input to a direct producer", () => {
		expect(unboundRequiredInputs("wfs_h03_aggregate_evidence")).toEqual([]);
	});

	it("binds each G04 required input to a direct producer", () => {
		expect(
			unboundRequiredInputs("wfs_g04_validate_knowledge_state"),
		).toEqual([]);
	});

	it("binds each H04 required input to a direct producer", () => {
		expect(
			unboundRequiredInputs("wfs_h04_produce_completion_report"),
		).toEqual([]);
	});

	it("matches knowledge evaluation filename prefixes across producers and consumers", () => {
		const expectedThesaurusPath =
			"data/thesaurus/evaluations/edition_{edition}_*.json";
		const expectedPrinciplesPath =
			"data/architecture-principles/evaluations/edition_{edition}_*.json";
		const thesaurusProducer = getStageById("wfs_g01_thesaurus_evaluation");
		const principlesProducer = getStageById(
			"wfs_g02_architecture_principles_evaluation",
		);
		const knowledgeGate = getStageById("wfs_g04_validate_knowledge_state");
		const evidenceAggregator = getStageById("wfs_h03_aggregate_evidence");
		if (
			!thesaurusProducer ||
			!principlesProducer ||
			!knowledgeGate ||
			!evidenceAggregator
		) {
			throw new Error(
				"Knowledge evaluation workflow stages are not registered",
			);
		}

		const artifactPath = (
			stage: typeof thesaurusProducer,
			artifactId: string,
		) =>
			stage.outputContract.producedArtifacts.find(
				(artifact) => artifact.artifactId === artifactId,
			)?.path;
		const requiredPath = (
			stage: typeof knowledgeGate,
			artifactId: string,
		) =>
			stage.inputContract.requiredArtifacts.find(
				(artifact) => artifact.artifactId === artifactId,
			)?.path;
		const optionalPath = (
			stage: typeof knowledgeGate,
			artifactId: string,
		) =>
			stage.inputContract.optionalArtifacts.find(
				(artifact) => artifact.artifactId === artifactId,
			)?.path;

		expect(artifactPath(thesaurusProducer, "thesaurus-evaluation")).toBe(
			expectedThesaurusPath,
		);
		expect(optionalPath(knowledgeGate, "thesaurus-evaluation")).toBe(
			expectedThesaurusPath,
		);
		expect(requiredPath(evidenceAggregator, "thesaurus-evaluation")).toBe(
			expectedThesaurusPath,
		);
		expect(artifactPath(principlesProducer, "principles-evaluation")).toBe(
			expectedPrinciplesPath,
		);
		expect(optionalPath(knowledgeGate, "principles-evaluation")).toBe(
			expectedPrinciplesPath,
		);
		expect(requiredPath(evidenceAggregator, "principles-evaluation")).toBe(
			expectedPrinciplesPath,
		);
	});

	it("matches H03 evidence-package filenames to the H04 input pattern", () => {
		const h03 = getStageById("wfs_h03_aggregate_evidence");
		const h04 = getStageById("wfs_h04_produce_completion_report");
		if (!h03 || !h04) throw new Error("H03/H04 stages are not registered");

		const evidencePackageOutput = h03.outputContract.producedArtifacts.find(
			(artifact) => artifact.artifactId === "evidence-package",
		);
		const evidencePackageInput = h04.inputContract.requiredArtifacts.find(
			(artifact) => artifact.artifactId === "evidence-package",
		);
		const expectedPath = "data/evidence-packages/edition_{edition}_*.json";

		expect(evidencePackageOutput?.path).toBe(expectedPath);
		expect(evidencePackageInput?.path).toBe(expectedPath);
	});
});

describe("Workflow lock hand-off", () => {
	it("stops before dispatch when another run takes ownership", async () => {
		const dispatchedStages: string[] = [];
		class DisplacedWorkflow extends WorkflowOrchestrator {
			async createManifest(context: EditionContext) {
				const manifest = await super.createManifest(context);
				await claimEditionLock(context.editionId, true);
				return manifest;
			}

			async executeStage(
				stage: Parameters<WorkflowOrchestrator["executeStage"]>[0],
			): ReturnType<WorkflowOrchestrator["executeStage"]> {
				dispatchedStages.push(stage.stageId);
				throw new Error("Stage dispatched after ownership loss");
			}
		}
		engine = new DisplacedWorkflow(
			CliOptionsSchema.parse({
				mode: "EXECUTE",
				edition: editionDate,
				outputDir: join(root, "manifests"),
				onlyStages: ["wfs_a01_resolve_edition"],
			}),
		);
		await mkdir(join(root, "manifests"), { recursive: true });

		await expect(engine.run()).rejects.toThrow("CONCURRENT_EXECUTION");
		expect(dispatchedStages).toEqual([]);
	});

	it("rechecks lock ownership after persisting RUNNING and before module dispatch", async () => {
		engine = new WorkflowOrchestrator(
			CliOptionsSchema.parse({
				mode: "EXECUTE",
				outputDir: join(root, "manifests"),
			}),
		);
		await engine.acquireLock(editionContext());
		await mkdir(join(root, "manifests"), { recursive: true });
		await engine.createManifest(editionContext());
		const stage = getStageById("wfs_a01_resolve_edition");
		if (!stage) throw new Error("A01 is not registered");

		let dispatched = false;
		const internals = engine as unknown as {
			loadStageModule: (
				modulePath: string,
			) => Promise<Record<string, unknown>>;
		};
		vi.spyOn(internals, "loadStageModule").mockResolvedValue({
			[stage.entryPoint]: async () => {
				dispatched = true;
				return {
					outputArtifacts: stage.outputContract.producedArtifacts,
					resourcesUsed: {},
					validationResults: [],
				};
			},
		});

		const persistManifest = engine.persistManifest.bind(engine);
		let takeoverClaimed = false;
		vi.spyOn(engine, "persistManifest").mockImplementation(async () => {
			await persistManifest();
			const saved = await engine.loadManifest(editionId);
			const stageRecord = saved?.stages.find(
				(entry) => entry.stageId === stage.stageId,
			);
			if (stageRecord?.state === "RUNNING" && !takeoverClaimed) {
				await claimEditionLock(editionId, true);
				takeoverClaimed = true;
			}
		});

		await expect(engine.executeStage(stage)).rejects.toThrow(
			"CONCURRENT_EXECUTION",
		);
		expect(takeoverClaimed).toBe(true);
		expect(dispatched).toBe(false);
	});

	it("does not dispatch a stage after ownership changes during module loading", async () => {
		engine = new WorkflowOrchestrator(
			CliOptionsSchema.parse({
				mode: "EXECUTE",
				outputDir: join(root, "manifests"),
			}),
		);
		await engine.acquireLock(editionContext());
		await mkdir(join(root, "manifests"), { recursive: true });
		await engine.createManifest(editionContext());
		const stage = getStageById("wfs_a01_resolve_edition");
		if (!stage) throw new Error("A01 is not registered");

		let dispatched = false;
		const internals = engine as unknown as {
			loadStageModule: (
				modulePath: string,
			) => Promise<Record<string, unknown>>;
		};
		vi.spyOn(internals, "loadStageModule").mockImplementation(async () => {
			await claimEditionLock(editionId, true);
			return {
				[stage.entryPoint]: async () => {
					dispatched = true;
					return {
						outputArtifacts: stage.outputContract.producedArtifacts,
						resourcesUsed: {},
						validationResults: [],
					};
				},
			};
		});

		await expect(engine.executeStage(stage)).rejects.toThrow(
			"CONCURRENT_EXECUTION",
		);
		expect(dispatched).toBe(false);
	});

	it("prevents a displaced stage from persisting an output after takeover", async () => {
		engine = new WorkflowOrchestrator(
			CliOptionsSchema.parse({
				mode: "EXECUTE",
				outputDir: join(root, "manifests"),
			}),
		);
		await engine.acquireLock(editionContext());
		await mkdir(join(root, "manifests"), { recursive: true });
		await engine.createManifest(editionContext());
		const registeredStage = getStageById("wfs_a01_resolve_edition");
		if (!registeredStage) throw new Error("A01 is not registered");
		const stage = {
			...registeredStage,
			outputContract: {
				...registeredStage.outputContract,
				producedArtifacts: [],
			},
		};

		let signalStarted!: () => void;
		let allowWrite!: () => void;
		const stageStarted = new Promise<void>((resolve) => {
			signalStarted = resolve;
		});
		const writePermission = new Promise<void>((resolve) => {
			allowWrite = resolve;
		});
		const outputPath = join(root, "displaced-stage-output.json");
		const internals = engine as unknown as {
			loadStageModule: (
				modulePath: string,
			) => Promise<Record<string, unknown>>;
		};
		vi.spyOn(internals, "loadStageModule").mockResolvedValue({
			[stage.entryPoint]: async () => {
				signalStarted();
				await writePermission;
				await fencedWrite(() =>
					writeFile(outputPath, "stale stage output\n"),
				);
				return {
					outputArtifacts: [],
					resourcesUsed: {},
					validationResults: [],
				};
			},
		});

		const execution = engine.executeStage(stage);
		await stageStarted;
		await claimEditionLock(editionId, true);
		allowWrite();
		await expect(execution).rejects.toThrow("CONCURRENT_EXECUTION");
		await expect(readFile(outputPath, "utf8")).rejects.toMatchObject({
			code: "ENOENT",
		});
	});

	it("does not persist a manifest after its lock owner is replaced", async () => {
		engine = new WorkflowOrchestrator(
			CliOptionsSchema.parse({
				mode: "EXECUTE",
				outputDir: join(root, "manifests"),
			}),
		);
		await engine.acquireLock(editionContext());
		await mkdir(join(root, "manifests"), { recursive: true });
		const manifest = await engine.createManifest(editionContext());
		const manifestPath = join(
			root,
			"manifests",
			`${editionId}_${manifest.manifestId.slice(0, 8)}.json`,
		);
		const originalManifest = await readFile(manifestPath, "utf8");

		await claimEditionLock(editionId, true);
		manifest.limitations.push({
			description: "stale write after takeover",
			severity: "INFORMATIONAL",
		});

		await expect(engine.persistManifest()).rejects.toThrow(
			"CONCURRENT_EXECUTION",
		);
		expect(await readFile(manifestPath, "utf8")).toBe(originalManifest);
	});

	it("preserves the workflow failure when lock cleanup also fails", async () => {
		const workflowFailure = new Error("Manifest persistence failed");
		const cleanupErrors = vi
			.spyOn(console, "error")
			.mockImplementation(() => {});
		class FailedManifestWorkflow extends WorkflowOrchestrator {
			async createManifest(context: EditionContext): Promise<never> {
				await super.createManifest(context);
				await writeFile(
					join(root, editionLockPath(context.editionId)),
					"{",
				);
				throw workflowFailure;
			}
		}
		engine = new FailedManifestWorkflow(
			CliOptionsSchema.parse({
				mode: "EXECUTE",
				edition: editionDate,
				outputDir: join(root, "manifests"),
			}),
		);
		await mkdir(join(root, "manifests"), { recursive: true });

		await expect(engine.run()).rejects.toBe(workflowFailure);
		expect(cleanupErrors).toHaveBeenCalledWith(
			"Workflow cleanup also failed after the primary error:",
			expect.any(Error),
		);
		cleanupErrors.mockRestore();
		expect(
			await readFile(join(root, editionLockPath(editionId)), "utf8"),
		).toBe("{");
		engine = new WorkflowOrchestrator(
			CliOptionsSchema.parse({ outputDir: join(root, "manifests") }),
		);
	});

	it("surfaces a lock cleanup failure when the workflow itself succeeded", async () => {
		class CorruptingManifestWorkflow extends WorkflowOrchestrator {
			async createManifest(context: EditionContext) {
				const manifest = await super.createManifest(context);
				await writeFile(
					join(root, editionLockPath(context.editionId)),
					"{",
				);
				return manifest;
			}
		}
		engine = new CorruptingManifestWorkflow(
			CliOptionsSchema.parse({
				mode: "EXECUTE",
				edition: editionDate,
				outputDir: join(root, "manifests"),
				onlyStages: ["no-stage-dispatch"],
			}),
		);
		await mkdir(join(root, "manifests"), { recursive: true });

		await expect(engine.run()).rejects.toThrow("Cannot read edition lock");
		engine = new WorkflowOrchestrator(
			CliOptionsSchema.parse({ outputDir: join(root, "manifests") }),
		);
	});

	it("lets H05 release the engine's actual on-disk lock", async () => {
		const owner = await engine.acquireLock(editionContext());
		const result = await releaseLock({
			releaseEditionLock: () => engine.releaseLock(),
		});

		expect(result.lock).toMatchObject({
			lockId: owner.lockId,
			state: "FREE",
		});
		expect(result.outputArtifacts).toMatchObject([
			{ artifactId: "released-lock", required: true },
		]);
		const [artifact] = result.outputArtifacts;
		expect(JSON.parse(await readFile(artifact.path, "utf8"))).toEqual(
			result.lock,
		);
		await expect(engine.releaseLock()).resolves.toBeNull();
	});

	it("rejects H05 cleanup after another run takes ownership", async () => {
		await engine.acquireLock(editionContext());
		const replacement = await claimEditionLock(editionId, true);

		await expect(
			releaseLock({ releaseEditionLock: () => engine.releaseLock() }),
		).rejects.toThrow("This run cannot release the edition lock");
		await expect(
			readEditionLock(join(root, editionLockPath(editionId))),
		).resolves.toEqual(replacement);
	});

	it("marks the lock stale when the requested resume manifest is missing", async () => {
		engine = new WorkflowOrchestrator(
			CliOptionsSchema.parse({
				mode: "RESUME",
				resumeFrom: "wfr_0001000000000000",
				outputDir: join(root, "manifests"),
			}),
		);
		await expect(engine.run(editionDate)).rejects.toThrow(
			"No manifest found to resume",
		);
		await expect(
			readEditionLock(join(root, editionLockPath(editionId))),
		).resolves.toMatchObject({ editionId, state: "STALE" });
	});
});

it("keeps the A05 acquisition artifact hash stable after H05 releases the live lock", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			outputDir: join(root, "manifests"),
		}),
	);
	const owner = await engine.acquireLock(editionContext());
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const editionResolution = manifest.stages.find(
		(stage) => stage.stageId === "wfs_a01_resolve_edition",
	);
	if (!editionResolution) throw new Error("Missing A01 fixture record");
	editionResolution.state = "SUCCEEDED";
	await engine.persistManifest();

	const acquireStage = getStageById("wfs_a05_acquire_lock");
	if (!acquireStage) throw new Error("Missing registered A05 stage");
	const result = await engine.executeStage(acquireStage);
	const artifact = result.outputArtifacts.find(
		(output) => output.artifactId === "workflow-lock",
	);
	if (!artifact) throw new Error("A05 did not produce its lock artifact");
	expect(artifact.path).toBe(
		`${editionLockPath(editionId)}.owner-${owner.lockId}.json`,
	);
	expect(artifact.path).not.toBe(editionLockPath(editionId));
	const recordedDigest = createHash("sha256")
		.update(await readFile(artifact.path))
		.digest("hex");
	expect(result.outputHashes[artifact.artifactId]).toBe(
		`sha256:${recordedDigest}`,
	);

	const released = await engine.releaseLock();
	expect(released).toMatchObject({ lockId: owner.lockId, state: "FREE" });
	const digestAfterRelease = createHash("sha256")
		.update(await readFile(artifact.path))
		.digest("hex");
	expect(digestAfterRelease).toBe(recordedDigest);
	await expect(
		readEditionLock(join(root, editionLockPath(editionId))),
	).resolves.toMatchObject({ lockId: owner.lockId, state: "FREE" });
});

it("rejects an artifact replaced by a symlink during output hashing", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			outputDir: join(root, "manifests"),
		}),
	);
	const owner = await engine.acquireLock(editionContext());
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const editionResolution = manifest.stages.find(
		(stage) => stage.stageId === "wfs_a01_resolve_edition",
	);
	if (!editionResolution) throw new Error("Missing A01 fixture record");
	editionResolution.state = "SUCCEEDED";
	await engine.persistManifest();

	const acquireStage = getStageById("wfs_a05_acquire_lock");
	if (!acquireStage) throw new Error("Missing registered A05 stage");
	const snapshotPath = `${editionLockPath(editionId)}.owner-${owner.lockId}.json`;
	const originalSnapshotPath = `${snapshotPath}.original`;
	const untrustedPath = join(root, "untrusted-output.json");
	await writeFile(untrustedPath, "untrusted replacement\n");
	let replaced = false;
	const originalLstat = fs.lstat.bind(fs);
	const lstatSpy = vi.spyOn(fs, "lstat").mockImplementation(async (path) => {
		const stats = await originalLstat(path);
		if (path === snapshotPath && stats.isFile() && !replaced) {
			await rename(snapshotPath, originalSnapshotPath);
			await symlink(untrustedPath, snapshotPath);
			replaced = true;
		}
		return stats;
	});
	let result;
	try {
		result = await engine.executeStage(acquireStage);
	} finally {
		lstatSpy.mockRestore();
	}

	expect(replaced).toBe(true);
	expect(result.outputHashes["workflow-lock"]).toBeUndefined();
	expect((await fs.lstat(snapshotPath)).isSymbolicLink()).toBe(true);
});

it("persists a stage-local fenced write before H05 releases the lock", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			outputDir: join(root, "manifests"),
		}),
	);
	const owner = await engine.acquireLock(editionContext());
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const resolveEditionStage = getStageById("wfs_a01_resolve_edition");
	const completionRecord = manifest.stages.find(
		(stage) => stage.stageId === "wfs_h04_produce_completion_report",
	);
	if (!resolveEditionStage || !completionRecord)
		throw new Error("Missing lock-release dependency record");
	const stageOutputPath = join(root, "stage-local-output.json");
	const persistStage = {
		...resolveEditionStage,
		outputContract: {
			...resolveEditionStage.outputContract,
			producedArtifacts: [],
		},
	};
	const internals = engine as unknown as {
		loadStageModule: (
			modulePath: string,
		) => Promise<Record<string, unknown>>;
	};
	const loadStageModule = internals.loadStageModule.bind(engine);
	const loadStageModuleSpy = vi
		.spyOn(internals, "loadStageModule")
		.mockImplementation(async (modulePath) => {
			const loadedModule = await loadStageModule(modulePath);
			if (modulePath !== persistStage.modulePath) return loadedModule;
			return {
				...loadedModule,
				[persistStage.entryPoint]: async () => {
					await fencedWrite(() =>
						writeFile(stageOutputPath, "stage output\n"),
					);
					return {
						outputArtifacts: [],
						resourcesUsed: {},
						validationResults: [],
					};
				},
			};
		});
	const stageResult = await engine.executeStage(persistStage);
	expect(stageResult.state).toBe("SUCCEEDED");
	expect(await readFile(stageOutputPath, "utf8")).toBe("stage output\n");

	completionRecord.state = "SUCCEEDED";
	await engine.persistManifest();

	const acquireStage = getStageById("wfs_a05_acquire_lock");
	const releaseStage = getStageById("wfs_h05_release_lock");
	if (!acquireStage || !releaseStage)
		throw new Error("A05 or H05 is not registered");
	await engine.executeStage(acquireStage);
	loadStageModuleSpy.mockResolvedValue({
		[releaseStage.entryPoint]: releaseLock,
	});

	const result = await engine.executeStage(releaseStage);

	expect(result.state).toBe("SUCCEEDED");
	expect(
		await readEditionLock(join(root, editionLockPath(editionId))),
	).toMatchObject({
		lockId: owner.lockId,
		state: "FREE",
	});
});

it("rejects a changed A05 snapshot even when its lock identity still matches", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			outputDir: join(root, "manifests"),
		}),
	);
	await engine.acquireLock(editionContext());
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const editionResolution = manifest.stages.find(
		(stage) => stage.stageId === "wfs_a01_resolve_edition",
	);
	if (!editionResolution) throw new Error("Missing A01 fixture record");
	editionResolution.state = "SUCCEEDED";
	await engine.persistManifest();

	const acquireStage = getStageById("wfs_a05_acquire_lock");
	if (!acquireStage) throw new Error("Missing registered A05 stage");
	const result = await engine.executeStage(acquireStage);
	const artifact = result.outputArtifacts.find(
		(output) => output.artifactId === "workflow-lock",
	);
	if (!artifact) throw new Error("A05 did not produce its lock artifact");
	const originalSnapshot = await readFile(artifact.path, "utf8");
	const persisted = JSON.parse(originalSnapshot);
	expect(persisted).not.toHaveProperty("lastHeartbeat");
	const liveLockPath = join(root, editionLockPath(editionId));
	const live = await readEditionLock(liveLockPath);
	if (!live) throw new Error("A05 did not retain the live lock");
	await writeFile(
		liveLockPath,
		JSON.stringify(
			{ ...live, lastHeartbeat: "2099-01-01T00:00:00.000Z" },
			null,
			2,
		),
	);
	let acquireRecord = manifest.stages.find(
		(stage) => stage.stageId === acquireStage.stageId,
	);
	if (!acquireRecord) throw new Error("Missing A05 fixture record");
	acquireRecord.state = "PENDING";
	await engine.persistManifest();
	await expect(engine.executeStage(acquireStage)).resolves.toMatchObject({
		state: "SUCCEEDED",
	});
	expect(await readFile(artifact.path, "utf8")).toBe(originalSnapshot);

	const tampered = JSON.stringify(
		{
			...persisted,
			acquiredBy: { ...persisted.acquiredBy, user: "other-owner" },
		},
		null,
		2,
	);
	await writeFile(artifact.path, tampered);
	acquireRecord = manifest.stages.find(
		(stage) => stage.stageId === acquireStage.stageId,
	);
	if (!acquireRecord) throw new Error("Missing A05 fixture record");
	acquireRecord.state = "PENDING";
	await engine.persistManifest();

	await expect(engine.executeStage(acquireStage)).rejects.toThrow(
		"A05 acquisition snapshot conflicts with the current acquisition",
	);
	expect(await readFile(artifact.path, "utf8")).toBe(tampered);
});

it("rejects a heartbeat field injected into the immutable A05 snapshot", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			outputDir: join(root, "manifests"),
		}),
	);
	await engine.acquireLock(editionContext());
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const editionResolution = manifest.stages.find(
		(stage) => stage.stageId === "wfs_a01_resolve_edition",
	);
	if (!editionResolution) throw new Error("Missing A01 fixture record");
	editionResolution.state = "SUCCEEDED";
	await engine.persistManifest();

	const acquireStage = getStageById("wfs_a05_acquire_lock");
	if (!acquireStage) throw new Error("Missing registered A05 stage");
	const result = await engine.executeStage(acquireStage);
	const artifact = result.outputArtifacts.find(
		(output) => output.artifactId === "workflow-lock",
	);
	if (!artifact) throw new Error("A05 did not produce its lock artifact");
	const persisted = JSON.parse(await readFile(artifact.path, "utf8"));
	const tampered = JSON.stringify(
		{ ...persisted, lastHeartbeat: "2099-01-01T00:00:00.000Z" },
		null,
		2,
	);
	await writeFile(artifact.path, tampered);
	const acquireRecord = manifest.stages.find(
		(stage) => stage.stageId === acquireStage.stageId,
	);
	if (!acquireRecord) throw new Error("Missing A05 fixture record");
	acquireRecord.state = "PENDING";
	await engine.persistManifest();

	await expect(engine.executeStage(acquireStage)).rejects.toThrow(
		"A05 acquisition snapshot conflicts with the current acquisition",
	);
	expect(await readFile(artifact.path, "utf8")).toBe(tampered);
});

it("runs G03 without pre-existing optional knowledge registers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			outputDir: join(root, "manifests"),
		}),
	);
	await engine.acquireLock(editionContext());
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());

	const dossierPath = "data/fact-dossiers/edition_2026-11-20.json";
	const editorialPath =
		"data/editorial-selection/2026-11-20_resolved_fixture.json";
	await mkdir("data/fact-dossiers", { recursive: true });
	await mkdir("data/editorial-selection", { recursive: true });
	await writeFile(dossierPath, "{}\n");
	await writeFile(editorialPath, "{}\n");
	const dossierHash = `sha256:${createHash("sha256")
		.update(await readFile(dossierPath))
		.digest("hex")}`;
	const editorialHash = `sha256:${createHash("sha256")
		.update(await readFile(editorialPath))
		.digest("hex")}`;
	const dossierProducer = manifest.stages.find(
		(stage) => stage.stageId === "wfs_c03_build_fact_dossier",
	);
	const editorialProducer = manifest.stages.find(
		(stage) => stage.stageId === "wfs_d03_resolve_editorial_dependencies",
	);
	if (!dossierProducer || !editorialProducer)
		throw new Error("Missing G03 predecessor records");
	dossierProducer.state = "SUCCEEDED";
	dossierProducer.outputArtifacts = [
		{
			artifactId: "canonical-fact-dossier",
			path: dossierPath,
			required: true,
		},
	];
	dossierProducer.outputHashes = { "canonical-fact-dossier": dossierHash };
	editorialProducer.state = "SUCCEEDED";
	editorialProducer.outputArtifacts = [
		{
			artifactId: "resolved-editorial-manifest",
			path: editorialPath,
			required: true,
		},
	];
	editorialProducer.outputHashes = {
		"resolved-editorial-manifest": editorialHash,
	};
	await engine.persistManifest();

	const stage = getStageById("wfs_g03_book_delta_evaluation");
	if (!stage) throw new Error("G03 is not registered");
	let dispatchedInput: Record<string, unknown> | undefined;
	const internals = engine as unknown as {
		loadStageModule: (
			modulePath: string,
		) => Promise<Record<string, unknown>>;
	};
	vi.spyOn(internals, "loadStageModule").mockResolvedValue({
		[stage.entryPoint]: async (input: Record<string, unknown>) => {
			dispatchedInput = input;
			return {
				outputArtifacts: stage.outputContract.producedArtifacts,
				resourcesUsed: {},
				validationResults: [],
			};
		},
	});

	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(dispatchedInput).not.toHaveProperty("thesaurus");
	expect(dispatchedInput).not.toHaveProperty("architecture-principles");
	expect(dispatchedInput).not.toHaveProperty("book-delta");
});

it("binds artifacts from successful optional knowledge stages", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			outputDir: join(root, "manifests"),
		}),
	);
	await engine.acquireLock(editionContext());
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const dossierPath = "data/fact-dossiers/edition_2026-11-20.json";
	const editorialPath =
		"data/editorial-selection/2026-11-20_resolved_fixture.json";
	const thesaurusPath =
		"data/thesaurus/artifacts/thesart_selected_fixture.json";
	const competingThesaurusPath =
		"data/thesaurus/artifacts/thesart_other_fixture.json";
	const principlesPath =
		"data/architecture-principles/architecture-principles.json";
	for (const directory of [
		"data/fact-dossiers",
		"data/editorial-selection",
		"data/thesaurus/artifacts",
		"data/architecture-principles",
	]) {
		await mkdir(directory, { recursive: true });
	}
	for (const filePath of [
		dossierPath,
		editorialPath,
		thesaurusPath,
		competingThesaurusPath,
		principlesPath,
	]) {
		await writeFile(filePath, `${filePath}\n`);
	}
	const hashFile = async (filePath: string): Promise<string> =>
		`sha256:${createHash("sha256")
			.update(await readFile(filePath))
			.digest("hex")}`;
	const records = new Map(
		manifest.stages.map((record) => [record.stageId, record]),
	);
	const markSucceeded = (
		stageId: string,
		artifactId: string,
		filePath: string,
		contentHash: string,
	) => {
		const record = records.get(stageId);
		if (!record) throw new Error(`Missing predecessor ${stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [
			{ artifactId, path: filePath, required: true, contentHash },
		];
		record.outputHashes = { [artifactId]: contentHash };
	};
	markSucceeded(
		"wfs_c03_build_fact_dossier",
		"canonical-fact-dossier",
		dossierPath,
		await hashFile(dossierPath),
	);
	markSucceeded(
		"wfs_d03_resolve_editorial_dependencies",
		"resolved-editorial-manifest",
		editorialPath,
		await hashFile(editorialPath),
	);
	markSucceeded(
		"wfs_g01_thesaurus_evaluation",
		"thesaurus",
		thesaurusPath,
		await hashFile(thesaurusPath),
	);
	markSucceeded(
		"wfs_g02_architecture_principles_evaluation",
		"architecture-principles",
		principlesPath,
		await hashFile(principlesPath),
	);
	await engine.persistManifest();

	const stage = getStageById("wfs_g03_book_delta_evaluation");
	if (!stage) throw new Error("G03 is not registered");
	let dispatchedInput: Record<string, unknown> | undefined;
	const internals = engine as unknown as {
		loadStageModule: (
			modulePath: string,
		) => Promise<Record<string, unknown>>;
	};
	vi.spyOn(internals, "loadStageModule").mockResolvedValue({
		[stage.entryPoint]: async (input: Record<string, unknown>) => {
			dispatchedInput = input;
			return {
				outputArtifacts: stage.outputContract.producedArtifacts,
				resourcesUsed: {},
				validationResults: [],
			};
		},
	});

	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(dispatchedInput?.thesaurus).toBe(thesaurusPath);
	expect(dispatchedInput?.["architecture-principles"]).toBe(principlesPath);
});

it("binds G04 registers from their persisted producer paths", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_g01_thesaurus_evaluation",
			artifactId: "thesaurus",
			path: "data/thesaurus/artifacts/thesart_selected_fixture.json",
		},
		{
			stageId: "wfs_g02_architecture_principles_evaluation",
			artifactId: "architecture-principles",
			path: "data/architecture-principles/architecture-principles.json",
		},
		{
			stageId: "wfs_g03_book_delta_evaluation",
			artifactId: "book-delta",
			path: `data/book-delta/${editionDate}/book-delta-artifact.json`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_g04_validate_knowledge_state");
	if (!stage) throw new Error("G04 is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(result.inputArtifacts.map((artifact) => artifact.path)).toEqual(
		expect.arrayContaining(predecessorOutputs.map((output) => output.path)),
	);
});

it("allows A03 validation to report absent registers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			outputDir: join(root, "manifests"),
		}),
	);
	await engine.acquireLock(editionContext());
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const editionStageRecord = manifest.stages.find(
		(stage) => stage.stageId === "wfs_a01_resolve_edition",
	);
	if (!editionStageRecord) throw new Error("Missing A01 fixture record");
	editionStageRecord.state = "SUCCEEDED";
	await engine.persistManifest();

	const stage = getStageById("wfs_a03_validate_knowledge_registers");
	if (!stage) throw new Error("A03 is not registered");
	const internals = engine as unknown as {
		loadStageModule: (
			modulePath: string,
		) => Promise<Record<string, unknown>>;
	};
	vi.spyOn(internals, "loadStageModule").mockResolvedValue({
		validateKnowledgeRegisters,
	});
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(result.outputArtifacts).toEqual([
		expect.objectContaining({
			artifactId: "knowledge-register-status",
			path: "memory://knowledge-register-status",
			required: true,
		}),
	]);
});

it("persists a bounded plan and report without acquiring an execution lock", async () => {
	const outputDir = join(root, "manifests");
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "PLAN",
			edition: editionDate,
			outputDir,
			onlyStages: [
				"wfs_a01_resolve_edition",
				"wfs_a02_load_registries",
				"wfs_a05_acquire_lock",
			],
		}),
	);
	await engine.initialize();
	const report = await engine.run();

	expect(report).toMatchObject({
		editionId,
		executionMode: "PLAN",
		stagesSucceeded: 3,
		stagesFailed: 0,
	});
	const reportDir = join(outputDir, "workflow-reports");
	const [filename] = await readdir(reportDir);
	expect(
		JSON.parse(await readFile(join(reportDir, filename), "utf8")),
	).toMatchObject({
		reportId: report.reportId,
		manifestId: report.manifestId,
	});
	await expect(
		readEditionLock(join(root, editionLockPath(editionId))),
	).resolves.toBeNull();
});

it("allows validation-only stages to consume virtual predecessor outputs", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	for (const [stageId, artifactId, ring] of [
		["wfs_b01_ring1_discovery", "ring1-ledger", "ring1"],
		["wfs_b02_ring2_discovery", "ring2-ledger", "ring2"],
		["wfs_b03_ring3_discovery", "ring3-ledger", "ring3"],
	] as const) {
		const record = manifest.stages.find(
			(stage) => stage.stageId === stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [
			{
				artifactId,
				path: `data/discovery-ledger/${editionDate}_${ring}_*.json`,
				required: true,
			},
		];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_b05_persist_discovery_evidence");
	if (!stage) throw new Error("B05 is not registered");
	const internals = engine as unknown as {
		loadStageModule: (
			modulePath: string,
		) => Promise<Record<string, unknown>>;
	};
	vi.spyOn(internals, "loadStageModule").mockResolvedValue({
		[stage.entryPoint]: async () => ({
			outputArtifacts: stage.outputContract.producedArtifacts,
			resourcesUsed: {},
			validationResults: [],
		}),
	});

	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(result.inputArtifacts).toHaveLength(3);
	expect(result.inputHashes).toEqual({});
});

it("satisfies a validation-only directory input from predecessor outputs", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const stage = getStageById("wfs_b04_mandatory_coding_agent_monitoring");
	if (!stage) throw new Error("B04 is not registered");
	for (const dependency of stage.dependencies) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === dependency.stageId,
		);
		if (!record)
			throw new Error(`Missing predecessor ${dependency.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [
			{
				artifactId: `${dependency.stageId}-fixture`,
				path: `data/discovery-ledger/${editionDate}_${dependency.stageId}.json`,
				required: true,
			},
		];
	}
	await engine.persistManifest();

	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(result.inputArtifacts).toContainEqual({
		artifactId: "discovery-ledger",
		path: "data/discovery-ledger/",
		required: true,
	});
	expect(result.inputHashes).toEqual({});
});

it("binds D02 inputs from the selection and omission producers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_d01_editorial_selection",
			artifactId: "editorial-selection-manifest",
			path: `data/editorial-selection/${editionDate}_resolved_fixture.json`,
		},
		{
			stageId: "wfs_c04_omission_review",
			artifactId: "repaired-fact-dossier",
			path: `data/fact-dossiers/edition_${editionDate}.json`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_d02_validate_selection_completeness");
	if (!stage) throw new Error("D02 is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(
		result.inputArtifacts.map((artifact) => artifact.artifactId),
	).toEqual(
		expect.arrayContaining([
			"editorial-selection-manifest",
			"repaired-fact-dossier",
		]),
	);
});

it("binds E01 inputs from resolved selection and evidence producers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_d03_resolve_editorial_dependencies",
			artifactId: "resolved-editorial-manifest",
			path: `data/editorial-selection/${editionDate}_resolved_fixture.json`,
		},
		{
			stageId: "wfs_c04_omission_review",
			artifactId: "repaired-fact-dossier",
			path: `data/fact-dossiers/edition_${editionDate}.json`,
		},
		{
			stageId: "wfs_c05_historical_regression",
			artifactId: "historical-regression-report",
			path: `data/historical-regression/${editionDate}_fixture.json`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_e01_generate_nl_newsletter");
	if (!stage) throw new Error("E01 is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(
		result.inputArtifacts.map((artifact) => artifact.artifactId),
	).toEqual(
		expect.arrayContaining([
			"resolved-editorial-manifest",
			"repaired-fact-dossier",
			"historical-regression-report",
		]),
	);
});

it("binds E02 inputs from resolved selection and evidence producers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_d03_resolve_editorial_dependencies",
			artifactId: "resolved-editorial-manifest",
			path: `data/editorial-selection/${editionDate}_resolved_fixture.json`,
		},
		{
			stageId: "wfs_c04_omission_review",
			artifactId: "repaired-fact-dossier",
			path: `data/fact-dossiers/edition_${editionDate}.json`,
		},
		{
			stageId: "wfs_c05_historical_regression",
			artifactId: "historical-regression-report",
			path: `data/historical-regression/${editionDate}_fixture.json`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_e02_generate_nl_listening");
	if (!stage) throw new Error("E02 is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(
		result.inputArtifacts.map((artifact) => artifact.artifactId),
	).toEqual(
		expect.arrayContaining([
			"resolved-editorial-manifest",
			"repaired-fact-dossier",
			"historical-regression-report",
		]),
	);
});

it("binds E02b inputs from resolved selection and evidence producers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_d03_resolve_editorial_dependencies",
			artifactId: "resolved-editorial-manifest",
			path: `data/editorial-selection/${editionDate}_resolved_fixture.json`,
		},
		{
			stageId: "wfs_c04_omission_review",
			artifactId: "repaired-fact-dossier",
			path: `data/fact-dossiers/edition_${editionDate}.json`,
		},
		{
			stageId: "wfs_c05_historical_regression",
			artifactId: "historical-regression-report",
			path: `data/historical-regression/${editionDate}_fixture.json`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_e02b_generate_research_audit");
	if (!stage) throw new Error("E02b is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(
		result.inputArtifacts.map((artifact) => artifact.artifactId),
	).toEqual(
		expect.arrayContaining([
			"resolved-editorial-manifest",
			"repaired-fact-dossier",
			"historical-regression-report",
		]),
	);
});

it("binds E03 inputs from publication and evidence producers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_e01_generate_nl_newsletter",
			artifactId: "newsletter-md",
			path: `editions/edition_${editionDate}/canonical/publication.md`,
		},
		{
			stageId: "wfs_e02_generate_nl_listening",
			artifactId: "listening-nl-md",
			path: `editions/edition_${editionDate}/canonical/AI Daily Intelligence — ${editionDate}.md`,
		},
		{
			stageId: "wfs_e02b_generate_research_audit",
			artifactId: "research-audit-md",
			path: `editions/edition_${editionDate}/canonical/research-audit.md`,
		},
		{
			stageId: "wfs_c04_omission_review",
			artifactId: "repaired-fact-dossier",
			path: `data/fact-dossiers/edition_${editionDate}.json`,
		},
		{
			stageId: "wfs_d03_resolve_editorial_dependencies",
			artifactId: "resolved-editorial-manifest",
			path: `data/editorial-selection/${editionDate}_resolved_fixture.json`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_e03_generate_en_articles");
	if (!stage) throw new Error("E03 is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(
		result.inputArtifacts.map((artifact) => artifact.artifactId),
	).toEqual(
		expect.arrayContaining([
			"newsletter-md",
			"repaired-fact-dossier",
			"resolved-editorial-manifest",
		]),
	);
});

it("binds E04 producer inputs and resolves every edition placeholder", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_d03_resolve_editorial_dependencies",
			artifactId: "resolved-editorial-manifest",
			path: `data/editorial-selection/${editionDate}_resolved_fixture.json`,
		},
		{
			stageId: "wfs_c04_omission_review",
			artifactId: "repaired-fact-dossier",
			path: `data/fact-dossiers/edition_${editionDate}.json`,
		},
		{
			stageId: "wfs_c05_historical_regression",
			artifactId: "historical-regression-report",
			path: `data/historical-regression/${editionDate}_fixture.json`,
		},
		{
			stageId: "wfs_e01_generate_nl_newsletter",
			artifactId: "newsletter-md",
			path: `editions/edition_${editionDate}/canonical/publication.md`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const dutchListening = getStageById("wfs_e02_generate_nl_listening");
	if (!dutchListening) throw new Error("E02 is not registered");
	expect((await engine.executeStage(dutchListening)).state).toBe("SUCCEEDED");

	const englishListening = getStageById("wfs_e04_generate_en_listening");
	if (!englishListening) throw new Error("E04 is not registered");
	const result = await engine.executeStage(englishListening);

	expect(result.state).toBe("SUCCEEDED");
	expect(result.inputArtifacts).toContainEqual(
		expect.objectContaining({
			artifactId: "listening-nl-md",
			path: `editions/edition_${editionDate}/canonical/AI Daily Intelligence — ${editionDate}.md`,
		}),
	);
	expect(
		result.inputArtifacts.map((artifact) => artifact.artifactId),
	).toEqual(
		expect.arrayContaining([
			"repaired-fact-dossier",
			"resolved-editorial-manifest",
		]),
	);
});

it("binds E05 inputs from resolved evidence producers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_e01_generate_nl_newsletter",
			artifactId: "newsletter-md",
			path: `editions/edition_${editionDate}/canonical/publication.md`,
		},
		{
			stageId: "wfs_e02_generate_nl_listening",
			artifactId: "listening-nl-md",
			path: `editions/edition_${editionDate}/canonical/AI Daily Intelligence — ${editionDate}.md`,
		},
		{
			stageId: "wfs_c04_omission_review",
			artifactId: "repaired-fact-dossier",
			path: `data/fact-dossiers/edition_${editionDate}.json`,
		},
		{
			stageId: "wfs_d03_resolve_editorial_dependencies",
			artifactId: "resolved-editorial-manifest",
			path: `data/editorial-selection/${editionDate}_resolved_fixture.json`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_e05_generate_visuals");
	if (!stage) throw new Error("E05 is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(
		result.inputArtifacts.map((artifact) => artifact.artifactId),
	).toEqual(
		expect.arrayContaining([
			"repaired-fact-dossier",
			"resolved-editorial-manifest",
		]),
	);
});

it("binds E06 research-audit input from its producer stage", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_e01_generate_nl_newsletter",
			artifactId: "newsletter-md",
			path: `editions/edition_${editionDate}/canonical/publication.md`,
		},
		{
			stageId: "wfs_e02_generate_nl_listening",
			artifactId: "listening-nl-md",
			path: `editions/edition_${editionDate}/canonical/AI Daily Intelligence — ${editionDate}.md`,
		},
		{
			stageId: "wfs_e02b_generate_research_audit",
			artifactId: "research-audit-md",
			path: `editions/edition_${editionDate}/canonical/research-audit.md`,
		},
		{
			stageId: "wfs_e03_generate_en_articles",
			artifactId: "english-articles",
			path: `editions/edition_${editionDate}/derivatives/english-articles/article.md`,
		},
		{
			stageId: "wfs_e04_generate_en_listening",
			artifactId: "english-listening",
			path: `editions/edition_${editionDate}/derivatives/english-listening/narrative.md`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_e06_validate_publication_artifacts");
	if (!stage) throw new Error("E06 is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(result.inputArtifacts).toContainEqual(
		expect.objectContaining({
			artifactId: "research-audit-md",
			path: `editions/edition_${editionDate}/canonical/research-audit.md`,
		}),
	);
});

it("binds F01 inputs from listening and repaired evidence producers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_e02_generate_nl_listening",
			artifactId: "listening-nl-md",
			path: `editions/edition_${editionDate}/canonical/AI Daily Intelligence — ${editionDate}.md`,
		},
		{
			stageId: "wfs_e06_validate_publication_artifacts",
			artifactId: "publication-validation-report",
			path: "memory://publication-validation-report",
		},
		{
			stageId: "wfs_c04_omission_review",
			artifactId: "repaired-fact-dossier",
			path: `data/fact-dossiers/edition_${editionDate}.json`,
		},
		{
			stageId: "wfs_d03_resolve_editorial_dependencies",
			artifactId: "resolved-editorial-manifest",
			path: `data/editorial-selection/${editionDate}_resolved_fixture.json`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_f01_q1q10_evaluation");
	if (!stage) throw new Error("F01 is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(
		result.inputArtifacts.map((artifact) => artifact.artifactId),
	).toEqual(
		expect.arrayContaining([
			"listening-nl-md",
			"repaired-fact-dossier",
			"resolved-editorial-manifest",
		]),
	);
});

it("binds F02 inputs from listening and repaired evidence producers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_e02_generate_nl_listening",
			artifactId: "listening-nl-md",
			path: `editions/edition_${editionDate}/canonical/AI Daily Intelligence — ${editionDate}.md`,
		},
		{
			stageId: "wfs_f01_q1q10_evaluation",
			artifactId: "q1q10-evaluation",
			path: `data/quality/q1q10/${editionDate}_fixture.json`,
		},
		{
			stageId: "wfs_c04_omission_review",
			artifactId: "repaired-fact-dossier",
			path: `data/fact-dossiers/edition_${editionDate}.json`,
		},
		{
			stageId: "wfs_d03_resolve_editorial_dependencies",
			artifactId: "resolved-editorial-manifest",
			path: `data/editorial-selection/${editionDate}_resolved_fixture.json`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_f02_audio_ag_evaluation");
	if (!stage) throw new Error("F02 is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(
		result.inputArtifacts.map((artifact) => artifact.artifactId),
	).toEqual(
		expect.arrayContaining([
			"listening-nl-md",
			"q1q10-evaluation",
			"repaired-fact-dossier",
			"resolved-editorial-manifest",
		]),
	);
});

it("binds F03 inputs from publication, audit, and repaired dossier producers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_e01_generate_nl_newsletter",
			artifactId: "newsletter-md",
			path: `editions/edition_${editionDate}/canonical/publication.md`,
		},
		{
			stageId: "wfs_e06_validate_publication_artifacts",
			artifactId: "publication-validation-report",
			path: "memory://publication-validation-report",
		},
		{
			stageId: "wfs_e02b_generate_research_audit",
			artifactId: "research-audit-md",
			path: `editions/edition_${editionDate}/canonical/research-audit.md`,
		},
		{
			stageId: "wfs_c04_omission_review",
			artifactId: "repaired-fact-dossier",
			path: `data/fact-dossiers/edition_${editionDate}.json`,
		},
		{
			stageId: "wfs_d03_resolve_editorial_dependencies",
			artifactId: "resolved-editorial-manifest",
			path: `data/editorial-selection/${editionDate}_resolved_fixture.json`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_f03_readable_quality_evaluation");
	if (!stage) throw new Error("F03 is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(
		result.inputArtifacts.map((artifact) => artifact.artifactId),
	).toEqual(
		expect.arrayContaining([
			"newsletter-md",
			"research-audit-md",
			"repaired-fact-dossier",
			"resolved-editorial-manifest",
		]),
	);
});

it("binds F04 publication input from the newsletter producer", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_e05_generate_visuals",
			artifactId: "visual-assets",
			path: `editions/edition_${editionDate}/assets/visualizations/`,
		},
		{
			stageId: "wfs_e06_validate_publication_artifacts",
			artifactId: "publication-validation-report",
			path: "memory://publication-validation-report",
		},
		{
			stageId: "wfs_e01_generate_nl_newsletter",
			artifactId: "newsletter-md",
			path: `editions/edition_${editionDate}/canonical/publication.md`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_f04_visualization_accessibility");
	if (!stage) throw new Error("F04 is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(
		result.inputArtifacts.map((artifact) => artifact.artifactId),
	).toEqual(expect.arrayContaining(["visual-assets", "newsletter-md"]));
});

it("binds F05 repair inputs from quality and publication producers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_f01_q1q10_evaluation",
			artifactId: "q1q10-evaluation",
			path: `data/quality/q1q10/${editionDate}_fixture.json`,
		},
		{
			stageId: "wfs_f02_audio_ag_evaluation",
			artifactId: "audio-ag-evaluation",
			path: `data/quality/audio-ag/${editionDate}_fixture.json`,
		},
		{
			stageId: "wfs_f03_readable_quality_evaluation",
			artifactId: "readable-quality-evaluation",
			path: `data/quality/readable/${editionDate}_fixture.json`,
		},
		{
			stageId: "wfs_f04_visualization_accessibility",
			artifactId: "visualization-accessibility-report",
			path: `data/quality/visualization/${editionDate}_fixture.json`,
		},
		{
			stageId: "wfs_e02_generate_nl_listening",
			artifactId: "listening-nl-md",
			path: `editions/edition_${editionDate}/canonical/AI Daily Intelligence — ${editionDate}.md`,
		},
		{
			stageId: "wfs_e01_generate_nl_newsletter",
			artifactId: "newsletter-md",
			path: `editions/edition_${editionDate}/canonical/publication.md`,
		},
		{
			stageId: "wfs_e02b_generate_research_audit",
			artifactId: "research-audit-md",
			path: `editions/edition_${editionDate}/canonical/research-audit.md`,
		},
		{
			stageId: "wfs_c04_omission_review",
			artifactId: "repaired-fact-dossier",
			path: `data/fact-dossiers/edition_${editionDate}.json`,
		},
		{
			stageId: "wfs_d03_resolve_editorial_dependencies",
			artifactId: "resolved-editorial-manifest",
			path: `data/editorial-selection/${editionDate}_resolved_fixture.json`,
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts = [{ ...output, required: true }];
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_f05_bounded_repairs");
	if (!stage) throw new Error("F05 is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(
		result.inputArtifacts.map((artifact) => artifact.artifactId),
	).toEqual(
		expect.arrayContaining(
			predecessorOutputs
				.filter(
					(output) =>
						output.artifactId !==
						"visualization-accessibility-report",
				)
				.map((output) => output.artifactId),
		),
	);
});

it("binds H01 publication inputs from their registered producers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "VALIDATE",
			outputDir: join(root, "manifests"),
		}),
	);
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_e01_generate_nl_newsletter",
			artifactId: "newsletter-md",
			path: `editions/edition_${editionDate}/canonical/publication.md`,
		},
		{
			stageId: "wfs_e02_generate_nl_listening",
			artifactId: "listening-nl-md",
			path: `editions/edition_${editionDate}/canonical/AI Daily Intelligence — ${editionDate}.md`,
		},
		{
			stageId: "wfs_e02b_generate_research_audit",
			artifactId: "research-audit-md",
			path: `editions/edition_${editionDate}/canonical/research-audit.md`,
		},
		{
			stageId: "wfs_c04_omission_review",
			artifactId: "repaired-fact-dossier",
			path: `data/fact-dossiers/edition_${editionDate}.json`,
		},
		{
			stageId: "wfs_c04_omission_review",
			artifactId: "omission-review-report",
			path: `data/omission-reviews/${editionDate}_fixture.json`,
		},
		{
			stageId: "wfs_c05_historical_regression",
			artifactId: "historical-regression-report",
			path: `data/historical-regression/${editionDate}_fixture.json`,
		},
		{
			stageId: "wfs_d03_resolve_editorial_dependencies",
			artifactId: "resolved-editorial-manifest",
			path: `data/editorial-selection/${editionDate}_resolved_fixture.json`,
		},
		{
			stageId: "wfs_f01_q1q10_evaluation",
			artifactId: "q1q10-evaluation",
			path: `data/quality/q1q10/${editionDate}_fixture.json`,
		},
		{
			stageId: "wfs_f02_audio_ag_evaluation",
			artifactId: "audio-ag-evaluation",
			path: `data/quality/audio-ag/${editionDate}_fixture.json`,
		},
		{
			stageId: "wfs_f03_readable_quality_evaluation",
			artifactId: "readable-quality-evaluation",
			path: `data/quality/readable/${editionDate}_fixture.json`,
		},
		{
			stageId: "wfs_g04_validate_knowledge_state",
			artifactId: "knowledge-continuity-result",
			path: `data/quality/knowledge-continuity/edition_${editionDate}_knowledge-continuity.json`,
		},
		{
			stageId: "wfs_f05_bounded_repairs",
			artifactId: "repair-record",
			path: `data/quality/repairs/${editionDate}_fixture.json`,
		},
		{
			stageId: "wfs_e06_validate_publication_artifacts",
			artifactId: "publication-validation-report",
			path: "memory://publication-validation-report",
		},
	];
	for (const output of predecessorOutputs) {
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		record.state = "SUCCEEDED";
		record.outputArtifacts.push({ ...output, required: true });
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_h01_assemble_canonical_documents");
	if (!stage) throw new Error("H01 is not registered");
	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	expect(
		result.inputArtifacts.map((artifact) => artifact.artifactId),
	).toEqual(
		expect.arrayContaining([
			"newsletter-md",
			"listening-nl-md",
			"research-audit-md",
			"repaired-fact-dossier",
			"resolved-editorial-manifest",
			"omission-review-report",
			"historical-regression-report",
			"q1q10-evaluation",
			"audio-ag-evaluation",
			"readable-quality-evaluation",
			"knowledge-continuity-result",
		]),
	);
});

it("blocks H01 when G04 finds invalid persisted knowledge registers", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			edition: editionDate,
			outputDir: join(root, "manifests"),
		}),
	);
	await engine.acquireLock(editionContext());
	const manifest = await engine.createManifest(editionContext());
	const invalidContent = "{}";
	const invalidHash = `sha256:${createHash("sha256").update(invalidContent).digest("hex")}`;
	const knowledgeInputs = [
		{
			producerId: "wfs_g01_thesaurus_evaluation",
			artifactId: "thesaurus",
			path: "data/thesaurus/artifacts/thesart_test.json",
		},
		{
			producerId: "wfs_g02_architecture_principles_evaluation",
			artifactId: "architecture-principles",
			path: "data/architecture-principles/architecture-principles.json",
		},
		{
			producerId: "wfs_g03_book_delta_evaluation",
			artifactId: "book-delta",
			path: `data/book-delta/${editionDate}/book-delta-artifact.json`,
		},
	] as const;

	for (const input of knowledgeInputs) {
		await mkdir(dirname(input.path), { recursive: true });
		await writeFile(input.path, invalidContent);
		const producer = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === input.producerId,
		);
		if (!producer) throw new Error(`Missing producer ${input.producerId}`);
		producer.state = "SUCCEEDED";
		producer.outputArtifacts.push({
			artifactId: input.artifactId,
			path: input.path,
			required: true,
		});
		producer.outputHashes[input.artifactId] = invalidHash;
	}
	await engine.persistManifest();

	const g04 = getStageById("wfs_g04_validate_knowledge_state");
	const h01 = getStageById("wfs_h01_assemble_canonical_documents");
	if (!g04 || !h01) throw new Error("G04 or H01 is not registered");
	await expect(engine.executeStage(g04)).rejects.toThrow(
		"Knowledge continuity validation failed",
	);
	const g04Record = manifest.stages.find(
		(stage) => stage.stageId === g04.stageId,
	);
	expect(g04Record?.state).toBe("FAILED");
	expect(
		JSON.parse(
			await readFile(
				`data/quality/knowledge-continuity/edition_${editionDate}_knowledge-continuity.json`,
				"utf8",
			),
		).overallValid,
	).toBe(false);

	const internals = engine as unknown as {
		loadStageModule: (
			modulePath: string,
		) => Promise<Record<string, unknown>>;
	};
	const loadStageModule = vi.spyOn(internals, "loadStageModule");
	await expect(engine.executeStage(h01)).rejects.toThrow(g04.stageId);
	expect(
		manifest.stages.find((stage) => stage.stageId === h01.stageId)?.state,
	).toBe("BLOCKED");
	expect(loadStageModule).not.toHaveBeenCalledWith(h01.modulePath);
});

it("blocks dispatch when a required direct directory input is absent", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			outputDir: join(root, "manifests"),
		}),
	);
	await engine.acquireLock(editionContext());
	await mkdir(join(root, "manifests"), { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const stage = getStageById("wfs_b04_mandatory_coding_agent_monitoring");
	if (!stage) throw new Error("B04 is not registered");
	for (const dependency of stage.dependencies) {
		const record = manifest.stages.find(
			(entry) => entry.stageId === dependency.stageId,
		);
		if (!record)
			throw new Error(`Missing prerequisite ${dependency.stageId}`);
		record.state = "SUCCEEDED";
	}
	await engine.persistManifest();

	let dispatched = false;
	const internals = engine as unknown as {
		loadStageModule: (
			modulePath: string,
		) => Promise<Record<string, unknown>>;
	};
	vi.spyOn(internals, "loadStageModule").mockResolvedValue({
		[stage.entryPoint]: async () => {
			dispatched = true;
			return {
				outputArtifacts: stage.outputContract.producedArtifacts,
				resourcesUsed: {},
				validationResults: [],
			};
		},
	});

	await expect(engine.executeStage(stage)).rejects.toThrow(
		"discovery-ledger",
	);
	expect(dispatched).toBe(false);
});

it("binds and hashes a present required directory input", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			outputDir: join(root, "manifests"),
		}),
	);
	await engine.acquireLock(editionContext());
	await mkdir(join(root, "manifests"), { recursive: true });
	await mkdir("data/discovery-ledger", { recursive: true });
	await writeFile("data/discovery-ledger/ring1.json", "{}\n");
	const manifest = await engine.createManifest(editionContext());
	const stage = getStageById("wfs_b04_mandatory_coding_agent_monitoring");
	if (!stage) throw new Error("B04 is not registered");
	for (const dependency of stage.dependencies) {
		const record = manifest.stages.find(
			(entry) => entry.stageId === dependency.stageId,
		);
		if (!record)
			throw new Error(`Missing prerequisite ${dependency.stageId}`);
		record.state = "SUCCEEDED";
	}
	await engine.persistManifest();

	let inputDirectory: unknown;
	const internals = engine as unknown as {
		loadStageModule: (
			modulePath: string,
		) => Promise<Record<string, unknown>>;
	};
	vi.spyOn(internals, "loadStageModule").mockResolvedValue({
		[stage.entryPoint]: async (input: Record<string, unknown>) => {
			inputDirectory = input["discovery-ledger"];
			return {
				outputArtifacts: stage.outputContract.producedArtifacts,
				resourcesUsed: {},
				validationResults: [],
			};
		},
	});

	const result = await engine.executeStage(stage);
	const ledgerInput = result.inputArtifacts.find(
		(input) => input.artifactId === "discovery-ledger",
	);
	expect(inputDirectory).toBe("data/discovery-ledger/");
	expect(ledgerInput?.contentHash).toBe(
		result.inputHashes["discovery-ledger"],
	);
	expect(ledgerInput?.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);
});

it("binds predecessor files inside a declared directory input", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			outputDir: join(root, "manifests"),
		}),
	);
	await engine.acquireLock(editionContext());
	await mkdir(join(root, "manifests"), { recursive: true });
	await mkdir("data/discovery-ledger", { recursive: true });
	const manifest = await engine.createManifest(editionContext());
	const predecessorOutputs = [
		{
			stageId: "wfs_b01_ring1_discovery",
			artifactId: "ring1-ledger",
			path: `data/discovery-ledger/${editionDate}_ring1_fixture.json`,
		},
		{
			stageId: "wfs_b02_ring2_discovery",
			artifactId: "ring2-ledger",
			path: `data/discovery-ledger/${editionDate}_ring2_fixture.json`,
		},
		{
			stageId: "wfs_b03_ring3_discovery",
			artifactId: "ring3-ledger",
			path: `data/discovery-ledger/${editionDate}_ring3_fixture.json`,
		},
	];
	for (const output of predecessorOutputs) {
		await writeFile(output.path, `${output.artifactId}\n`);
		const record = manifest.stages.find(
			(stageRecord) => stageRecord.stageId === output.stageId,
		);
		if (!record) throw new Error(`Missing predecessor ${output.stageId}`);
		const contentHash = `sha256:${createHash("sha256")
			.update(await readFile(output.path))
			.digest("hex")}`;
		record.state = "SUCCEEDED";
		record.outputArtifacts = [
			{
				artifactId: output.artifactId,
				path: output.path,
				required: true,
				contentHash,
			},
		];
		record.outputHashes = { [output.artifactId]: contentHash };
	}
	await engine.persistManifest();

	const stage = getStageById("wfs_b05_persist_discovery_evidence");
	if (!stage) throw new Error("B05 is not registered");
	const internals = engine as unknown as {
		loadStageModule: (
			modulePath: string,
		) => Promise<Record<string, unknown>>;
	};
	vi.spyOn(internals, "loadStageModule").mockResolvedValue({
		[stage.entryPoint]: async () => ({
			outputArtifacts: stage.outputContract.producedArtifacts,
			resourcesUsed: {},
			validationResults: [],
		}),
	});

	const result = await engine.executeStage(stage);

	expect(result.state).toBe("SUCCEEDED");
	for (const output of predecessorOutputs) {
		const input = result.inputArtifacts.find(
			(artifact) => artifact.artifactId === output.artifactId,
		);
		expect(input?.path).toBe(output.path);
		expect(input?.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);
	}
});

it("blocks dispatch when a required wildcard input has no matches", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			outputDir: join(root, "manifests"),
		}),
	);
	await engine.acquireLock(editionContext());
	await mkdir(join(root, "manifests"), { recursive: true });
	await engine.createManifest(editionContext());
	const registeredStage = getStageById("wfs_a01_resolve_edition");
	if (!registeredStage) throw new Error("A01 is not registered");
	const stage = {
		...registeredStage,
		inputContract: {
			...registeredStage.inputContract,
			requiredArtifacts: [
				{
					artifactId: "historical-regression-report",
					path: `data/historical-regression/${editionDate}_*.json`,
					required: true,
				},
			],
		},
	};

	let dispatched = false;
	const internals = engine as unknown as {
		loadStageModule: (
			modulePath: string,
		) => Promise<Record<string, unknown>>;
	};
	vi.spyOn(internals, "loadStageModule").mockResolvedValue({
		[stage.entryPoint]: async () => {
			dispatched = true;
			return {
				outputArtifacts: stage.outputContract.producedArtifacts,
				resourcesUsed: {},
				validationResults: [],
			};
		},
	});

	await expect(engine.executeStage(stage)).rejects.toThrow(
		"historical-regression-report",
	);
	expect(dispatched).toBe(false);
});

it("rejects wildcard predecessor paths that cross directory segments", async () => {
	engine = new WorkflowOrchestrator(
		CliOptionsSchema.parse({
			mode: "EXECUTE",
			outputDir: join(root, "manifests"),
		}),
	);
	await engine.acquireLock(editionContext());
	await mkdir(join(root, "manifests"), { recursive: true });
	await mkdir("data/discovery-ledger", { recursive: true });
	await mkdir(`data/discovery-ledger/${editionDate}_ring1_x`, {
		recursive: true,
	});
	await writeFile("outside.json", "outside fixture\n");
	const manifest = await engine.createManifest(editionContext());
	const producerId = "wfs_b01_ring1_discovery";
	const maliciousPath = `data/discovery-ledger/${editionDate}_ring1_x/../../../outside.json`;
	const contentHash = `sha256:${createHash("sha256")
		.update(await readFile(maliciousPath))
		.digest("hex")}`;
	const producerRecord = manifest.stages.find(
		(stageRecord) => stageRecord.stageId === producerId,
	);
	if (!producerRecord) throw new Error(`Missing predecessor ${producerId}`);
	producerRecord.state = "SUCCEEDED";
	producerRecord.outputArtifacts = [
		{
			artifactId: "ring1-ledger",
			path: maliciousPath,
			required: true,
			contentHash,
		},
	];
	producerRecord.outputHashes = { "ring1-ledger": contentHash };
	await engine.persistManifest();

	const registeredStage = getStageById("wfs_a01_resolve_edition");
	if (!registeredStage) throw new Error("A01 is not registered");
	const stage = {
		...registeredStage,
		dependencies: [
			{ stageId: producerId, required: true, artifactRefs: [] },
		],
		inputContract: {
			...registeredStage.inputContract,
			requiredArtifacts: [
				{
					artifactId: "ring1-ledger",
					path: `data/discovery-ledger/${editionDate}_ring1_*.json`,
					required: true,
				},
			],
		},
		outputContract: {
			...registeredStage.outputContract,
			producedArtifacts: [],
		},
	};
	let dispatched = false;
	const internals = engine as unknown as {
		loadStageModule: (
			modulePath: string,
		) => Promise<Record<string, unknown>>;
	};
	vi.spyOn(internals, "loadStageModule").mockResolvedValue({
		[stage.entryPoint]: async () => {
			dispatched = true;
			return {
				outputArtifacts: [],
				resourcesUsed: {},
				validationResults: [],
			};
		},
	});

	await expect(engine.executeStage(stage)).rejects.toThrow(
		"ring1-ledger (path differs from required input contract)",
	);
	expect(dispatched).toBe(false);
});

describe("Workflow filename selection", () => {
	it("selects the greatest matching manifest filename for the same edition", async () => {
		const outputDir = join(root, "manifests");
		await mkdir(outputDir);
		const manifest = await engine.createManifest(editionContext());
		await Promise.all([
			writeFile(
				join(outputDir, `${editionId}_wfr_0001.json`),
				JSON.stringify({
					...manifest,
					manifestId: "wfr_0001000000000000",
				}),
			),
			writeFile(
				join(outputDir, `${editionId}_wfr_ffff.json`),
				JSON.stringify({
					...manifest,
					manifestId: "wfr_ffff000000000000",
				}),
			),
			writeFile(
				join(outputDir, "edition_2026-11-21_wfr_ffff.json"),
				"not this edition",
			),
		]);

		await expect(engine.loadManifest(editionId)).resolves.toMatchObject({
			manifestId: "wfr_ffff000000000000",
		});
	});

	it("selects the greatest matching evidence filename and ignores other editions", async () => {
		const directory = join("data", "discovery-ledger");
		await mkdir(directory, { recursive: true });
		const expected = join(directory, `${editionDate}_b.json`);
		await Promise.all([
			writeFile(join(directory, `${editionDate}_a.json`), "{}"),
			writeFile(expected, "{}"),
			writeFile(join(directory, "2026-11-21_z.json"), "{}"),
		]);

		const result = await aggregateEvidence({
			editionDate,
			"complete-discovery-ledger": expected,
		});
		expect(result.evidencePackage.sourceEvidence.discoveryLedgerPath).toBe(
			expected,
		);
	});
});
