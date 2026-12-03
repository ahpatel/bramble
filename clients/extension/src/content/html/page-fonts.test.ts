import { describe, expect, it } from "vitest";
import { cornerStyles } from "./corner-styles";
import { dropdownStyles } from "./dropdown-styles";

// A page's own @font-face can take any font family name, including the ones the page-side UI asks
// for, and then learns which characters that UI draws. Generic keywords can't be taken that way.
// Not ui-monospace: Chromium has no such keyword, so there it is a name like any other.
const GENERIC = new Set(["system-ui", "sans-serif", "serif", "monospace", "inherit"]);

function families(css: string): string[] {
	return [...css.matchAll(/font-family:\s*([^;]+);/g)].flatMap((m) =>
		(m[1] ?? "").split(",").map((f) => f.trim()),
	);
}

describe("page-side stylesheets", () => {
	it.each([
		["dropdown", dropdownStyles],
		["corner", cornerStyles],
	])("%s names only generic font families", (_name, css) => {
		expect(families(css).length).toBeGreaterThan(0);
		expect(families(css).filter((f) => !GENERIC.has(f))).toEqual([]);
		// A button otherwise draws in the browser's own font, which a page can also take.
		expect(css.replace(/\s+/g, " ")).toContain("button { font-family: inherit; }");
	});
});
