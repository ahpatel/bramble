// Shared legibility checks for the autofill host. The picker and the relayed host run in different
// frames but the same content-script bundle, so the trust rule lives in one place.

/** Opacity contributed by `filter: opacity(...)`; other filters are allowed (Dark Reader inverts). */
export function filterOpacity(filter: string): number {
	let out = 1;
	for (const m of filter.matchAll(/opacity\(\s*([\d.]+)(%?)\s*\)/g)) {
		out *= Number(m[1]) / (m[2] ? 100 : 1);
	}
	return out;
}

/** The opacity the picker is painted at: neither `opacity` nor `filter` inherits, so an ancestor's
 *  never shows in the host's own computed style. */
export function effectiveOpacity(el: Element): number {
	let out = 1;
	for (let node: Element | null = el; node; node = node.parentElement) {
		const cs = getComputedStyle(node);
		const own = Number.parseFloat(cs.opacity);
		out *= (Number.isNaN(own) ? 1 : own) * filterOpacity(cs.filter ?? "");
	}
	return out;
}

/** A click this soon after the UI appeared may have been aimed at whatever was there before. */
export const EARLY_CLICK_MS = 500;

/** The parts of a page-side trust check that depend on geometry: the box to measure (the host's,
 *  or a smaller element inside it like the mark button) and the size floor below which the thing
 *  is not worth trusting. */
export interface TrustShape {
	minWidth?: number;
	minHeight?: number;
	/** The box to test, when the trusted thing is not the host itself. */
	rect?: DOMRect;
	/** The mark is small enough that an ancestor "hit" can only mean something else is on top:
	 *  require the point to resolve to the host itself, without the picker's ancestor allowance. */
	strictHit?: boolean;
}

/** True when `host` is on screen, opaque counting ancestors, unclipped, and topmost at the centre
 *  of the tested box. Shared by the picker hosts and the in-field mark, so a fix to the rule
 *  covers both. */
export function hostIsTrustworthy(host: HTMLElement | null, shape?: TrustShape): boolean {
	if (!host) return false;
	const rect = shape?.rect ?? host.getBoundingClientRect();
	if (rect.width < (shape?.minWidth ?? 60) || rect.height < (shape?.minHeight ?? 20)) return false;
	if (
		rect.bottom <= 0 ||
		rect.right <= 0 ||
		rect.top >= window.innerHeight ||
		rect.left >= window.innerWidth
	) {
		return false;
	}
	const cs = getComputedStyle(host);
	if (cs.visibility !== "visible" || cs.display === "none") return false;
	if (effectiveOpacity(host) < 0.9) return false;
	if (cs.filter !== "none" || cs.mixBlendMode !== "normal" || cs.clipPath !== "none") return false;
	// jsdom and engines without CSSOM View: fail open, the way the picker's reachability test does.
	if (typeof document.elementFromPoint !== "function") return true;
	// elementFromPoint resolves to the host (closed shadow); an unrelated element means an overlay.
	const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
	if (!top) return false;
	if (shape?.strictHit) return top === host || host.contains(top);
	return top === host || host.contains(top) || top.contains(host);
}
