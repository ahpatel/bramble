// autofill-ui.ts carries its own copy of `html` / `escapeHtml` rather than importing
// content/template.ts, and that duplication is deliberate: the two are separate rollup
// entries, so a shared module would be hoisted into a chunk and the content script has to
// bundle flat (it loads as a classic script). See vite.config.ts.
//
// What the duplication costs is a way to drift. These are escapers, so drift means one entry
// gaining an XSS hole the other doesn't have, silently. Nothing else in the build would
// notice, so this test compares the two implementations directly. If it fails, fix BOTH
// copies; do not "resolve" it by importing one from the other.

import { entryIconIndex, entryIconStyle } from "@core/app/components/entry-icon";
import appTheme from "@core/styles/theme.css?raw";
import { describe, expect, it } from "vitest";
import uiSource from "../autofill-ui.ts?raw";
import { type Nested, html as uiHtml, nest as uiNest } from "../autofill-ui-template";
import fieldPage from "../corner-field.html?raw";
import fieldSource from "../corner-field.ts?raw";
import aliasSource from "./html/dropdown-alias.ts?raw";
import fillsSource from "./html/dropdown-fills.ts?raw";
import itemSource from "./html/dropdown-item.ts?raw";
import moreSource from "./html/dropdown-more.ts?raw";
import newLoginSource from "./html/dropdown-new-login.ts?raw";
import stylesSource from "./html/dropdown-styles.ts?raw";
import { iconFor, iconTones } from "./html/entry-icon";
import iconSource from "./html/entry-icon.ts?raw";
import { themeTokens } from "./html/theme-tokens";
import { type Nested as ContentNested, html as contentHtml, nest as contentNest } from "./template";
import colorsSource from "./theme-colors.ts?raw";

const HOSTILE = [
	"<script>alert(1)</script>",
	'" onerror="alert(1)',
	"' onclick='alert(1)",
	"a & b < c > d",
	"&amp;already-escaped",
	"",
	"плохой ввод",
	"</textarea><svg onload=alert(1)>",
];

describe("autofill-ui and content templating stay identical", () => {
	it("escapes every interpolation the same way", () => {
		for (const value of HOSTILE) {
			expect(uiHtml`<p>${value}</p>`).toBe(
				contentHtml`<p>${value as unknown as ContentNested}</p>`,
			);
		}
	});

	it("joins only markup wrapped by its own nest() verbatim", () => {
		expect(uiHtml`<div>${uiNest("<b>", "kept", "</b>")}</div>`).toBe("<div><b>kept</b></div>");
		expect(contentHtml`<div>${contentNest("<b>", "kept", "</b>")}</div>`).toBe(
			"<div><b>kept</b></div>",
		);
	});

	it("escapes any other array, as a message field cloned from a page would be", () => {
		// What a page posting RENDER_MATCHES with an array for a row's name would hand the template.
		const forged = structuredClone(["<img src=x onerror=alert(1)>"]) as unknown as Nested;
		const plain = ["<b>", "</b>"] as unknown as Nested;
		for (const value of [forged, plain]) {
			expect(uiHtml`<p>${value}</p>`).not.toContain("<img");
			expect(uiHtml`<p>${value}</p>`).not.toContain("<b>");
			expect(uiHtml`<p>${value}</p>`).toBe(
				contentHtml`<p>${value as unknown as ContentNested}</p>`,
			);
		}
	});

	it("agrees on nullish and non-string values", () => {
		for (const value of [null, undefined, 0, false, 12.5]) {
			expect(uiHtml`<p>${value}</p>`).toBe(
				contentHtml`<p>${value as unknown as ContentNested}</p>`,
			);
		}
	});
});

// The alias row exists twice for the same reason the escaper does, and unlike the escaper it is
// markup a person edits. A row added to one renderer and not the other is invisible until a
// user on a COEP page (or not on one) meets the half that was not updated. Comparing the
// rendered output catches the drift the escaper test cannot.
describe("the email-alias row is identical in both renderers", () => {
	/** The iframe entry is self-contained by design and runs side effects on import, so its row is
	 * read as source rather than imported. Comparing source is the point: this fails when one
	 * copy moves and the other does not. */
	function uiAliasRowSource(): string {
		const src = uiSource;
		const start = src.indexOf("function aliasRow(");
		expect(start).toBeGreaterThan(-1);
		return src.slice(start, src.indexOf("\nfunction ", start + 1));
	}

	function contentAliasRowSource(): string {
		const src = aliasSource;
		const start = src.indexOf("export function dropdownAlias(");
		expect(start).toBeGreaterThan(-1);
		return src.slice(start);
	}

	/** Every markup-bearing line, stripped of the differences that are allowed: the function's
	 * own name, indentation, and comments. What is left is the row itself. */
	function skeleton(src: string): string[] {
		return src
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l.startsWith("<") || l.startsWith("${") || l.includes('class="tp-'))
			.map((l) => l.replace(/\s+/g, " "));
	}

	it("renders the same markup for every state", () => {
		expect(skeleton(uiAliasRowSource())).toEqual(skeleton(contentAliasRowSource()));
	});

	it("keeps the same hooks the click handlers match on", () => {
		for (const src of [uiAliasRowSource(), contentAliasRowSource()]) {
			expect(src).toContain('data-tp-alias="1"');
			expect(src).toContain("tp-alias-busy");
			expect(src).toContain("tp-alias-error");
		}
	});
});

// The carried-card badge is a third thing living in both renderers. Added to one only it is
// invisible until a user on a COEP page (or not on one) meets the half that was not updated,
// and the symptom is subtle: the row order still changes, with nothing saying why.
describe("the carried-card badge is in both renderers", () => {
	it("is drawn by the iframe renderer", () => {
		expect(uiSource).toContain('class="tp-badge"');
		expect(uiSource).toContain('t("usedHere")');
		expect(uiSource).toContain(".tp-badge {");
	});

	it("is drawn by the shadow renderer", () => {
		expect(itemSource).toContain('class="tp-badge"');
		expect(itemSource).toContain('t("usedHere")');
		expect(stylesSource).toContain(".tp-badge {");
	});
});

// The "new login" row (#213) lives in both renderers too, for the same reason the alias row does.
describe("the new-login row is identical in both renderers", () => {
	const rowLines = (src: string, from: string): string[] => {
		const start = src.indexOf(from);
		expect(start).toBeGreaterThan(-1);
		const end = src.indexOf("`;", start);
		return src
			.slice(start, end)
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l.startsWith("<"));
	};

	it("renders the same markup", () => {
		expect(rowLines(uiSource, "function newLoginRow(")).toEqual(
			rowLines(newLoginSource, "export const dropdownNewLogin"),
		);
	});

	it("keeps the hook the click handlers match on", () => {
		for (const src of [uiSource, newLoginSource]) expect(src).toContain('data-tp-new-login="1"');
	});
});

// The avatar initials live twice for the same reason the escaper does. A name that produces a
// broken surrogate in one renderer and a whole emoji in the other is exactly the drift this
// catches; keep the two functions byte-identical.
describe("the avatar initials are identical in both renderers", () => {
	function initialsSource(src: string): string {
		const start = src.indexOf("function initials(");
		expect(start).toBeGreaterThan(-1);
		const end = src.indexOf("\n}\n", start);
		expect(end).toBeGreaterThan(start);
		return src.slice(start, end + 3);
	}

	it("renders the same initials", () => {
		expect(initialsSource(uiSource)).toBe(initialsSource(itemSource));
	});
});

// The avatar colour is picked the same way twice, and the way the app picks it. Drifted, an entry
// would change colour between a page where the menu is an iframe and one where it falls back to the
// shadow renderer, or between the app's list and the page.
describe("the avatar colour is identical in both renderers and the app", () => {
	function fnSource(src: string, name: string): string {
		const start = src.indexOf(`function ${name}(`);
		expect(start).toBeGreaterThan(-1);
		const end = src.indexOf("\n}\n", start);
		expect(end).toBeGreaterThan(start);
		return src.slice(start, end + 3);
	}

	it("picks and draws the same colours in both renderers", () => {
		for (const name of ["iconFor", "iconTones"]) {
			expect(fnSource(uiSource, name)).toBe(fnSource(iconSource, name));
		}
		// Each stylesheet draws the tones from its own copy: the placeholder as the source spells it.
		for (const src of [uiSource, stylesSource]) {
			// biome-ignore lint/suspicious/noTemplateCurlyInString: as above.
			expect(src).toContain("${iconTones()}");
		}
	});

	it("picks the app's colour for every name", () => {
		const names = [
			"Example",
			"Example (work)",
			"GitHub",
			"github ",
			"Bank of Avalon",
			"Hydro-Québec",
			"🦊 Fox",
			"",
			"Ünïcödé",
		];
		for (const name of names) expect(iconFor(name), name).toBe(entryIconIndex(name));
	});

	it("draws each of the 64 as the app does", () => {
		const css = iconTones();
		for (const name of ["Example", "GitHub", "Proton Mail", "Steam"]) {
			const i = iconFor(name);
			const style = entryIconStyle(name) as Record<string, unknown>;
			const rule = css.match(new RegExp(`\\.tp-ic-${i} \\{([^}]*)\\}`))?.[1] ?? "";
			expect(rule).toContain(`--ic-l: ${style["--ic-l"]};`);
			expect(rule).toContain(`--ic-c: ${style["--ic-c"]};`);
			expect(rule).toContain(`--ic-h: ${style["--ic-h"]};`);
		}
		expect(css).toContain(".tp-ic-63 {");
		expect(css).not.toContain(".tp-ic-64 {");
	});
});

// The colours from Settings > Appearance are painted three times: the shadow menu and the save card
// (content/theme-colors.ts), the iframe menu and the card's username box. Drifted, one of them would
// wear the palette and its neighbour not.
describe("the shared colours are painted the same way everywhere", () => {
	/** From `marker` to the end of that declaration: a function's closing brace, or a const's. */
	function source(src: string, marker: string, end: string): string {
		const start = src.indexOf(marker);
		expect(start).toBeGreaterThan(-1);
		const stop = src.indexOf(end, start);
		expect(stop).toBeGreaterThan(start);
		return src.slice(start, stop + end.length);
	}
	const copies = [uiSource, fieldSource];

	it("maps the same palette colours to the same properties", () => {
		const tokens = (src: string) => source(src, "const COLOR_TOKENS = [", "] as const;");
		for (const src of copies) expect(tokens(src)).toBe(tokens(colorsSource));
	});

	it("paints and reads the stored value identically", () => {
		for (const fn of ["function paintColors(", "function sharedColors("]) {
			for (const src of copies) {
				expect(source(src, fn, "\n}\n")).toBe(source(colorsSource, fn, "\n}\n"));
			}
		}
	});

	it("resolves the menu's field scheme identically in both menu renderers", () => {
		const fn = "function withScheme(";
		expect(source(uiSource, fn, "\n}\n")).toBe(source(colorsSource, fn, "\n}\n"));
	});

	it("reads the key the popup writes", () => {
		for (const src of [...copies, colorsSource]) {
			expect(src).toContain('COLORS_KEY = "display.colors"');
		}
	});

	it("starts from the same Bramble colours, dark by the class it sets rather than the OS alone", () => {
		expect(uiSource).toContain(themeTokens(".tp-list"));
		expect(fieldPage).toContain(themeTokens("input"));
		for (const src of [uiSource, fieldPage, stylesSource]) {
			expect(src).not.toContain("@media (prefers-color-scheme");
		}
	});
});

// The note after a capped match list. Added to one renderer only, a user on a COEP page sees 50
// rows with no explanation, or the other sees a note with no cap.
describe("the capped-list note is in both renderers", () => {
	it("is drawn by the iframe renderer", () => {
		expect(uiSource).toContain('class="tp-more"');
		expect(uiSource).toContain('t("menuMore")');
		expect(uiSource).toContain(".tp-more {");
	});

	it("is drawn by the shadow renderer", () => {
		expect(moreSource).toContain('class="tp-more"');
		expect(moreSource).toContain('t("menuMore")');
		expect(stylesSource).toContain(".tp-more {");
	});
});

// An identity menu's last line, what a pick will send. In one renderer only, a person on the other
// picks without seeing which of their details leave.
describe("the identity Fills line is in both renderers", () => {
	it("is drawn by the iframe renderer", () => {
		expect(uiSource).toContain('class="tp-fills"');
		expect(uiSource).toContain(".tp-fills {");
	});

	it("is drawn by the shadow renderer", () => {
		expect(fillsSource).toContain('class="tp-fills"');
		expect(stylesSource).toContain(".tp-fills {");
	});
});

// The carried badge and the open action share one trailing slot and swap on hover. Without the
// slot in one renderer, that half stacks them side by side and the row's right edge moves.
describe("the trailing slot is in both renderers", () => {
	it("is drawn by the iframe renderer", () => {
		expect(uiSource).toContain('class="tp-trail"');
		expect(uiSource).toContain(".tp-trail {");
	});

	it("is drawn by the shadow renderer", () => {
		expect(itemSource).toContain('class="tp-trail"');
		expect(stylesSource).toContain(".tp-trail {");
	});

	it("keeps one monogram treatment rather than a per-entry palette", () => {
		for (const src of [uiSource, itemSource]) {
			expect(src).not.toContain("AVATAR_COLORS");
			expect(src).not.toMatch(/style="background:/);
		}
	});
});

// The built-in icons are the one thing on a row only the iframe draws. The shadow renderer sits in
// the page, whose CSP img-src could block the image and report the block to the page, and it only
// stands in on COEP pages. See docs/entry-icons.md.
describe("the built-in icon is drawn by the iframe renderer only", () => {
	it("is drawn by the iframe renderer as the app draws it", () => {
		for (const rule of [
			"background: var(--si-img) var(--si-pos) / var(--si-size) no-repeat;",
			"background: var(--si-dark-img) var(--si-dark-pos) / var(--si-dark-size) no-repeat;",
		]) {
			expect(uiSource).toContain(rule);
			expect(appTheme).toContain(rule);
		}
	});

	it("is left out of the shadow renderer", () => {
		for (const src of [itemSource, stylesSource]) expect(src).not.toContain("--si-");
	});
});
