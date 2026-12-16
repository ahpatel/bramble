// The in-page menu chooses light or dark from the field it opens from, not from the app's Theme.
// The field is the anchor: a dark input on a light page gets a dark menu, and a light-only sign-in
// keeps a light menu even when Bramble is in dark mode. This module only decides the scheme; the
// vault palette and the stylesheet still supply the colours.

import { isLightColor, over, parseColor, type Rgba } from "./css-color";
import { parentAcrossShadow } from "./detection";

export type MenuScheme = "light" | "dark";

function isTopDocument(view: Window): boolean {
	try {
		return view.top === view;
	} catch {
		return false;
	}
}

interface Surface {
	/** The opaque surface the field sits on, with its translucent layers composited in. */
	color: Rgba | null;
	/** A background image hides whatever colour is underneath it. */
	image: boolean;
	/** The walk reached the top page's root, whose canvas is white when nothing paints over it. */
	reachedTopRoot: boolean;
	/** Translucent layers collected on the way, nearest the field first. */
	layers: Rgba[];
}

const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };

function compositeOver(layers: Rgba[], base: Rgba): Rgba {
	let out = base;
	for (let i = layers.length - 1; i >= 0; i--) out = over(layers[i]!, out);
	return out;
}

/** The surface behind the field, compositing translucent layers onto the first opaque ancestor.
 *  A background image hides whatever colour is underneath, so it gives no colour. A walk that
 *  reaches the top page's root with nothing opaque sits on the browser's canvas; one that stops
 *  in a frame cannot see what is behind it. */
function fieldSurface(field: Element, view: Window): Surface {
	const layers: Rgba[] = [];
	let node: Element | null = field;
	let reachedTopRoot = false;
	try {
		// Deeply nested app wrappers can run past a small cap; the walk stops at the first opaque
		// background anyway, and isVisibleCss in detection.ts walks all the way to the root too.
		for (let depth = 0; node && depth < 300; depth++, node = parentAcrossShadow(node)) {
			const style = view.getComputedStyle(node);
			if (style.backgroundImage && style.backgroundImage !== "none") {
				return { color: null, image: true, reachedTopRoot: false, layers };
			}
			const c = parseColor(style.backgroundColor);
			if (c && c.a > 0) {
				if (c.a >= 1) {
					return { color: compositeOver(layers, c), image: false, reachedTopRoot, layers: [] };
				}
				layers.push(c);
			}
			if (node === field.ownerDocument.documentElement && isTopDocument(view)) {
				reachedTopRoot = true;
			}
		}
	} catch {
		// A detached field or an engine without computed style: the declared scheme answers next.
	}
	return { color: null, image: false, reachedTopRoot, layers };
}

/** The scheme the field or page declares, `"both"` when it supports either, or undefined when it
 *  says nothing this module can use. */
function declaredScheme(field: Element, view: Window): MenuScheme | "both" | undefined {
	try {
		const own = view.getComputedStyle(field).colorScheme;
		const root = field.ownerDocument.documentElement;
		const page = root ? view.getComputedStyle(root).colorScheme : "";
		const value = own && own !== "normal" ? own : page;
		if (!value || value === "normal") return undefined;
		const dark = /\bdark\b/.test(value);
		const light = /\blight\b/.test(value);
		if (dark && light) return "both";
		if (dark) return "dark";
		if (light) return "light";
	} catch {
		// No computed style; the browser's canvas is the only default left.
	}
	return undefined;
}

let cache = new WeakMap<Element, { scheme: MenuScheme | undefined; at: number }>();
/** A site theme switch lands on the next render after this window; the menu is not re-read per
 *  frame. */
const CACHE_MS = 1000;

/**
 * The scheme the menu should draw in for `field`, or undefined when the app's Theme should decide.
 *
 * The field's effective background wins: a dark input on a light page gets a dark menu, and a
 * light input on a dark page gets a light one. A field that paints nothing falls back to its or the
 * page's `color-scheme`; a site that supports both schemes (`light dark`) leaves the choice to the
 * app's Theme. With no signal at all the app's Theme also decides, except on the top page's own
 * canvas, which is white when nothing paints over it.
 */
export function menuSchemeFor(field: HTMLElement): MenuScheme | undefined {
	const now = performance.now();
	const hit = cache.get(field);
	if (hit && now - hit.at < CACHE_MS) return hit.scheme;

	let scheme: MenuScheme | undefined;
	const view = field.ownerDocument?.defaultView ?? null;
	if (view) {
		const surface = fieldSurface(field, view);
		if (surface.color) {
			scheme = isLightColor(surface.color) ? "light" : "dark";
		} else {
			const declared = declaredScheme(field, view);
			if (declared === "light" || declared === "dark") {
				if (surface.image || surface.layers.length === 0) {
					scheme = declared;
				} else {
					const canvas = compositeOver(surface.layers, declared === "light" ? WHITE : BLACK);
					scheme = isLightColor(canvas) ? "light" : "dark";
				}
			} else if (declared === undefined && !surface.image && surface.reachedTopRoot) {
				const canvas = compositeOver(surface.layers, WHITE);
				scheme = isLightColor(canvas) ? "light" : "dark";
			}
			// "both", or no signal off the top page: the app's Theme decides.
		}
	}
	cache.set(field, { scheme, at: now });
	return scheme;
}

/** Test seam: the cache outlives a jsdom test's DOM, so a test that changes the same field's
 *  background resets it between assertions. */
export function resetMenuSchemeCacheForTest(): void {
	cache = new WeakMap();
}
