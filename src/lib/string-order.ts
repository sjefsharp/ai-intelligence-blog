/** Compare strings using a fixed English locale. */
export function compareEnglishStrings(left: string, right: string): number {
	return left.localeCompare(right, "en");
}
