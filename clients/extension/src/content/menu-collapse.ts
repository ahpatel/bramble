// The collapse a picked menu makes into the in-field mark, shared by the local picker and the
// relayed host. Only transform and opacity animate, so the iframe content is scaled by the
// compositor; the fill request runs in parallel and does not wait for the exit.

import { MENU_COLLAPSE_MS, MENU_FADE_MS } from "./placement";

/** A collapse in flight. `cancel` stops it and restores the host's normal interactivity. */
export interface MenuCollapse {
	cancel(): void;
}

/**
 * Collapse `host` toward `origin` (a viewport point, the mark's centre), then call `done`.
 * Returns null when the exit cannot animate (no host, no origin, no WAAPI, a zero-size host) and
 * the caller must close instantly instead.
 */
export function startMenuCollapse(
	host: HTMLElement | null,
	origin: { x: number; y: number } | null,
	done: () => void,
): MenuCollapse | null {
	if (!host || !origin || typeof host.animate !== "function") return null;
	const rect = host.getBoundingClientRect();
	if (rect.width < 1 || rect.height < 1) return null;
	host.style.pointerEvents = "none";
	const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches === true;
	const anim = reduced ? fadeOut(host) : scaleInto(host, rect, origin);
	anim.onfinish = () => {
		// A finished fill:forwards animation keeps applying its collapsed end state to the host,
		// and the host is reused for the next open: without this cancel the next menu opens as a
		// rendered but invisible sliver. The instant close that follows hides the host anyway, so
		// nothing flashes back to full size.
		anim.cancel();
		restore(host);
		done();
	};
	return {
		cancel() {
			anim.cancel();
			restore(host);
		},
	};
}

/** Reduced motion: a short opacity fade, no movement. The collapse-to-icon is skipped. */
function fadeOut(host: HTMLElement): Animation {
	return host.animate([{ opacity: 1 }, { opacity: 0 }], {
		duration: MENU_FADE_MS,
		easing: "ease-out",
		fill: "forwards",
	});
}

function scaleInto(host: HTMLElement, rect: DOMRect, origin: { x: number; y: number }): Animation {
	host.style.transformOrigin = `${origin.x - rect.left}px ${origin.y - rect.top}px`;
	// Keep the host's placed transform (a matrix) and append the scale; replacing it with a
	// bare scale would drop the host to 0,0.
	const base = getComputedStyle(host).transform;
	const baseTransform = base && base !== "none" ? base : "";
	return host.animate(
		[
			{ transform: `${baseTransform} scale(1)`.trim(), opacity: 1 },
			{ transform: `${baseTransform} scale(0.02)`.trim(), opacity: 0 },
		],
		{ duration: MENU_COLLAPSE_MS, easing: "cubic-bezier(0.4, 0, 0.2, 1)", fill: "forwards" },
	);
}

function restore(host: HTMLElement): void {
	host.style.transformOrigin = "";
	// The base host style is pointer-events: auto (a modal's body can be none). Clearing it
	// would inherit the modal's none and make the reopened menu unclickable.
	host.style.pointerEvents = "auto";
}
