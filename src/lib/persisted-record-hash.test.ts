import { describe, expect, it } from "vitest";
import {
	computePersistedRecordHash,
	hasMatchingPersistedRecordHash,
} from "./persisted-record-hash.js";

describe("persisted record hashes", () => {
	it("canonicalizes nested records and excludes the existing hash", () => {
		const first = {
			recordId: "record-1",
			payload: { z: [{ beta: 2, alpha: 1 }], a: true },
			contentHash: "",
		};
		const reordered = {
			contentHash: "sha256:ignored",
			payload: { a: true, z: [{ alpha: 1, beta: 2 }] },
			recordId: "record-1",
		};

		expect(computePersistedRecordHash(first)).toBe(
			computePersistedRecordHash(reordered),
		);
	});

	it("detects payload changes that retain the prior digest", () => {
		const original = {
			recordId: "record-2",
			assessment: { status: "UNVERIFIED" },
			contentHash: "",
		};
		original.contentHash = computePersistedRecordHash(original);
		const tampered = {
			...original,
			assessment: { status: "PASS" },
		};

		expect(hasMatchingPersistedRecordHash(original)).toBe(true);
		expect(hasMatchingPersistedRecordHash(tampered)).toBe(false);
	});
});
