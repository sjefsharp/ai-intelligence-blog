import { describe, expect, it } from "vitest";
import { compareEnglishStrings } from "./string-order.js";

describe("compareEnglishStrings", () => {
	it("sorts Unicode text using English collation", () => {
		const values = ["z", "é", "a"];

		expect([...values].sort(compareEnglishStrings)).toEqual([
			"a",
			"é",
			"z",
		]);
	});
});
