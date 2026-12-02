/** @vitest-environment happy-dom */
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type Platform, PlatformProvider } from "../../../../context/PlatformContext";
import { DisplayProvider } from "../../../hooks/useDisplay";
import { ThemeProvider } from "../../../hooks/useTheme";
import { AppearanceSection } from "./AppearanceSection";

// #163: the UI language, chosen apart from the device's.

const h = vi.hoisted(() => ({
	activated: [] as string[],
	update: vi.fn(async () => {}),
}));
vi.mock("../../../../i18n", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../../../i18n")>()),
	activateLocale: async (locale: string) => void h.activated.push(locale),
	systemLocaleTag: () => "de-DE",
}));
vi.mock("../../../../hooks/usePrefs", () => ({
	usePrefs: () => ({
		prefs: { autofillDensity: "comfortable" },
		loaded: true,
		update: h.update,
	}),
	isAutofillDensity: (value: unknown) => value === "compact" || value === "comfortable",
}));

const platform = { target: "chromium", shell: {} } as unknown as Platform;

function mount(withPlatform = platform) {
	return render(
		<I18nProvider i18n={i18n}>
			<PlatformProvider platform={withPlatform}>
				<DisplayProvider>
					<ThemeProvider>
						<AppearanceSection />
					</ThemeProvider>
				</DisplayProvider>
			</PlatformProvider>
		</I18nProvider>,
	);
}
const language = () => screen.getByLabelText("Language") as HTMLSelectElement;

beforeAll(() => {
	i18n.load("en", {});
	i18n.activate("en");
	window.matchMedia = (() => ({
		matches: false,
		addEventListener: () => {},
		removeEventListener: () => {},
	})) as unknown as typeof window.matchMedia;
});
afterEach(() => {
	cleanup();
	localStorage.clear();
	h.activated = [];
	h.update.mockClear();
});

describe("AppearanceSection language", () => {
	it("follows the system until one is chosen, and lists each language by its own name", () => {
		mount();
		expect(language().value).toBe("system");
		const names = Array.from(language().options).map((o) => o.textContent);
		expect(names).toContain("Deutsch");
		expect(names).toContain("Français");
	});

	it("switches at once and keeps the choice", () => {
		mount();
		fireEvent.change(language(), { target: { value: "fr" } });
		expect(h.activated).toEqual(["fr"]);
		cleanup();
		mount();
		expect(language().value).toBe("fr");
	});

	it("goes back to the device's language for System", () => {
		localStorage.setItem("bramble-language", "fr");
		mount();
		fireEvent.change(language(), { target: { value: "system" } });
		expect(h.activated).toEqual(["de"]);
		expect(localStorage.getItem("bramble-language")).toBeNull();
	});
});

describe("AppearanceSection autofill menu rows", () => {
	it("shows the row setting with comfortable as the default", () => {
		mount();
		const rows = screen.getByLabelText("Rows") as HTMLSelectElement;
		expect(rows.value).toBe("comfortable");

		fireEvent.change(rows, { target: { value: "compact" } });
		expect(h.update).toHaveBeenCalledWith("autofillDensity", "compact");
	});
});

describe("AppearanceSection text size", () => {
	const size = () => screen.getByLabelText("Size") as HTMLSelectElement;
	const scale = () => document.documentElement.style.getPropertyValue("--text-scale");

	it("follows the system, saying how large that is, until a size is chosen", () => {
		const onDisplaySettings = (report: (s: { textScale: number }) => void) => {
			report({ textScale: 1.35 });
			return () => {};
		};
		mount({ shell: { onDisplaySettings } } as unknown as Platform);
		expect(size().value).toBe("system");
		expect(size().options[0]?.textContent).toBe("System (135%)");
		expect(scale()).toBe("1.35");

		fireEvent.change(size(), { target: { value: "2" } });
		expect(scale()).toBe("2");
		expect(localStorage.getItem("vault-text-size")).toBe("2");

		fireEvent.change(size(), { target: { value: "system" } });
		expect(scale()).toBe("1.35");
		expect(localStorage.getItem("vault-text-size")).toBeNull();
	});
});
