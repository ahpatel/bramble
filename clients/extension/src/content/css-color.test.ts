import { describe, expect, it } from "vitest";
import { isLightColor, luminance, over, parseColor } from "./css-color";

describe("parseColor", () => {
	it("reads the forms computed style produces", () => {
		expect(parseColor("rgb(255, 255, 255)")).toEqual({ r: 255, g: 255, b: 255, a: 1 });
		expect(parseColor("rgba(10, 20, 30, 0.5)")).toEqual({ r: 10, g: 20, b: 30, a: 0.5 });
		expect(parseColor("#0f0")).toEqual({ r: 0, g: 255, b: 0, a: 1 });
		expect(parseColor("#10203080")).toEqual({ r: 16, g: 32, b: 48, a: 128 / 255 });
	});

	it("reads modern colour spaces straight from the string, with alpha", () => {
		const grey = parseColor("oklch(0.97 0 0)")!;
		expect(grey.r).toBeCloseTo(245, 0);
		expect(grey.g).toBeCloseTo(245, 0);
		expect(grey.b).toBeCloseTo(245, 0);
		expect(grey.a).toBe(1);
		expect(parseColor("oklch(0.97 0 0 / 0.5)")!.a).toBe(0.5);

		const red = parseColor("color(srgb 1 0 0 / 50%)")!;
		expect(red.r).toBeCloseTo(255, 0);
		expect(red.g).toBeCloseTo(0, 0);
		expect(red.b).toBeCloseTo(0, 0);
		expect(red.a).toBe(0.5);

		const dark = parseColor("color(srgb-linear 0.05 0.05 0.05)")!;
		expect(dark.r).toBeCloseTo(63, 0);
		expect(dark.a).toBe(1);
	});

	it("treats transparent as a zero-alpha colour and rejects non-colours", () => {
		expect(parseColor("transparent")).toEqual({ r: 0, g: 0, b: 0, a: 0 });
		expect(parseColor("url(https://example.com/x.png)")).toBeNull();
		expect(parseColor("inherit")).toBeNull();
		expect(parseColor("oklch(bright 0 0)")).toBeNull();
	});
});

describe("luminance", () => {
	it("is the WCAG relative luminance of the colour", () => {
		expect(luminance(parseColor("rgb(255, 255, 255)")!)).toBeCloseTo(1, 5);
		expect(luminance(parseColor("rgb(0, 0, 0)")!)).toBe(0);
		// Red: black contrasts more than white. Blue: white contrasts more.
		expect(luminance(parseColor("rgb(255, 0, 0)")!)).toBeCloseTo(0.2126, 4);
		expect(luminance(parseColor("rgb(0, 0, 255)")!)).toBeCloseTo(0.0722, 4);
	});

	it("uses one light/dark cutoff for ink and menus", () => {
		expect(isLightColor(parseColor("rgb(255, 0, 0)")!)).toBe(true);
		expect(isLightColor(parseColor("rgb(0, 0, 255)")!)).toBe(false);
		expect(isLightColor(parseColor("oklch(0.97 0 0)")!)).toBe(true);
		expect(isLightColor(parseColor("oklch(0.205 0 0)")!)).toBe(false);
	});
});

describe("over", () => {
	it("composites a translucent layer over the one beneath it", () => {
		expect(over({ r: 0, g: 0, b: 0, a: 0.5 }, { r: 255, g: 255, b: 255, a: 1 })).toEqual({
			r: 127.5,
			g: 127.5,
			b: 127.5,
			a: 1,
		});
		expect(over({ r: 0, g: 0, b: 0, a: 0.5 }, { r: 0, g: 0, b: 0, a: 0 })).toEqual({
			r: 0,
			g: 0,
			b: 0,
			a: 0.5,
		});
	});
});
