/** @vitest-environment happy-dom */
import { afterEach, describe, expect, it } from "vitest";
import {
	applyDisplay,
	clampScale,
	readSystemDisplay,
	readTextSize,
	resolveDisplay,
	stepTextSize,
	TEXT_SIZE_STEPS,
	writeTextSize,
} from "./display";

afterEach(() => localStorage.clear());

describe("the Text size setting", () => {
	it("is System until a step is chosen, and back to System when cleared", () => {
		expect(readTextSize()).toBe("system");
		writeTextSize(2);
		expect(readTextSize()).toBe(2);
		writeTextSize("system");
		expect(readTextSize()).toBe("system");
	});

	it("reads anything but a step it offers as System", () => {
		for (const stored of ["1.4", "abc", "0", "-2", "99"]) {
			localStorage.setItem("vault-text-size", stored);
			expect(readTextSize()).toBe("system");
		}
	});
});

describe("stepTextSize, for Ctrl/Cmd with plus, minus and 0", () => {
	it("moves to the next step up or down from the size showing", () => {
		expect(stepTextSize(1, 1)).toBe(1.15);
		expect(stepTextSize(1, -1)).toBe(0.85);
		// A system size between two steps goes to the nearer one in that direction.
		expect(stepTextSize(1.35, 1)).toBe(1.5);
		expect(stepTextSize(1.35, -1)).toBe(1.3);
	});

	it("stops at either end, and 0 goes back to System", () => {
		const last = TEXT_SIZE_STEPS[TEXT_SIZE_STEPS.length - 1] ?? 0;
		expect(stepTextSize(last, 1)).toBe(last);
		expect(stepTextSize(3.12, 1)).toBe(last);
		expect(stepTextSize(0.85, -1)).toBe(0.85);
		expect(stepTextSize(2, 0)).toBe("system");
	});
});

describe("applyDisplay", () => {
	const off = {
		contrastMore: false,
		boldText: false,
		reduceTransparency: false,
		reduceMotion: false,
	};

	it("sets the scale, and marks the page as large text only above the default", () => {
		const root = document.documentElement;
		applyDisplay({ ...off, scale: 1 });
		expect(root.style.getPropertyValue("--text-scale")).toBe("1");
		expect(root.hasAttribute("data-text-large")).toBe(false);
		applyDisplay({ ...off, scale: 1.3 });
		expect(root.style.getPropertyValue("--text-scale")).toBe("1.3");
		expect(root.hasAttribute("data-text-large")).toBe(true);
		applyDisplay({ ...off, scale: 0.85 });
		expect(root.hasAttribute("data-text-large")).toBe(false);
	});

	it("marks each OS setting the page follows", () => {
		const root = document.documentElement;
		applyDisplay({
			scale: 1,
			contrastMore: true,
			boldText: true,
			reduceTransparency: true,
			reduceMotion: true,
		});
		expect(root.hasAttribute("data-contrast-more")).toBe(true);
		expect(root.hasAttribute("data-bold-text")).toBe(true);
		expect(root.hasAttribute("data-reduce-transparency")).toBe(true);
		expect(root.hasAttribute("data-reduce-motion")).toBe(true);
		applyDisplay({ ...off, scale: 1 });
		expect(root.hasAttribute("data-contrast-more")).toBe(false);
		expect(root.hasAttribute("data-bold-text")).toBe(false);
		expect(root.hasAttribute("data-reduce-transparency")).toBe(false);
		expect(root.hasAttribute("data-reduce-motion")).toBe(false);
	});

	it("keeps an OS value it can't use within bounds", () => {
		expect(clampScale(Number.NaN)).toBe(1);
		expect(clampScale(0)).toBe(1);
		expect(clampScale(9)).toBe(3.5);
		expect(clampScale(0.5)).toBe(0.75);
		expect(clampScale(1.3456)).toBe(1.35);
	});
});

describe("resolveDisplay", () => {
	it("takes a chosen size over the system's, and contrast from either", () => {
		const system = { textScale: 1.4, increaseContrast: false, boldText: true };
		expect(resolveDisplay("system", "system", system)).toMatchObject({
			scale: 1.4,
			contrastMore: false,
			boldText: true,
		});
		expect(resolveDisplay(2, "on", system)).toMatchObject({ scale: 2, contrastMore: true });
		expect(
			resolveDisplay("system", "system", { ...system, increaseContrast: true }).contrastMore,
		).toBe(true);
	});

	it("reduces motion when the OS says so, where the webview's query wouldn't follow it", () => {
		expect(resolveDisplay("system", "system", { textScale: 1 }).reduceMotion).toBe(false);
		expect(
			resolveDisplay("system", "system", { textScale: 1, reduceMotion: true }).reduceMotion,
		).toBe(true);
	});

	it("reads back what the OS last said, and survives a garbled cache", () => {
		localStorage.setItem(
			"vault-display-system",
			JSON.stringify({ textScale: 2.2, boldText: true }),
		);
		expect(readSystemDisplay()).toEqual({ textScale: 2.2, boldText: true });
		localStorage.setItem("vault-display-system", "{not json");
		expect(readSystemDisplay().textScale).toBe(1);
	});
});
