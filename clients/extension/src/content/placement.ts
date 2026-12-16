// Placement arithmetic for the autofill menu, kept free of the DOM so it is testable.

/** The smallest menu worth drawing: roughly one and a half normal rows, scrollable. */
export const MIN_MENU_HEIGHT = 96;
/** The design's own cap at the default text size. A taller viewport does not make a taller menu;
 *  larger text does, so the rows it shows stay the same. */
export const MAX_MENU_HEIGHT = 380;

/**
 * How tall the menu may be without leaving the viewport.
 *
 * The menu used to flip above only when that side was larger, and otherwise kept its full height
 * below; a menu taller than both gaps then clipped against the window edge. Cap it to the larger
 * gap instead and let the list scroll inside itself, so the bottom border and the last row are
 * always reachable.
 */
export function maxMenuHeight(spaceBelow: number, spaceAbove: number, textScale = 1): number {
	const cap = MAX_MENU_HEIGHT * textScale;
	return Math.max(MIN_MENU_HEIGHT, Math.min(cap, Math.max(spaceBelow, spaceAbove) - 8));
}

/**
 * Whether the menu opens above its field: only when above is genuinely better. A menu taller
 * than both sides stays below, capped to the larger gap and scrolling inside itself, so a tie
 * or a short page never flips for nothing.
 */
export function flipsAbove(height: number, spaceBelow: number, spaceAbove: number): boolean {
	return height > 0 && spaceBelow < height + 8 && spaceAbove > spaceBelow;
}

/**
 * The menu's width for a field: the layout's floor and cap, but never wider than the viewport.
 * At 200% zoom a 320px screen is a 160px CSS viewport; the 280px compact floor would otherwise
 * run off both sides.
 */
export function pickerWidth(
	fieldWidth: number,
	compact: boolean,
	viewportWidth: number,
	scale = 1,
): number {
	const floor = (compact ? 280 : 300) * scale;
	const cap = (compact ? 400 : 440) * scale;
	const width = Math.min(Math.max(fieldWidth, floor), cap);
	// Leave a little more room at larger text sizes, but never run off a narrow window.
	return Math.min(width, Math.max(0, viewportWidth - (scale > 1 ? 16 : 8)));
}

/** The relayed picker uses the ordinary two-line width (floor 300, cap 440), viewport-clamped. */
export function relayWidth(fieldWidth: number, viewportWidth: number): number {
	return Math.min(Math.max(fieldWidth, 300), 440, Math.max(0, viewportWidth - 8));
}

/**
 * The menu's left edge when centered on its field, clamped to the viewport.
 *
 * Centering is what makes a menu wider than its field (a narrow field) or narrower than it (a wide
 * one) read as anchored: the overhang or inset is the same on both sides, and the entrance's
 * top-center origin sits over the field. A menu at the viewport edge shifts back inside rather than
 * running off it.
 */
export function centeredLeft(
	anchorLeft: number,
	anchorWidth: number,
	menuWidth: number,
	viewportWidth: number,
): number {
	const preferred = anchorLeft + anchorWidth / 2 - menuWidth / 2;
	const most = Math.max(0, viewportWidth - menuWidth);
	return Math.max(0, Math.min(preferred, most));
}

/** How long a picked menu takes to collapse into the mark. */
export const MENU_COLLAPSE_MS = 240;
/** How often an open picker hit-tests its field. */
export const HIT_TEST_MS = 150;
/** Reduced-motion replacement: a short fade, no movement. */
export const MENU_FADE_MS = 120;
