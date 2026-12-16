/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { menuSchemeFor, resetMenuSchemeCacheForTest } from "./menu-scheme";

beforeEach(() => {
	resetMenuSchemeCacheForTest();
	document.body.innerHTML = "";
	document.body.style.background = "";
	document.documentElement.style.background = "";
	document.documentElement.style.colorScheme = "";
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("menuSchemeFor", () => {
	function field(): HTMLInputElement {
		const input = document.createElement("input");
		document.body.append(input);
		return input;
	}

	it("reads a light field as light, even under a dark page", () => {
		document.body.style.background = "rgb(20, 20, 20)";
		const input = field();
		input.style.background = "rgb(255, 255, 255)";
		expect(menuSchemeFor(input)).toBe("light");
	});

	it("reads a dark field as dark, even under a light page", () => {
		document.body.style.background = "rgb(255, 255, 255)";
		const input = field();
		input.style.background = "rgb(20, 20, 20)";
		expect(menuSchemeFor(input)).toBe("dark");
	});

	it("walks through a transparent field to the ancestor that paints", () => {
		document.body.style.background = "rgb(18, 20, 24)";
		const input = field();
		input.style.background = "transparent";
		expect(menuSchemeFor(input)).toBe("dark");
	});

	it("composites a translucent modal over the page", () => {
		document.body.style.background = "rgb(255, 255, 255)";
		const modal = document.createElement("div");
		modal.style.background = "rgba(0, 0, 0, 0.8)";
		const input = document.createElement("input");
		input.style.background = "transparent";
		modal.append(input);
		document.body.append(modal);
		expect(menuSchemeFor(input)).toBe("dark");
	});

	it("lets the declared scheme decide when a background image hides the colour", () => {
		const input = field();
		vi.spyOn(window, "getComputedStyle").mockImplementation(
			(el: Element) =>
				({
					backgroundColor: "rgb(255, 255, 255)",
					backgroundImage: el === input ? "url(hero.png)" : "none",
					colorScheme: el === input ? "dark" : "normal",
				}) as CSSStyleDeclaration,
		);
		expect(menuSchemeFor(input)).toBe("dark");
	});

	it("leaves a background image with no declared scheme to the app's Theme", () => {
		const input = field();
		vi.spyOn(window, "getComputedStyle").mockImplementation(
			(el: Element) =>
				({
					backgroundColor: "rgba(0, 0, 0, 0)",
					backgroundImage: el === input ? "linear-gradient(red, blue)" : "none",
					colorScheme: "normal",
				}) as CSSStyleDeclaration,
		);
		expect(menuSchemeFor(input)).toBeUndefined();
	});

	it("walks out of a shadow root to the page background", () => {
		document.body.style.background = "rgb(18, 20, 24)";
		const host = document.createElement("div");
		document.body.append(host);
		const input = document.createElement("input");
		host.attachShadow({ mode: "open" }).append(input);
		expect(menuSchemeFor(input)).toBe("dark");
	});

	it("uses the declared colour scheme when nothing paints", () => {
		const input = field();
		vi.spyOn(window, "getComputedStyle").mockImplementation(
			(el: Element) =>
				({
					backgroundColor: "rgba(0, 0, 0, 0)",
					colorScheme: el === input ? "dark" : "normal",
				}) as CSSStyleDeclaration,
		);
		expect(menuSchemeFor(input)).toBe("dark");
	});

	it("leaves the choice to the app when the site supports both schemes", () => {
		const input = field();
		vi.spyOn(window, "getComputedStyle").mockImplementation(
			(el: Element) =>
				({
					backgroundColor: "rgba(0, 0, 0, 0)",
					colorScheme: el === input ? "light dark" : "normal",
				}) as CSSStyleDeclaration,
		);
		expect(menuSchemeFor(input)).toBeUndefined();
	});

	it("falls back to light when the top page says nothing at all", () => {
		const input = field();
		expect(menuSchemeFor(input)).toBe("light");
	});

	it("walks past deeply nested wrappers to the page background", () => {
		document.body.style.background = "rgb(18, 20, 24)";
		let parent: HTMLElement = document.body;
		for (let i = 0; i < 40; i++) {
			const wrapper = document.createElement("div");
			parent.append(wrapper);
			parent = wrapper;
		}
		const input = document.createElement("input");
		parent.append(input);
		expect(menuSchemeFor(input)).toBe("dark");
	});

	it("treats a deeply nested field on a plain top page as light", () => {
		let parent: HTMLElement = document.body;
		for (let i = 0; i < 40; i++) {
			const wrapper = document.createElement("div");
			parent.append(wrapper);
			parent = wrapper;
		}
		const input = document.createElement("input");
		parent.append(input);
		expect(menuSchemeFor(input)).toBe("light");
	});

	it("leaves a transparent field in a frame to the app's Theme", () => {
		// A payment iframe cannot see the dark page behind it, so its blank surface is no signal.
		const iframe = document.createElement("iframe");
		document.body.append(iframe);
		const doc = iframe.contentDocument!;
		const input = doc.createElement("input");
		doc.body.append(input);
		expect(menuSchemeFor(input)).toBeUndefined();
	});

	it("caches the field's answer briefly, then re-reads a changed field", () => {
		const input = field();
		input.style.background = "rgb(255, 255, 255)";
		expect(menuSchemeFor(input)).toBe("light");
		input.style.background = "rgb(20, 20, 20)";
		// The cache is what keeps a render from reading computed style on every keystroke.
		expect(menuSchemeFor(input)).toBe("light");
		resetMenuSchemeCacheForTest();
		expect(menuSchemeFor(input)).toBe("dark");
	});
});
