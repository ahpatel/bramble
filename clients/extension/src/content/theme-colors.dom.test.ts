/**
 * @vitest-environment jsdom
 */
import type { SharedColors } from "@core/app/palettes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Extension storage as the popup leaves it, and the listeners a change reaches.
const h = vi.hoisted(() => ({
	stored: {} as Record<string, unknown>,
	listeners: [] as ((changes: Record<string, { newValue?: unknown }>, area: string) => void)[],
}));
vi.mock("./content-api", () => ({
	api: {
		storage: {
			local: { get: async (key: string) => ({ [key]: h.stored[key] }) },
			onChanged: { addListener: (cb: (typeof h.listeners)[number]) => h.listeners.push(cb) },
		},
	},
}));

const MOCHA: SharedColors = {
	mode: "system",
	light: {
		card: "#eff1f5",
		"card-foreground": "#4c4f69",
		"muted-foreground": "#5c5f77",
		border: "#ccd0da",
		primary: "#8839ef",
		"primary-foreground": "#eff1f5",
		destructive: "#d20f39",
	},
	dark: {
		card: "#313244",
		"card-foreground": "#cdd6f4",
		"muted-foreground": "#a6adc8",
		border: "#45475a",
		primary: "#cba6f7",
		"primary-foreground": "#1e1e2e",
		destructive: "#f38ba8",
	},
};

let osDark = false;
const box = () => document.createElement("div");
const tokens = (el: HTMLElement) =>
	Object.fromEntries(
		[
			"--tp-surface",
			"--tp-foreground",
			"--tp-muted",
			"--tp-border",
			"--tp-primary",
			"--tp-on-primary",
			"--tp-danger",
		].map((p) => [p, el.style.getPropertyValue(p)]),
	);

beforeEach(() => {
	vi.resetModules();
	osDark = false;
	h.stored = {};
	h.listeners = [];
	vi.stubGlobal("matchMedia", (query: string) => ({
		matches: query === "(prefers-color-scheme: dark)" && osDark,
		addEventListener: () => {},
	}));
});

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.innerHTML = "";
});

describe("paintColors", () => {
	it("draws a palette's dark colours under the Dark setting, whatever the OS", async () => {
		const { paintColors } = await import("./theme-colors");
		const el = box();
		paintColors(el, { ...MOCHA, mode: "dark" });
		expect(el.classList.contains("tp-dark")).toBe(true);
		expect(tokens(el)).toEqual({
			"--tp-surface": "#313244",
			"--tp-foreground": "#cdd6f4",
			"--tp-muted": "#a6adc8",
			"--tp-border": "#45475a",
			"--tp-primary": "#cba6f7",
			"--tp-on-primary": "#1e1e2e",
			"--tp-danger": "#f38ba8",
		});
	});

	it("draws light under the Light setting on a dark OS", async () => {
		const { paintColors } = await import("./theme-colors");
		osDark = true;
		const el = box();
		paintColors(el, { ...MOCHA, mode: "light" });
		expect(el.classList.contains("tp-dark")).toBe(false);
		expect(el.style.getPropertyValue("--tp-surface")).toBe("#eff1f5");
	});

	it("follows the OS under System", async () => {
		const { paintColors } = await import("./theme-colors");
		const el = box();
		paintColors(el, MOCHA);
		expect(el.classList.contains("tp-dark")).toBe(false);
		osDark = true;
		paintColors(el, MOCHA);
		expect(el.classList.contains("tp-dark")).toBe(true);
		expect(el.style.getPropertyValue("--tp-surface")).toBe("#313244");
	});

	it("leaves Bramble's own colours when there is no palette, clearing an earlier one", async () => {
		const { paintColors } = await import("./theme-colors");
		const el = box();
		paintColors(el, { ...MOCHA, mode: "light" });
		paintColors(el, { mode: "light" });
		expect(Object.values(tokens(el))).toEqual(Array(7).fill(""));
		paintColors(el, null);
		expect(el.classList.contains("tp-dark")).toBe(false);
	});

	it("takes hex colours only", async () => {
		const { paintColors } = await import("./theme-colors");
		const el = box();
		paintColors(el, {
			mode: "light",
			light: { card: "red", border: "url(x)", primary: "#12345", destructive: "#abc" },
		});
		expect(tokens(el)).toMatchObject({
			"--tp-surface": "",
			"--tp-border": "",
			"--tp-primary": "",
			"--tp-danger": "#abc",
		});
	});
});

describe("applyColors", () => {
	it("paints what the popup stored, once it arrives, and follows a change", async () => {
		h.stored["display.colors"] = { ...MOCHA, mode: "dark" };
		const { applyColors } = await import("./theme-colors");
		const el = box();
		document.body.append(el);
		applyColors(el);
		await vi.waitFor(() => expect(el.style.getPropertyValue("--tp-surface")).toBe("#313244"));

		for (const cb of h.listeners)
			cb({ "display.colors": { newValue: { mode: "light" } } }, "local");
		expect(el.classList.contains("tp-dark")).toBe(false);
		expect(el.style.getPropertyValue("--tp-surface")).toBe("");
	});

	it("keeps every open surface in step, a menu and a save card together, and forgets a closed one", async () => {
		const { applyColors } = await import("./theme-colors");
		const [menu, card, gone] = [box(), box(), box()];
		document.body.append(menu, card);
		for (const el of [menu, card, gone]) applyColors(el);
		await new Promise((r) => setTimeout(r, 0));

		for (const cb of h.listeners) cb({ "display.colors": { newValue: MOCHA } }, "local");
		for (const el of [menu, card])
			expect(el.style.getPropertyValue("--tp-surface")).toBe("#eff1f5");
		expect(gone.style.getPropertyValue("--tp-surface")).toBe("");
	});

	it("reads a value it doesn't know as Bramble's own colours", async () => {
		h.stored["display.colors"] = { mode: "sepia", light: MOCHA.light };
		const { applyColors } = await import("./theme-colors");
		const el = box();
		document.body.append(el);
		applyColors(el);
		await new Promise((r) => setTimeout(r, 0));
		expect(el.style.getPropertyValue("--tp-surface")).toBe("");
	});

	it("draws a menu in its field's scheme over the app's Theme", async () => {
		h.stored["display.colors"] = { ...MOCHA, mode: "light" };
		const { applyColors } = await import("./theme-colors");
		const darkMenu = box();
		const lightMenu = box();
		document.body.append(darkMenu, lightMenu);
		applyColors(darkMenu, "dark");
		applyColors(lightMenu, "light");
		await vi.waitFor(() => expect(darkMenu.style.getPropertyValue("--tp-surface")).toBe("#313244"));
		expect(darkMenu.classList.contains("tp-dark")).toBe(true);
		expect(lightMenu.classList.contains("tp-dark")).toBe(false);
		expect(lightMenu.style.getPropertyValue("--tp-surface")).toBe("#eff1f5");
	});

	it("keeps a menu's field scheme when the app's Theme changes underneath it", async () => {
		h.stored["display.colors"] = { ...MOCHA, mode: "dark" };
		const { applyColors } = await import("./theme-colors");
		const menu = box();
		const card = box();
		document.body.append(menu, card);
		applyColors(menu, "light");
		applyColors(card);
		await vi.waitFor(() => expect(menu.style.getPropertyValue("--tp-surface")).toBe("#eff1f5"));

		// The app switches to Light. The save card follows; the menu keeps the field's light scheme.
		for (const cb of h.listeners) cb({ "display.colors": { newValue: MOCHA } }, "local");
		expect(menu.classList.contains("tp-dark")).toBe(false);
		expect(menu.style.getPropertyValue("--tp-surface")).toBe("#eff1f5");
		expect(card.classList.contains("tp-dark")).toBe(false);
		expect(card.style.getPropertyValue("--tp-surface")).toBe("#eff1f5");
	});
});
