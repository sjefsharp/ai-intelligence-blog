import { readFile } from "node:fs/promises";
import { Ajv } from "ajv";
import { parseAllDocuments } from "yaml";
import { z } from "astro/zod";
import sourceRegistrySchema from "../../../../data/schemas/source-registry.json" with { type: "json" };
import { EditionContextSchema } from "../schema.js";

// Match the formats used by the existing data validation CLI.
const validator = new Ajv({ formats: { "date-time": true, uri: true } });
interface SourceRegistryEntry {
	id: string;
	tier: 1 | 2 | 3;
	status: string;
	type: string;
	url: string;
	repo?: string;
	criticality?: string;
}

const validateSource =
	validator.compile<SourceRegistryEntry>(sourceRegistrySchema);
const sourceRegistryDocument = z.object({
	sources: z.array(z.unknown()).nonempty(),
});
const researchTaxonomyDocument = z.looseObject({
	domains: z.array(z.looseObject({ id: z.string().min(1) })).nonempty(),
});

async function readYaml(path: string): Promise<unknown> {
	const documents = parseAllDocuments(await readFile(path, "utf8"));
	const error = documents.flatMap((document) => document.errors)[0];
	if (error) throw new Error(`Invalid YAML in ${path}`, { cause: error });

	// The taxonomy ends with a comment-only YAML document.
	const values = documents.map((document) => document.toJS());
	if (
		values.length === 0 ||
		values.slice(1).some((value) => value !== null)
	) {
		throw new Error(`Expected one data document in ${path}`);
	}
	return values[0];
}

export async function loadSourceRegistry(path: string) {
	const { sources } = sourceRegistryDocument.parse(await readYaml(path));
	const registry = new Map<string, SourceRegistryEntry>();
	for (const [index, source] of sources.entries()) {
		if (!validateSource(source)) {
			throw new Error(
				`Invalid source registry entry at sources[${index}]: ${validator.errorsText(validateSource.errors)}`,
			);
		}
		if (registry.has(source.id)) {
			throw new Error(`Duplicate source registry ID: ${source.id}`);
		}
		registry.set(source.id, source);
	}
	return registry;
}

export async function loadRegistries(input: {
	"source-registry": string;
	"research-taxonomy": string;
}) {
	const registry = await loadSourceRegistry(input["source-registry"]);
	const taxonomy = researchTaxonomyDocument.safeParse(
		await readYaml(input["research-taxonomy"]),
	);
	if (!taxonomy.success) {
		throw new Error("Invalid research taxonomy", { cause: taxonomy.error });
	}

	const artifacts = {
		"validated-source-registry": registry,
		"validated-research-taxonomy": taxonomy.data,
	};
	return {
		...artifacts,
		outputArtifacts: Object.keys(artifacts).map((artifactId) => ({
			artifactId,
			path: `memory://${artifactId}`,
			required: true,
		})),
	};
}

export function referenceExecutionManifest() {
	return {
		outputArtifacts: [
			{
				artifactId: "execution-manifest",
				path: "memory://execution-manifest",
				required: true,
			},
		],
	};
}

export function publishEditionContext(input: { editionContext: unknown }) {
	const editionContext = EditionContextSchema.parse(input.editionContext);

	return {
		"edition-context": editionContext,
		outputArtifacts: [
			{
				artifactId: "edition-context",
				path: "memory://edition-context",
				required: true,
			},
		],
	};
}
