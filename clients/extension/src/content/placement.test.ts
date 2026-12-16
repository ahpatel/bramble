import { describe, expect, it } from "vitest";
import {
	centeredLeft,
	flipsAbove,
	MAX_MENU_HEIGHT,
	MIN_MENU_HEIGHT,
	maxMenuHeight,
	pickerWidth,
	relayWidth,
} from "./placement";

describe("flipsAbove", () => {
	it("stays below while the menu fits under the field", () => {
		expect(flipsAbove(200, 300, 200)).toBe(false);
	});

	it("flips when there is no room below but plenty above", () => {
		expect(flipsAbove(200, 100, 500)).toBe(true);
	});

	it("flips only when above is genuinely better, never on a tie", () => {
		expect(flipsAbove(200, 100, 100)).toBe(false);
		expect(flipsAbove(200, 100, 101)).toBe(true);
	});

	it("stays below while the menu's height is still unknown", () => {
		// The iframe reports 0 tall until its first paint; flipping on that would bounce.
		expect(flipsAbove(0, 10, 500)).toBe(false);
	});

	it("stays below when the menu is taller than both gaps", () => {
		// The cap and the inner scroll handle this case; flipping would not help either side.
		expect(flipsAbove(400, 150, 120)).toBe(false);
	});
});

describe("maxMenuHeight", () => {
	it("never exceeds the design cap, however tall the viewport", () => {
		expect(maxMenuHeight(2000, 2000)).toBe(MAX_MENU_HEIGHT);
	});

	it("grows the cap with the text size, so larger text shows the same rows", () => {
		expect(maxMenuHeight(2000, 2000, 2)).toBe(MAX_MENU_HEIGHT * 2);
		// Still held to the gap around the field.
		expect(maxMenuHeight(500, 100, 2)).toBe(492);
	});

	it("uses the larger gap when the menu does not fit on either side", () => {
		// A short viewport: 150px below, 120 above. The menu stays below but is capped to the
		// better gap instead of clipping at its full height.
		expect(maxMenuHeight(150, 120)).toBe(142);
		expect(maxMenuHeight(120, 150)).toBe(142);
	});

	it("leaves room for the gap between the field and the menu", () => {
		expect(maxMenuHeight(300, 20)).toBe(292);
	});

	it("floors at a usable menu even when both gaps are tiny", () => {
		expect(maxMenuHeight(20, 10)).toBe(MIN_MENU_HEIGHT);
		expect(maxMenuHeight(0, 0)).toBe(MIN_MENU_HEIGHT);
	});
});

describe("pickerWidth", () => {
	it("matches the field between the floor and the cap", () => {
		expect(pickerWidth(360, true, 900)).toBe(360);
		expect(pickerWidth(360, false, 900)).toBe(360);
	});

	it("floors a narrow field and caps a wide one", () => {
		expect(pickerWidth(120, true, 900)).toBe(280);
		expect(pickerWidth(120, false, 900)).toBe(300);
		expect(pickerWidth(900, true, 2000)).toBe(400);
		expect(pickerWidth(900, false, 2000)).toBe(440);
	});

	it("never exceeds the viewport, even at 200% zoom on a 320px screen", () => {
		// 320px screen at 200% zoom = 160 CSS px; the compact floor must yield to 152px.
		expect(pickerWidth(280, true, 160)).toBe(152);
		expect(pickerWidth(280, true, 320)).toBe(280);
	});

	it("keeps the relayed width inside the viewport too", () => {
		expect(relayWidth(360, 900)).toBe(360);
		expect(relayWidth(120, 900)).toBe(300);
		expect(relayWidth(900, 2000)).toBe(440);
		expect(relayWidth(300, 160)).toBe(152);
	});
});

describe("centeredLeft", () => {
	it("centers a wider menu under a narrow field", () => {
		// 100 + 120 - 150 = 70: 30px of menu on each side of the 240px field.
		expect(centeredLeft(100, 240, 300, 900)).toBe(70);
	});

	it("centers a narrower menu under a wide field", () => {
		// 100 + 240 - 220 = 120: 20px inset on each side of the 480px field.
		expect(centeredLeft(100, 480, 440, 900)).toBe(120);
	});

	it("is the field's own left when the widths match", () => {
		expect(centeredLeft(40, 320, 320, 900)).toBe(40);
	});

	it("shifts back inside the viewport at either edge", () => {
		expect(centeredLeft(0, 240, 300, 900)).toBe(0);
		expect(centeredLeft(800, 100, 300, 900)).toBe(600);
	});

	it("keeps a 200% zoom menu inside a 320px viewport", () => {
		// 160 CSS px viewport, a 120px field, the 152px compact menu: -6 clamps to 0.
		expect(centeredLeft(10, 120, 152, 160)).toBe(0);
	});
});
