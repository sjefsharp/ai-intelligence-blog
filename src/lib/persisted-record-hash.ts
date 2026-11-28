import { createHash } from "node:crypto";

function canonicalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value)
				.sort(([left], [right]) =>
					left < right ? -1 : left > right ? 1 : 0,
				)
				.map(([key, entry]) => [key, canonicalize(entry)]),
		);
	}
	return value;
}

/** Hash a persisted record without its self-referential contentHash field. */
export function computePersistedRecordHash(
	record: Record<string, unknown>,
): string {
	const { contentHash: _contentHash, ...payload } = record;
	const serialized = JSON.stringify(canonicalize(payload));
	if (serialized === undefined)
		throw new TypeError("Persisted record cannot be serialized");
	return `sha256:${createHash("sha256").update(serialized, "utf8").digest("hex")}`;
}

/** Confirm that a persisted record's digest matches its stored payload. */
export function hasMatchingPersistedRecordHash(
	record: Record<string, unknown>,
): boolean {
	return (
		typeof record.contentHash === "string" &&
		record.contentHash === computePersistedRecordHash(record)
	);
}
