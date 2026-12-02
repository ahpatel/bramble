/** @vitest-environment happy-dom */
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { DisplaySettings } from "../../adapters/shell";
import { type Platform, PlatformProvider } from "../../context/PlatformContext";
import { DisplayProvider } from "./useDisplay";

// docs/display-accessibility.md: the Text size setting, and the OS's text size under "System".

const scale = () => document.documentElement.style.getPropertyValue("--text-scale");

function mount(platform: { shell: object; target?: Platform["target"] }) {
	return render(
		<PlatformProvider platform={platform as unknown as Platform}>
			<DisplayProvider>
				<p>text</p>
			</DisplayProvider>
		</PlatformProvider>,
	);
}

afterEach(() => {
	cleanup();
	localStorage.clear();
});

it("paints at the size the OS last reported, then follows the OS as it changes", () => {
	localStorage.setItem("vault-display-system", JSON.stringify({ textScale: 1.5 }));
	let report: (s: DisplaySettings) => void = () => {};
	const seen: string[] = [];
	mount({
		shell: {
			onDisplaySettings(cb: (s: DisplaySettings) => void) {
				// What the first frame was painted at, before the OS has answered.
				seen.push(scale());
				report = cb;
				return () => {};
			},
		},
	});
	expect(seen).toEqual(["1.5"]);

	act(() => report({ textScale: 2.35 }));
	expect(scale()).toBe("2.35");
	expect(JSON.parse(localStorage.getItem("vault-display-system") ?? "{}").textScale).toBe(2.35);
});

it("keeps a chosen size whatever the OS says", () => {
	localStorage.setItem("vault-text-size", "1.3");
	let report: (s: DisplaySettings) => void = () => {};
	mount({
		shell: {
			onDisplaySettings(cb: (s: DisplaySettings) => void) {
				report = cb;
				return () => {};
			},
		},
	});
	act(() => report({ textScale: 3 }));
	expect(scale()).toBe("1.3");
});

it("follows a size chosen in another window of the app", () => {
	mount({ shell: {} });
	expect(scale()).toBe("1");
	act(() => {
		localStorage.setItem("vault-text-size", "2.5");
		window.dispatchEvent(new StorageEvent("storage", { key: "vault-text-size" }));
	});
	expect(scale()).toBe("2.5");
});

it("steps the size with Ctrl or Cmd and plus, minus and 0 on the desktop", () => {
	mount({ shell: {}, target: "desktop" });
	fireEvent.keyDown(window, { key: "=", ctrlKey: true });
	expect(scale()).toBe("1.15");
	fireEvent.keyDown(window, { key: "+", metaKey: true });
	expect(scale()).toBe("1.3");
	fireEvent.keyDown(window, { key: "-", ctrlKey: true });
	expect(scale()).toBe("1.15");
	expect(localStorage.getItem("vault-text-size")).toBe("1.15");
	fireEvent.keyDown(window, { key: "0", ctrlKey: true });
	expect(scale()).toBe("1");
	expect(localStorage.getItem("vault-text-size")).toBeNull();
});

it("leaves the keys to the browser in the extension", () => {
	mount({ shell: {}, target: "chromium" });
	fireEvent.keyDown(window, { key: "=", ctrlKey: true });
	expect(scale()).toBe("1");
});

it("marks the page for the OS's bold text and contrast, and for Increase contrast set on", () => {
	let report: (s: DisplaySettings) => void = () => {};
	mount({
		shell: {
			onDisplaySettings(cb: (s: DisplaySettings) => void) {
				report = cb;
				return () => {};
			},
		},
	});
	const root = document.documentElement;
	expect(root.hasAttribute("data-bold-text")).toBe(false);
	act(() => report({ textScale: 1, boldText: true, increaseContrast: true }));
	expect(root.hasAttribute("data-bold-text")).toBe(true);
	expect(root.hasAttribute("data-contrast-more")).toBe(true);
	act(() => report({ textScale: 1 }));
	expect(root.hasAttribute("data-contrast-more")).toBe(false);
	act(() => {
		localStorage.setItem("vault-contrast", "on");
		window.dispatchEvent(new StorageEvent("storage", { key: "vault-contrast" }));
	});
	expect(root.hasAttribute("data-contrast-more")).toBe(true);
});
