// Autofill match list for the extension-origin iframe. Holds no secrets; see
// docs/autofill.md ("UI isolation"). Self-contained so the bundle stays flat.

import type { SharedColors } from "@core/app/palettes";
import { html, nest } from "./autofill-ui-template";
import type { MenuScheme } from "./content/menu-scheme";

// A click this soon after the rows appear or move may have been aimed at whatever was there
// before. The content script enforces the same window for the local renderer; a relayed pick
// never passes through it, so the UI holds its own.
const EARLY_CLICK_MS = 500;

interface MatchSummary {
	id: string;
	name: string;
	secondary: string;
	// The built-in icon's custom properties (core's SiteIconVars), checked by siteIconStyle.
	icon?: Record<string, unknown>;
}

/** Twin of content/html/dropdown-alias.ts's type. Declared here rather than imported, like
 * MatchSummary above and for the same reason: this entry stays self-contained. */
type AliasRowState = { state: "idle" } | { state: "busy" } | { state: "error"; message?: string };

type Inbound =
	| {
			type: "RENDER_MATCHES";
			matches: MatchSummary[];
			otpOnly?: boolean;
			suggest?: { password: string };
			alias?: AliasRowState;
			// The card already filled elsewhere on this page: rendered with a badge, never
			// highlighted (Enter belongs to the page's form).
			carriedId?: string;
			// The user's compact density: one-line rows.
			compact?: boolean;
			// The field's light/dark choice; absent means follow the app's Theme.
			scheme?: MenuScheme;
			// True only for a fresh open; a filtered re-render stays still.
			animate?: boolean;
			// The menu was placed above the field, so it unfolds from the field's top edge.
			above?: boolean;
			// The tallest the list may draw in the current viewport, so it scrolls instead of
			// clipping against the window edge.
			maxHeight?: number;
			// The match list was capped; draw the "keep typing" note after the rows.
			more?: boolean;
			// A trailing "new login" row, under a login field's matches (#213).
			newLogin?: boolean;
			// An identity menu's last line: what a pick sends.
			fills?: string;
	  }
	| {
			type: "RENDER_LOCKED";
			// The field's light/dark choice; absent means follow the app's Theme.
			scheme?: MenuScheme;
			animate?: boolean;
			above?: boolean;
			maxHeight?: number;
	  }
	| { type: "UI_MAX_HEIGHT"; maxHeight?: number }
	| { type: "UI_HIDDEN" }
	| { type: "UI_KEY"; key: string; open?: boolean };

// Page origin (from the iframe src): READY is pinned to it, and only the content script's
// UI_CONNECT is taken from it. The page shares that window, so everything after rides the port.
const PARENT_ORIGIN = new URLSearchParams(location.search).get("parentOrigin") ?? "";
// Rows, keys and picks travel only over this port, in both modes. The first UI_CONNECT wins it.
let port: MessagePort | null = null;
// Relayed mode: our element is hosted by the top frame but the field lives in some
// other frame, whose content script hands us the port once it has pinned our announcement.
// The host frame only ever gets our height. See docs/autofill.md.
const RELAY_ID = new URLSearchParams(location.search).get("relayId") ?? "";
const RELAYED = RELAY_ID.length > 0;
const HERE = "tp-ui-here";
// The announcement has to come FROM here: our host parks us in a closed shadow root,
// and `window.frames` exposes only document-tree child browsing contexts, so the
// field's frame cannot reach us by index. We can still walk outward from the top.
const ANNOUNCE_INTERVAL_MS = 100;
const ANNOUNCE_ATTEMPTS = 25;
const MAX_FRAME_DEPTH = 8;
const MAX_FRAMES_VISITED = 128;

let otpOnly = false;
// Navigable rows in render order: an optional leading "suggest a password" row,
// the login/card matches, or (alone) the locked row. Keyboard + click share this.
type NavRow =
	| { kind: "alias" }
	| { kind: "suggest" }
	| { kind: "match"; id: string }
	| { kind: "locked" };
let rows: NavRow[] = [];
let highlight = -1;
let settledAt = performance.now();

function post(message: unknown): void {
	port?.postMessage(message);
}

/** Our rendered height, always to the frame that owns our element (never the field's frame). */
function postHeight(height: number): void {
	const message = { type: "UI_RESIZE", height };
	if (!RELAYED) {
		port?.postMessage(message);
		return;
	}
	if (!PARENT_ORIGIN) return;
	window.parent.postMessage(message, PARENT_ORIGIN);
}

type GraphemeSegmenter = new (
	locales?: string | string[],
	options?: { granularity: "grapheme" },
) => { segment(input: string): Iterable<{ segment: string }> };

const SEGMENTER = (() => {
	const Segmenter = (Intl as unknown as { Segmenter?: GraphemeSegmenter }).Segmenter;
	if (!Segmenter) return null;
	try {
		return new Segmenter(undefined, { granularity: "grapheme" });
	} catch {
		return null;
	}
})();

function graphemes(text: string): string[] {
	if (SEGMENTER) return [...SEGMENTER.segment(text)].map((part) => part.segment);
	return Array.from(text);
}

const NAME_SUFFIXES = new Set(["jr", "jr.", "sr", "sr.", "ii", "iii", "iv", "v"]);

// What the background sends for a built-in icon (core's siteIconVars): a sheet among this
// extension's own assets, and a size and position as two percentages.
const SHEET = /^url\("(?:\/assets\/[\w-]+\.webp|data:image\/webp;base64,[\w+/=]+)"\)$/;
const PERCENTS = /^\d+(?:\.\d+)?% \d+(?:\.\d+)?%$/;
const ICON_VARS: [string, RegExp][] = [
	["--si-img", SHEET],
	["--si-size", PERCENTS],
	["--si-pos", PERCENTS],
];
const DARK_ICON_VARS: [string, RegExp][] = [
	["--si-dark-img", SHEET],
	["--si-dark-size", PERCENTS],
	["--si-dark-pos", PERCENTS],
];

/** A row's built-in icon as a style attribute, or null to draw the coloured tile: when there is
 *  none, or any part of it isn't what the background sends. */
function siteIconStyle(icon: unknown): { style: string; dark: boolean } | null {
	if (!icon || typeof icon !== "object") return null;
	const vars = icon as Record<string, unknown>;
	const valid = (list: [string, RegExp][]) =>
		list.every(([name, shape]) => typeof vars[name] === "string" && shape.test(vars[name]));
	if (!valid(ICON_VARS)) return null;
	const dark = DARK_ICON_VARS.some(([name]) => vars[name] !== undefined);
	if (dark && !valid(DARK_ICON_VARS)) return null;
	const names = [...ICON_VARS, ...(dark ? DARK_ICON_VARS : [])].map(([name]) => name);
	return { style: names.map((name) => `${name}: ${vars[name]}`).join("; "), dark };
}

/** Which of the 64 tones (.tp-ic-0 to .tp-ic-63) an entry called `name` gets, as the app picks it.
 *  Twin of content/html/entry-icon.ts's. */
function iconFor(name: string): number {
	let x = 2166136261;
	for (const ch of name.trim().toLowerCase()) {
		x ^= ch.codePointAt(0) ?? 0;
		x = Math.imul(x, 16777619);
	}
	return ((x ^ (x >>> 13)) >>> 0) % 64;
}

/** The tiles' rules: each tone's lightness, chroma and hue, and the tile and letters they make in
 *  light and dark, as the app's `.entry-icon`. Twin of content/html/entry-icon.ts's. */
function iconTones(): string {
	const tones = [
		[85, 0.075],
		[79, 0.105],
		[89, 0.05],
		[74, 0.085],
	];
	let css = `
			.tp-ic {
				background-color: oklch(var(--ic-l) var(--ic-c) var(--ic-h));
				color: oklch(33% calc(var(--ic-c) * 1.15) var(--ic-h));
			}
			.tp-dark .tp-ic {
				background-color: oklch(39% calc(var(--ic-c) * 0.8) var(--ic-h));
				color: oklch(91% calc(var(--ic-c) * 0.9) var(--ic-h));
			}
`;
	for (let i = 0; i < 64; i++) {
		const [l, c] = tones[Math.floor(i / 16)] ?? [85, 0.075];
		css += `\t\t\t.tp-ic-${i} { --ic-l: ${l}%; --ic-c: ${c}; --ic-h: ${Math.round((i % 16) * 22.5 + 8)}; }\n`;
	}
	return css;
}

/** Uppercase avatar initials from grapheme clusters: first + last significant word, else the
 *  first two graphemes of a single-word name. Twin of content/html/dropdown-item.ts. */
function initials(name: string): string {
	const trimmed = name.trim();
	if (!trimmed) return "??";
	// A word's leading punctuation isn't its initial: "Example (work)" reads EW, not E(.
	const words = trimmed
		.split(/\s+/)
		.map((word) => word.replace(/^\p{P}+/u, ""))
		.filter(Boolean);
	const significant = words.filter((word) => !NAME_SUFFIXES.has(word.toLowerCase()));
	const firstWord = significant[0] ?? words[0] ?? trimmed;
	const lastWord = significant.length > 1 ? significant[significant.length - 1]! : "";
	if (lastWord) {
		return (graphemes(firstWord)[0]! + graphemes(lastWord)[0]!).toUpperCase();
	}
	return graphemes(firstWord).slice(0, 2).join("").toUpperCase() || "??";
}

// Colours reference the --tp-* tokens below, never literals: content/html/theme-tokens.ts's block,
// copied verbatim. The palette and tint follow the popup's Settings > Appearance; the menu's
// light/dark set comes from its field, while the save card follows the app's Theme (followColors).
// Byte-identical to the shadow renderer's copy (content/html/dropdown-styles.ts).
const STYLE = `
		html, body { margin: 0; padding: 0; background: transparent; }
			:root {
				color-scheme: light dark;
			}

			.tp-list {
				color-scheme: light;
				--tp-surface: #ffffff; /* --popover */
				--tp-foreground: oklch(21% 0.0144 255); /* --popover-foreground */
				--tp-muted: oklch(52% 0.0192 255); /* --muted-foreground */
				--tp-border: oklch(21% 0.0144 255 / 0.13); /* --border */
				--tp-primary: oklch(21% 0.0144 255); /* --primary */
				--tp-on-primary: #ffffff; /* --primary-foreground */
				--tp-fill: oklch(55% 0.024 255 / 0.13); /* --muted */
				--tp-field-border: oklch(62% 0.0192 255); /* --input-border */
				--tp-tint-h: 12;
				--tp-tint-c: 0.075;
				--tp-tint-l: 82%;
				/* --tint-ink: the pastel is too pale to be text on white. */
				--tp-ink: oklch(43% calc(var(--tp-tint-c) * 1.45) var(--tp-tint-h));
			}
			.tp-list.tp-dark {
				color-scheme: dark;
				--tp-surface: oklch(28.5% 0.012 255);
				--tp-foreground: oklch(97% 0.0048 255);
				--tp-muted: oklch(76% 0.0192 255);
				--tp-border: oklch(97% 0.0048 255 / 0.14);
				--tp-primary: oklch(97% 0.0048 255);
				--tp-on-primary: oklch(22.5% 0.0096 255);
				--tp-fill: oklch(70% 0.024 255 / 0.2);
				--tp-field-border: oklch(58% 0.0192 255);
				--tp-ink: oklch(var(--tp-tint-l) var(--tp-tint-c) var(--tp-tint-h));
			}
			.tp-list.tp-tint-berry { --tp-tint-h: 325; --tp-tint-c: 0.07; --tp-tint-l: 78%; }
			.tp-list.tp-tint-leaf { --tp-tint-h: 135; --tp-tint-c: 0.09; --tp-tint-l: 82%; }
			.tp-list.tp-tint-sky { --tp-tint-h: 235; --tp-tint-c: 0.065; --tp-tint-l: 85%; }
			.tp-list.tp-tint-honey { --tp-tint-h: 85; --tp-tint-c: 0.12; --tp-tint-l: 85%; }
			.tp-list.tp-tint-rust { --tp-tint-h: 50; --tp-tint-c: 0.12; --tp-tint-l: 83%; }
			.tp-list.tp-tint-teal { --tp-tint-h: 180; --tp-tint-c: 0.07; --tp-tint-l: 87%; }
			.tp-list.tp-tint-rose { --tp-tint-h: 350; --tp-tint-c: 0.11; --tp-tint-l: 82%; }
			.tp-list.tp-tint-slate { --tp-tint-h: 240; --tp-tint-c: 0.035; --tp-tint-l: 82%; }
			.tp-list.tp-tint-mono { --tp-ink: var(--tp-foreground); }
			.tp-list {
				container-type: inline-size;
				background: var(--tp-surface);
				border: 1px solid var(--tp-border);
				/* Its shadow is the frame's (picker.ts, relay-host.ts), outside this page, which ends at the
				   menu's edge. */
				border-radius: 20px;
				font-family: system-ui, sans-serif;
				font-size: calc(14px * var(--tp-text-scale, 1));
				color: var(--tp-foreground);
				text-align: left;
				letter-spacing: normal;
				text-transform: none;
				font-style: normal;
				text-indent: 0;
				max-height: calc(380px * var(--tp-text-scale, 1));
				overflow-y: auto;
				overscroll-behavior: contain;
				margin: 0;
				padding: 6px;
				box-sizing: border-box;
			}
			.tp-item {
				position: relative;
				box-sizing: border-box;
				padding: 9px 10px;
				cursor: pointer !important;
				display: flex;
				align-items: center;
				gap: 12px;
				border-radius: 14px;
				transition: background 0.12s ease;
				-webkit-tap-highlight-color: transparent;
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-item:hover {
					background: var(--tp-fill);
				}
			}
			/* The row the keys are on, as the app marks its open entry: the fill, and a bar in the tint,
			   since the fill alone is too faint to see. */
			.tp-item.tp-active {
				background: var(--tp-fill);
			}
			.tp-item.tp-active::before {
				content: "";
				position: absolute;
				left: 0;
				top: 12px;
				bottom: 12px;
				width: 3px;
				border-radius: 999px;
				background: var(--tp-ink);
			}
			.tp-avatar {
				width: 36px;
				height: 36px;
				border-radius: 999px;
				display: flex;
				align-items: center;
				justify-content: center;
				font-size: calc(13px * var(--tp-text-scale, 1));
				font-weight: 600;
				flex-shrink: 0;
				letter-spacing: 0.2px;
				background: var(--tp-fill);
				color: var(--tp-foreground);
			}
			/* An entry's own colour, picked from its name by iconFor as the app picks it. */
${iconTones()}
			/* A site's or card network's built-in icon, drawn from the pack's sheets as the app's
			   .site-icon draws it (siteIconStyle). */
			.tp-site-icon {
				border-radius: 22%;
				background: var(--si-img) var(--si-pos) / var(--si-size) no-repeat;
			}
			.tp-dark .tp-site-icon-dark {
				background: var(--si-dark-img) var(--si-dark-pos) / var(--si-dark-size) no-repeat;
			}
			.tp-avatar-locked {
				color: var(--tp-muted);
			}
			.tp-avatar-locked svg {
				width: 20px;
				height: 20px;
			}
			[data-tp-text]::before {
				content: attr(data-tp-text);
			}
			.tp-text {
				display: flex;
				flex-direction: column;
				min-width: 0;
				flex: 1;
			}
			.tp-name {
				font-weight: 600;
				font-size: calc(16px * var(--tp-text-scale, 1));
				white-space: nowrap;
				overflow: hidden;
				text-overflow: ellipsis;
				color: var(--tp-foreground);
				line-height: 1.3;
				unicode-bidi: plaintext;
			}
			/* Comfortable rows give the title the full row and let it take a second line when it
			   needs one, so a distinguishing suffix is not the part that gets clipped. */
			.tp-item:not(.tp-item-compact) .tp-name {
				white-space: normal;
				display: -webkit-box;
				-webkit-line-clamp: 2;
				-webkit-box-orient: vertical;
				overflow-wrap: anywhere;
			}
			.tp-user {
				color: var(--tp-muted);
				font-size: calc(13.5px * var(--tp-text-scale, 1));
				white-space: nowrap;
				overflow: hidden;
				text-overflow: ellipsis;
				margin-top: 2px;
				line-height: 1.3;
				unicode-bidi: plaintext;
			}
			.tp-badge {
				font-size: calc(11px * var(--tp-text-scale, 1));
				font-weight: 600;
				letter-spacing: 0.2px;
				padding: 3px 8px;
				border-radius: 999px;
				color: var(--tp-muted);
				background: var(--tp-fill);
				transition: opacity 0.08s ease;
			}
			/* The trailing slot. The carried badge and the open action share one cell and swap on
			   hover or row highlight, the way the vault list's rows do, so the right edge never
			   moves. Touch has no hover to swap on, so both stay visible there. */
			.tp-trail {
				margin-inline-start: auto;
				flex-shrink: 0;
				display: grid;
				place-items: center end;
			}
			.tp-trail > * {
				grid-area: 1 / 1;
			}
			.tp-item.tp-active .tp-badge {
				opacity: 0;
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-item:hover .tp-badge {
					opacity: 0;
				}
			}
			/* Compact rows are one line: a text badge ("Hier verwendet", 102px) leaves the name
			   almost nothing at 320px. A dot keeps the meaning (and the title/accessible text)
			   without stealing the width; normal rows keep the words. */
			.tp-item-compact .tp-badge {
				width: 8px;
				height: 8px;
				padding: 0;
				border-radius: 999px;
				font-size: 0;
				color: transparent;
				background: var(--tp-muted);
			}
			.tp-open {
				display: flex;
				align-items: center;
				justify-content: center;
				width: 28px;
				height: 28px;
				padding: 0;
				border: 0;
				border-radius: 999px;
				background: transparent;
				color: var(--tp-muted);
				cursor: pointer !important;
				opacity: 0;
				pointer-events: none;
				transition: opacity 0.1s ease, background 0.12s ease, color 0.12s ease;
			}
			.tp-open:focus-visible {
				opacity: 1;
				pointer-events: auto;
				color: var(--tp-foreground);
			}
			.tp-item.tp-active .tp-open {
				opacity: 1;
				pointer-events: auto;
				transition-delay: 0.04s;
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-item:hover .tp-open {
					opacity: 1;
					pointer-events: auto;
					transition-delay: 0.04s;
				}
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-item:hover .tp-open {
					color: var(--tp-foreground);
				}
				.tp-open:hover {
					background: var(--tp-fill);
				}
			}
			@media (hover: none) {
				.tp-trail {
					display: flex;
					align-items: center;
					gap: 4px;
				}
				.tp-badge,
				.tp-open {
					opacity: 1;
				}
				.tp-open {
					pointer-events: auto;
				}
			}
			.tp-open svg {
				width: 15px;
				height: 15px;
			}
			.tp-launch {
				margin-left: auto;
				flex-shrink: 0;
				display: flex;
				align-items: center;
				color: var(--tp-muted);
				transition: color 0.12s ease;
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-item:hover .tp-launch {
					color: var(--tp-foreground);
				}
			}
			.tp-avatar-suggest {
				color: var(--tp-foreground);
			}
			.tp-avatar-suggest svg {
				width: 20px;
				height: 20px;
			}
			.tp-avatar-alias {
				color: var(--tp-foreground);
			}
			.tp-avatar-alias svg {
				width: 20px;
				height: 20px;
			}
			.tp-alias-busy {
				opacity: 0.75;
				cursor: default;
			}
			.tp-alias-error .tp-user {
				color: var(--tp-danger, #dc2626);
			}
			.tp-spin {
				animation: tp-spin 0.9s linear infinite;
			}
			@keyframes tp-spin {
				to {
					transform: rotate(360deg);
				}
			}
			.tp-suggest-pw {
				font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace;
				font-size: calc(14px * var(--tp-text-scale, 1));
				letter-spacing: 0.5px;
			}
			/* The note under a capped list. Not a row: no hover, no key target. */
			.tp-more {
				padding: 6px 10px 4px;
				text-align: center;
				font-size: calc(11px * var(--tp-text-scale, 1));
				line-height: 1.3;
				color: var(--tp-muted);
			}
			/* An identity menu's last line: what a pick sends. Not a row either. */
			.tp-fills {
				padding: 6px 10px 4px;
				font-size: calc(11px * var(--tp-text-scale, 1));
				line-height: 1.3;
				color: var(--tp-muted);
			}
			/* The keyboard fallback when the picker cannot vouch for a click. */
			.tp-hint {
				padding: 8px 12px;
				color: var(--tp-muted);
				font-size: calc(12px * var(--tp-text-scale, 1));
			}
			/* A small button under the rows: a faint wash that deepens on hover, as a row's does, and its
			   words in the tint, as the app's links are. The divider above it is its own line, as far
			   above the button as the list's padding is below it, so the label sits as far from the
			   divider as from the menu's edge. */
			.tp-new-login {
				position: relative;
				display: flex;
				align-items: center;
				gap: 6px;
				width: 100%;
				margin: 7px 0 0;
				padding: 7px 10px;
				border: 0;
				border-radius: 12px;
				background: color-mix(in oklab, var(--tp-foreground) 5%, transparent);
				color: var(--tp-ink);
				font: inherit;
				font-size: calc(13.5px * var(--tp-text-scale, 1));
				font-weight: 500;
				text-align: left;
				cursor: pointer;
				transition: background 0.12s ease, color 0.12s ease;
				-webkit-tap-highlight-color: transparent;
			}
			.tp-new-login::before {
				content: "";
				position: absolute;
				top: -7px;
				left: 0;
				right: 0;
				border-top: 1px solid var(--tp-border);
			}
			.tp-new-login:focus-visible {
				outline: 2px solid var(--tp-ink);
				outline-offset: -2px;
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-new-login:hover {
					background: var(--tp-fill);
				}
			}
			.tp-regenerate {
				margin-left: auto;
				flex-shrink: 0;
				display: flex;
				align-items: center;
				justify-content: center;
				width: 32px;
				height: 32px;
				padding: 0;
				border: 0;
				border-radius: 999px;
				background: transparent;
				color: var(--tp-muted);
				cursor: pointer !important;
				transition: background 0.12s ease, color 0.12s ease;
			}
			@media (hover: hover) and (pointer: fine) {
				.tp-regenerate:hover {
					background: var(--tp-fill);
					color: var(--tp-foreground);
				}
			}
			/* Compact: one line per entry, with a small monogram so the row still reads as Bramble.
			   The old avatar-less version was faster to scan but felt like a debug list. */
			.tp-item-compact {
				padding: 8px 10px;
				gap: 8px;
				min-height: 54px;
			}
			.tp-avatar-compact {
				width: 28px;
				height: 28px;
				font-size: calc(11px * var(--tp-text-scale, 1));
			}
			.tp-text-compact {
				flex-direction: row;
				align-items: baseline;
				gap: 0;
			}
			.tp-text-compact .tp-name {
				font-size: calc(14.5px * var(--tp-text-scale, 1));
			}
			.tp-text-compact .tp-user {
				font-size: calc(12.5px * var(--tp-text-scale, 1));
				margin: 0;
				min-width: 0;
			}
			.tp-text-compact .tp-user::before {
				content: "·";
				margin: 0 6px;
				opacity: 0.55;
			}
			.tp-text-compact .tp-user:empty::before {
				content: none;
			}
			.tp-item-compact + .tp-item-compact {
				margin-top: 2px;
			}
			@media (forced-colors: active) {
				.tp-list {
					background: Canvas;
					border-color: CanvasText;
					box-shadow: none;
				}
				.tp-item { color: CanvasText; }
				.tp-item.tp-active { outline: 2px solid Highlight; outline-offset: -2px; }
				.tp-avatar { border: 1px solid CanvasText; }
				.tp-badge {
					--tp-badge-dot-bg: CanvasText;
					background: Canvas;
					color: CanvasText;
					border: 1px solid CanvasText;
				}
			}
			/* The menu can be as narrow as 152px at 200% zoom on a 320px screen. The avatar and
			   the text badge are the first things to go: the entry name is the identifier. */
			@container (max-width: 320px) {
				.tp-badge {
					width: 8px;
					height: 8px;
					padding: 0;
					border-radius: 999px;
					font-size: 0;
					color: transparent;
					background: var(--tp-badge-dot-bg, var(--tp-muted));
				}
			}
			@container (max-width: 260px) {
				.tp-text-compact { flex-direction: column; align-items: stretch; }
				.tp-text-compact .tp-user { margin-top: 2px; }
				.tp-text-compact .tp-user::before { content: none; }
			}
			@container (max-width: 220px) {
				.tp-item { padding: 8px; gap: 8px; }
				.tp-avatar { display: none; }
			}
		`;

function matchRow(m: MatchSummary, carried: boolean, compact: boolean): string {
	// A nameless entry still needs a primary line; the username is its only identifier. A generic
	// label covers the rare row with neither. Twin of content/html/dropdown-item.ts.
	const primary = m.name || m.secondary || t("savedLogin");
	const detail = m.name ? m.secondary : "";
	const badge = carried
		? html`<span class="tp-badge" title="${t("usedHere")}">${t("usedHere")}</span>`
		: "";
	// Shares the trailing slot with the badge and appears on hover or row highlight, so the row
	// reads as one thing until you reach for the escape hatch. Twin of content/html/dropdown-item.ts.
	const open = html`<button class="tp-open" type="button" data-tp-open-entry="1" aria-label="${t("openEntryDetails")}" title="${t("openEntryDetails")}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"></path><path d="M10 14 21 3"></path><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path></svg></button>`;
	const site = siteIconStyle(m.icon);
	const size = compact ? "tp-avatar tp-avatar-compact" : "tp-avatar";
	const avatar = site
		? html`<div class="${size} tp-site-icon${site.dark ? " tp-site-icon-dark" : ""}" style="${site.style}" aria-hidden="true"></div>`
		: html`<div class="${size} tp-ic tp-ic-${iconFor(primary)}" aria-hidden="true">${initials(primary)}</div>`;
	if (compact) {
		return html`
		<div class="tp-item tp-item-compact" data-entry-id="${m.id}" role="option" aria-selected="false">
			${nest(avatar)}
			<div class="tp-text tp-text-compact">
				<span class="tp-name" title="${primary}">${primary}</span>
				<span class="tp-user" title="${detail}">${detail}</span>
			</div>
			<div class="tp-trail">${nest(badge, open)}</div>
		</div>
	`;
	}
	return html`
		<div class="tp-item" data-entry-id="${m.id}" role="option" aria-selected="false">
			${nest(avatar)}
			<div class="tp-text">
				<span class="tp-name" title="${primary}">${primary}</span>
				<span class="tp-user" title="${detail}">${detail}</span>
			</div>
			<div class="tp-trail">${nest(badge, open)}</div>
		</div>
	`;
}

// Extension i18n: browser locale with en default_locale fallback. Kept inline (not a
// shared import) so this WAR iframe bundle stays flat. See content/i18n.ts for the
// content-script twin.
type I18n = { getMessage(key: string): string };
function t(key: string): string {
	const g = globalThis as { browser?: { i18n: I18n }; chrome?: { i18n: I18n } };
	return (g.browser ?? g.chrome)?.i18n.getMessage(key) ?? key;
}

/** Twin of content/html/dropdown-alias.ts. Both must change together; see template-parity. */
function aliasRow(row: AliasRowState): string {
	if (row.state === "busy") {
		return html`
		<div class="tp-item tp-alias tp-alias-busy">
			<div class="tp-avatar tp-avatar-alias">
				<svg class="tp-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"></path></svg>
			</div>
			<div class="tp-text">
				<span class="tp-name">${t("aliasTitle")}</span>
				<span class="tp-user">${t("aliasWorking")}</span>
			</div>
		</div>
	`;
	}
	if (row.state === "error") {
		return html`
		<div class="tp-item tp-alias tp-alias-error" data-tp-alias="1" role="option" aria-selected="false">
			<div class="tp-avatar tp-avatar-alias">
				<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><path d="M12 8v4"></path><path d="M12 16h.01"></path></svg>
			</div>
			<div class="tp-text">
				<span class="tp-name">${t("aliasFailed")}</span>
				<span class="tp-user" data-tp-text="${row.message ?? t("aliasRetry")}"></span>
			</div>
		</div>
	`;
	}
	return html`
		<div class="tp-item tp-alias" data-tp-alias="1" role="option" aria-selected="false">
			<div class="tp-avatar tp-avatar-alias">
				<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94"></path></svg>
			</div>
			<div class="tp-text">
				<span class="tp-name">${t("aliasTitle")}</span>
				<span class="tp-user">${t("aliasUse")}</span>
			</div>
		</div>
	`;
}

/** First and last few characters, not the whole secret. Twin of
 *  content/html/dropdown-suggest.ts's previewPassword; both must change together. */
function previewPassword(password: string): string {
	if (password.length <= 12) return password;
	return `${password.slice(0, 6)}…${password.slice(-4)}`;
}

function suggestRow(password: string): string {
	return html`
		<div class="tp-item tp-suggest" data-tp-suggest="1" role="option" aria-selected="false">
			<div class="tp-avatar tp-avatar-suggest">
				<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7.5" cy="15.5" r="4.5"></circle><path d="M10.7 12.3 20 3"></path><path d="m16 6 3 3"></path><path d="m14 8 3 3"></path></svg>
			</div>
			<div class="tp-text">
				<span class="tp-name tp-suggest-pw">${previewPassword(password)}</span>
				<span class="tp-user">${t("suggestPasswordUse")}</span>
			</div>
			<button class="tp-regenerate" data-tp-regenerate="1" type="button" aria-label="${t("suggestPasswordRegenerate")}">
				<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 15-6.7L21 8"></path><path d="M21 3v5h-5"></path><path d="M21 12a9 9 0 0 1-15 6.7L3 16"></path><path d="M3 21v-5h5"></path></svg>
			</button>
		</div>
	`;
}

/** The note after a capped match list. Not a row: it takes no keys and no clicks. */
/** An identity menu's last line (twin of content/html/dropdown-fills.ts). */
function fillsRow(text: string): string {
	return html`<div class="tp-fills" id="tp-fills-note" role="note">${text}</div>`;
}

function moreRow(): string {
	return html`<div class="tp-more" id="tp-more-note" role="note">${t("menuMore")}</div>`;
}

/** Twin of content/html/dropdown-new-login.ts. Both must change together; see template-parity.
 * A small link, not a row: clicked, never reached by the arrow keys, so Enter never opens a window. */
function newLoginRow(): string {
	return html`
		<button type="button" class="tp-new-login" data-tp-new-login="1">
			<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14"></path><path d="M5 12h14"></path></svg>
			${t("newLoginTitle")}
		</button>
	`;
}

function lockedRow(): string {
	return html`
		<div class="tp-item tp-locked" data-tp-popout="1" role="option" aria-selected="false">
			<div class="tp-avatar tp-avatar-locked">
				<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="10.5" width="16" height="10" rx="2.4"></rect><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"></path></svg>
			</div>
			<div class="tp-text">
				<span class="tp-name">${t("vaultLocked")}</span>
				<span class="tp-user">${t("vaultLockedUnlockHint")}</span>
			</div>
			<span class="tp-launch">
				<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"></path><path d="M20 4l-8.5 8.5"></path><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"></path></svg>
			</span>
		</div>
	`;
}

/** Render body html, then report the rendered height so the parent can size the iframe.
 *
 * The stylesheet and the list element are created once and reused: rebuilding them on every
 * keystroke re-parsed the CSS and restarted the entrance animation, which is exactly the flicker
 * the render cache exists to avoid. `animate` is true only for a fresh open, so a filtered re-render
 * is instant. */
let sizeObserver: ResizeObserver | null = null;
function render(
	bodyHtml: string,
	animate = false,
	above = false,
	maxHeight?: number,
	scheme?: MenuScheme,
): void {
	let list = document.body.querySelector<HTMLElement>(".tp-list");
	if (!list) {
		document.body.innerHTML = `<style>${STYLE}</style><div class="tp-list" role="listbox" aria-label="${t("autofillOpenMenu")}"></div>`;
		list = document.body.querySelector<HTMLElement>(".tp-list");
	}
	if (!list) return;
	// Clamp what the content script sends: this document is reachable by anything in the tab, so
	// it treats its input as untrusted plumbing. The default stylesheet cap applies when absent.
	if (typeof maxHeight === "number" && Number.isFinite(maxHeight)) {
		list.style.maxHeight = `${Math.max(96, Math.min(380 * textScale, maxHeight))}px`;
	}
	list.innerHTML = bodyHtml;
	// The note is a description of the list, not an option: point the listbox at it instead of
	// leaving a note role inside the option set where some screen readers drop it.
	// The notes under the rows describe the list: the capped-list note, and what an identity sends.
	const notes = [".tp-more", ".tp-fills"]
		.map((sel) => list.querySelector(sel)?.id)
		.filter((id): id is string => !!id);
	if (notes.length > 0) list.setAttribute("aria-describedby", notes.join(" "));
	else list.removeAttribute("aria-describedby");
	list.style.transformOrigin = above ? "bottom center" : "top center";
	menuScheme = scheme;
	paintColors(list, withScheme(colors, scheme));
	// A webfont, a browser zoom or a scrollbar can change the list's height after the first paint.
	// Without this the parent keeps the pre-font height and the last row (or the bottom border) is
	// cut off on exactly the sites whose form fonts arrive late.
	if (!sizeObserver && typeof ResizeObserver !== "undefined") {
		sizeObserver = new ResizeObserver(() => reportHeight());
		sizeObserver.observe(list);
	}
	const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
	if (animate && !reduced && typeof list.animate === "function") {
		list.animate(
			[
				{
					opacity: 0,
					transform: above ? "translateY(6px) scale(0.985)" : "translateY(-6px) scale(0.985)",
				},
				{ opacity: 1, transform: "none" },
			],
			{ duration: 160, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" },
		);
	}
	reportHeight();
}

// Settings' Text size (docs/display-accessibility.md): the step chosen in the popup, else the
// browser's font size. Twin of content/text-scale.ts, kept inline so this bundle stays flat.
type ExtensionStorage = {
	local: { get(key: string): Promise<Record<string, unknown>> };
	onChanged: {
		addListener(cb: (changes: Record<string, { newValue?: unknown }>, area: string) => void): void;
	};
};
const TEXT_SIZE_KEY = "display.textSize";

/** The text scale this document draws at; the list's height cap grows with it. */
let textScale = 1;

function applyTextScale(chosen: unknown): void {
	let scale = typeof chosen === "number" && chosen > 0 && chosen <= 3.5 ? chosen : null;
	if (scale === null) {
		const probe = document.createElement("div");
		probe.style.cssText = "position:absolute;visibility:hidden;font-size:medium";
		document.documentElement.append(probe);
		const px = Number.parseFloat(getComputedStyle(probe).fontSize);
		probe.remove();
		scale = px > 0 ? Math.min(3.5, Math.max(0.75, px / 16)) : 1;
	}
	textScale = scale;
	document.documentElement.style.setProperty("--tp-text-scale", String(scale));
}

function followTextSize(): void {
	const g = globalThis as {
		browser?: { storage?: ExtensionStorage };
		chrome?: { storage?: ExtensionStorage };
	};
	const storage = (g.browser ?? g.chrome)?.storage;
	applyTextScale(null);
	storage?.local.get(TEXT_SIZE_KEY).then(
		(stored) => {
			applyTextScale(stored[TEXT_SIZE_KEY]);
			reportHeight();
		},
		() => {},
	);
	storage?.onChanged.addListener((changes, area) => {
		if (area !== "local" || !(TEXT_SIZE_KEY in changes)) return;
		applyTextScale(changes[TEXT_SIZE_KEY]?.newValue);
		reportHeight();
	});
}

followTextSize();

// Settings > Appearance: Theme and the vault's palette, which the popup leaves in storage. Twin of
// content/theme-colors.ts, kept inline so this bundle stays flat.
const COLORS_KEY = "display.colors";

/** The menu's colour properties and the palette token each one is drawn from. */
const COLOR_TOKENS = [
	["--tp-surface", "card"],
	["--tp-foreground", "card-foreground"],
	["--tp-muted", "muted-foreground"],
	["--tp-border", "border"],
	["--tp-primary", "primary"],
	["--tp-on-primary", "primary-foreground"],
	["--tp-danger", "destructive"],
] as const;

/** Paint `box` in the shared colours: dark or light by the Theme setting (System follows the OS),
 *  with the palette's colours for that scheme over Bramble's, in the vault's tint. Twin of
 *  content/theme-colors.ts's. */
function paintColors(box: HTMLElement, colors: SharedColors | null): void {
	const dark =
		colors?.mode === "dark" ||
		(colors?.mode !== "light" &&
			window.matchMedia?.("(prefers-color-scheme: dark)").matches === true);
	box.classList.toggle("tp-dark", dark);
	// The shown vault's tint, a class per colour (theme-tokens.ts). None is Bramble's own.
	for (const name of [...box.classList]) {
		if (name.startsWith("tp-tint-")) box.classList.remove(name);
	}
	const tint = colors?.tint;
	if (typeof tint === "string" && /^[a-z]+$/.test(tint)) box.classList.add(`tp-tint-${tint}`);
	const set: Record<string, unknown> = (dark ? colors?.dark : colors?.light) ?? {};
	for (const [prop, token] of COLOR_TOKENS) {
		const value = set[token];
		// Hex only, as palettes are: nothing else reaches a declaration.
		if (typeof value === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) {
			box.style.setProperty(prop, value);
		} else box.style.removeProperty(prop);
	}
}

/** A stored value, or null for Bramble's own colours under the OS scheme. */
function sharedColors(raw: unknown): SharedColors | null {
	const mode = (raw as { mode?: unknown } | null)?.mode;
	return mode === "light" || mode === "dark" || mode === "system" ? (raw as SharedColors) : null;
}

/** The shared colours in the field's scheme, in place of the app's Theme. */
function withScheme(colors: SharedColors | null, scheme?: MenuScheme): SharedColors | null {
	return scheme ? { ...(colors ?? {}), mode: scheme } : colors;
}

let colors: SharedColors | null = null;
/** The last render's field-derived scheme. The app's Theme can change while the menu is open; the
 *  menu keeps the field's choice, and only a new render replaces it. */
let menuScheme: MenuScheme | undefined;

function repaintList(): void {
	const list = document.body.querySelector<HTMLElement>(".tp-list");
	if (list) paintColors(list, withScheme(colors, menuScheme));
}

function followColors(): void {
	const g = globalThis as {
		browser?: { storage?: ExtensionStorage };
		chrome?: { storage?: ExtensionStorage };
	};
	const storage = (g.browser ?? g.chrome)?.storage;
	window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", repaintList);
	storage?.local.get(COLORS_KEY).then(
		(stored) => {
			colors = sharedColors(stored[COLORS_KEY]);
			repaintList();
		},
		() => {},
	);
	storage?.onChanged.addListener((changes, area) => {
		if (area !== "local" || !(COLORS_KEY in changes)) return;
		colors = sharedColors(changes[COLORS_KEY]?.newValue);
		repaintList();
	});
}

followColors();

/** Report the list's height plus a small inset. The inset is the iframe's bottom margin for the
 *  list's own border: a viewport sized exactly to the border-box clips that last pixel at some
 *  device pixel ratios, which reads as a missing bottom border. */
const BOTTOM_INSET = 2;
/** A reopen can measure the list before its iframe is shown. Ten frames is well past that. */
const MAX_HEIGHT_RETRIES = 10;
let lastReportedHeight = -1;
let heightRetries = 0;
function reportHeight(): void {
	// A timer, not rAF: the iframe is 0px tall until this first report, and a zero-height frame
	// can have its animation frames throttled, so the report that gives it a height would never
	// run. A 0ms timer runs after layout and gives the frame its first height.
	setTimeout(() => {
		const list = document.body.querySelector<HTMLElement>(".tp-list");
		if (!list) return;
		// The layout height, not the painted box: the open animation starts the list at 98.5%
		// scale, and a report taken then cut the bottom edge off for as long as the menu stayed open.
		const measured = list.offsetHeight;
		// The host can still be hidden for this first timer (a reopen, for example). A zero
		// reading is not the menu's height: wait for the next frame instead of publishing the
		// inset as a 2px menu. Stop after a few frames rather than retry forever on an empty list.
		if (measured === 0) {
			if (heightRetries < MAX_HEIGHT_RETRIES) {
				heightRetries += 1;
				requestAnimationFrame(reportHeight);
			}
			return;
		}
		heightRetries = 0;
		const height = measured + BOTTOM_INSET;
		// The host re-posts its gap cap on every height report. Without this dedupe that becomes
		// cap -> report -> cap, a loop for as long as the menu is open.
		if (height === lastReportedHeight) return;
		lastReportedHeight = height;
		postHeight(height);
	}, 0);
}

// Chromium can vouch that this frame is unobscured and unfiltered on screen (IntersectionObserver
// v2), which catches a pointer-events: none decoy over us that no hit test sees. Clicks wait for
// it, relayed or not, and for EARLY_CLICK_MS after it, so a decoy lifted just before a click
// doesn't count; keys don't. Engines without it (Firefox) leave clicks to the content script.
const TRACKS_VISIBILITY =
	typeof IntersectionObserver !== "undefined" &&
	"trackVisibility" in IntersectionObserver.prototype;
let vouchedVisible = false;
let vouchedSince = Number.NEGATIVE_INFINITY;
if (TRACKS_VISIBILITY) {
	new IntersectionObserver(
		(entries) => {
			const last = entries[entries.length - 1] as IntersectionObserverEntry & {
				isVisible?: boolean;
			};
			const visible = last?.isVisible === true;
			if (visible && !vouchedVisible) vouchedSince = performance.now();
			vouchedVisible = visible;
		},
		{ threshold: [0], trackVisibility: true, delay: 100 } as IntersectionObserverInit,
	).observe(document.body);
}

/** Whether a click may fill; when it may not, say how to fill from the keyboard instead. */
function clickAllowed(): boolean {
	if (RELAYED && performance.now() - settledAt < EARLY_CLICK_MS) return false;
	if (!TRACKS_VISIBILITY) return true;
	if (vouchedVisible) return performance.now() - vouchedSince >= EARLY_CLICK_MS;
	const list = document.body.querySelector(".tp-list");
	if (list && !list.querySelector(".tp-hint")) {
		list.insertAdjacentHTML(
			"beforeend",
			html`<div class="tp-hint" role="status">${t("pickerUseKeyboard")}</div>`,
		);
		reportHeight();
	}
	return false;
}

/** Move the keyboard highlight and tell the parent whether a row is selected (gates Enter-to-pick). */
function setHighlight(index: number): void {
	highlight = index;
	const rows = document.body.querySelectorAll<HTMLElement>(".tp-item");
	rows.forEach((row, i) => {
		const active = i === highlight;
		row.classList.toggle("tp-active", active);
		row.setAttribute("aria-selected", active ? "true" : "false");
		if (active) row.scrollIntoView({ block: "nearest" });
	});
	// The parent keeps focus in the page field (typing filters), so the active row is announced
	// through its live region. The id lets Ctrl/Cmd+Enter reach the row's secondary action.
	const active = rows[highlight] ?? null;
	post({
		type: "UI_HIGHLIGHT",
		active: highlight >= 0,
		entryId: active?.dataset.entryId,
		label: active?.textContent?.trim() || undefined,
	});
}

function moveHighlight(delta: number): void {
	const n = rows.length;
	if (n === 0) return;
	const next =
		highlight < 0 ? (delta > 0 ? 0 : n - 1) : Math.max(0, Math.min(n - 1, highlight + delta));
	setHighlight(next);
}

/** Fire the action for the row at `i`: pick a match, use the suggestion, or open the pop-out. */
function activate(i: number): void {
	const row = rows[i];
	if (!row) return;
	if (row.kind === "match") post({ type: "UI_PICK", entryId: row.id, otpOnly });
	else if (row.kind === "suggest") post({ type: "UI_USE_SUGGESTED" });
	else if (row.kind === "alias") post({ type: "UI_USE_ALIAS" });
	else post({ type: "UI_POPOUT" });
}

// preventDefault keeps focus on the page field; the page can't reach this listener.
document.addEventListener("mousedown", (e) => {
	if (!e.isTrusted) return;
	const target = e.target as HTMLElement | null;
	// Let the content script see where this click landed in the page. A click on the left half of
	// another field's mark switches the menu to that field instead of picking the row under it.
	post({ type: "UI_POINTER", x: e.clientX, y: e.clientY });
	// Regenerate lives inside the suggest row, so match it before data-tp-suggest.
	if (target?.closest("[data-tp-regenerate]")) {
		e.preventDefault();
		post({ type: "UI_REGENERATE" });
		return;
	}
	// The row's "open in Bramble" action. It is inside the row, so match it before the entry id or
	// the row would treat this as a fill.
	const open = target?.closest<HTMLElement>("[data-tp-open-entry]");
	if (open) {
		e.preventDefault();
		const row = open.closest<HTMLElement>("[data-entry-id]");
		if (row?.dataset.entryId && clickAllowed()) {
			post({ type: "UI_OPEN_ENTRY", entryId: row.dataset.entryId, pointer: true });
		}
		return;
	}
	// Anything that fills is marked as a click, so the content script can time it.
	const item = target?.closest<HTMLElement>("[data-entry-id]");
	if (item?.dataset.entryId) {
		e.preventDefault();
		if (clickAllowed()) {
			post({ type: "UI_PICK", entryId: item.dataset.entryId, otpOnly, pointer: true });
		}
		return;
	}
	if (target?.closest("[data-tp-suggest]")) {
		e.preventDefault();
		if (clickAllowed()) post({ type: "UI_USE_SUGGESTED", pointer: true });
		return;
	}
	if (target?.closest("[data-tp-alias]")) {
		e.preventDefault();
		if (clickAllowed()) post({ type: "UI_USE_ALIAS", pointer: true });
		return;
	}
	if (target?.closest("[data-tp-new-login]")) {
		e.preventDefault();
		post({ type: "UI_NEW_LOGIN" });
		return;
	}
	if (target?.closest("[data-tp-popout]")) {
		e.preventDefault();
		post({ type: "UI_POPOUT" });
	}
});

window.addEventListener("message", (e) => {
	const data = e.data as { type?: string; relayId?: unknown } | undefined;
	// Relayed: the host frame (our parent) sends only geometry over the window. A move resets the
	// click guard and the gap cap limits the list; neither can fill anything.
	if (RELAYED && e.source === window.parent) {
		if (data?.type === "UI_MOVED") settledAt = performance.now();
		else if (data?.type === "UI_MAX_HEIGHT") handleInbound(data as Inbound);
		return;
	}
	// First port wins. If the page races the content script to it, our answers go to the
	// page's port and the content script never hears a pick: a dead picker, never a fill.
	// The relayed field's frame is not our parent, so there only the relay id is checked; the
	// content script still waits for UI_CONNECTED on its own port before it trusts us.
	if (port || data?.type !== "UI_CONNECT" || !e.ports[0]) return;
	if (RELAYED) {
		if (data.relayId !== RELAY_ID) return;
	} else {
		if (e.source !== window.parent) return;
		if (PARENT_ORIGIN && e.origin !== PARENT_ORIGIN) return;
	}
	port = e.ports[0];
	port.onmessage = (m) => handleInbound(m.data as Inbound | undefined);
	port.postMessage({ type: "UI_CONNECTED" });
});

const isText = (v: unknown): v is string => typeof v === "string";
const absentOr = (v: unknown, ok: (v: unknown) => boolean): boolean =>
	v === undefined || v === null || ok(v);
const isFlag = (v: unknown): boolean => typeof v === "boolean";
const isSize = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
const isScheme = (v: unknown): v is MenuScheme => v === "light" || v === "dark";

/** A render has exactly the shape the content script sends, field by field. Whoever holds the port
 *  is treated as untrusted plumbing (a page can win it), so anything else is not drawn at all. */
function wellFormed(msg: Inbound): boolean {
	const m = msg as Record<string, unknown>;
	const common =
		absentOr(m.animate, isFlag) &&
		absentOr(m.above, isFlag) &&
		absentOr(m.maxHeight, isSize) &&
		absentOr(m.scheme, isScheme);
	if (msg.type === "RENDER_LOCKED") return common;
	if (msg.type !== "RENDER_MATCHES") return true;
	const alias = m.alias as Record<string, unknown> | null | undefined;
	const suggest = m.suggest as Record<string, unknown> | null | undefined;
	return (
		common &&
		Array.isArray(m.matches) &&
		m.matches.every((row: unknown) => {
			const r = row as Record<string, unknown> | null;
			return (
				!!r &&
				typeof r === "object" &&
				isText(r.id) &&
				absentOr(r.name, isText) &&
				absentOr(r.secondary, isText) &&
				absentOr(r.icon, (icon) => siteIconStyle(icon) !== null)
			);
		}) &&
		absentOr(m.otpOnly, isFlag) &&
		absentOr(m.compact, isFlag) &&
		absentOr(m.more, isFlag) &&
		absentOr(m.newLogin, isFlag) &&
		absentOr(m.carriedId, isText) &&
		absentOr(m.fills, isText) &&
		absentOr(suggest, () => typeof suggest === "object" && isText(suggest?.password)) &&
		absentOr(
			alias,
			() =>
				typeof alias === "object" &&
				(alias?.state === "idle" || alias?.state === "busy" || alias?.state === "error") &&
				absentOr(alias?.message, isText),
		)
	);
}

function handleInbound(msg: Inbound | undefined): void {
	if (!msg || typeof msg !== "object" || !wellFormed(msg)) return;
	switch (msg.type) {
		case "RENDER_MATCHES": {
			otpOnly = !!msg.otpOnly;
			highlight = -1;
			rows = [];
			const body: string[] = [];
			const alias = msg.alias;
			const pushAlias = (row: AliasRowState) => {
				// Busy takes no click, so it is not a navigable row either.
				if (row.state !== "busy") rows.push({ kind: "alias" });
				body.push(aliasRow(row));
			};
			// The alias row leads a list of its own; under entries (a sign-up's identities) it follows.
			if (alias && msg.matches.length === 0) pushAlias(alias);
			if (msg.suggest) {
				rows.push({ kind: "suggest" });
				body.push(suggestRow(msg.suggest.password));
			}
			for (const m of msg.matches) {
				rows.push({ kind: "match", id: m.id });
				body.push(matchRow(m, m.id === msg.carriedId, msg.compact === true));
			}
			if (alias && msg.matches.length > 0) pushAlias(alias);
			if (msg.more) body.push(moreRow());
			if (msg.newLogin) body.push(newLoginRow());
			if (msg.fills) body.push(fillsRow(msg.fills));
			render(body.join(""), msg.animate === true, msg.above === true, msg.maxHeight, msg.scheme);
			settledAt = performance.now();
			post({ type: "UI_HIGHLIGHT", active: false });
			break;
		}
		case "RENDER_LOCKED":
			rows = [{ kind: "locked" }];
			highlight = -1;
			render(lockedRow(), msg.animate === true, msg.above === true, msg.maxHeight, msg.scheme);
			settledAt = performance.now();
			post({ type: "UI_HIGHLIGHT", active: false });
			break;
		case "UI_MAX_HEIGHT": {
			// The viewport changed under an open menu (a phone URL bar, a window resize). Re-cap the
			// list and report the new height so the host can re-place it.
			const list = document.body.querySelector<HTMLElement>(".tp-list");
			const cap = Number(msg.maxHeight);
			if (list && Number.isFinite(cap)) {
				list.style.maxHeight = `${Math.max(96, Math.min(380 * textScale, cap))}px`;
				reportHeight();
			}
			break;
		}
		case "UI_HIDDEN":
			// The host hid the menu. Forget the last reported height: the next open must report it
			// again, even when the list happens to be the same height as before.
			lastReportedHeight = -1;
			break;
		case "UI_KEY":
			if (msg.key === "ArrowDown") moveHighlight(1);
			else if (msg.key === "ArrowUp") moveHighlight(-1);
			else if (msg.key === "Enter" && highlight >= 0) {
				const row = rows[highlight];
				// Ctrl/Cmd+Enter is the row's secondary action: open the entry, never fill it.
				if (msg.open === true && row?.kind === "match") {
					post({ type: "UI_OPEN_ENTRY", entryId: row.id });
				} else {
					activate(highlight);
				}
			}
			break;
	}
}

/**
 * Announce ourselves to every frame in the tab. Carries only our relay id, and the
 * receiver decides whether to trust it by checking our origin, which it can do and we
 * cannot forge. Repeats briefly because the field's frame may still be starting up.
 */
function announce(): void {
	const message = { __tp: HERE, relayId: RELAY_ID };
	let visited = 0;
	const walk = (win: Window, depth: number): void => {
		if (depth > MAX_FRAME_DEPTH || visited >= MAX_FRAMES_VISITED) return;
		let length = 0;
		try {
			length = win.length;
		} catch {
			return;
		}
		for (let i = 0; i < length; i++) {
			if (visited >= MAX_FRAMES_VISITED) return;
			let child: Window | null = null;
			try {
				child = win[i] ?? null;
			} catch {
				continue;
			}
			if (!child || child === window) continue;
			visited++;
			try {
				child.postMessage(message, "*");
			} catch {
				// Frames come and go mid-walk.
			}
			walk(child, depth + 1);
		}
	};
	let root: Window = window;
	try {
		root = window.top ?? window;
	} catch {
		root = window;
	}
	if (root !== window) {
		try {
			root.postMessage(message, "*");
		} catch {
			// Ignore.
		}
	}
	walk(root, 0);
}

if (RELAYED) {
	// Stop once a port arrives; otherwise give the field's frame a short window to come up.
	let left = ANNOUNCE_ATTEMPTS;
	announce();
	const timer = setInterval(() => {
		if (port || --left <= 0) {
			clearInterval(timer);
			return;
		}
		announce();
	}, ANNOUNCE_INTERVAL_MS);
} else {
	// Tell the parent we're live so the content script can hand over its port.
	if (PARENT_ORIGIN) window.parent.postMessage({ type: "AUTOFILL_UI_READY" }, PARENT_ORIGIN);
}
