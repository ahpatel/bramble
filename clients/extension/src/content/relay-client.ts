/// <reference types="chrome" />

// Field-frame side of the relayed picker. The iframe ELEMENT lives in the top frame
// (see relay-host.ts), but the conversation with the UI document stays here, so the
// trust model is the same one the non-relayed picker has always used: summaries go to
// a window we pinned by origin, and a pick is honoured only when it comes back from
// that same window. See docs/autofill.md.
//
// SECURITY, in the order it matters:
//  1. The UI window is pinned from an announcement whose `event.origin` is one of OUR
//     extension origins. `origin` is browser-set, so no page can impersonate it.
//  2. That window is handed a private MessagePort, posted with an exact targetOrigin, and
//     nothing is sent or taken until the UI acknowledges on that port. Summaries, keys and
//     picks then travel only over it. The page shares this frame's window, so window
//     messages can never be told apart from ours; a port it never held can. If page script
//     wins the race for the UI's port, we never get the ack: a dead picker, never a fill.
//  3. A pick must name an entry we actually rendered.
// Secrets never travel any of this. The pick is only an id; the fill still goes
// through AUTOFILL_SELECT on this frame's own verified background channel.

import { isExtensionOrigin } from "./ext-origin";
import type { FrameRelay, RelayRect } from "./frame-relay";
import type { AliasRowState } from "./html/dropdown-alias";
import type { MenuScheme } from "./menu-scheme";
import type { MatchSummary } from "./types";

// The UI announces itself; this frame cannot go looking for it. `window.frames`
// exposes only DOCUMENT-TREE child browsing contexts, and the host parks the UI
// inside a closed shadow root, so it is unreachable by index from here. Reversing
// the handshake keeps that shadow root without weakening anything: the pin is still
// decided by the announcement's browser-set origin.
const HERE = "tp-ui-here";

export type SuggestOpt = { password: string };
export type RelayRender =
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
			// An identity menu's last line: what a pick sends.
			fills?: string;
	  }
	| { kind: "locked"; scheme?: MenuScheme };

export interface RelayClientHandlers {
	onPick(entryId: string, otpOnly: boolean): void;
	onPopout(): void;
	onHighlight(active: boolean, label?: string): void;
	onUseSuggested(): void;
	onRegenerate(): void;
	onNewLogin(): void;
	/** A row's "open in Bramble" action, for an id this frame actually rendered. */
	onOpenEntry(entryId: string): void;
}

let relay: FrameRelay | null = null;
let handlers: RelayClientHandlers | null = null;

let relayId: string | null = null;
let uiWindow: Window | null = null;
let uiPort: MessagePort | null = null;
let connected = false;
let pending: RelayRender | null = null;
// Ids currently on screen. A pick naming anything else is dropped.
let renderedIds = new Set<string>();
let otpOnlyFlag = false;
// Whether the UI has a keyboard-highlighted row (gates Enter-to-pick). Tracked from the renders and
// arrows we send, which the UI applies in order, as picker.ts does: its UI_HIGHLIGHT arrives a
// round trip late and lost the race to a quick Enter.
let highlighted = false;
// The rows the UI's arrows move through; mirrors autofill-ui.ts (a busy alias row takes no keys).
let navRows = 0;

/** True while a relayed picker is open in an ancestor frame. */
export function relayedPickerIsOpen(): boolean {
	return relayId !== null;
}

/** True once the UI document has taken our port and acknowledged on it. */
export function relayedPickerIsLive(): boolean {
	return connected;
}

function newRelayId(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function post(message: unknown): void {
	if (!connected) return;
	try {
		uiPort?.postMessage(message);
	} catch {
		// The UI frame can be torn down by the host at any moment.
	}
}

function flush(): void {
	if (!pending || !relayedPickerIsLive()) return;
	const render = pending;
	pending = null;
	highlighted = false;
	navRows =
		render.kind === "locked"
			? 1
			: render.matches.length +
				(render.suggest ? 1 : 0) +
				(render.alias && render.alias.state !== "busy" ? 1 : 0);
	if (render.kind === "locked") {
		renderedIds = new Set();
		post({ type: "RENDER_LOCKED", scheme: render.scheme });
		return;
	}
	renderedIds = new Set(render.matches.map((m) => m.id));
	otpOnlyFlag = render.otpOnly;
	post({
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
	});
}

/**
 * Ask an ancestor to host a picker for `rect` and render `render` into it. Repeated
 * calls re-park the existing host rather than opening a second relay.
 */
export function showRelayed(rect: RelayRect, render: RelayRender): void {
	if (!relay) return;
	if (!relayId) relayId = newRelayId();
	pending = render;
	relay.open(relayId, rect);
	// Nothing to do if the UI has not announced yet; `pending` is flushed when it does.
	flush();
}

/** Re-park an open relayed picker as the field moves. */
export function repositionRelayed(rect: RelayRect): void {
	if (relay && relayId) relay.open(relayId, rect);
}

/** Withdraw the relayed picker and forget the UI binding. */
export function closeRelayed(collapse = false): void {
	if (relay && relayId) relay.close(relayId, collapse);
	relayId = null;
	uiWindow = null;
	if (uiPort) {
		uiPort.onmessage = null;
		uiPort.close();
	}
	uiPort = null;
	connected = false;
	pending = null;
	renderedIds = new Set();
	highlighted = false;
	navRows = 0;
}

/** Forward a navigation key to the relayed UI. `open` is Ctrl/Cmd+Enter: open, don't fill. */
export function keyToRelayed(key: string, open = false): void {
	if (!relayedPickerIsLive()) return;
	post({ type: "UI_KEY", key, open: open || undefined });
	if ((key === "ArrowDown" || key === "ArrowUp") && navRows > 0) highlighted = true;
}

/** Whether a row is highlighted, so Enter picks rather than submitting the form. */
export function relayedHasHighlight(): boolean {
	return highlighted;
}

// Handshake only. Nothing but the announcement is ever taken from the window.
function handleMessage(e: MessageEvent): void {
	if (!relayId || uiWindow) return;
	const data = e.data as { __tp?: string; relayId?: string } | undefined;
	if (!data || typeof data !== "object" || data.__tp !== HERE) return;
	if (data.relayId !== relayId) return;
	if (!isExtensionOrigin(e.origin)) return;
	if (!e.source) return;
	uiWindow = e.source as Window;
	const channel = new MessageChannel();
	uiPort = channel.port1;
	uiPort.onmessage = onUiMessage;
	try {
		uiWindow.postMessage({ type: "UI_CONNECT", relayId }, e.origin, [channel.port2]);
	} catch {
		// The UI frame can be torn down by the host at any moment.
	}
}

function onUiMessage(e: MessageEvent): void {
	const data = e.data as { type?: string } | undefined;
	if (!data || typeof data !== "object") return;
	if (data.type === "UI_CONNECTED") {
		connected = true;
		flush();
		return;
	}
	if (!connected) return;
	switch (data.type) {
		case "UI_PICK": {
			const entryId = (data as { entryId?: unknown }).entryId;
			// Range-check against what we rendered; the UI is untrusted plumbing.
			if (typeof entryId !== "string" || !renderedIds.has(entryId)) return;
			handlers?.onPick(entryId, otpOnlyFlag);
			break;
		}
		case "UI_HIGHLIGHT": {
			const d = data as { active?: unknown; label?: unknown };
			highlighted = !!d.active;
			handlers?.onHighlight(!!d.active, typeof d.label === "string" ? d.label : undefined);
			break;
		}
		case "UI_POPOUT":
			handlers?.onPopout();
			break;
		case "UI_USE_SUGGESTED":
			handlers?.onUseSuggested();
			break;
		case "UI_REGENERATE":
			handlers?.onRegenerate();
			break;
		case "UI_NEW_LOGIN":
			handlers?.onNewLogin();
			break;
		case "UI_OPEN_ENTRY": {
			const entryId = (data as { entryId?: unknown }).entryId;
			if (typeof entryId !== "string" || !renderedIds.has(entryId)) return;
			handlers?.onOpenEntry(entryId);
			break;
		}
	}
}

/** Wire this frame's relayed-picker channel. Call once, from the content script. */
export function installRelayClient(r: FrameRelay, h: RelayClientHandlers): void {
	relay = r;
	handlers = h;
	window.addEventListener("message", handleMessage);
}

/** Test seam: drop all relay state and listeners. */
export function resetRelayClient(): void {
	closeRelayed();
	window.removeEventListener("message", handleMessage);
	relay = null;
	handlers = null;
}
