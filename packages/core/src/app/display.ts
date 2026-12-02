// How Bramble draws for the person reading it: the text size, and the OS's contrast, bold text and
// transparency settings. See docs/display-accessibility.md. Device settings like the theme: they
// apply before unlock, so they live in localStorage and are never synced.

import type { DisplaySettings } from "../adapters/shell";

/** The sizes offered besides "System". Few and coarse on purpose: the extension's in-page UI
 * follows the setting, and a page can measure it there. */
export const TEXT_SIZE_STEPS = [0.85, 1, 1.15, 1.3, 1.5, 1.75, 2, 2.5, 3.1] as const;
const MAX_STEP: number = TEXT_SIZE_STEPS[TEXT_SIZE_STEPS.length - 1] ?? 1;

/** "system" follows the OS (or the browser's font size); a number is a step the user chose. */
export type TextSize = "system" | number;

/** "system" follows the OS; "on" asks for more contrast whatever the OS says. */
export type ContrastSetting = "system" | "on";

export const TEXT_SIZE_KEY = "vault-text-size";
export const CONTRAST_KEY = "vault-contrast";
/** The last display settings the OS reported, so the next launch paints with them before the OS
 * answers again. */
export const SYSTEM_KEY = "vault-display-system";

// iOS's largest accessibility size is 3.12; nothing real is smaller than about 0.8.
const MIN = 0.75;
const MAX = 3.5;

export function clampScale(scale: number): number {
	if (!Number.isFinite(scale) || scale <= 0) return 1;
	return Math.round(Math.min(MAX, Math.max(MIN, scale)) * 100) / 100;
}

export function readTextSize(): TextSize {
	const stored = Number(localStorage.getItem(TEXT_SIZE_KEY));
	return (TEXT_SIZE_STEPS as readonly number[]).includes(stored) ? stored : "system";
}

export function writeTextSize(size: TextSize): void {
	if (size === "system") localStorage.removeItem(TEXT_SIZE_KEY);
	else localStorage.setItem(TEXT_SIZE_KEY, String(size));
}

export function readContrast(): ContrastSetting {
	return localStorage.getItem(CONTRAST_KEY) === "on" ? "on" : "system";
}

export function writeContrast(setting: ContrastSetting): void {
	if (setting === "system") localStorage.removeItem(CONTRAST_KEY);
	else localStorage.setItem(CONTRAST_KEY, setting);
}

/** The browser's default font size against the 16px everyone else assumes (Chrome: Settings,
 * Appearance, Font size). The only system text size an extension can see. */
export function browserTextScale(): number {
	const probe = document.createElement("div");
	probe.style.cssText = "position:absolute;visibility:hidden;font-size:medium";
	document.documentElement.append(probe);
	const px = Number.parseFloat(getComputedStyle(probe).fontSize);
	probe.remove();
	return clampScale(px / 16);
}

/** What the OS last said, or what the browser says when nothing has. */
export function readSystemDisplay(): DisplaySettings {
	try {
		const cached = JSON.parse(localStorage.getItem(SYSTEM_KEY) ?? "null") as DisplaySettings | null;
		if (cached && typeof cached.textScale === "number") {
			return { ...cached, textScale: clampScale(cached.textScale) };
		}
	} catch {
		// Unreadable: as if never written.
	}
	return { textScale: browserTextScale() };
}

export function cacheSystemDisplay(settings: DisplaySettings): void {
	localStorage.setItem(
		SYSTEM_KEY,
		JSON.stringify({ ...settings, textScale: clampScale(settings.textScale) }),
	);
}

/** Above the default size, where a name cut off with an ellipsis is a name someone can't read. */
export function isTextLarge(scale: number): boolean {
	return scale > 1.05;
}

/** What the page is drawn with, as the attributes and variable styles/theme.css reads. */
export interface DisplayState {
	scale: number;
	contrastMore: boolean;
	boldText: boolean;
	reduceTransparency: boolean;
	reduceMotion: boolean;
}

export function applyDisplay(state: DisplayState): void {
	const root = document.documentElement;
	root.style.setProperty("--text-scale", String(clampScale(state.scale)));
	root.toggleAttribute("data-text-large", isTextLarge(state.scale));
	root.toggleAttribute("data-contrast-more", state.contrastMore);
	root.toggleAttribute("data-bold-text", state.boldText);
	root.toggleAttribute("data-reduce-transparency", state.reduceTransparency);
	root.toggleAttribute("data-reduce-motion", state.reduceMotion);
}

const matches = (query: string) =>
	typeof window.matchMedia === "function" && window.matchMedia(query).matches;

/** Whether to skip motion a script makes itself, such as a smooth scroll: CSS covers the rest. */
export function reducedMotion(): boolean {
	return (
		document.documentElement.hasAttribute("data-reduce-motion") ||
		matches("(prefers-reduced-motion: reduce)")
	);
}

/** The display state from the settings and the system, as both stand now. */
export function resolveDisplay(
	textSize: TextSize,
	contrast: ContrastSetting,
	system: DisplaySettings,
): DisplayState {
	return {
		scale: textSize === "system" ? system.textScale : textSize,
		contrastMore:
			contrast === "on" || !!system.increaseContrast || matches("(prefers-contrast: more)"),
		boldText: !!system.boldText,
		reduceTransparency:
			!!system.reduceTransparency || matches("(prefers-reduced-transparency: reduce)"),
		reduceMotion: !!system.reduceMotion || matches("(prefers-reduced-motion: reduce)"),
	};
}

/** The setting after Ctrl/Cmd with plus (1), minus (-1) or 0 (back to System), from the size now
 * showing. */
export function stepTextSize(current: number, direction: 1 | -1 | 0): TextSize {
	if (direction === 0) return "system";
	if (direction === 1) return TEXT_SIZE_STEPS.find((s) => s > current + 0.001) ?? MAX_STEP;
	return [...TEXT_SIZE_STEPS].reverse().find((s) => s < current - 0.001) ?? TEXT_SIZE_STEPS[0];
}

/** For a window with no DisplayProvider (the desktop's Quick Access): apply the settings now, and
 * again whenever another window of the app changes them or learns new system ones. */
export function followDisplay(): () => void {
	const apply = () =>
		applyDisplay(resolveDisplay(readTextSize(), readContrast(), readSystemDisplay()));
	apply();
	const onStorage = (e: StorageEvent) => {
		if (e.key === null || [TEXT_SIZE_KEY, CONTRAST_KEY, SYSTEM_KEY].includes(e.key)) apply();
	};
	window.addEventListener("storage", onStorage);
	return () => window.removeEventListener("storage", onStorage);
}
