import { api } from "./content-api";

// Chromium paints its own key/eye icon inside a recognised password field at the inline end; the
// mark sits left of it. Firefox has no in-field icon.
export const MARK_INSET = (() => {
	try {
		return new URL(api.runtime.getURL("autofill-ui.html")).protocol === "chrome-extension:"
			? 30
			: 8;
	} catch {
		return 8;
	}
})();

/** The mark's button box, in page px. The relayed menu collapses into its centre and the click
 *  zones are its halves, so the one size lives here rather than in either caller. */
export const MARK_BUTTON = 26;
