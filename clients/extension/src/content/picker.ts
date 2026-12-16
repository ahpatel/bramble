/// <reference types="chrome" />

import { affordance } from "./affordance";
import { api } from "./content-api";
import { anchorIsLive } from "./detection";
import { extensionOrigins } from "./ext-origin";
import { hostOffset } from "./host-offset";
import { type AliasRowState, dropdownAlias } from "./html/dropdown-alias";
import { dropdownFills } from "./html/dropdown-fills";
import { dropdownItem } from "./html/dropdown-item";
import { dropdownLocked } from "./html/dropdown-locked";
import { dropdownMore } from "./html/dropdown-more";
import { dropdownNewLogin } from "./html/dropdown-new-login";
import { dropdownStyles } from "./html/dropdown-styles";
import { dropdownSuggest } from "./html/dropdown-suggest";
import { t } from "./i18n";
import { EARLY_CLICK_MS, hostIsTrustworthy } from "./legibility";
import { onTeardown } from "./lifecycle";
import { type MenuCollapse, startMenuCollapse } from "./menu-collapse";
import type { MenuScheme } from "./menu-scheme";
import { centeredLeft, flipsAbove, HIT_TEST_MS, maxMenuHeight, pickerWidth } from "./placement";
import { styleShadow } from "./shadow-style";
import { applyTextScale, currentTextScale, textScaleIn, watchTextScale } from "./text-scale";
import { applyColors } from "./theme-colors";
import type { MatchSummary } from "./types";
import { type VisibilityVouch, vouchVisibility } from "./visibility-vouch";

// The autofill picker: an extension-origin iframe (primary) with a closed-shadow COEP fallback,
// behind one facade for positioning, keyboard navigation and the clickjacking guard.

// User actions are reported via callbacks so this module never messages the
// background or touches the page's display policy directly.
let pickCb: ((entryId: string, otpOnly: boolean) => void) | null = null;
// Reports the field the unlock was requested from: clicking the locked row dismisses the picker,
// so the content policy needs the anchor to re-surface matches on it once the vault unlocks.
let unlockCb: ((field: HTMLInputElement | null) => void) | null = null;
let dismissCb: (() => void) | null = null;
// The generated-password suggestion row reports through its own callbacks so the
// content policy owns generation and the fill (this module never touches secrets).
let onSuggestedCb: (() => void) | null = null;
let regenerateCb: (() => void) | null = null;
// The alias row reports the same way, so this module never learns what an alias is or who makes
// one; the content policy owns the round trip and the fill.
let aliasCb: (() => void) | null = null;
// The "new login" row opens the create form; the content policy owns that request.
let newLoginCb: (() => void) | null = null;
// "Open in Bramble" on a row. The content policy owns the pop-out; this only forwards an id it
// actually rendered.
let openEntryCb: ((entryId: string) => void) | null = null;
let pointerCb: ((x: number, y: number) => void) | null = null;

// A suggest option threads a generated password to whichever renderer is active.
type SuggestOpt = { password: string };

/** Row options threaded to whichever renderer is active. */
type RowOpts = {
	otpOnly?: boolean;
	suggest?: SuggestOpt;
	alias?: AliasRowState;
	carriedId?: string;
	// The user's compact density: one-line rows.
	compact?: boolean;
	// The field's light/dark choice; absent means follow the app's Theme.
	scheme?: MenuScheme;
	// The match list was capped; draw the "keep typing" note after the rows.
	more?: boolean;
	// A trailing "new login" row, under a login field's matches (#213).
	newLogin?: boolean;
	// An identity menu's last line: which kinds of detail a pick sends.
	fills?: string;
	// An identity menu: the field's identity token is left in place.
	identity?: boolean;
	// A first-paint height estimate, so a field near the bottom opens its menu above instead of
	// below for one frame and then jumping. The real height replaces it on the UI's resize.
	estimatedHeight?: number;
};

/**
 * Cache key for a rendered match set plus its optional extra rows.
 *
 * The alias row's STATE is part of the key, and has to be: the cache exists so a re-query on
 * every DOM mutation does not reflicker an identical dropdown, and it compares content. The
 * suggested-password row is static content, so its password sufficed. An alias row changes from
 * invitation to spinner to error without the matches moving, and keyed on content alone the
 * dropdown would render once and then sit frozen on whichever state it was first drawn in.
 */
function renderKey(matches: MatchSummary[], opts?: RowOpts): string {
	const alias = opts?.alias;
	const a = alias
		? `a:${alias.state}:${alias.state === "error" ? (alias.message ?? "") : ""}\0`
		: "";
	// The carried id is part of the content: the same rows with a different card marked is a
	// different dropdown, and keyed on ids alone the badge would stay where it was first drawn.
	const c = opts?.carriedId ? `c:${opts.carriedId}\0` : "";
	// The density setting can change under an open menu; the same rows drawn the other way repaint.
	const k = opts?.compact ? "k:1\0" : "";
	// The field's scheme is part of what is on screen: a theme switch on the site is a repaint.
	const h = opts?.scheme ? `h:${opts.scheme}\0` : "";
	const m = opts?.more ? "m:1\0" : "";
	const n = opts?.newLogin ? "n:1\0" : "";
	const f = opts?.fills ? `f:${opts.fills}\0` : "";
	const i = opts?.identity ? "i:1\0" : "";
	return (
		a +
		c +
		m +
		n +
		f +
		i +
		k +
		h +
		(opts?.suggest ? `s:${opts.suggest.password}\0` : "") +
		matchesKey(matches)
	);
}

// Anchor field shared by both renderers (the page input the picker sits under).
let anchorField: HTMLInputElement | null = null;

// The field whose native autocomplete we overrode while taking it over, plus its original
// value, so we can put it back when we let go.
let suppressedField: HTMLInputElement | null = null;
let suppressedAutocomplete: string | null = null;

/** Put the anchor's own autocomplete back. Called when the picker lets go of the field, and as
 *  soon as a pick starts collapsing, so the next mark click sees the field the page declared. */
function releaseAutocomplete(): void {
	if (!suppressedField) return;
	if (suppressedAutocomplete === null) suppressedField.removeAttribute("autocomplete");
	else suppressedField.setAttribute("autocomplete", suppressedAutocomplete);
	suppressedField = null;
	suppressedAutocomplete = null;
}

// Tokens we would blind ourselves by overwriting. `one-time-code` is the strongest rung of OTP
// detection, and on a segmented widget it is often the ONLY thing marking the boxes; `cc-*` is
// the first rung of card detection and on a hosted-fields frame the field's name is frequently
// just "number" (see docs/field-detection.md). Writing over either takes the field out of the
// model at the next re-parse, and the user's pick is then refused as landing on nothing: the
// dropdown opens, clicking it does nothing, and the field is never offered again.
//
// A payment modal makes it worse than a no-op. Paymentus ships a Credit tab and a Debit tab,
// each with a full set of cc-* fields and only one displayed; strip the token off the visible
// card-number box and `ccByToken` resolves to the hidden tab's copy, so the model now points at
// a field nobody can see. That was reported as "it proposed autofill, I clicked my card, it
// didn't fill at all, and then it stopped offering".
//
// The cost is that a browser's own card / code dropdown may render over ours on these fields.
// That is the right way round: an overlapping suggestion is a nuisance, a fill that silently
// does nothing is a broken feature. Password tokens are still suppressed, because no rung of
// login detection depends on them (the password's nearest preceding text input carries it).
const LOAD_BEARING_TOKEN_RE = /\bone-time-code\b|\bcc-[a-z]+(-[a-z]+)*\b/i;
// Under an identity menu its tokens are read the same way: a section's slots come from them. Every
// one but `email`, which a login's username box carries too and whose identity reading survives on
// the box's type. Any other menu quiets them, so the browser's own list stays out of its way.
const IDENTITY_TOKEN_RE =
	/\b(name|honorific-prefix|given-name|additional-name|family-name|organization|street-address|address-line[123]|address-level[12]|postal-code|country|country-name|bday(-day|-month|-year)?|tel(-[a-z]+)*)\b/i;

// Route every anchorField change through here so the browser's native autofill is
// suppressed on exactly the field Bramble is handling and restored the moment we release
// it - otherwise the native dropdown renders on top of ours. The MutationObserver watches
// childList/subtree only (not attributes), so this write never invalidates the field-model
// cache directly; our own host insertion does, and the re-parse that follows reads whatever
// is on the field then. Best-effort: autocomplete="off" reliably suppresses Firefox and
// generic Chrome autofill; Chrome's own password UI on a recognized login field may persist.
function setAnchorField(field: HTMLInputElement | null, identity = false): void {
	anchorField = field;
	// A new anchor is reachable until its own hit test says otherwise.
	lastHitTest = Number.NaN;
	anchorUnreachable = false;
	if (suppressedField && suppressedField !== field) releaseAutocomplete();
	if (field && field !== suppressedField) {
		const declared = field.getAttribute("autocomplete");
		// Nothing to gain and everything to lose: a browser has no stored one-time code to
		// offer on a desktop, so there is no native dropdown here to get out of the way of.
		if (
			declared &&
			(LOAD_BEARING_TOKEN_RE.test(declared) || (identity && IDENTITY_TOKEN_RE.test(declared)))
		)
			return;
		suppressedField = field;
		suppressedAutocomplete = declared;
		field.setAttribute("autocomplete", "off");
	}
}

// Clipping is the one way of hiding a field that leaves it attached, styled visible, and still
// measuring a box: an ancestor collapsed to nothing with `overflow: hidden`, which is how a fair
// number of modals close. No style answers that, and neither does an IntersectionObserver, which
// looks like the tool for it and is not - a LIVE observer never fires when only an ancestor's
// clip changes, while a fresh one on the identical page reports zero. A hit test at the field's
// own centre does answer it, and catches an overlay dropped on top of the field for free.
//
// Rate-limited rather than run per frame: it forces a hit test, and a dismissal does not need
// 60Hz. `getRootNode()` keeps it correct for a field inside a shadow root, where the document's
// own elementFromPoint would answer with the host and never with the field.
let lastHitTest = Number.NaN;
let anchorUnreachable = false;

function anchorIsReachable(field: HTMLInputElement, rect: DOMRect): boolean {
	const x = rect.left + rect.width / 2;
	const y = rect.top + rect.height / 2;
	// Nothing to hit outside the viewport. A field merely scrolled out of sight keeps its
	// picker, which rides along with it, as it always has.
	if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return true;
	const root = field.getRootNode() as Node & Partial<DocumentOrShadowRoot>;
	// No hit testing to be had (jsdom, and any engine without CSSOM View): fail open, the way
	// isVisibleCss does without checkVisibility. Never dismiss on a question we cannot ask.
	if (typeof root.elementsFromPoint !== "function") return true;
	// Our own marks are drawn over fields, and on a box barely wider than its mark one covers the
	// centre and everything beside it. Look under them: counting a mark itself would accept a field
	// whose only visible part is its mark, such as one inside a closing modal.
	const top = root.elementsFromPoint(x, y).find((el) => !affordance.ownsNode(el));
	if (!top) return false;
	// The topmost element at the point: a field that is really there answers with itself, or with
	// an icon painted inside it. An ANCESTOR coming back means the point fell through to whatever
	// is behind: `<body>` contains the field too, so accepting ancestors here would accept every
	// clipped-away field there is.
	return top === field || field.contains(top);
}

function matchesKey(matches: MatchSummary[]): string {
	let out = "";
	for (const m of matches) out += `${m.id}\0`;
	return out;
}

/** True when a click landed on the anchor field or a `<label>` that routes to it. */
function clickIsOnAnchor(target: Node): boolean {
	if (!anchorField) return false;
	if (target === anchorField || anchorField.contains(target)) return true;
	if (target instanceof Element) {
		const label = target.closest("label");
		if (label) {
			if (anchorField.id && label.htmlFor === anchorField.id) return true;
			if (label.contains(anchorField)) return true;
		}
	}
	return false;
}

/** Whether the visible menu is in its compact one-line layout. Part of positioning because the
 *  width floor differs, and the tracker recomputes width every frame. */
let pickerCompact = false;
/** Whether the menu was placed above its field. Drives the entrance direction. */
let pickerAbove = false;
/** A first-paint height for the iframe, whose element is 0 tall until the UI reports back. */
let pickerEstimate = 0;
/** The rendered height, cached so the per-frame tracker does not read the host every frame. */
let pickerHeight = 0;
/** The height cap the current viewport allows. Sent to the iframe with every render and again
 *  when a resize changes it. */
let pickerMaxHeight = 0;

/** Where the menu goes for a field rect and a known height. */
function computePlacement(
	rect: DOMRect,
	height: number,
	offset: { x: number; y: number } = { x: window.scrollX, y: window.scrollY },
): { x: number; y: number; width: number; above: boolean; maxHeight: number } {
	const width = pickerWidth(rect.width, pickerCompact, window.innerWidth, currentTextScale());
	// Center on the field, then clamp to the viewport. `offset` maps a viewport point to the host's
	// containing block (host-offset.ts), which is not the document when the page positions <html>
	// or <body>.
	const x = centeredLeft(rect.left, rect.width, width, window.innerWidth) + offset.x;
	const spaceBelow = window.innerHeight - rect.bottom;
	const spaceAbove = rect.top;
	// Flip only when above is genuinely better; a menu taller than both sides stays below, capped
	// to the larger gap and scrolling inside itself.
	const above = flipsAbove(height, spaceBelow, spaceAbove);
	const maxHeight = maxMenuHeight(spaceBelow, spaceAbove, currentTextScale());
	const y = above ? rect.top - height - 2 + offset.y : rect.bottom + offset.y + 2;
	return { x, y, width, above, maxHeight };
}

/** Write a placement with transform and width, so the tracker never thrashes layout. */
function applyPlacement(
	el: HTMLElement,
	placement: ReturnType<typeof computePlacement>,
	changed: boolean,
): void {
	pickerAbove = placement.above;
	const maxHeightChanged = placement.maxHeight !== pickerMaxHeight;
	pickerMaxHeight = placement.maxHeight;
	// The iframe document cannot see the host's custom properties; tell it when the cap changes.
	if (maxHeightChanged) {
		el.style.setProperty("--tp-max-height", `${placement.maxHeight}px`);
		if (uiMode === "iframe") postToUi({ type: "UI_MAX_HEIGHT", maxHeight: placement.maxHeight });
	}
	if (changed) {
		el.style.transform = `translate3d(${placement.x}px, ${placement.y}px, 0)`;
		el.style.width = `${placement.width}px`;
		markPickerMoved();
	}
	el.classList.toggle("tp-above", placement.above);
}

/** Anchor a host below `field`, or above it when there is no room below, via a
 *  compositor-friendly transform (no layout). */
function positionHostElement(el: HTMLElement, field: HTMLInputElement): void {
	const rect = field.getBoundingClientRect();
	// The iframe's height is 0 until the UI reports its content; the shadow menu already has one.
	// The estimate bridges that first frame so a low field does not flash below then jump above.
	pickerHeight = el.getBoundingClientRect().height || pickerEstimate;
	applyPlacement(el, computePlacement(rect, pickerHeight, hostOffset(el)), true);
}

// A page that can open or move the picker can put it under a click the user is already making
// (a double-click lure). Clicks before it has sat still this long are dropped; keys are not timed.
let pickerSettledAt = Number.NEGATIVE_INFINITY;

function markPickerMoved(): void {
	pickerSettledAt = performance.now();
}

function clickIsEarly(): boolean {
	return performance.now() - pickerSettledAt < EARLY_CLICK_MS;
}

// Per-frame position tracking while a picker is visible. window 'scroll' is
// composed:false and doesn't bubble, so it never fires for scrolls inside a
// shadow root or a nested modal scroller (e.g. Reddit's login modal). The rAF
// loop keeps the picker pinned; transform writes keep the common case smooth.
let trackingRaf: number | null = null;
let lastX = Number.NaN;
let lastY = Number.NaN;
let lastWidth = Number.NaN;
let lastAnchor: HTMLInputElement | null = null;
// Hidden mid-scroll: JS tracking trails the compositor inside a modal/shadow
// scroller, so we hide while the field moves and snap back once it settles.
let scrollHidden = false;
let lastMoveTs = 0;
const SCROLL_SETTLE_MS = 120;

function startPositionTracking(): void {
	if (trackingRaf !== null) {
		// A renderer swap (iframe -> shadow fallback, or a re-mount) reuses the running loop. Drop
		// the baseline so the next tick re-anchors instead of reading the new host's geometry as a
		// scroll, and clear a mid-scroll hide: the new host has not moved, and leaving `scrollHidden`
		// true with the visibility already cleared would keep it hidden forever.
		lastX = Number.NaN;
		lastAnchor = null;
		scrollHidden = false;
		const host = activeHost();
		if (host) host.style.visibility = "";
		return;
	}
	// Fresh loop: clear the baseline so the first frame doesn't read as a scroll.
	lastX = Number.NaN;
	lastAnchor = null;
	scrollHidden = false;
	const tick = (ts: number): void => {
		const host = activeHost();
		if (!host || !anchorField) {
			trackingRaf = null;
			return;
		}
		const rect = anchorField.getBoundingClientRect();
		// The field's mark takes the same rect, so the menu and the mark move together.
		affordance.reposition(anchorField, rect);
		if (Number.isNaN(lastHitTest) || ts - lastHitTest >= HIT_TEST_MS) {
			lastHitTest = ts;
			anchorUnreachable = !anchorIsReachable(anchorField, rect);
		}
		// The anchor can go at any time: an SPA route change unmounts the form, a
		// second step replaces the first, a modal closes. Following a field that is
		// no longer there parks the picker in the page's top-left corner instead of
		// taking it down, so a lost anchor dismisses rather than repositions.
		if (!anchorIsLive(anchorField, rect) || anchorUnreachable) {
			stopPositionTracking();
			removeActiveUi();
			return;
		}
		const placement = computePlacement(rect, pickerHeight || pickerEstimate, hostOffset(host));
		const changed = placement.x !== lastX || placement.y !== lastY || placement.width !== lastWidth;
		applyPlacement(host, placement, changed);
		// New field or first frame: re-baseline without treating it as a scroll.
		const rebaseline = Number.isNaN(lastX) || anchorField !== lastAnchor;
		const moved = !rebaseline && changed;

		if (rebaseline || moved) markPickerMoved();
		lastX = placement.x;
		lastY = placement.y;
		lastWidth = placement.width;
		lastAnchor = anchorField;

		// A change in the field's *document* position is an internal/modal scroll
		// (a window scroll leaves document coords constant, so the picker rides
		// along natively). Hide while it moves; snap back once settled.
		if (moved) {
			lastMoveTs = ts;
			if (!scrollHidden) {
				host.style.visibility = "hidden";
				scrollHidden = true;
			}
		} else if (scrollHidden && (rebaseline || ts - lastMoveTs >= SCROLL_SETTLE_MS)) {
			host.style.visibility = "";
			scrollHidden = false;
			markPickerMoved();
		}
		trackingRaf = requestAnimationFrame(tick);
	};
	trackingRaf = requestAnimationFrame(tick);
}

function stopPositionTracking(): void {
	if (trackingRaf !== null) {
		cancelAnimationFrame(trackingRaf);
		trackingRaf = null;
	}
	scrollHidden = false;
}

// --- Shadow dropdown (COEP fallback renderer) ---

const DROPDOWN_ID = "bramble-autofill-dropdown";

let dropdownEl: HTMLElement | null = null;
let dropdownVouch: VisibilityVouch | null = null;
// The shadow renderer's root and keyboard highlight. The iframe keeps its own state in the UI
// document; the COEP fallback has to provide the same arrow/Enter/Escape path here.
let dropdownShadow: ShadowRoot | null = null;
let shadowHighlight = -1;
let shadowOtpOnly = false;
// Joined ids of the rendered matches; lets re-queries with the same set skip
// the remove-and-re-add cycle that caused flicker on dynamic pages.
let openMatchesKey = "";
let openDropdownKind: "matches" | "locked" | null = null;
/** The locked menu's field scheme, so a scheme change repaints it without a re-mount. */
let openLockedScheme: MenuScheme | undefined;

function removeDropdown(): void {
	// The exit animation owns the host until it finishes; a fill response landing mid-flight must
	// not cut the card out from under the collapse.
	if (exiting) return;
	if (dropdownEl) {
		dropdownEl.remove();
		dropdownEl = null;
	}
	dropdownVouch?.stop();
	dropdownVouch = null;
	dropdownShadow = null;
	shadowHighlight = -1;
	shadowOtpOnly = false;
	setAnchorField(null);
	openMatchesKey = "";
	openDropdownKind = null;
	openLockedScheme = undefined;
}

function positionDropdown(field: HTMLInputElement): void {
	if (!dropdownEl) return;
	positionHostElement(dropdownEl, field);
}

function mountDropdown(
	field: HTMLInputElement,
	bodyHtml: string,
	opts?: RowOpts,
	animate = false,
): ShadowRoot {
	removeDropdown();
	setAnchorField(field, opts?.identity === true);
	pickerCompact = opts?.compact === true;
	pickerEstimate = opts?.estimatedHeight ?? 0;

	const root = document.createElement("div");
	root.id = DROPDOWN_ID;
	// Inline so positioning doesn't depend on the inner stylesheet parsing first. pointer-events:
	// modals set `body { pointer-events: none }`, which the host would inherit.
	root.style.cssText =
		"position: absolute; top: 0; left: 0; z-index: 2147483647; pointer-events: auto;";
	// Closed: page gets `root.shadowRoot === null`. Listener attaches to the returned shadow.
	const shadow = root.attachShadow({ mode: "closed" });
	// Box styling lives on the inner .tp-dropdown (not :host) so the host page's
	// CSS reset can't reach it across the shadow boundary.
	shadow.innerHTML = `<div class="tp-dropdown${animate ? " tp-animate" : ""}" role="listbox" aria-label="${t("autofillOpenMenu")}">${bodyHtml}</div>`;
	styleShadow(shadow, dropdownStyles);
	watchTextScale();
	applyTextScale(shadow, shadow.querySelector(".tp-dropdown") as HTMLElement);
	const listEl = shadow.querySelector<HTMLElement>(".tp-dropdown");
	if (listEl) applyColors(listEl, opts?.scheme);
	// The notes under the rows describe the list: the capped-list note, and what an identity sends.
	const notes = [".tp-more", ".tp-fills"]
		.map((sel) => listEl?.querySelector(sel)?.id)
		.filter((id): id is string => !!id);
	if (listEl && notes.length > 0) listEl.setAttribute("aria-describedby", notes.join(" "));
	dropdownShadow = shadow;
	shadowHighlight = -1;
	shadowOtpOnly = opts?.otpOnly === true;

	dropdownEl = root;
	document.body.appendChild(dropdownEl);
	dropdownVouch = vouchVisibility(root);
	positionDropdown(field);
	startPositionTracking();
	return shadow;
}

/** Renders the match picker anchored to `field`; no-op when content is unchanged to avoid flicker. */
function buildDropdown(matches: MatchSummary[], field: HTMLInputElement, opts?: RowOpts): void {
	if (matches.length === 0 && !opts?.suggest && !opts?.alias) return;

	const key = renderKey(matches, opts);
	// Same content/field already showing: keep the existing dropdown to avoid
	// flicker from re-queries on every DOM mutation.
	if (
		dropdownEl &&
		anchorField === field &&
		openDropdownKind === "matches" &&
		openMatchesKey === key
	) {
		positionDropdown(field);
		return;
	}

	// Suggest row (if any) leads, then the matches. Join verbatim (each piece is
	// already escaped html) rather than interpolating strings, which would re-escape.
	const parts: string[] = [];
	// The alias row leads a list of its own; under entries (a sign-up's identities) it follows.
	if (opts?.alias && matches.length === 0) parts.push(dropdownAlias(opts.alias));
	if (opts?.suggest) parts.push(dropdownSuggest(opts.suggest.password));
	for (const m of matches) {
		parts.push(
			dropdownItem({
				...m,
				carried: m.id === opts?.carriedId,
				compact: opts?.compact === true,
			}),
		);
	}
	if (opts?.alias && matches.length > 0) parts.push(dropdownAlias(opts.alias));
	if (opts?.more) parts.push(dropdownMore());
	if (opts?.newLogin) parts.push(dropdownNewLogin());
	if (opts?.fills) parts.push(dropdownFills(opts.fills));
	// A changed list on an already-open menu (the user typing) re-mounts the host; only a fresh
	// open gets the entrance animation, or every keystroke would replay it.
	const fresh = !dropdownEl || anchorField !== field || openDropdownKind !== "matches";
	const root = mountDropdown(field, parts.join(""), opts, fresh);
	openMatchesKey = key;
	openDropdownKind = "matches";

	// mousedown (not click) beats the field's blur; otherwise focus leaves first
	// and the click never reaches us.
	root.addEventListener("mousedown", (e) => {
		// Only a real user mousedown may act (no synthetic events).
		if (!e.isTrusted) return;
		const target = e.target as HTMLElement | null;
		// Regenerate sits inside the suggest row, so match it before data-tp-suggest.
		if (target?.closest("[data-tp-regenerate]")) {
			e.preventDefault();
			regenerateCb?.();
			return;
		}
		// The row action sits inside the row, so it must be matched before the entry id or the row
		// would treat it as a fill.
		if (target?.closest("[data-tp-open-entry]")) {
			e.preventDefault();
			const row = target.closest<HTMLElement>("[data-entry-id]");
			if (row?.dataset.entryId && pickAllowed(dropdownEl, true)) {
				openEntryCb?.(row.dataset.entryId);
			}
			return;
		}
		const item = target?.closest<HTMLElement>("[data-entry-id]");
		if (item?.dataset.entryId) {
			e.preventDefault();
			if (pickAllowed(dropdownEl, true)) pickCb?.(item.dataset.entryId, opts?.otpOnly === true);
			return;
		}
		if (target?.closest("[data-tp-suggest]")) {
			e.preventDefault();
			if (pickAllowed(dropdownEl, true)) onSuggestedCb?.();
			return;
		}
		if (target?.closest("[data-tp-alias]")) {
			e.preventDefault();
			if (pickAllowed(dropdownEl, true)) aliasCb?.();
			return;
		}
		if (target?.closest("[data-tp-new-login]")) {
			e.preventDefault();
			removeDropdown();
			newLoginCb?.();
			return;
		}
	});
}

function buildLockedDropdown(field: HTMLInputElement, scheme?: MenuScheme): void {
	if (dropdownEl && anchorField === field && openDropdownKind === "locked") {
		if (openLockedScheme !== scheme) {
			const listEl = dropdownShadow?.querySelector<HTMLElement>(".tp-dropdown");
			if (listEl) applyColors(listEl, scheme);
			openLockedScheme = scheme;
		}
		positionDropdown(field);
		return;
	}
	const fresh = !dropdownEl || anchorField !== field || openDropdownKind !== "locked";
	const root = mountDropdown(field, dropdownLocked(), { scheme }, fresh);
	openDropdownKind = "locked";
	openLockedScheme = scheme;

	// mousedown beats the field's blur; otherwise the row never gets the click.
	root.addEventListener("mousedown", (e) => {
		// Only a genuine user click opens the pop-out.
		if (!e.isTrusted) return;
		const item = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-tp-popout]");
		if (!item) return;
		e.preventDefault();
		// Capture the anchor before removeDropdown() clears it, so the caller can re-surface here.
		const field = anchorField;
		removeDropdown();
		unlockCb?.(field);
	});
}

// --- Iframe renderer (primary); the shadow path above is the COEP fallback. ---

const AUTOFILL_UI_URL = (() => {
	try {
		return api.runtime.getURL("autofill-ui.html");
	} catch {
		// An orphaned injection has no runtime; leave the URL empty and use the shadow renderer.
		return "";
	}
})();
// Our end of the private channel handed to the iframe at its READY. The page shares the window
// both of us would otherwise talk on, so everything after READY rides this port. READY's origin
// pins the hand-over, and it is NOT always the origin of the url we set as src: under Chromium's
// manifest `use_dynamic_url`, getURL hands a content script a per-session GUID origin while the
// document it loads reports the extension's static one. `extensionOrigins()` is exactly that set;
// never widen this to a bare scheme test, which any installed extension would pass.
let uiPort: MessagePort | null = null;

type IframeRender =
	| {
			kind: "matches";
			matches: MatchSummary[];
			otpOnly: boolean;
			suggest?: SuggestOpt;
			alias?: AliasRowState;
			carriedId?: string;
			// The user's compact density: one-line rows.
			compact?: boolean;
			// The field's light/dark choice; absent means follow the app's Theme.
			scheme?: MenuScheme;
			// The match list was capped; draw the "keep typing" note after the rows.
			more?: boolean;
			// A trailing "new login" row, under a login field's matches (#213).
			newLogin?: boolean;
			// An identity menu's last line.
			fills?: string;
			identity?: boolean;
			// True only for a fresh open; a filtered re-render stays still.
			animate?: boolean;
			// The menu was placed above the field, so it unfolds from the field's top edge.
			above?: boolean;
			// First-paint height, used to choose above/below before the UI reports its real size.
			estimatedHeight?: number;
	  }
	| {
			kind: "locked";
			// The field's light/dark choice; absent means follow the app's Theme.
			scheme?: MenuScheme;
			animate?: boolean;
			above?: boolean;
			estimatedHeight?: number;
	  };

// "probe" until the first mount resolves to iframe (READY) or shadow (timeout). An orphaned
// injection has no runtime URL, so it goes straight to the shadow renderer.
let uiMode: "probe" | "iframe" | "shadow" = AUTOFILL_UI_URL ? "probe" : "shadow";
let iframeHostEl: HTMLElement | null = null;
let iframeShadow: ShadowRoot | null = null;
let iframeEl: HTMLIFrameElement | null = null;
let iframeReady = false;
let pendingRender: IframeRender | null = null;
let readinessTimer: number | null = null;
let iframeMatchesKey = "";
// Whether the iframe has a keyboard-highlighted row (drives Enter-to-pick). Tracked from the
// renders and arrows we send, which the iframe applies in order, not from its UI_HIGHLIGHT: that
// arrives a round trip late and lost the race to a quick Enter.
let iframeHasHighlight = false;
// The highlighted row's entry id, for the keyboard path to "Open in Bramble" (Ctrl/Cmd+Enter).
let iframeHighlightId: string | null = null;
let iframeNavRows = 0;
// Ids last sent to the iframe. A pick naming anything else is dropped, as in relay-client.ts.
let iframeRenderedIds = new Set<string>();

/**
 * Load the iframe while the mark is up, so the first click is not a cold iframe start. On a slow
 * page the first open used to sit in the `probe` state for seconds; the menu only appeared on the
 * second click, after the UI had connected. The host stays hidden until a render shows it.
 */
function preloadUi(): void {
	if (uiMode === "shadow" || !AUTOFILL_UI_URL) return;
	if (iframeHostEl && iframeHostEl.style.display !== "none") return;
	ensureIframeHost();
	if (!iframeHostEl) return;
	iframeHostEl.style.display = "none";
	armReadinessTimeout();
}

/** Hide the iframe host (kept alive for reuse). */
function hideIframe(): void {
	affordance.setExpanded(null);
	// The UI dedupes height reports; clear its last value so the next open reports its height
	// again. Without this, a dismissed menu reopened at the same height never reports it, and the
	// host can come back at zero height with the rows rendered but invisible.
	postToUi({ type: "UI_HIDDEN" });
	if (iframeHostEl) {
		iframeHostEl.style.display = "none";
		// Drop a mid-scroll hide with it: the next show starts a fresh tracking loop,
		// whose baseline is "not hidden", so nothing would ever clear it again.
		iframeHostEl.style.visibility = "";
	}
	iframeMatchesKey = "";
	iframeHasHighlight = false;
	iframeHighlightId = null;
	setAnchorField(null);
}

/** Tear the iframe host down entirely (extension teardown / COEP fallback). */
function destroyIframeHost(): void {
	if (readinessTimer !== null) {
		clearTimeout(readinessTimer);
		readinessTimer = null;
	}
	if (iframeHostEl) {
		iframeHostEl.remove();
		iframeHostEl = null;
	}
	iframeShadow = null;
	iframeEl = null;
	iframeReady = false;
	closeUiPort();
	iframeRenderedIds = new Set();
	pendingRender = null;
	iframeMatchesKey = "";
	iframeHasHighlight = false;
	iframeHighlightId = null;
	setAnchorField(null);
}

/** Create the iframe host (closed-shadow wrapper around the extension-origin iframe), or un-hide it if it exists. */
function ensureIframeHost(): void {
	if (!AUTOFILL_UI_URL) return;
	watchTextScale();
	if (iframeHostEl) {
		if (iframeShadow) textScaleIn(iframeShadow);
		if (iframeHostEl.style.display === "none") markPickerMoved();
		iframeHostEl.style.display = "block";
		return;
	}
	const host = document.createElement("div");
	// Random id: no stable selector for the page to target the host by.
	host.id = `tp-${Math.random().toString(36).slice(2, 10)}`;
	// pointer-events: modals set `body { pointer-events: none }`, which the host would inherit.
	host.style.cssText =
		"position: absolute; top: 0; left: 0; z-index: 2147483647; margin: 0; padding: 0; border: 0; pointer-events: auto;";
	const shadow = host.attachShadow({ mode: "closed" });
	const frame = document.createElement("iframe");
	frame.src = `${AUTOFILL_UI_URL}?parentOrigin=${encodeURIComponent(location.origin)}`;
	frame.setAttribute("scrolling", "no");
	// color-scheme: light dark so the iframe isn't given an opaque Canvas backdrop
	// on dark pages (that bled a halo around the card). The menu's shadow is the frame's: drawn
	// inside, a frame cut to the menu's box would show it only in the round corners, as grey squares.
	// The radius is the menu's (.tp-list in autofill-ui.ts).
	frame.style.cssText =
		"display: block; width: 100%; height: 0; border: 0; margin: 0; background: transparent; color-scheme: light dark; border-radius: 20px; box-shadow: 0 16px 36px -14px rgba(0, 0, 0, 0.3), 0 2px 6px rgba(0, 0, 0, 0.06);";
	shadow.appendChild(frame);
	document.body.appendChild(host);
	iframeShadow = shadow;
	textScaleIn(shadow);
	iframeHostEl = host;
	iframeEl = frame;
	iframeReady = false;
}

function closeUiPort(): void {
	uiPort?.close();
	uiPort = null;
}

/** Post to the iframe over its port. No-op before the handshake. */
function postToUi(message: unknown): void {
	uiPort?.postMessage(message);
}

function flushPendingRender(): void {
	if (!iframeEl?.contentWindow || !pendingRender) return;
	const render = pendingRender;
	pendingRender = null;
	iframeRenderedIds = new Set(render.kind === "matches" ? render.matches.map((m) => m.id) : []);
	// Mirrors autofill-ui.ts: a render clears the highlight, and a busy alias row takes no keys.
	iframeHasHighlight = false;
	iframeNavRows =
		render.kind === "locked"
			? 1
			: render.matches.length +
				(render.suggest ? 1 : 0) +
				(render.alias && render.alias.state !== "busy" ? 1 : 0);
	if (render.kind === "matches") {
		postToUi({
			type: "RENDER_MATCHES",
			matches: render.matches,
			otpOnly: render.otpOnly,
			suggest: render.suggest,
			alias: render.alias,
			carriedId: render.carriedId,
			compact: render.compact === true,
			scheme: render.scheme,
			more: render.more === true,
			newLogin: render.newLogin === true,
			fills: render.fills,
			animate: render.animate === true,
			above: render.above === true,
			maxHeight: pickerMaxHeight,
		});
	} else {
		postToUi({
			type: "RENDER_LOCKED",
			scheme: render.scheme,
			animate: render.animate === true,
			above: render.above === true,
			maxHeight: pickerMaxHeight,
		});
	}
}

/** First-mount fallback: if the iframe never reports ready (e.g. COEP blocks it), switch to the shadow renderer. */
function armReadinessTimeout(): void {
	if (readinessTimer !== null || iframeReady) return;
	readinessTimer = window.setTimeout(() => {
		readinessTimer = null;
		if (iframeReady) return;
		uiMode = "shadow";
		const field = anchorField;
		const render = pendingRender;
		destroyIframeHost();
		if (field && render) {
			if (render.kind === "matches")
				buildDropdown(render.matches, field, {
					otpOnly: render.otpOnly,
					// Carried over, or falling back to the shadow renderer silently drops whichever
					// extra row was on offer: the suggestion as well as the alias.
					suggest: render.suggest,
					alias: render.alias,
					more: render.more === true,
					newLogin: render.newLogin === true,
					fills: render.fills,
					identity: render.identity === true,
					compact: render.compact === true,
					scheme: render.scheme,
				});
			else buildLockedDropdown(field, render.scheme);
		}
	}, 700);
}

function iframeShow(field: HTMLInputElement, render: IframeRender): void {
	const wasVisible = !!iframeHostEl && iframeHostEl.style.display !== "none";
	ensureIframeHost();
	if (!wasVisible) pickerHeight = 0;
	if (!iframeHostEl) return;
	setAnchorField(field, render.kind === "matches" && render.identity === true);
	pickerCompact = render.kind === "matches" && render.compact === true;
	pickerEstimate = render.estimatedHeight ?? 0;
	render.animate = !wasVisible;
	positionHostElement(iframeHostEl, field);
	render.above = pickerAbove;
	startPositionTracking();
	// Skip a redundant re-post when the same content is already showing here.
	// The alias state belongs in this key exactly as it does in the shadow renderer's: without it
	// idle and busy hash the same, the re-post is skipped as redundant, and the row never leaves
	// the state it was first drawn in. This is the primary renderer, so that is the whole spinner.
	const key =
		render.kind === "matches"
			? renderKey(render.matches, {
					suggest: render.suggest,
					alias: render.alias,
					carriedId: render.carriedId,
					more: render.more === true,
					newLogin: render.newLogin === true,
					fills: render.fills,
					identity: render.identity === true,
					compact: render.compact === true,
					scheme: render.scheme,
				})
			: `\0locked${render.scheme ? `h:${render.scheme}` : ""}`;
	if (iframeReady && key === iframeMatchesKey) return;
	iframeMatchesKey = key;
	pendingRender = render;
	if (iframeReady) flushPendingRender();
	else armReadinessTimeout();
}

/** Gate for anything that fills: a click must also have waited out EARLY_CLICK_MS. */
function pickAllowed(host: HTMLElement | null, pointer: unknown): boolean {
	if (pointer === true && clickIsEarly()) return false;
	if (!host || !hostIsTrustworthy(host)) return false;
	// The frame renderer vouches for its own clicks (autofill-ui.ts); the shadow one is vouched here.
	if (pointer === true && host === dropdownEl && dropdownVouch) {
		if (dropdownVouch.justVisible()) return false;
		if (!dropdownVouch.visible()) {
			showKeyboardHint();
			return false;
		}
	}
	return true;
}

/** Under a refused click, say how to fill from the keyboard instead. */
function showKeyboardHint(): void {
	const list = dropdownShadow?.querySelector(".tp-dropdown");
	if (!list || list.querySelector(".tp-hint")) return;
	const hint = document.createElement("div");
	hint.className = "tp-hint";
	hint.setAttribute("role", "status");
	hint.textContent = t("pickerUseKeyboard");
	list.append(hint);
	if (anchorField) positionDropdown(anchorField);
}

// --- The visible host (shadow or iframe), positioning, and dismissal ---

/** The host element of whichever picker is currently *visible* (shadow or iframe). */
function activeHost(): HTMLElement | null {
	if (dropdownEl) return dropdownEl;
	if (iframeHostEl && iframeHostEl.style.display !== "none") return iframeHostEl;
	return null;
}

function repositionActive(): void {
	const host = activeHost();
	if (host && anchorField) positionHostElement(host, anchorField);
}

// --- Collapse-to-mark exit ---
// On a pick, the open menu shrinks into the in-field mark instead of vanishing. The animation
// itself is shared with the relayed host (menu-collapse.ts); this keeps the picker's exit state.
let exitAnim: MenuCollapse | null = null;
let exiting = false;

/** Cancel an in-flight exit and put the host back in its normal state. A new query or an explicit
 *  dismissal can arrive before the exit is up. */
function cancelExit(): void {
	if (exitAnim) {
		exitAnim.cancel();
		exitAnim = null;
	}
	exiting = false;
	const host = activeHost();
	if (host) host.style.pointerEvents = "auto";
}

/** Collapse the open menu into `target` (the mark's viewport rect), then remove it. Falls back to
 *  an instant close when there is no mark, no host, no WAAPI, or a zero-size host. */
function dismissTo(target: DOMRect | null): void {
	// A pick is the field being used, not held. Release the native autocomplete now rather than
	// after the collapse: a second mark click during the animation must see the page's own token,
	// or the field model can stop recognising the field and the next menu has nothing to offer.
	releaseAutocomplete();
	// A pick during an in-flight exit takes the host back, so cancel the old one first.
	cancelExit();
	const origin = target
		? { x: target.left + target.width / 2, y: target.top + target.height / 2 }
		: null;
	const exit = startMenuCollapse(activeHost(), origin, () => {
		exitAnim = null;
		exiting = false;
		removeActiveUi();
	});
	if (!exit) {
		removeActiveUi();
		return;
	}
	exiting = true;
	exitAnim = exit;
}

/** Dismiss whichever picker is showing (shadow dropdown or iframe). The iframe is hidden, not destroyed, so it can be reused without re-loading. */
function removeActiveUi(): void {
	cancelExit();
	removeDropdown();
	hideIframe();
}

// --- Renderer routing: iframe is primary, shadow is the COEP fallback. ---

function showMatchesUi(matches: MatchSummary[], field: HTMLInputElement, opts?: RowOpts): void {
	if (matches.length === 0 && !opts?.suggest && !opts?.alias) return;
	cancelExit();
	if (uiMode === "shadow") {
		buildDropdown(matches, field, opts);
		return;
	}
	iframeShow(field, {
		kind: "matches",
		matches,
		otpOnly: opts?.otpOnly === true,
		suggest: opts?.suggest,
		alias: opts?.alias,
		carriedId: opts?.carriedId,
		compact: opts?.compact === true,
		scheme: opts?.scheme,
		more: opts?.more === true,
		newLogin: opts?.newLogin === true,
		fills: opts?.fills,
		identity: opts?.identity === true,
		estimatedHeight: opts?.estimatedHeight,
	});
}

function showLockedUi(
	field: HTMLInputElement,
	estimatedHeight?: number,
	scheme?: MenuScheme,
): void {
	cancelExit();
	if (uiMode === "shadow") {
		buildLockedDropdown(field, scheme);
		return;
	}
	iframeShow(field, { kind: "locked", estimatedHeight, scheme });
}

// Handshake: READY from OUR iframe's window on an extension origin (a page-forged postMessage has a
// different source, and a frame navigated off the extension a different scheme) gets a fresh port.
// Nothing else is taken from the window. A reloaded frame says READY again and gets a new one.
window.addEventListener("message", (e) => {
	const win = iframeEl?.contentWindow;
	if (!win || e.source !== win) return;
	if ((e.data as { type?: string } | undefined)?.type !== "AUTOFILL_UI_READY") return;
	if (!extensionOrigins().has(e.origin)) return;
	closeUiPort();
	const channel = new MessageChannel();
	uiPort = channel.port1;
	uiPort.onmessage = onUiMessage;
	win.postMessage({ type: "UI_CONNECT" }, e.origin, [channel.port2]);
});

// Bridge from the iframe, over the port only. Ready is the iframe's ack, not its READY, so a frame
// that never takes our port falls back to the shadow renderer like one that never loads.
function onUiMessage(e: MessageEvent): void {
	const msg = e.data as
		| { type: "UI_CONNECTED" }
		| { type: "UI_RESIZE"; height?: number }
		| { type: "UI_PICK"; entryId?: string; otpOnly?: boolean; pointer?: boolean }
		| { type: "UI_POPOUT" }
		| { type: "UI_USE_SUGGESTED"; pointer?: boolean }
		| { type: "UI_REGENERATE" }
		| { type: "UI_USE_ALIAS"; pointer?: boolean }
		| { type: "UI_NEW_LOGIN" }
		| { type: "UI_OPEN_ENTRY"; entryId?: string; pointer?: boolean }
		| { type: "UI_HIGHLIGHT"; active?: boolean; entryId?: string; label?: string }
		| { type: "UI_POINTER"; x?: number; y?: number }
		| undefined;
	switch (msg?.type) {
		case "UI_CONNECTED":
			iframeReady = true;
			uiMode = "iframe";
			if (readinessTimer !== null) {
				clearTimeout(readinessTimer);
				readinessTimer = null;
			}
			flushPendingRender();
			break;
		case "UI_RESIZE":
			if (iframeEl) {
				const most = 400 * currentTextScale();
				pickerHeight = Math.max(0, Math.min(most, Number(msg.height) || 0));
				iframeEl.style.height = `${pickerHeight}px`;
				// The height is what tells us whether the menu fits below the field. Re-place it now
				// that the real height is known (the first placement ran while the iframe was 0 tall).
				repositionActive();
			}
			break;
		case "UI_POINTER":
			if (iframeHostEl && typeof msg.x === "number" && typeof msg.y === "number") {
				const rect = iframeHostEl.getBoundingClientRect();
				pointerCb?.(rect.left + msg.x, rect.top + msg.y);
			}
			break;
		case "UI_HIGHLIGHT":
			iframeHasHighlight = msg.active === true;
			iframeHighlightId =
				msg.active === true && typeof msg.entryId === "string" ? msg.entryId : null;
			if (typeof msg.label === "string" && msg.label) affordance.announce(msg.label);
			break;
		case "UI_PICK":
			if (
				typeof msg.entryId === "string" &&
				iframeRenderedIds.has(msg.entryId) &&
				pickAllowed(iframeHostEl, msg.pointer)
			) {
				pickCb?.(msg.entryId, !!msg.otpOnly);
			}
			break;
		case "UI_POPOUT": {
			// Capture the anchor before hideIframe() clears it, so the caller can re-surface here.
			const field = anchorField;
			hideIframe();
			unlockCb?.(field);
			break;
		}
		case "UI_USE_SUGGESTED":
			// Using the suggestion fills the page field, so it needs the same
			// anti-clickjacking gate as a secret pick.
			if (pickAllowed(iframeHostEl, msg.pointer)) onSuggestedCb?.();
			break;
		case "UI_REGENERATE":
			regenerateCb?.();
			break;
		case "UI_USE_ALIAS":
			// Creating an alias spends the user's allowance and fills the page field, so it takes
			// the same anti-clickjacking gate as a secret pick.
			if (pickAllowed(iframeHostEl, msg.pointer)) aliasCb?.();
			break;
		case "UI_NEW_LOGIN":
			hideIframe();
			newLoginCb?.();
			break;
		case "UI_OPEN_ENTRY":
			// Opening the entry detail is not a fill, but it is still a user action on a row the page
			// could try to clickjack; use the same visibility gate and only an id we rendered.
			if (
				typeof msg.entryId === "string" &&
				iframeRenderedIds.has(msg.entryId) &&
				pickAllowed(iframeHostEl, msg.pointer)
			) {
				openEntryCb?.(msg.entryId);
			}
			break;
	}
}

/** Arrow/Enter/Escape navigation for the open shadow (COEP fallback) dropdown. */
function shadowRows(): HTMLElement[] {
	return dropdownShadow
		? [...dropdownShadow.querySelectorAll<HTMLElement>(".tp-item[role='option']")]
		: [];
}

function setShadowHighlight(index: number): void {
	const rows = shadowRows();
	if (rows.length === 0) return;
	shadowHighlight = Math.max(0, Math.min(rows.length - 1, index));
	rows.forEach((row, i) => {
		const active = i === shadowHighlight;
		row.classList.toggle("tp-active", active);
		row.setAttribute("aria-selected", active ? "true" : "false");
		if (active) row.scrollIntoView({ block: "nearest" });
	});
}

function activateShadowRow(row: HTMLElement): void {
	// The shadow dropdown lives in the page's DOM, so a page can hide it (COEP forces this
	// renderer). A keyboard pick takes the same on-screen gate as a click: otherwise ArrowDown,
	// Enter fills from a menu the user cannot see.
	if (!pickAllowed(dropdownEl, false)) return;
	const entryId = row.dataset.entryId;
	if (entryId) {
		pickCb?.(entryId, shadowOtpOnly);
		return;
	}
	if (row.dataset.tpSuggest) {
		onSuggestedCb?.();
		return;
	}
	if (row.dataset.tpAlias) {
		aliasCb?.();
		return;
	}
	if (row.dataset.tpPopout) {
		const field = anchorField;
		removeActiveUi();
		unlockCb?.(field);
	}
}

function handleShadowKey(e: KeyboardEvent): boolean {
	if (!dropdownShadow || !dropdownEl || dropdownEl.style.display === "none") return false;
	const rows = shadowRows();
	if (e.key === "ArrowDown" || e.key === "ArrowUp") {
		e.preventDefault();
		if (rows.length === 0) return true;
		const delta = e.key === "ArrowDown" ? 1 : -1;
		const next =
			shadowHighlight < 0
				? delta > 0
					? 0
					: rows.length - 1
				: Math.max(0, Math.min(rows.length - 1, shadowHighlight + delta));
		setShadowHighlight(next);
		return true;
	}
	if (e.key === "Escape") {
		e.preventDefault();
		dismissCb?.();
		removeActiveUi();
		return true;
	}
	if (e.key === "Enter" && shadowHighlight >= 0) {
		const row = rows[shadowHighlight];
		if (row) {
			e.preventDefault();
			activateShadowRow(row);
			return true;
		}
	}
	return false;
}

/** Arrow/Enter/Escape navigation for the open dropdown; returns true if the key was consumed. */
function handleDropdownKey(e: KeyboardEvent): boolean {
	if (document.activeElement !== anchorField) return false;
	if (uiMode === "iframe") return handleIframeKey(e);
	return handleShadowKey(e);
}

/** The iframe half of the keyboard path. */
function handleIframeKey(e: KeyboardEvent): boolean {
	if (!iframeReady || !iframeHostEl || iframeHostEl.style.display === "none") return false;
	if (!iframeEl?.contentWindow) return false;
	if (e.key === "ArrowDown" || e.key === "ArrowUp") {
		e.preventDefault();
		postToUi({ type: "UI_KEY", key: e.key });
		if (iframeNavRows > 0) iframeHasHighlight = true;
		return true;
	}
	if (e.key === "Escape") {
		e.preventDefault();
		dismissCb?.();
		hideIframe();
		return true;
	}
	// Enter only picks when a row is highlighted; otherwise the form submits normally. Ctrl/Cmd+Enter
	// is the row's secondary action ("Open in Bramble"), which is otherwise pointer-only.
	if (e.key === "Enter" && iframeHasHighlight) {
		e.preventDefault();
		if ((e.ctrlKey || e.metaKey) && iframeHighlightId) {
			// Same trust gate as the click path: the id is one we rendered, and the menu must be on
			// screen. A keyboard press has no pointer coordinates, so no pointer evidence is sent.
			if (iframeRenderedIds.has(iframeHighlightId) && pickAllowed(iframeHostEl, false)) {
				openEntryCb?.(iframeHighlightId);
			}
			return true;
		}
		postToUi({ type: "UI_KEY", key: "Enter" });
		return true;
	}
	return false;
}

// Tear both renderers down when the extension context is lost.
onTeardown(() => {
	stopPositionTracking();
	removeDropdown();
	destroyIframeHost();
});

/** The autofill picker facade. Hides the iframe-vs-shadow split, the bridge, positioning, and keyboard nav. */
export const picker = {
	showMatches: showMatchesUi,
	showLocked: showLockedUi,
	/** Warm the iframe while the mark is up, so the first click is not a cold start. */
	preload: preloadUi,
	reposition: repositionActive,
	remove: removeActiveUi,
	/** Collapse the open menu into the in-field mark, then remove it. */
	dismissTo,
	/** True while that exit is running: the menu is on its way out, not open for interaction. */
	isExiting: () => exiting,
	// Dismiss only the shadow-dropdown renderer (no-op in iframe mode); preserves
	// the original's removeDropdown-vs-removeActiveUi distinction at its call sites.
	removeDropdown,
	activeHost,
	/** The page field the visible picker is anchored to (the field its row belongs to). */
	anchorField: () => anchorField,
	clickIsOnAnchor,
	handleKey: handleDropdownKey,
	/** Fired with (entryId, otpOnly) when the user picks a match. */
	onPick(cb: (entryId: string, otpOnly: boolean) => void): void {
		pickCb = cb;
	},
	/** Fired when the user requests the unlock pop-out (locked row / iframe pop-out). */
	onUnlockRequest(cb: (field: HTMLInputElement | null) => void): void {
		unlockCb = cb;
	},
	/** Fired when the user dismisses the picker via the keyboard (Escape). */
	onDismiss(cb: () => void): void {
		dismissCb = cb;
	},
	/** Fired when the user chooses the generated-password suggestion row. */
	onUseSuggested(cb: () => void): void {
		onSuggestedCb = cb;
	},
	/** Fired when the user clicks the regenerate button on the suggestion row. */
	onRegenerate(cb: () => void): void {
		regenerateCb = cb;
	},
	/** Fired when the user chooses the email-alias row, in any state it accepts a click in. */
	onUseAlias(cb: () => void): void {
		aliasCb = cb;
	},
	/** Fired when the user chooses the "new login" row. */
	onNewLogin(cb: () => void): void {
		newLoginCb = cb;
	},
	/** Fired when the user asks to open a row's entry in the full Bramble window. */
	onOpenEntry(cb: (entryId: string) => void): void {
		openEntryCb = cb;
	},
	/** A click inside the menu, in the parent's viewport coordinates. */
	onPointer(cb: (x: number, y: number) => void): void {
		pointerCb = cb;
	},
};
