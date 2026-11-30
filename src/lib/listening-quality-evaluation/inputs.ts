import { randomBytes } from "crypto";
import { readFileSync } from "fs";

const ARTIFACT_ID_PATTERN = /^pubart_[a-z0-9]{16}$/;

function getListeningNarrativeArtifact(input: any): any {
	return input["listening-nl-md"] || input.listeningNlMd;
}

export function loadListeningNarrative(input: any): {
	markdown: string;
	artifactId: string;
	traceability: any;
} {
	const artifact = getListeningNarrativeArtifact(input);
	let markdown = "";
	let artifactId = "";
	let traceability: any = {
		segments: [],
		claimCoverage: [],
		sourceCoverage: [],
		storyCoverage: [],
	};

	if (artifact) {
		if (artifact.path) {
			markdown = readFileSync(artifact.path, "utf-8");
			artifactId = artifact.artifactId || "";
		} else if (typeof artifact === "string") {
			markdown = readFileSync(artifact, "utf-8");
		} else {
			markdown = artifact.markdown || artifact.content || "";
			artifactId = artifact.artifactId || "";
		}
	}

	if (artifact?.path) {
		try {
			const metadataPath = `${artifact.path}.meta.json`;
			const metadata = JSON.parse(readFileSync(metadataPath, "utf-8"));
			traceability = metadata.traceability || traceability;
			artifactId = metadata.artifactId || artifactId;
		} catch {}
	}

	if (!artifactId || !ARTIFACT_ID_PATTERN.test(artifactId)) {
		artifactId = `pubart_${randomBytes(8).toString("hex")}`;
	}

	return { markdown, artifactId, traceability };
}

export function loadListeningPublicationMetadata(
	input: any,
	listeningNarrativeArtifactId: string,
): any {
	const artifact = getListeningNarrativeArtifact(input);
	const editionDate = input.editionDate;
	const editionId = `edition_${editionDate}`;
	let publicationMetadata: any = {
		artifactId: listeningNarrativeArtifactId,
		editionId,
		editionDate,
		contentType: "listening-narrative",
		language: "nl",
		canonicalFilename: "",
		title: "",
		description: "",
		lifecycleStatus: "DRAFT",
		validationStatus: "pending",
	};

	if (artifact?.path) {
		try {
			const metadataPath = `${artifact.path}.meta.json`;
			publicationMetadata = JSON.parse(
				readFileSync(metadataPath, "utf-8"),
			);
		} catch {}
	}

	if (
		!publicationMetadata.artifactId ||
		!ARTIFACT_ID_PATTERN.test(publicationMetadata.artifactId)
	) {
		publicationMetadata.artifactId = listeningNarrativeArtifactId;
	}

	return publicationMetadata;
}
