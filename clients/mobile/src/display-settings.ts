import { registerPlugin } from "@capacitor/core";
import type { DisplaySettings } from "@core/index";

// The OS text size, Bold Text and contrast, from DisplaySettings.swift and
// DisplaySettingsPlugin.kt. See docs/display-accessibility.md.
interface DisplaySettingsPlugin {
	get(): Promise<DisplaySettings>;
	setTextSize(options: { step: number | null }): Promise<void>;
	addListener(
		event: "change",
		cb: (settings: DisplaySettings) => void,
	): Promise<{ remove: () => Promise<void> }>;
}

const Native = registerPlugin<DisplaySettingsPlugin>("DisplaySettings");

export function onDisplaySettings(cb: (settings: DisplaySettings) => void): () => void {
	let live = true;
	// A build without the plugin (the web preview) rejects both; the app then keeps the browser's
	// own size.
	Native.get().then(
		(settings) => {
			if (live) cb(settings);
		},
		() => {},
	);
	const sub = Native.addListener("change", (settings) => {
		if (live) cb(settings);
	});
	sub.catch(() => {});
	return () => {
		live = false;
		void sub.then((h) => h.remove()).catch(() => {});
	};
}

/** Settings' Text size for the AutoFill sheet and the Android unlock screen: a step, or null for
 * System. */
export function shareTextSize(step: number | null): void {
	Native.setTextSize({ step }).catch(() => {});
}
