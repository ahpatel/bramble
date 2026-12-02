import { expect, it } from "vitest";

// Text size works by scaling the root font size (docs/display-accessibility.md), so a font size in
// px never grows with it. Use the rem tokens (text-2xs and up), or a rem value.

const sources = import.meta.glob<string>(
	[
		"../**/*.{ts,tsx,css}",
		"../../../../clients/desktop/src/**/*.{ts,tsx,css}",
		"../../../../clients/mobile/src/**/*.{ts,tsx,css}",
		"!../**/*.test.*",
		"!../locales/**",
	],
	{ query: "?raw", import: "default", eager: true },
);

const PIXEL_TEXT = [/text-\[\d+(\.\d+)?px\]/, /font-size:\s*\d+(\.\d+)?px/, /fontSize:\s*["'`]?\d/];

it("finds the sources it checks", () => {
	expect(Object.keys(sources).length).toBeGreaterThan(100);
});

it("sizes no app text in px", () => {
	const offenders = Object.entries(sources).flatMap(([path, text]) =>
		text
			.split("\n")
			.map((line, i) => ({ line, at: `${path}:${i + 1}` }))
			.filter(({ line }) => PIXEL_TEXT.some((re) => re.test(line)))
			.map(({ at, line }) => `${at}  ${line.trim()}`),
	);
	expect(offenders).toEqual([]);
});
