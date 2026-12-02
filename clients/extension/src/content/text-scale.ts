import { api } from "./content-api";

// Settings' Text size on the UI Bramble draws over pages: the picker's fallback and the save card
// (docs/display-accessibility.md). A step chosen in Settings comes from storage, where the popup
// leaves it. System is the browser's font size, which any page can read for itself, so following it
// tells a page nothing new. A page can still measure Bramble's UI and so tell an explicit step,
// which is why the steps are few.

export const TEXT_SIZE_KEY = "display.textSize";

let chosen: number | null = null;
/** The browser's font size against 16px, as last measured in one of our shadow roots. */
let browser = 1;
let watching = false;

const valid = (value: unknown): number | null =>
	typeof value === "number" && value > 0 && value <= 3.5 ? value : null;

/** Start following the setting. Once per content script; later calls do nothing. */
export function watchTextScale(): void {
	if (watching) return;
	watching = true;
	// Never in the way of the picker: an extension reloaded under the page has no storage left.
	try {
		api.storage.local
			.get(TEXT_SIZE_KEY)
			.then((stored) => {
				chosen = valid(stored[TEXT_SIZE_KEY]);
			})
			.catch(() => {});
		api.storage.onChanged.addListener((changes, area) => {
			if (area === "local" && TEXT_SIZE_KEY in changes) {
				chosen = valid(changes[TEXT_SIZE_KEY]?.newValue);
			}
		});
	} catch {
		// The browser's font size it is, then.
	}
}

/** The scale for UI inside `shadow`, measured there so the page's DOM is never touched: the chosen
 * step, else the browser's font size against 16px. */
export function textScaleIn(shadow: ShadowRoot): number {
	if (chosen !== null) return chosen;
	const probe = document.createElement("div");
	probe.style.cssText = "position:absolute;visibility:hidden;font-size:medium";
	shadow.append(probe);
	const px = Number.parseFloat(getComputedStyle(probe).fontSize);
	probe.remove();
	browser = px > 0 ? Math.min(3.5, Math.max(0.75, px / 16)) : 1;
	return browser;
}

/** The scale now, for sizing what holds the UI: it may have changed since the UI was drawn (the
 * stored step arrives a moment after the first picker of a page). */
export function currentTextScale(): number {
	return chosen ?? browser;
}

/** Size `box` and everything in it, which the stylesheets multiply by --tp-text-scale. */
export function applyTextScale(shadow: ShadowRoot, box: HTMLElement): number {
	const scale = textScaleIn(shadow);
	box.style.setProperty("--tp-text-scale", String(scale));
	return scale;
}
