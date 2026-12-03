import { EditionContextSchema } from "../schema.js";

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
