/// <reference types="chrome" />

// Content-script entry: bootstraps autofill and wires DOM events to the picker,
// capture, fill, and corner-prompt modules. Holds the page-level display policy
// (the cached query result and the auto-open silence flag); the picker reports
// user actions back through callbacks.

import type { IdentityFillValues } from "@core/identity/fill-values";
import type { DetailKind, IdentitySlot } from "@core/identity/slots";
import type { AutofillDensity } from "@core/util/autofill-density";
import type { AutofillTrigger } from "@core/util/autofill-trigger";
import { affordance } from "./affordance";
import { maybeCommitCapture, noteGeneratedPassword, onPasswordEnter } from "./capture";
import { api } from "./content-api";
import { handleCornerField, handleCornerPromptShow, queryCornerPrompt } from "./corner-prompt";
import {
	anchorIsLive,
	cardFieldsPresent,
	composedTarget,
	couldBeCandidate,
	deepActiveElement,
	deepQueryAll,
	hasInteractiveCaptcha,
	isOnScreen,
	isRendered,
	type KindOptions,
	kindOf,
	labelText,
	type PageFieldModel,
	pageUsesShadowDom,
	sectionOf,
	splitOtpFields,
	usernameFieldFor,
} from "./detection";
import { getPageFields, invalidatePageFields } from "./field-model";
import {
	fillCard,
	fillCustomFields,
	fillForm,
	fillOtp,
	fillPasswordFields,
	fillTextField,
	getLastFilledPassword,
	isFilling,
	submitFromField,
} from "./fill";
import { installFrameRelay, type RelayRect } from "./frame-relay";
import type { AliasRowState } from "./html/dropdown-alias";
import { t } from "./i18n";
import { identitiesSeen, watchIdentitiesSeen } from "./identities-seen";
import { detailKind, type IdentitySection } from "./identity-detect";
import { cancelIdentityFill, endIdentityFillPass, fillIdentity } from "./identity-fill";
import { hostIsTrustworthy } from "./legibility";
import { onTeardown, safeRequest, safeSendMessage } from "./lifecycle";
import { menuSchemeFor } from "./menu-scheme";
import {
	holdGeneratedPassword,
	requestGeneratedPassword,
	takeGeneratedPassword,
} from "./password-gen";
import { picker } from "./picker";
import { MAX_MENU_HEIGHT } from "./placement";
import {
	closeRelayed,
	installRelayClient,
	keyToRelayed,
	relayedHasHighlight,
	relayedPickerIsLive,
	relayedPickerIsOpen,
	repositionRelayed,
	showRelayed,
} from "./relay-client";
import { closeRelayHost, destroyRelayHost, relayHostContains, showRelayHost } from "./relay-host";
import {
	isAccountCreationForm,
	isOnAccountCreationForm,
	shouldSuggestAlias,
	shouldSuggestPassword,
	signupPasswordFields,
} from "./signup-detect";
import type {
	AliasCreateResponse,
	AutofillQueryResponse,
	AutofillSelectResponse,
	AutofillSubmitRevalidationResponse,
	CornerPromptPayload,
	FillPayload,
	MatchSummary,
	QueryResult,
} from "./types";
import {
	isBrowserReplacement,
	isUserInput,
	placedByUser,
	typedQuery,
	watchUserInput,
} from "./user-input";

/** The entries a field's kind would show, before the typed-login filter and the card carry. */
function entriesForKind(
	result: QueryResult,
	kind: ReturnType<typeof kindOf> | "identity",
): MatchSummary[] {
	if (kind === "identity") return result.identities ?? [];
	if (kind === "card") return result.cards;
	if (kind === "otp") return result.otps ?? [];
	return result.logins;
}

let mutationObserver: MutationObserver | null = null;

// `null` until the first query response: distinguishes "unknown" from "queried,
// came back empty" (a locked default would flash "Vault locked" on every load).
let cachedResult: QueryResult | null = null;
// The user turned page autofill off (Settings -> General). Learned from a query response, or
// pushed by the background when the toggle flips. While set, this frame shows no dropdown of any
// kind - matches, the "Vault locked" row, and the generated-password suggestion alike - and stops
// querying until it's turned back on. The background refuses the same requests regardless; this
// is what keeps a disabled page from asking, and from drawing anything the answer can't reach.
let autofillDisabled = false;
// What a click into a candidate field does. "icon" (the default) shows the in-field mark and keeps
// the list closed until it is clicked; "focus" opens the list; "shortcut" draws nothing. Learned
// from every query response and pushed when the setting changes.
let autofillTrigger: AutofillTrigger = "icon";
// The list's row layout. "comfortable" gives the title its own row and the username the next;
// "compact" puts both on one line. Learned from every query response and pushed on change.
let autofillDensity: AutofillDensity = "comfortable";

// Local copies of the guards and defaults. The types come from @core, but a runtime import of
// those modules would make Vite hoist them into a chunk shared with the background entry, and
// this content script loads as a classic script that cannot import one. Keep in step with
// packages/core/src/util/autofill-trigger.ts and autofill-density.ts.
function isAutofillTrigger(value: unknown): value is AutofillTrigger {
	return value === "icon" || value === "focus" || value === "shortcut";
}
function isAutofillDensity(value: unknown): value is AutofillDensity {
	return value === "compact" || value === "comfortable";
}
// The one-time "what is this mark?" hint is due. Cleared the first time it is shown, and
// `autofillHintShown` keeps an in-flight query from setting the hint due again after the ack.
let autofillHintDue = false;
let autofillHintShown = false;
// Set when the user explicitly closes the popover; suppresses redisplay from
// re-queries until they re-engage (focus, type, or mousedown on a field).
let silenceAutoOpen = false;
// Set while the answer to a pick's refresh is out. Whatever the user does next drops an answer in
// flight (cancelOperations), so a menu opened before it lands asks again.
let refreshOut = false;
// Field to re-surface on the next query response even if it isn't focused. Set when the vault
// unlocks while a "Vault locked" picker is open: unlocking via the toolbar/pop-out moves focus
// off the page, so focusedCandidate() is null. See issue #20.
let reshowField: HTMLInputElement | null = null;
// The field the user clicked "unlock" from. Clicking the locked row dismisses the picker, so on
// unlock there's no active host to refresh; we re-surface matches on this field instead.
let pendingUnlockField: HTMLInputElement | null = null;
let lastCheck = 0;
// Pending coalesced re-query (see scheduleQuery), and whether a DOM change went
// unqueried because the tab was hidden at the time.
let queryTimer: ReturnType<typeof setTimeout> | null = null;
let missedWhileHidden = false;
let queryGeneration = 0;
let submitGeneration = 0;

type TargetKind = "login" | "card" | "otp" | "identity";
type ActiveFill = {
	target: HTMLInputElement;
	targetKind: TargetKind;
	// Whether a successful login fill should re-query behind the scenes. A pick from the menu
	// does, so the next open leads with the login just used; a launch fill does not, because the
	// page is not there to show the reordered list.
	refresh: boolean;
	/** A launch claim, which nobody clicked for, so a page script moving focus doesn't cancel it. */
	launch?: boolean;
	/** An identity pick: the entry, its name and the page's languages, for the follow-up a
	 *  re-render asks and the chip. */
	identity?: { entryId: string; slots: IdentitySlot[]; langs: string[]; name: string };
};

let activeFill: ActiveFill | null = null;
/** This tab holds a launch grant the user hasn't taken over from yet. */
let launchWatch = false;

function cancelFill(): void {
	activeFill = null;
	submitGeneration++;
}

function cancelSubmit(): void {
	submitGeneration++;
}

/** The person moved on: a key, a click, typing, another menu. An identity fill finishes what it
 *  started and skips its second pass. */
function cancelOperations(): void {
	queryGeneration++;
	cancelFill();
	endIdentityFillPass();
}

/** Nothing more is written: a lock, autofill switched off, the page hidden or left. */
function endOperations(): void {
	cancelOperations();
	cancelIdentityFill();
}

/** Fields the person typed into during this visit: an identity pick leaves them as they are. */
const typedFields = new WeakSet<Element>();

function documentIsActive(): boolean {
	return document.visibilityState === "visible" && document.hasFocus();
}

/** For a launch, which nobody clicked in this document: a frame doesn't have focus on load. */
function documentIsVisible(): boolean {
	return document.visibilityState === "visible";
}

// --- Picker placement -------------------------------------------------------
// A hosted-fields card input sits in an iframe barely taller than the input, where a
// dropdown is clipped away. Then an ancestor hosts the element and this frame keeps
// the conversation with it. See docs/autofill.md.

const frameRelay = installFrameRelay({ window, document });
// The field a relayed picker belongs to; picker.anchorField() is null in that mode.
let relayedField: HTMLInputElement | null = null;

function rectOf(field: HTMLInputElement): RelayRect {
	const r = field.getBoundingClientRect();
	return {
		x: r.left,
		y: r.top,
		width: r.width,
		height: r.height,
		rtl: getComputedStyle(field).direction === "rtl",
	};
}

// The top page never brought a relayed picker up (COEP blocks the UI there, or no content script
// runs there), so this frame stops asking it for the rest of the page's life.
let relayUnavailable = false;
const RELAY_READY_MS = 2000;
let relayReadyTimer: ReturnType<typeof setTimeout> | null = null;
// Re-draws the latest relayed render here, should the relay never come up.
let relayFallback: (() => void) | null = null;

/**
 * Where a picker for `field` is drawn. In a frame, a card picker is always hosted by the top page:
 * drawn here it is subject to whatever the embedding page does around this frame (fading or
 * filtering it costs it its clicks) and never hears a click on that page. A login picker is
 * hosted there only for a same-site frame, because the top page can read a picker it hosts off
 * its own DOM. See docs/autofill.md.
 */
function placement(field: HTMLInputElement): "relay" | "local" | "none" {
	if (frameRelay.isTop()) return "local";
	// A card or an address in a provider's frame is relayed from any site, sized to its fields.
	const kind = fieldKind(getPageFields(), field);
	if (kind !== "card" && kind !== "identity" && cachedResult?.sameSiteAsTop !== true) {
		return "local";
	}
	if (!relayUnavailable) return "relay";
	// Nowhere upstairs: draw here if there is room. A dropdown clipped to nothing helps no one.
	return frameRelay.needsRelay(rectOf(field)) ? "none" : "local";
}

/** Give the top page a moment to bring the relayed picker up; if it never does, draw it here. */
function armRelayFallback(redraw: () => void): void {
	relayFallback = redraw;
	if (relayReadyTimer !== null || relayedPickerIsLive()) return;
	relayReadyTimer = setTimeout(() => {
		relayReadyTimer = null;
		if (relayedPickerIsLive() || !relayedField) return;
		relayUnavailable = true;
		const fallback = relayFallback;
		dropRelayed();
		fallback?.();
	}, RELAY_READY_MS);
}

/** The field the visible picker belongs to, whichever renderer is showing it. */
function anchorField(): HTMLInputElement | null {
	return picker.anchorField() ?? relayedField;
}

function dropRelayed(collapse = false): void {
	relayedField = null;
	relayFallback = null;
	if (relayedPickerIsOpen()) {
		closeRelayed(collapse);
		affordance.setExpanded(null);
	}
}

/** True when a picker of either kind is on screen. */
function pickerIsOpen(): boolean {
	// An exiting menu is on its way into the mark; a mark click during that 240ms must open the
	// list again, not toggle a host the user can no longer see.
	return (!!picker.activeHost() && !picker.isExiting()) || relayedPickerIsOpen();
}

/** True while the relayed picker still has a field in this frame to belong to. */
function relayedAnchorIsLive(): boolean {
	return !!relayedField && anchorIsLive(relayedField, rectOf(relayedField));
}

/** Keep whichever picker is showing pinned to its field as the page moves. */
function repositionPicker(): void {
	picker.reposition();
	if (!relayedField) return;
	// A relayed picker has no tracker of its own: the rect is pushed from here, so a
	// field that has gone would re-park it at this frame's corner. Withdraw instead.
	// picker.ts makes the same call for the pickers it hosts.
	if (!relayedAnchorIsLive()) {
		dropRelayed();
		return;
	}
	repositionRelayed(rectOf(relayedField));
}

/** Dismiss whichever picker is showing. */
function removePicker(): void {
	affordance.setExpanded(null);
	picker.remove();
	dropRelayed();
}

/** The menu shows this many matches at most; the rest are reachable by typing. A site with 1,000
 *  saved logins should not put 1,000 rows in the iframe for a menu that shows six. */
const MAX_MENU_ROWS = 50;

function showMatchesFor(
	matches: MatchSummary[],
	field: HTMLInputElement,
	opts?: {
		otpOnly?: boolean;
		suggest?: { password: string };
		alias?: AliasRowState;
		carriedId?: string;
		// A trailing "new login" row, under a login field's matches (#213).
		newLogin?: boolean;
		// An identity menu's last line: what a pick sends.
		fills?: string;
		identity?: boolean;
	},
): void {
	if (matches.length === 0 && !opts?.suggest && !opts?.alias) return;
	const shown = matches.length > MAX_MENU_ROWS ? matches.slice(0, MAX_MENU_ROWS) : matches;
	const more = shown.length < matches.length;
	// The compact density puts the name and username on one line; comfortable gives the title its
	// own row (and a second line when it needs one). The trigger mode only decides when the list
	// opens, not how its rows are drawn.
	const compact = autofillDensity === "compact";
	// A first-paint height so a low field opens above the caret rather than flashing below. The
	// UI's real height replaces it on the resize.
	const rowHeight = compact ? 54 : 56;
	const estimatedHeight = Math.min(
		MAX_MENU_HEIGHT,
		shown.length * rowHeight +
			(opts?.suggest ? 60 : 0) +
			(opts?.alias ? 60 : 0) +
			(more ? 24 : 0) +
			(opts?.fills ? 24 : 0) +
			14,
	);
	const where = placement(field);
	if (where === "none") {
		removePicker();
		return;
	}
	// The menu draws in the field's light/dark scheme, not the app's Theme; the save card keeps
	// following Theme. A site that supports both schemes leaves the choice to the app.
	const scheme = menuSchemeFor(field);
	if (where === "local") {
		dropRelayed();
		affordance.setExpanded(field);
		picker.showMatches(shown, field, { ...opts, compact, scheme, more, estimatedHeight });
		return;
	}
	picker.remove();
	affordance.setExpanded(field);
	relayedField = field;
	showRelayed(rectOf(field), {
		kind: "matches",
		matches: shown,
		otpOnly: opts?.otpOnly === true,
		suggest: opts?.suggest,
		alias: opts?.alias,
		carriedId: opts?.carriedId,
		compact,
		scheme,
		more,
		newLogin: opts?.newLogin === true,
		fills: opts?.fills,
	});
	armRelayFallback(() => showMatchesFor(matches, field, opts));
}

/**
 * Card rows with the tab's last-filled card first and named as such.
 *
 * On a hosted-fields checkout each box is its own frame filling only its own inputs, so the
 * expiry and CVV frames ask again from scratch. Leading with the card already used on this page
 * makes the obvious pick the consistent one. Deliberately only order and a badge: taking the
 * keyboard highlight too would turn Enter into a fill on a form where Enter submits.
 */
function cardRows(result: QueryResult): {
	matches: MatchSummary[];
	opts?: { carriedId: string };
} {
	const carriedId = result.carriedCardId;
	if (!carriedId) return { matches: result.cards };
	const carried = result.cards.find((c) => c.id === carriedId);
	if (!carried) return { matches: result.cards };
	return {
		matches: [carried, ...result.cards.filter((c) => c !== carried)],
		opts: { carriedId },
	};
}

/** Arrow/Enter/Escape for a relayed picker; the field is here, the rows are upstairs. */
function handleRelayedKey(e: KeyboardEvent): boolean {
	if (!relayedPickerIsOpen() || deepActiveElement() !== relayedField) return false;
	if (e.key === "ArrowDown" || e.key === "ArrowUp") {
		e.preventDefault();
		keyToRelayed(e.key);
		return true;
	}
	if (e.key === "Escape") {
		e.preventDefault();
		silenceAutoOpen = true;
		dropRelayed();
		return true;
	}
	// Ctrl/Cmd+Enter opens the highlighted row's details, the same secondary action the local
	// picker offers. It must not fall through to the plain Enter fill below.
	if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && relayedHasHighlight()) {
		e.preventDefault();
		keyToRelayed("Enter", true);
		return true;
	}
	// Enter only picks when a row is highlighted; otherwise the form submits normally.
	if (e.key === "Enter" && relayedHasHighlight()) {
		e.preventDefault();
		keyToRelayed("Enter");
		return true;
	}
	return false;
}

function showLockedFor(field: HTMLInputElement): void {
	const where = placement(field);
	if (where === "none") {
		removePicker();
		return;
	}
	const scheme = menuSchemeFor(field);
	if (where === "local") {
		dropRelayed();
		affordance.setExpanded(field);
		picker.showLocked(field, 76, scheme);
		return;
	}
	picker.remove();
	relayedField = field;
	affordance.setExpanded(field);
	showRelayed(rectOf(field), { kind: "locked", scheme });
	armRelayFallback(() => showLockedFor(field));
}

/** The target's kind now. For an identity pick, read as someone with identities reads it. */
function currentTargetKind(target: HTMLInputElement, identity = false): TargetKind | null {
	invalidatePageFields();
	if (
		!target.isConnected ||
		target.ownerDocument !== document ||
		target.disabled ||
		target.readOnly
	) {
		return null;
	}
	if (!identity) return kindOf(getPageFields(), target);
	const kind = kindOf(getPageFields(), target, {
		identities: true,
		createsAccount: isOnAccountCreationForm,
	});
	return kind === "identity" ? kind : null;
}

/** kindOf as this person reads the page: an identity field counts only with an identity to offer,
 *  which a locked vault never has. */
function kindOptions(): KindOptions {
	return {
		identities: (cachedResult?.identities?.length ?? 0) > 0,
		createsAccount: isOnAccountCreationForm,
	};
}

function fieldKind(model: PageFieldModel, el: EventTarget | null): TargetKind | null {
	return kindOf(model, el, kindOptions());
}

function isFieldCandidate(model: PageFieldModel, el: EventTarget | null): el is HTMLInputElement {
	return fieldKind(model, el) !== null;
}

/** The kinds of detail an identity menu's last line names, in this order. */
const KIND_ORDER: readonly DetailKind[] = [
	"name",
	"email",
	"phone",
	"company",
	"address",
	"birthday",
];
const KIND_WORD: Record<DetailKind, string> = {
	name: "identityPartName",
	email: "identityPartEmail",
	phone: "identityPartPhone",
	company: "identityPartCompany",
	address: "identityPartAddress",
	birthday: "identityPartBirthday",
};

/** "Fills name, email and address": what a pick on `field` sends, read off its section. */
function fillsLine(field: HTMLInputElement): string | undefined {
	const section = sectionOf(getPageFields(), field);
	if (!section) return undefined;
	const kinds = new Set(section.fields.map((f) => detailKind(f.slot)));
	const words = KIND_ORDER.filter((kind) => kinds.has(kind)).map((kind) => t(KIND_WORD[kind]));
	if (words.length === 0) return undefined;
	let list: string;
	try {
		list = new Intl.ListFormat(pageLanguages()[0] ?? "en", { type: "conjunction" }).format(words);
	} catch {
		list = words.join(", ");
	}
	return t("identityFills", list);
}

/** A page's label, at most about 30 characters on the chip: cut at a word where it can be. */
function shortLabel(label: string): string {
	const chars = Array.from(label);
	if (chars.length <= LABEL_MAX) return label;
	const head = chars.slice(0, LABEL_MAX).join("");
	const space = head.lastIndexOf(" ");
	return `${(space >= LABEL_MAX / 2 ? head.slice(0, space) : head).replace(/[\s,;.-]+$/, "")}…`;
}
const LABEL_MAX = 30;

/** The chip's second line after an identity pick: the field's own label when one wasn't filled. */
function notFilledText(
	slots: readonly IdentitySlot[],
	section: IdentitySection,
): string | undefined {
	const [slot] = slots;
	if (!slot) return undefined;
	if (slots.length > 1) return t("identityNotFilledMany", String(slots.length));
	const el = section.fields.find((f) => f.slot === slot)?.el;
	const label = el
		? labelText(el as HTMLInputElement)
				.replace(/[*:]+/g, " ")
				.replace(/\s+/g, " ")
				.trim()
		: "";
	const word = label ? shortLabel(label) : t(KIND_WORD[detailKind(slot)]);
	return t("identityNotFilledOne", word.charAt(0).toUpperCase() + word.slice(1));
}

/** A sign-up's email box offers an alias after the identities, in the state it was last in. */
function identityAliasRow(field: HTMLInputElement): AliasRowState | undefined {
	return aliasStateFor.get(field) ?? (isAliasBox(field) ? { state: "idle" } : undefined);
}

/** The first box of each identity section: where its one mark goes. */
function firstOfSection(model: PageFieldModel, field: HTMLInputElement): boolean {
	const section = sectionOf(model, field);
	return section?.fields.find((f) => f.el instanceof HTMLInputElement)?.el === field;
}

/** Fields of a section an identity pick filled this visit: focus mode doesn't open on them again. */
const filledFields = new WeakSet<Element>();

/** The page's language, then the browser's, at most six: how an identity's values are named. */
function pageLanguages(): string[] {
	const langs = [document.documentElement.lang, ...(navigator.languages ?? [navigator.language])];
	return [...new Set(langs.filter((lang): lang is string => !!lang && lang.length <= 35))].slice(
		0,
		6,
	);
}

function isPickerInteractionTarget(target: EventTarget | null): boolean {
	if (!(target instanceof Node)) return false;
	const host = picker.activeHost();
	return !!host && (host.contains(target) || picker.clickIsOnAnchor(target));
}

function responsePayload(v: unknown): {
	payload: FillPayload;
	isAuto: boolean;
	otpOnly: boolean;
	sessionGeneration: number;
	pickToken?: string;
} | null {
	if (!v || typeof v !== "object") return null;
	const data = v as Record<string, unknown>;
	if (data.isAuto !== true && data.isAuto !== false) return null;
	if (data.otpOnly !== true && data.otpOnly !== false) return null;
	if (!Number.isSafeInteger(data.sessionGeneration) || (data.sessionGeneration as number) < 0)
		return null;
	const payload = data.payload as FillPayload | undefined;
	if (!validFillPayload(payload)) return null;
	const token = data.pickToken;
	if (
		token !== undefined &&
		(typeof token !== "string" || token.length === 0 || token.length > 64)
	) {
		return null;
	}
	return {
		payload,
		isAuto: data.isAuto,
		otpOnly: data.otpOnly,
		sessionGeneration: data.sessionGeneration as number,
		...(token ? { pickToken: token } : {}),
	};
}

function validCustomFields(value: unknown): boolean {
	return (
		value === undefined ||
		(Array.isArray(value) &&
			value.every(
				(field) =>
					field &&
					typeof field === "object" &&
					typeof (field as { key?: unknown }).key === "string" &&
					typeof (field as { value?: unknown }).value === "string",
			))
	);
}

const isString = (v: unknown): v is string => typeof v === "string";
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);
const isRecord = (v: unknown): v is Record<string, unknown> =>
	!!v && typeof v === "object" && !Array.isArray(v);

/** Only keys it knows, each with the type it should have, or absent. */
function shaped(v: unknown, shape: Record<string, (value: unknown) => boolean>): boolean {
	return isRecord(v) && Object.entries(v).every(([key, value]) => shape[key]?.(value) === true);
}

/** An identity's values as the background builds them (core's identityFillValues): nothing else
 *  reaches the writer. */
function validIdentityValues(values: unknown): boolean {
	return shaped(values, {
		name: (v) =>
			shaped(v, {
				full: isString,
				title: isStrings,
				first: isString,
				middle: isString,
				last: isString,
				last1: isString,
				last2: isString,
			}),
		email: isString,
		phone: (v) =>
			shaped(v, {
				international: isStrings,
				national: isStrings,
				countryCode: isStrings,
				areaCode: isString,
				local: isString,
				localPrefix: isString,
				localSuffix: isString,
				extension: isString,
				typed: isString,
			}),
		company: isString,
		street: (v) => shaped(v, { lines: isStrings, name: isString, number: isString }),
		city: isString,
		region: isStrings,
		postal: isStrings,
		country: (v) => shaped(v, { code: isString, candidates: isStrings }),
		birthday: (v) =>
			shaped(v, {
				iso: (s) => isString(s) && /^\d{4}-\d{2}-\d{2}$/.test(s),
				monthNames: isStrings,
			}),
	});
}

function validFillPayload(payload: FillPayload | undefined): payload is FillPayload {
	if (!payload || typeof payload !== "object" || !validCustomFields(payload.customFields))
		return false;
	if (payload.kind === "identity") return validIdentityValues(payload.values);
	if (payload.kind === "login") {
		return (
			typeof payload.username === "string" &&
			typeof payload.password === "string" &&
			(payload.totp === undefined || typeof payload.totp === "string") &&
			(payload.autoSubmit === undefined || typeof payload.autoSubmit === "boolean")
		);
	}
	return (
		payload.kind === "card" &&
		typeof payload.cardholderName === "string" &&
		typeof payload.number === "string" &&
		typeof payload.expMonth === "string" &&
		typeof payload.expYear === "string" &&
		typeof payload.cvv === "string"
	);
}

function payloadMatchesTarget(
	targetKind: TargetKind,
	payload: FillPayload,
	otpOnly: boolean,
): boolean {
	if (targetKind === "identity") return payload.kind === "identity" && !otpOnly;
	if (targetKind === "card") return payload.kind === "card" && !otpOnly;
	if (targetKind === "otp") return payload.kind === "login" && otpOnly;
	return payload.kind === "login" && !otpOnly;
}

function delayedSubmitIsEligible(
	passwordField: HTMLInputElement,
	generation: number,
	pageIsLive: () => boolean = documentIsActive,
): boolean {
	invalidatePageFields();
	return (
		generation === submitGeneration &&
		pageIsLive() &&
		passwordField.isConnected &&
		passwordField.ownerDocument === document &&
		!passwordField.disabled &&
		!passwordField.readOnly &&
		getPageFields().login.password === passwordField &&
		!hasInteractiveCaptcha()
	);
}

async function continueAutoSubmit(
	passwordField: HTMLInputElement,
	generation: number,
	sessionGeneration: number,
	pageIsLive: () => boolean = documentIsActive,
): Promise<void> {
	if (!delayedSubmitIsEligible(passwordField, generation, pageIsLive)) return;
	const response = await safeRequest<AutofillSubmitRevalidationResponse>({
		type: "AUTOFILL_REVALIDATE_SUBMIT",
		sessionGeneration,
	});
	if (
		!response?.ok ||
		response.data.sessionGeneration !== sessionGeneration ||
		!delayedSubmitIsEligible(passwordField, generation, pageIsLive)
	) {
		return;
	}
	submitFromField(passwordField);
}

/** Hand an identity pick to the writer. A field that appears after it asks for its detail with
 *  the pick's token, which the background honours only for this frame, this entry and the kinds
 *  of detail the pick named. */
function fillIdentityFrom(
	intent: ActiveFill,
	values: IdentityFillValues,
	pickToken: string | undefined,
): void {
	const section = sectionOf(getPageFields(), intent.target);
	const pick = intent.identity;
	if (!section || !pick) return;
	const fetchMore = async (slots: IdentitySlot[]): Promise<IdentityFillValues | null> => {
		if (!pickToken) return null;
		const response = await safeRequest<AutofillSelectResponse>({
			type: "AUTOFILL_SELECT",
			payload: { entryId: pick.entryId, slots, langs: pick.langs, followUp: pickToken },
		});
		const more = response?.ok ? responsePayload(response.data) : null;
		return more?.payload.kind === "identity" ? more.payload.values : null;
	};
	for (const f of section.fields) filledFields.add(f.el);
	void fillIdentity(section, values, intent.target, typedFields, fetchMore, pick.slots).then(
		(report) => {
			refreshMarks();
			// Cancelled by a lock, leaving the page or another pick: nothing to say about it.
			if (report.cancelled) return;
			const now = sectionOf(getPageFields(), intent.target) ?? section;
			const detail = notFilledText(report.notFilled, now);
			if (detail && intent.target.isConnected) affordance.flash(intent.target, pick.name, detail);
		},
	);
}

function applySelectResponse(
	intent: ActiveFill,
	response: AutofillSelectResponse | undefined,
	pageIsLive: () => boolean = documentIsActive,
): boolean {
	// Consume before validating or filling: a response can never be replayed locally.
	if (activeFill !== intent) return false;
	activeFill = null;
	if (!response?.ok) return false;
	const data = responsePayload(response.data);
	if (
		!data ||
		!pageIsLive() ||
		currentTargetKind(intent.target, intent.targetKind === "identity") !== intent.targetKind
	)
		return false;
	if (!payloadMatchesTarget(intent.targetKind, data.payload, data.otpOnly)) return false;

	picker.removeDropdown();
	if (data.payload.kind === "identity") {
		fillIdentityFrom(intent, data.payload.values, data.pickToken);
		return true;
	}
	if (data.payload.kind === "card") {
		fillCard(data.payload, data.isAuto);
		fillCustomFields(data.payload.customFields, data.isAuto);
		return true;
	}
	if (data.otpOnly) {
		fillOtp(data.payload.totp);
		return true;
	}
	const { filled, passwordField } = fillForm(
		data.payload.username,
		data.payload.password,
		data.isAuto,
		intent.target,
	);
	fillCustomFields(data.payload.customFields, data.isAuto);
	fillOtp(data.payload.totp);
	// The pick ends the typed-filter session. The field now holds the chosen username, so a second
	// mark click should offer every login for the site, not just the one just filled.
	const usernameField = getPageFields().login.username;
	if (usernameField) typedUsernameQuery.delete(usernameField);
	// Every badge counts the whole list again, and a box the fill gave a value (an email box that
	// would have taken an alias) loses its mark.
	refreshMarks();
	// Refresh the cache so the site's "last used" carry reaches the next menu open. `silenceAutoOpen`
	// is set by the pick, so the result updates the cache without reopening the panel.
	if (intent.refresh) {
		refreshOut = true;
		queryAutofill();
	}
	if (!filled || !data.payload.autoSubmit || !passwordField) return true;
	const generation = ++submitGeneration;
	setTimeout(() => {
		void continueAutoSubmit(passwordField, generation, data.sessionGeneration, pageIsLive);
	}, 50);
	return true;
}

/**
 * What was decided when the suggestion was first offered: the password, and whether
 * accepting it creates a login or rotates one.
 *
 * `newLogin` is settled HERE rather than at pick time because the picker rewrites the
 * anchor field's `autocomplete` to "off" to suppress the native dropdown, erasing the
 * `new-password` token that classifies the form. Re-reading the field after that scores
 * a signup as an ordinary page and turns its save into an update.
 */
interface Suggestion {
	password: string;
	newLogin: boolean;
}

// The suggestion offered on a given field, cached so re-renders don't churn a new
// one each frame. Regenerate replaces the password; the WeakMap forgets fields that
// leave the DOM.
const suggestionFor = new WeakMap<HTMLInputElement, Suggestion>();

// The alias row's state per field. Unlike the password suggestion this is not a decision cached
// once, it is where a round trip currently stands, and it is per field so leaving a form mid
// request does not paint the spinner onto the next one.
const aliasStateFor = new WeakMap<HTMLInputElement, AliasRowState>();

/**
 * Whether `field` may be offered an email alias, whether or not it is a login field. Where a form
 * asks for an email AND a username, the username box is the login, and the email box is not a
 * login field at all. Offered only when the background says a provider exists, so a page cannot
 * conjure the row.
 */
function isAliasBox(field: HTMLInputElement): boolean {
	if (aliasStateFor.has(field)) return true;
	// Cheap refusals first: this runs on keystrokes in any text box once a provider is set.
	if (!cachedResult?.aliasReady || cachedResult.locked) return false;
	if (field.value || field.readOnly || field.disabled) return false;
	return shouldSuggestAlias(field, { hasExistingLogins: cachedResult.logins.length > 0 });
}

function focusedAliasBox(): HTMLInputElement | null {
	const focused = deepActiveElement();
	return focused instanceof HTMLInputElement && isAliasBox(focused) ? focused : null;
}

// Whether a field sits on a form that creates an account, decided once per field. Cached
// for the reason Suggestion is: by the time the picker has anchored, the form no longer
// describes itself. It also keeps the scoring off the per-keystroke path.
const creationFormFor = new WeakMap<HTMLInputElement, boolean>();

// Whether the generator would offer into this password field, decided once per field. The mark
// asks on every pointer move and keystroke; re-scoring the form each time would put the signup
// detector back on the per-keystroke path that issue #59 removed.
const suggestibleFor = new WeakMap<HTMLInputElement, boolean>();

/** The suggestion verdict without generating anything. `field.value` is checked live: a field the
 *  user has filled is never a suggestion target, whatever the form said when it was empty. */
function maySuggestPassword(field: HTMLInputElement, hasExistingLogins: boolean): boolean {
	if (field.type !== "password" || field.value) return false;
	const cached = suggestibleFor.get(field);
	if (cached !== undefined) return cached;
	const verdict = shouldSuggestPassword(field, { hasExistingLogins });
	suggestibleFor.set(field, verdict);
	return verdict;
}

/**
 * True while `field` belongs to a form that is making a credential rather than filling one.
 * Nothing the picker offers applies there: the user is choosing an email to sign up with,
 * and a saved login is clutter - while the "Vault locked" row is worse, since it asks for a
 * window and a master password to fill a form that fills nothing. The password box is the
 * exception and is handled before this, by the generated-password suggestion.
 */
function isCreationField(field: HTMLInputElement): boolean {
	const cached = creationFormFor.get(field);
	if (cached !== undefined) return cached;
	const verdict = isOnAccountCreationForm(field);
	creationFormFor.set(field, verdict);
	return verdict;
}

/**
 * A generated-password suggestion for `field`, or null when this isn't a
 * password-setting flow. Decides once per field and caches it.
 */
function maybeSuggest(field: HTMLInputElement, hasExistingLogins: boolean): Suggestion | null {
	if (!maySuggestPassword(field, hasExistingLogins)) return null;
	const cached = suggestionFor.get(field);
	if (cached) return cached;
	// Read the form while it still describes itself; see Suggestion.
	const suggestion = {
		password: takeGeneratedPassword(),
		newLogin: isAccountCreationForm(field),
	};
	suggestionFor.set(field, suggestion);
	// The same question creationFormFor asks, answered at the one moment it can be.
	creationFormFor.set(field, suggestion.newLogin);
	return suggestion;
}

/**
 * Swaps in a fresh password for `field`, keeping the save-vs-update decision the
 * first offer made: by now the picker has rewritten the anchor's autocomplete, so
 * re-classifying would read a form that no longer describes itself.
 *
 * Asks the background rather than spending the held password: an explicit click can afford the
 * round trip, and it means repeated clicks all follow the user's settings instead of the first
 * one draining the supply and the rest falling back.
 */
async function regenerateInto(field: HTMLInputElement): Promise<string> {
	const password = await requestGeneratedPassword();
	suggestionFor.set(field, { password, newLogin: suggestionFor.get(field)?.newLogin ?? false });
	return password;
}

/**
 * Case-insensitive, either-direction prefix match against the saved username: covers both
 * a query typed further than the stored value (`alice` -> `alice@example.com`) and a stored
 * value longer than what's typed so far. Entry name is not matched: the user is typing a
 * username into a username box, not addressing an entry by its label.
 */
const lowerSecondary = new WeakMap<MatchSummary, string>();

function filterLoginsByQuery(logins: MatchSummary[], query: string): MatchSummary[] {
	const q = query.trim().toLowerCase();
	if (!q) return logins;
	return logins.filter((m) => {
		let secondary = lowerSecondary.get(m);
		if (secondary === undefined) {
			secondary = m.secondary.toLowerCase();
			lowerSecondary.set(m, secondary);
		}
		return secondary.startsWith(q) || q.startsWith(secondary);
	});
}

// The query to filter by: the last value the user actually typed into the username field via
// a real "input" event, not whatever value the field merely holds. A page that pre-fills a
// remembered email (or an autofocus default) must not silently hide every saved login before
// the user has typed anything themselves; only a genuine keystroke should narrow the list.
const typedUsernameQuery = new WeakMap<HTMLInputElement, string>();

// One keystroke asks for the visible list twice (the mark's count and the menu). The answer
// depends only on the field, the typed query and the cached result, so keep the last one. A query
// change or a new result invalidates it by identity.
let visibleCache: {
	field: HTMLInputElement;
	query: string;
	logins: MatchSummary[];
	out: MatchSummary[];
} | null = null;

/** Logins to offer on `field`: all matches, or filtered by what the user has actually typed. */
function visibleLoginsForField(field: HTMLInputElement, logins: MatchSummary[]): MatchSummary[] {
	if (field !== getPageFields().login.username) return logins;
	const query = typedUsernameQuery.get(field);
	if (!query) return logins;
	if (
		visibleCache &&
		visibleCache.field === field &&
		visibleCache.query === query &&
		visibleCache.logins === logins
	) {
		return visibleCache.out;
	}
	const out = filterLoginsByQuery(logins, query);
	visibleCache = { field, query, logins, out };
	return out;
}

/**
 * The list as the user should see it: the site's last-used login leads, marked "Used here".
 *
 * The carry is an id the query response already contains; this only reorders and labels a row.
 * It is applied after the typed filter, so a carry the query no longer matches disappears with
 * the rest instead of being pinned into a filtered list.
 */
function loginRows(
	field: HTMLInputElement,
	logins: MatchSummary[],
): { matches: MatchSummary[]; carriedId?: string } {
	const visible = visibleLoginsForField(field, logins);
	const carriedId = cachedResult?.carriedLoginId;
	if (!carriedId) return { matches: visible };
	const carried = visible.find((m) => m.id === carriedId);
	if (!carried) return { matches: visible };
	return {
		matches: [carried, ...visible.filter((m) => m.id !== carriedId)],
		carriedId,
	};
}

/** Shows the login picker for `field`: existing matches, or ONLY the strong-password row on a signup/rotation form. */
function showLoginPicker(field: HTMLInputElement, logins: MatchSummary[]): void {
	const suggest = maybeSuggest(field, logins.length > 0);
	// On an account-creation / password-rotation form, offer only the suggestion. Existing logins
	// aren't useful when making or rotating a credential and would clutter the prompt.
	if (suggest) {
		showMatchesFor([], field, { suggest: { password: suggest.password } });
		return;
	}
	// The signup form's email box: an alias is the one thing that belongs here. Offered only when
	// the background says a provider is configured, so a page cannot conjure the row, and kept on
	// screen while a request is in flight or has failed so the state has somewhere to live.
	const alias = aliasStateFor.get(field);
	if (
		alias ||
		(cachedResult?.aliasReady &&
			shouldSuggestAlias(field, { hasExistingLogins: logins.length > 0 }))
	) {
		showMatchesFor([], field, { alias: alias ?? { state: "idle" } });
		return;
	}
	// Otherwise the same policy as before: the rest of an account-creation form gets nothing.
	if (isCreationField(field)) return;
	const rows = loginRows(field, logins);
	if (rows.matches.length === 0) {
		// Full dismissal, not picker.removeDropdown(): that only tears down the shadow-DOM
		// (COEP-fallback) renderer and is a no-op against the primary iframe renderer, and it
		// leaves any relayed (cross-origin iframe) picker painted too.
		removePicker();
		return;
	}
	showMatchesFor(rows.matches, field, {
		...(rows.carriedId ? { carriedId: rows.carriedId } : {}),
		// Under the site's logins, a way to save another one (#213), where accounts are chosen.
		...(field === getPageFields().login.username ? { newLogin: true } : {}),
	});
}

// Locked, the page is told nothing about the vault, so whether this site has a saved login is
// unknown. Every site is treated as one that might: the same rows and marks everywhere.
const LOCKED_HAS_LOGINS = true;

/**
 * What to show on `field` while the vault is locked. Generating a strong password needs no vault,
 * so a signup field still gets the suggestion (picking it fills and offers an "Unlock & Save"
 * corner prompt), and the rest of an account-creation form gets nothing at all. Anything else
 * falls back to the "Vault locked" unlock row.
 */
function showLockedPicker(field: HTMLInputElement): void {
	const suggest = maybeSuggest(field, LOCKED_HAS_LOGINS);
	if (suggest) {
		showMatchesFor([], field, { suggest: { password: suggest.password } });
		return;
	}
	if (!isCreationField(field)) showLockedFor(field);
}

/** Fills the suggested password into the new-password field(s) and offers to save the login. */
function applyGeneratedPassword(field: HTMLInputElement): void {
	const suggestion = suggestionFor.get(field);
	if (!suggestion) return;
	const { password, newLogin } = suggestion;
	if (!fillPasswordFields(signupPasswordFields(field), password)) return;
	// The boxes hold a password now, so nothing is suggested there any more.
	refreshMarks();
	// Grab whatever username/email the user already typed; the password is ours.
	const username = usernameFieldFor(field)?.value ?? "";
	// A signup creates a NEW login; setting a password (reset, rotation, change form) rotates
	// the existing one. Tell the background so a login already saved for this site doesn't turn
	// a signup into an "update" -- and, just as importantly, so a reset doesn't duplicate it.
	// The page may drop the card, or the username may not be typed yet: the submit asks again.
	noteGeneratedPassword(password, newLogin);
	safeSendMessage({
		type: "CORNER_PROMPT_CAPTURE",
		payload: { username, password, newLogin, generated: true },
	});
}

/**
 * Dismisses the dropdown and asks the background to fetch and fill the chosen entry.
 *
 * `into` overrides the target for a selection that did not come from the picker: the desktop
 * panel picks an entry with no dropdown open, and anchorField() is by definition the field a
 * VISIBLE picker belongs to, so it is null there and the fill silently did nothing.
 */
function selectMatch(
	entryId: string,
	isAuto: boolean,
	otpOnly = false,
	into: HTMLInputElement | null = anchorField(),
	shortcut = false,
): Promise<boolean> {
	const target = into;
	const identity = !!cachedResult?.identities?.some((entry) => entry.id === entryId);
	const targetKind = target ? currentTargetKind(target, identity) : null;
	if (!target || !targetKind) return Promise.resolve(false);
	// An identity pick names the details its section asks for, and the page's languages.
	const section = identity ? sectionOf(getPageFields(), target) : null;
	if (identity && !section) return Promise.resolve(false);
	const slots = section ? [...new Set(section.fields.map((f) => f.slot))] : [];
	const langs = pageLanguages();
	// Manual selection counts as an explicit dismissal; silence auto-redisplay
	// (e.g. a re-query landing mid-fill) until the user re-engages a field.
	if (!isAuto) silenceAutoOpen = true;
	// Capture the actual anchor and its kind before removal. Never re-find by selector
	// when the response arrives: an identical replacement is a different target.
	const intent: ActiveFill = {
		target,
		targetKind,
		refresh: true,
		...(identity ? { identity: { entryId, slots, langs, name: entryName(entryId) ?? "" } } : {}),
	};
	cancelFill();
	activeFill = intent;
	// The menu collapses back into the in-field mark while the fill request runs; without a mark
	// (shortcut mode, focus mode's hidden mark, a relayed picker) it closes instantly.
	picker.dismissTo(affordance.markRect(target));
	dropRelayed(true);
	return safeRequest<AutofillSelectResponse>({
		type: "AUTOFILL_SELECT",
		payload: section
			? { entryId, slots, langs }
			: { entryId, isAuto, otpOnly, ...(shortcut ? { shortcut } : {}) },
	}).then((response) => applySelectResponse(intent, response));
}

/**
 * Open the full Bramble window on `entryId`, for fields the picker does not fill.
 *
 * The row action is a navigation, not a credential release: it sends only the opaque entry id and
 * a route, and the pop-out's own guards decide whether the entry can be shown. Nothing is returned
 * to the page.
 */
function openEntryDetails(entryId: string): void {
	if (!entryId) return;
	cancelOperations();
	silenceAutoOpen = true;
	picker.remove();
	dropRelayed();
	safeSendMessage({
		type: "POPOUT_OPEN",
		payload: {
			reason: "entry",
			handoff: { path: `/vault/${encodeURIComponent(entryId)}` },
		},
	});
}

/** The "new login" row: Bramble's create form in a pop-out, for this site (#213). */
function openNewLogin(): void {
	cancelOperations();
	silenceAutoOpen = true;
	removePicker();
	safeSendMessage({ type: "POPOUT_OPEN", payload: { reason: "new-login" } });
}

/** The password field a launch may fill: rendered, empty, and not on a form setting a password. */
function launchField(): HTMLInputElement | null {
	invalidatePageFields();
	const field = getPageFields().login.password;
	if (!field || field.value || field.disabled || field.readOnly || !isRendered(field)) return null;
	// A change form's first box is the current password, which alone reads as a login.
	if (signupPasswordFields(field).some((other) => other !== field)) return null;
	return shouldSuggestPassword(field, { hasExistingLogins: true }) ? null : field;
}

/** Stop a live grant from filling anything after the user has moved on. */
function endLaunch(): void {
	if (!launchWatch) return;
	launchWatch = false;
	if (cachedResult) cachedResult.launch = false;
	safeSendMessage({ type: "AUTOFILL_LAUNCH_END" });
}

/** A page with no fields never queries, so the top frame asks once whether to watch. */
function watchForLaunch(): void {
	if (window !== window.top) return;
	void safeRequest<{ ok: boolean; data?: { live?: boolean } }>({
		type: "AUTOFILL_LAUNCH_LIVE",
	}).then((response) => {
		if (response?.ok && response.data?.live) launchWatch = true;
	});
}

/** Spend this tab's launch grant if this page qualifies. True while a claim is out. */
function claimLaunch(): boolean {
	if (activeFill?.launch) return true;
	if (!cachedResult?.launch || activeFill || !documentIsVisible()) return false;
	const inFrame = window !== window.top;
	// The top frame can only vouch for its own children.
	if (inFrame && window.parent !== window.top) return false;
	const target = launchField();
	const targetKind = target ? currentTargetKind(target) : null;
	if (!target || targetKind !== "login") return false;
	const intent: ActiveFill = { target, targetKind, launch: true, refresh: false };
	activeFill = intent;
	removePicker();
	const size = inFrame
		? { frameWidth: window.innerWidth, frameHeight: window.innerHeight }
		: undefined;
	void safeRequest<AutofillSelectResponse>({ type: "AUTOFILL_LAUNCH_CLAIM", payload: size }).then(
		(response) => {
			const filled = applySelectResponse(intent, response, documentIsVisible);
			if (response?.ok) {
				launchWatch = false;
				if (cachedResult) cachedResult.launch = false;
			}
			if (filled) {
				silenceAutoOpen = true;
				return;
			}
			const field = focusedCandidate();
			if (field) showFor(field);
		},
	);
	return true;
}

/** The top frame's half of a frame's claim. See docs/launch-and-fill.md. */
function launchTopCheck(size: { frameWidth: number; frameHeight: number }): {
	hasPassword: boolean;
	frameVisible: boolean;
} {
	invalidatePageFields();
	const password = getPageFields().login.password;
	return {
		hasPassword: !!password && isRendered(password),
		frameVisible: Array.from(document.querySelectorAll("iframe")).some(
			(frame) =>
				Math.abs(frame.clientWidth - size.frameWidth) <= 2 &&
				Math.abs(frame.clientHeight - size.frameHeight) <= 2 &&
				hostIsTrustworthy(frame),
		),
	};
}

function focusedCandidate(): HTMLInputElement | null {
	const focused = deepActiveElement();
	return focused instanceof HTMLInputElement && isFieldCandidate(getPageFields(), focused)
		? focused
		: null;
}

/**
 * The login the fill shortcut takes: the first whose username starts with what is in the username
 * field, else whose name does, else the site's first. Typing "ab" then pressing it fills that one.
 */
function shortcutPick(logins: MatchSummary[], typed: string): MatchSummary | undefined {
	const prefix = typed.trim().toLowerCase();
	const starts = (text: string) => text.toLowerCase().startsWith(prefix);
	if (prefix) {
		const match = logins.find((l) => starts(l.secondary)) ?? logins.find((l) => starts(l.name));
		if (match) return match;
	}
	return logins[0];
}

/** The login field a fill goes into: the focused one, else the form's username, else its password. */
function loginTarget(): HTMLInputElement | undefined {
	invalidatePageFields();
	const fields = getPageFields().login;
	return [focusedCandidate(), fields.username, fields.password].find(
		(field): field is HTMLInputElement =>
			!!field && isRendered(field) && isOnScreen(field) && currentTargetKind(field) === "login",
	);
}

/** This page's logins, or the ones with a 2FA key, asked fresh: with "Autofill on web pages" off
 * this frame holds nothing, and the background answers only inside a one-fill grant. */
async function freshMatches(otp: boolean): Promise<MatchSummary[] | null> {
	const response = await safeRequest<AutofillQueryResponse>({
		type: "AUTOFILL_QUERY",
		hasLogin: !otp,
		hasCard: false,
		hasOtp: otp,
	});
	if (!response?.ok || !isQueryResult(response.data)) return null;
	const { logins, otps, locked, disabled } = response.data;
	if (locked || disabled) return null;
	return otp ? (otps ?? []) : logins;
}

/** The shortcut chooses for the user, so it passes over a login whose own autofill is off. */
const shortcutMayChoose = (match: MatchSummary): boolean => match.autofillEnabled !== false;

/**
 * The fill shortcut (#215): fill this page's login, the one `shortcutPick` chooses, or on a 2FA
 * field the code of the site's first login that has one. Every frame of the tab gets it; only the
 * one holding focus answers. The background answers its query only because the shortcut was just
 * pressed in this tab (fill-shortcut.ts).
 */
async function fillFromShortcut(): Promise<void> {
	if (!document.hasFocus() || deepActiveElement() instanceof HTMLIFrameElement) return;
	invalidatePageFields();
	const focused = focusedCandidate();
	// An identity is never filled without a pick: the shortcut opens the menu on its field.
	if (focused && fieldKind(getPageFields(), focused) === "identity") {
		openPickerFor(focused);
		return;
	}
	if (focused && currentTargetKind(focused) === "otp" && isOnScreen(focused)) {
		const [first] = ((await freshMatches(true)) ?? []).filter(shortcutMayChoose);
		if (first) fillAndReport(focused, first.id, first.name, { otpOnly: true, shortcut: true });
		return;
	}
	const into = loginTarget();
	if (!into) return;
	const logins = (await freshMatches(false))?.filter(shortcutMayChoose);
	const pick = logins && shortcutPick(logins, getPageFields().login.username?.value ?? "");
	if (pick) fillAndReport(into, pick.id, pick.name, { shortcut: true });
}

/** What the in-field mark would offer here: the one-time hint and the number of entries behind it. */
type FieldOffer = { hint: string; count: number };

/**
 * The same conditions the panel uses, reduced to "is there anything behind this field?".
 *
 * The mark has to appear for every case the panel can serve - matches, cards, one-time codes, a
 * generated password, an alias, the locked unlock row - or a quiet mode would hide a feature the
 * user configured. It must also not appear where the panel would refuse to draw: a signup form's
 * email box with no alias provider is the main one.
 *
 * Locked, nothing is known of the vault, so every login field gets the unlock hint; unlocked, the
 * hint is drawn only for a login the field can actually offer. The count is the entries this
 * field would list; a suggestion or an alias is not an entry, and a locked vault does not say.
 */
function offerFor(field: HTMLInputElement): FieldOffer | null {
	if (!cachedResult) return null;
	const locked = cachedResult.locked;
	if (!locked) {
		const kind = fieldKind(getPageFields(), field);
		if (kind === "identity") {
			const n = cachedResult.identities?.length ?? 0;
			return n > 0 ? { hint: t("hintIdentities"), count: n } : null;
		}
		if (kind === "card") {
			const n = cachedResult.cards.length;
			return n > 0 ? { hint: t("hintCards"), count: n } : null;
		}
		if (kind === "otp") {
			const n = (cachedResult.otps ?? []).length;
			return n > 0 ? { hint: t("hintOtp"), count: n } : null;
		}
	}
	const anyLogins = locked ? LOCKED_HAS_LOGINS : cachedResult.logins.length > 0;
	const suggestion = maySuggestPassword(field, anyLogins);
	if (suggestion) return { hint: t("hintGeneratedPassword"), count: 0 };
	const alias = !locked && cachedResult.aliasReady === true && shouldSuggestAlias(field);
	if (isCreationField(field) && !alias) return null;
	if (locked) return { hint: t("hintLocked"), count: 0 };
	const visible = visibleLoginsForField(field, cachedResult.logins);
	if (visible.length > 0) return { hint: t("hintLogins"), count: visible.length };
	return alias ? { hint: t("hintAlias"), count: 0 } : null;
}

/** True in the mode that draws marks: "icon", with autofill on. */
function marksDrawn(): boolean {
	return !autofillDisabled && autofillTrigger === "icon";
}

/** The box of a one-time-code entry that takes the mark: the field itself, or the first of a code
 *  typed across single-character boxes, since a fill writes every box from there. */
function otpMarkField(model: PageFieldModel): HTMLInputElement | null {
	const { boxes, whole } = splitOtpFields(model.otp);
	return boxes[0] ?? whole;
}

/** Whether `field` takes a mark at all. A code widget's boxes share one, and a one-character
 *  password box is a PIN's, which no saved login fills. */
function takesMark(model: PageFieldModel, field: HTMLInputElement): boolean {
	const kind = fieldKind(model, field);
	if (kind === "otp") return field === otpMarkField(model);
	// One mark per identity section, on its first box, and one on the box the person is in.
	if (kind === "identity") return firstOfSection(model, field) || field === deepActiveElement();
	if (field.type === "password" && field.maxLength === 1) return field === model.login.password;
	return true;
}

/** Draw, update or take down `field`'s mark from what it can offer now. */
function updateMarkFor(field: HTMLInputElement): void {
	if (!marksDrawn() || isFilling() || !isKnownCandidate(field)) return;
	const offer = takesMark(getPageFields(), field) ? offerFor(field) : null;
	if (offer) affordance.show(field, { count: offer.count });
	else affordance.hide(field);
}

/**
 * Every field that could carry a mark: the ones a focus would draw it on. That is the login pair,
 * any other password box (every one is a login field: a sign-up's confirm box too), the card
 * fields, the one-time-code boxes, and email boxes that would take an alias.
 */
function markCandidates(): HTMLInputElement[] {
	const model = getPageFields();
	const { login, card } = model;
	const out = new Set<HTMLInputElement>();
	for (const el of [
		login.username,
		login.password,
		card.number,
		card.name,
		card.expCombined,
		card.expMonth,
		card.expYear,
		card.cvv,
		otpMarkField(model),
	]) {
		// An expiry can be a `<select>`, which draws its own control and takes no mark.
		if (el instanceof HTMLInputElement) out.add(el);
	}
	for (const el of deepQueryAll<HTMLInputElement>('input[type="password"]')) out.add(el);
	if ((cachedResult?.identities?.length ?? 0) > 0) {
		for (const section of model.identity) {
			const first = section.fields.find((f) => f.el instanceof HTMLInputElement)?.el;
			if (first instanceof HTMLInputElement) out.add(first);
		}
		const focused = deepActiveElement();
		if (focused instanceof HTMLInputElement && sectionOf(model, focused)) out.add(focused);
	}
	if (cachedResult?.aliasReady) {
		for (const el of deepQueryAll<HTMLInputElement>("input")) {
			if (!out.has(el) && couldBeCandidate(el) && isAliasBox(el)) out.add(el);
		}
	}
	return [...out].filter(
		(el) =>
			couldBeCandidate(el) &&
			(isFieldCandidate(model, el) || isAliasBox(el)) &&
			takesMark(model, el),
	);
}

/**
 * Put a mark on every field that has something to offer, and take it off the rest. The marks are
 * on the page whether or not the user is in a field, the way the count on a mailbox is.
 */
function refreshMarks(): void {
	// Leaving icon mode or switching autofill off already took the marks down. Nothing else here
	// may: a pick chip from the fill shortcut is still running when the next answer lands.
	if (!marksDrawn() || isFilling() || !cachedResult) return;
	const next: { field: HTMLInputElement; count: number }[] = [];
	for (const field of markCandidates()) {
		const offer = offerFor(field);
		if (offer) next.push({ field, count: offer.count });
	}
	affordance.sync(next);
}

/** The user is in `field`, or the pointer is on it: the moment for the one-time introduction. */
function engageMark(field: HTMLInputElement): void {
	if (!marksDrawn() || !affordance.hasMark(field)) return;
	// The hint introduces a quiet affordance, so it belongs in the mode where the mark is the only
	// thing on screen. In focus mode the panel already announced itself.
	if (autofillHintDue) {
		const offer = offerFor(field);
		if (offer) affordance.hint(field, offer.hint);
	}
	// The mark is the entry point; warm the iframe now so its first click does not wait on a cold
	// UI load (the `probe` state). A field whose picker will be relayed has no local iframe to
	// warm, and creating one here would race the relay.
	if (placement(field) === "local") picker.preload();
}

/**
 * Fill `entryId` into `field` and show the entry name as the mark's extension. A refused fill
 * (locked, origin no longer authorized) must not leave the keypress looking like it did nothing.
 */
function fillAndReport(
	field: HTMLInputElement,
	entryId: string,
	name: string,
	opts?: { otpOnly?: boolean; shortcut?: boolean },
): void {
	const otpOnly = opts?.otpOnly === true;
	const shortcut = opts?.shortcut === true;
	void selectMatch(entryId, false, otpOnly, field, shortcut).then((filled) => {
		if (filled) affordance.flash(field, name);
		else if (field.isConnected) affordance.flash(field, t("hudFillRefused"));
	});
}

/** The name of the entry a picker row named. The id came from the same query response. */
function entryName(id: string): string | undefined {
	if (!cachedResult) return undefined;
	const all = [
		...cachedResult.logins,
		...cachedResult.cards,
		...(cachedResult.otps ?? []),
		...(cachedResult.identities ?? []),
	];
	return all.find((match) => match.id === id)?.name;
}

/** Apply the click-behaviour mode. Never opens a panel by itself; the caller decides what the
 *  change should show on the field already in front of the user. */
function applyAutofillTrigger(trigger: AutofillTrigger): void {
	// A re-query repeats the same answer on every DOM mutation. Acting on it each time would close
	// a panel the user had just opened with the mark, so only a real change moves anything.
	if (autofillTrigger === trigger) return;
	autofillTrigger = trigger;
	affordance.setMarkAllowed(trigger === "icon");
	if (autofillDisabled) return;
	if (trigger !== "focus") removePicker();
	// Icon mode draws a mark on every field with something to offer; the other modes draw none.
	refreshMarks();
}

/** Apply a row density. Only an already-open menu needs to change: the mark does not depend on
 *  it, and opening one for a merely focused field would turn a settings sync into an unasked-for
 *  menu (the mark then read the next click as "close"). */
function applyAutofillDensity(density: AutofillDensity): void {
	if (autofillDensity === density) return;
	autofillDensity = density;
	if (autofillDisabled || !pickerIsOpen()) return;
	// The anchor is known from the picker, so the rows swap behind the settings change even while
	// the Settings window has focus, instead of waiting for a reopen.
	const field = anchorField();
	if (field) openPickerFor(field);
}

/** A settings push that changes the row density, applied to a page that is already open. */
function pushAutofillDensity(density: unknown): void {
	if (!isAutofillDensity(density)) return;
	applyAutofillDensity(density);
}

/** A settings push that changes the trigger mode, applied to a page that is already open. */
function pushAutofillTrigger(trigger: unknown): void {
	if (!isAutofillTrigger(trigger)) return;
	applyAutofillTrigger(trigger);
	// Turning "open on focus" on while the user is already in a field should show it now, not on
	// the next focus. The other modes need no action beyond the mark `applyAutofillTrigger` set.
	if (trigger === "focus") {
		const focused = focusedCandidate();
		if (focused) openPickerFor(focused);
	}
}

function isQueryResult(v: unknown): v is QueryResult {
	return (
		typeof v === "object" &&
		v !== null &&
		Array.isArray((v as QueryResult).logins) &&
		Array.isArray((v as QueryResult).cards) &&
		typeof (v as QueryResult).locked === "boolean"
	);
}

/**
 * Caches the query result and surfaces the picker if a candidate field is focused.
 * SECURITY: never fills without an explicit user gesture; secrets are fetched only
 * on AUTOFILL_SELECT, so a password is never injected into the DOM on load.
 */
function handleResult(result: QueryResult | undefined): void {
	// Background forwards `undefined` when offscreen erred; keep the last good
	// cached result rather than clobbering it.
	if (!isQueryResult(result)) return;
	if (result.disabled) {
		applyAutofillEnabled(false);
		return;
	}
	cachedResult = result;
	refreshOut = false;
	if (result.launch) launchWatch = true;
	if (claimLaunch()) return;
	// Rides on the query so the suggestion below has a settings-shaped password to draw at once.
	holdGeneratedPassword(result.generated);
	autofillHintDue = result.hint === true && !autofillHintShown;
	if (isAutofillTrigger(result.trigger)) applyAutofillTrigger(result.trigger);
	if (isAutofillDensity(result.density)) applyAutofillDensity(result.density);
	// The marks follow the answer whatever the panel does: a new login's count, a lock, a field
	// the page just added.
	refreshMarks();

	// User dismissed/selected: don't resurrect the dropdown from a re-query until
	// they re-engage. cachedResult is still updated so the next focus sees fresh data.
	if (silenceAutoOpen) {
		reshowField = null;
		return;
	}

	// Prefer the focused field; fall back to a pending re-show target (a post-unlock refresh
	// whose field lost focus to the popup). Consume the target either way.
	const pending = reshowField?.isConnected ? reshowField : null;
	const target = focusedCandidate() ?? focusedAliasBox() ?? pending;
	reshowField = null;
	if (!target) return;

	// Quiet modes never open the panel from a query. The exception is a pending re-show: the user
	// opened the list explicitly (or clicked unlock from it), so the answer they were waiting for
	// should land where they asked. A plain re-query must not close a panel they just opened, and a
	// panel they have open on this field shows the answer, as in focus mode.
	if (autofillTrigger !== "focus" && !pending) {
		engageMark(target);
		if (!pickerIsOpen() || anchorField() !== target) return;
	}

	if (result.locked) {
		showLockedPicker(target);
		return;
	}

	const kind = fieldKind(getPageFields(), target);
	if (kind === "identity") {
		const identities = entriesForKind(result, "identity");
		if (identities.length > 0) {
			showMatchesFor(identities, target, {
				carriedId: result.carriedIdentityId,
				fills: fillsLine(target),
				identity: true,
				alias: identityAliasRow(target),
			});
		}
		return;
	}
	if (kind === "card") {
		const cards = cardRows(result);
		if (cards.matches.length > 0) showMatchesFor(cards.matches, target, cards.opts);
		return;
	}
	if (kind === "otp") {
		const otps = result.otps ?? [];
		if (otps.length > 0) showMatchesFor(otps, target, { otpOnly: true });
		return;
	}
	// login
	showLoginPicker(target, result.logins);
}

/**
 * Apply the autofill master switch. Off drops whatever is on screen and stops the query loop;
 * on re-arms it and asks again, so a page that has been sitting there since before the toggle
 * flipped starts working without a reload.
 */
function applyAutofillEnabled(enabled: boolean): void {
	autofillDisabled = !enabled;
	if (!enabled) {
		endOperations();
		cachedResult = null;
		reshowField = null;
		pendingUnlockField = null;
		removePicker();
		affordance.clear();
		return;
	}
	queryAutofill();
}

/** Asks the background what's available for this page, but only if a fillable field exists. */
function queryAutofill(): void {
	if (autofillDisabled) return;
	const fields = getPageFields();
	const hasLogin = !!(fields.login.username || fields.login.password);
	const hasCard = cardFieldsPresent(fields.card);
	const hasOtp = fields.otp.length > 0;
	const hasIdentity = identitiesSeen() && fields.identity.length > 0;
	if (!hasLogin && !hasCard && !hasOtp && !hasIdentity) return;

	const generation = ++queryGeneration;
	void safeRequest<AutofillQueryResponse>({
		type: "AUTOFILL_QUERY",
		hasLogin,
		hasCard,
		hasOtp,
		hasIdentity,
	}).then((response) => {
		if (generation !== queryGeneration || !response?.ok) return;
		handleResult(response.data);
	});
}

/** Decides what (if anything) to show when the user focuses or edits `field`, based on the cached result. */
function showFor(field: HTMLInputElement, opts?: { explicit?: boolean }): void {
	if (autofillDisabled) return;
	if (!cachedResult) {
		// An explicit open (the mark, or a post-unlock re-show) has to survive the round trip:
		// remember the field so the response can open the panel on it.
		if (opts?.explicit) reshowField = field;
		queryAutofill();
		return;
	}
	if (!opts?.explicit) {
		if (silenceAutoOpen) return;
		// Quiet modes: the mark is the whole interface. It updates on every focus and keystroke;
		// only a click on the mark reaches the panel.
		if (autofillTrigger !== "focus") {
			updateMarkFor(field);
			engageMark(field);
			// An explicitly opened menu stays live. Typing narrows it exactly as it does in focus
			// mode; without this the quiet mode's menu sat frozen on the pre-typing match set.
			if (pickerIsOpen() && anchorField() === field) openPickerFor(field);
			return;
		}
		// Focus mode opens an identity menu only on an empty box of a section no pick has filled
		// this visit: moving through a filled form must not keep throwing a menu up.
		if (
			fieldKind(getPageFields(), field) === "identity" &&
			(field.value !== "" || filledFields.has(field))
		) {
			updateMarkFor(field);
			return;
		}
	}
	openPickerFor(field);
}

/** The panel policy. Reached on focus in "focus" mode, and by an explicit mark click in any mode. */
function openPickerFor(field: HTMLInputElement): void {
	// A menu opening replaces the pick chip: the user is asking to switch, not to read the last pick.
	affordance.dismissPick();
	updateMarkFor(field);
	if (!cachedResult) {
		reshowField = field;
		queryAutofill();
		return;
	}
	if (cachedResult.locked) {
		showLockedPicker(field);
		return;
	}
	const kind = fieldKind(getPageFields(), field);
	if (kind === "identity") {
		const identities = entriesForKind(cachedResult, "identity");
		if (identities.length > 0) {
			showMatchesFor(identities, field, {
				carriedId: cachedResult.carriedIdentityId,
				fills: fillsLine(field),
				identity: true,
				alias: identityAliasRow(field),
			});
		}
		// Re-ask behind it, as for a card: the carry may have moved in another frame.
		queryAutofill();
		return;
	}
	if (kind === "card") {
		const cards = cardRows(cachedResult);
		if (cards.matches.length > 0) showMatchesFor(cards.matches, field, cards.opts);
		// Then re-ask, always. A card field is the one place this frame's cached answer can go
		// out of date without anything happening HERE: on a hosted-fields checkout the number is
		// filled in a different frame entirely, and the carry that names it (`carriedCardId`)
		// lands on the next query. Paint from cache so the dropdown is instant, refresh behind
		// it; handleResult re-renders on this same field, and an unchanged render key makes that
		// a no-op.
		queryAutofill();
		return;
	}
	if (kind === "otp") {
		const otps = entriesForKind(cachedResult, "otp");
		if (otps.length === 0) {
			queryAutofill();
		} else if (otps.length > 1 || !field.value) {
			// A single match auto-fills on load; only re-offer the picker on a
			// choice or an empty field.
			showMatchesFor(otps, field, { otpOnly: true });
		}
		return;
	}
	if (cachedResult.logins.length === 0) {
		// No cached matches: offer a strong password if this looks like a signup
		// form, and (re)query in case matches exist but weren't cached yet.
		const suggest = maybeSuggest(field, false);
		if (suggest) showMatchesFor([], field, { suggest: { password: suggest.password } });
		// Focus mode opens whatever the answer brings (the alias row on a sign-up's email box) on
		// the focused field. The other modes open nothing from an answer, so a mark or Alt+ArrowDown
		// that got here asks for this field by name.
		else if (autofillTrigger !== "focus") reshowField = field;
		queryAutofill();
		return;
	}
	// The list is filtered by the typed query, so a single login that matches the prefix stays
	// visible and one that does not is removed by showLoginPicker. The old unconditional "get out
	// of the way" removed the menu before the filter could be seen.
	showLoginPicker(field, cachedResult.logins);
	// Opened before a pick's refresh landed: the cache still has the order from before the pick.
	if (refreshOut) queryAutofill();
}

// Nodes that can hold, or turn into, a fillable field. A batch that moves
// nothing else is page churn: YouTube rewrites its player and feed continuously,
// and re-parsing on every such batch is what made the extension cost hundreds of
// milliseconds per second (issue #59).
const FIELD_BEARING = "input, select, textarea, form, iframe, frame";

function mayBearFields(node: Node): boolean {
	// nodeType, not instanceof: a node adopted from another document belongs to
	// that realm's Element, and this runs on every batch a busy page produces.
	// 1 is Node.ELEMENT_NODE, spelled out so a last delivery during teardown
	// can't trip over a missing global.
	if (node.nodeType !== 1) return false;
	const el = node as Element;
	// A custom element renders its own subtree, often into a shadow root no
	// light-DOM observer can see, so treat one appearing as worth a re-parse.
	if (el.tagName.includes("-")) return true;
	return el.matches(FIELD_BEARING) || el.querySelector(FIELD_BEARING) !== null;
}

/** True when a batch touched something field-shaped. Pages using shadow DOM skip the filter. */
function touchesFields(records: MutationRecord[]): boolean {
	// A shadow tree's own churn produces no records here, so on a page that uses
	// them any batch is the only hint we get that something was re-rendered.
	if (pageUsesShadowDom()) return true;
	for (const record of records) {
		for (const node of record.addedNodes) if (mayBearFields(node)) return true;
		for (const node of record.removedNodes) if (mayBearFields(node)) return true;
	}
	return false;
}

// An input the model has never heard of, re-checked at most once. The model is
// only dropped on observable mutations, and a shadow root attaching produces
// none, so a first focus or click on an unknown input buys one re-parse before
// we write it off. Not wired to `input`, which fires per keystroke.
const rechecked = new WeakSet<HTMLInputElement>();

function isKnownCandidate(el: HTMLInputElement): boolean {
	if (isFieldCandidate(getPageFields(), el) || isAliasBox(el)) return true;
	if (rechecked.has(el)) return false;
	rechecked.add(el);
	invalidatePageFields();
	return isFieldCandidate(getPageFields(), el);
}

const REQUERY_MS = 500;

/** Coalesced re-query: one pending at a time, and never inside the observer callback. */
function scheduleQuery(): void {
	if (queryTimer !== null) return;
	// Clamped both ways: a system clock that steps backwards must not park the
	// re-query beyond one window.
	const elapsed = Date.now() - lastCheck;
	const wait = elapsed >= 0 && elapsed < REQUERY_MS ? REQUERY_MS - elapsed : 0;
	queryTimer = setTimeout(() => {
		queryTimer = null;
		lastCheck = Date.now();
		if (document.hidden) {
			missedWhileHidden = true;
			return;
		}
		queryAutofill();
	}, wait);
}

/** MutationObserver callback: SPA-submit fallback plus a throttled autofill re-query. */
function onDomChange(records: MutationRecord[]): void {
	if (!touchesFields(records)) return;
	// The DOM changed under us: drop the cached field model so the next read re-parses.
	invalidatePageFields();
	// Commit checkpoint: an armed capture whose password field has now gone, or a
	// password the user just edited whose field vanished within the submit window.
	maybeCommitCapture();
	// An SPA route change can take the relayed picker's field with it, and unlike a
	// scroll nothing else here would notice.
	if (relayedField && !relayedAnchorIsLive()) dropRelayed();
	// The same change can take or move a marked field; the marks follow it now rather than at
	// their next slow check.
	affordance.track();
	// A background tab still runs its observer (a video in picture-in-picture keeps
	// the page busy); defer the re-query until the user is looking at it again.
	if (document.hidden) {
		missedWhileHidden = true;
		return;
	}
	scheduleQuery();
}

// The picker reports user actions through callbacks; the policy lives here.
//
// The menu can cover the password field's mark. A click on the left half of that mark means
// "switch to this field", not "pick the row under the pointer". `onPointer` records the field;
// the pick/open that follows is swallowed and the other field's menu opens instead.
let swallowPickFor: { field: HTMLInputElement; at: number } | null = null;
function takeSwallowedField(): HTMLInputElement | null {
	if (!swallowPickFor || performance.now() - swallowPickFor.at >= 250) return null;
	const field = swallowPickFor.field;
	swallowPickFor = null;
	return field;
}
function switchToSwallowedField(): boolean {
	const next = takeSwallowedField();
	if (!next) return false;
	silenceAutoOpen = true;
	removePicker();
	openMenuFor(next);
	return true;
}
picker.onPointer((x, y) => {
	const anchor = anchorField();
	if (!anchor) return;
	const field = document
		.elementsFromPoint(x, y)
		.find(
			(el): el is HTMLInputElement =>
				el instanceof HTMLInputElement && el !== anchor && isFieldCandidate(getPageFields(), el),
		);
	if (!field || !affordance.isMarkSwitchZone(field, x, y)) return;
	swallowPickFor = { field, at: performance.now() };
});
picker.onPick((entryId, otpOnly) => {
	const field = anchorField();
	if (!field) return;
	if (switchToSwallowedField()) return;
	fillAndReport(field, entryId, entryName(entryId) ?? "", { otpOnly });
});
picker.onUnlockRequest((field) => {
	cancelOperations();
	// The click dismissed the picker; remember the field so the unlock broadcast can re-surface here.
	pendingUnlockField = field;
	// `reason` marks this pop-out as a step in the fill flow, so it closes itself on unlock.
	safeSendMessage({ type: "POPOUT_OPEN", payload: { reason: "unlock" } });
});
picker.onDismiss(() => {
	cancelOperations();
	silenceAutoOpen = true;
});
picker.onUseSuggested(() => {
	cancelOperations();
	const field = anchorField();
	if (!field) return;
	// Using the suggestion is an explicit choice: fill, offer to save, then silence
	// auto-redisplay until the user re-engages.
	applyGeneratedPassword(field);
	silenceAutoOpen = true;
	picker.remove();
	dropRelayed();
});
/**
 * Create an alias and put it in the field.
 *
 * The only place in the extension that spends the user's allowance, so it is reached only from
 * this explicit click. The row carries its own state through the round trip because it is the
 * one suggestion that can fail, and the failure is the only thing that tells someone whether to
 * fix a key, a plan or an allowance.
 */
picker.onUseAlias(() => {
	cancelOperations();
	const field = anchorField();
	// A click on the busy row is impossible by construction (it carries no hook), but a stale
	// keyboard activation could still arrive; one gesture must not buy two aliases.
	if (!field) return;
	if (aliasStateFor.get(field)?.state === "busy") return;

	aliasStateFor.set(field, { state: "busy" });
	showMatchesFor([], field, { alias: { state: "busy" } });

	void safeRequest<AliasCreateResponse>({ type: "ALIAS_CREATE" }).then((res) => {
		// The anchor can move (or go) while the provider answers. An address meant for a field the
		// user has left must not be painted onto the one they are on now, and the state it was
		// waiting in must not outlive it either.
		if (anchorField() !== field || !field.isConnected) {
			aliasStateFor.delete(field);
			return;
		}
		if (!res?.ok || !res.data.address) {
			// undefined means the extension went away mid-flight; there is nothing to report but
			// the row still has to leave the spinner.
			const message = res && !res.ok ? res.error : undefined;
			aliasStateFor.set(field, { state: "error", message });
			showMatchesFor([], field, { alias: { state: "error", message } });
			return;
		}
		aliasStateFor.delete(field);
		fillTextField(field, res.data.address);
		// The box holds an address now and takes no alias, so its mark goes.
		refreshMarks();
		// Refresh the pending capture when a password is already in hand.
		//
		// An ordinary submit re-captures from the live form, so the address is picked up there
		// whatever order the two rows were used in. This covers the other order without a submit:
		// taking the password suggestion first stashes a capture immediately (so an "Unlock &
		// Save" prompt survives a navigation that never looks like a submit), and at that moment
		// the identifier did not exist yet. Left alone, that stash saves the login with an empty
		// username and the alias is lost, which defeats the point of having made one.
		const filledPassword = getLastFilledPassword();
		if (filledPassword) {
			safeSendMessage({
				type: "CORNER_PROMPT_CAPTURE",
				payload: { username: res.data.address, password: filledPassword, newLogin: true },
			});
		}
		silenceAutoOpen = true;
		picker.remove();
		dropRelayed();
	});
});
picker.onOpenEntry((entryId) => {
	// The open button is drawn where the click landed; a covered field's mark under it is not.
	takeSwallowedField();
	openEntryDetails(entryId);
});
picker.onNewLogin(openNewLogin);
picker.onRegenerate(() => {
	cancelOperations();
	const field = anchorField();
	if (!field) return;
	void regenerateInto(field).then((pw) => {
		// The anchor can move (or go) while the background answers; a password meant for a field
		// the user has left must not be painted onto the one they are on now.
		if (anchorField() !== field) return;
		// Suggestion-only prompt (no matches), matching showLoginPicker.
		showMatchesFor([], field, { suggest: { password: pw } });
	});
});

// The in-field mark opens the panel. This is the only way into it in "icon" mode, and a shortcut
// into it in "focus" mode. It is not a fill path: a pick still needs a trusted click inside the
// picker (or the command), so a page covering the mark can only make it hard to press.
function openMenuFor(field: HTMLInputElement): void {
	cancelOperations();
	// Locked, the mark is the fastest way in: open the unlock pop-out directly instead of drawing a
	// "Vault locked" row the user then has to click. The field is remembered so the list can
	// re-surface here once the vault opens.
	if (cachedResult?.locked) {
		pendingUnlockField = field;
		removePicker();
		affordance.dismissPick();
		safeSendMessage({ type: "POPOUT_OPEN", payload: { reason: "unlock" } });
		return;
	}
	if (pickerIsOpen() && anchorField() === field) {
		silenceAutoOpen = true;
		removePicker();
		return;
	}
	silenceAutoOpen = false;
	showFor(field, { explicit: true });
}
affordance.onOpen(openMenuFor);
// Our own menu over a field does not hide that field's mark: the mark is under the menu anyway,
// and has to be there the moment the menu closes.
affordance.setOwnUi((node) => !!picker.activeHost()?.contains(node) || relayHostContains(node));
// The one-time introduction was actually shown. Reported once; the background owns the flag so a
// page that never draws the hint cannot suppress it elsewhere.
affordance.onHintShown(() => {
	if (!autofillHintDue) return;
	autofillHintDue = false;
	autofillHintShown = true;
	safeSendMessage({ type: "AUTOFILL_HINT_SEEN" });
});

// The top frame lends its document to descendants that have no room to draw; every
// other frame keeps its own conversation with the UI it borrows. Only one of these
// runs per frame.
if (frameRelay.isTop()) {
	frameRelay.onAnchor(showRelayHost);
	frameRelay.onClose(closeRelayHost);
} else {
	// A click landed on a page around this frame: the user has moved on, as with a click
	// elsewhere in this one.
	frameRelay.onDismiss(() => {
		if (!pickerIsOpen()) return;
		silenceAutoOpen = true;
		removePicker();
	});
	installRelayClient(frameRelay, {
		onPick: (entryId, otpOnly) => {
			const field = relayedField;
			if (!field) return;
			fillAndReport(field, entryId, entryName(entryId) ?? "", { otpOnly });
		},
		onHighlight: (_active, label) => {
			if (label) affordance.announce(label);
		},
		onPopout: () => {
			cancelOperations();
			const field = relayedField;
			dropRelayed();
			pendingUnlockField = field;
			safeSendMessage({ type: "POPOUT_OPEN", payload: { reason: "unlock" } });
		},
		onUseSuggested: () => {
			cancelOperations();
			const field = relayedField;
			if (!field) return;
			applyGeneratedPassword(field);
			silenceAutoOpen = true;
			dropRelayed();
		},
		onRegenerate: () => {
			cancelOperations();
			const field = relayedField;
			if (!field) return;
			void regenerateInto(field).then((pw) => {
				if (relayedField !== field) return;
				showMatchesFor([], field, { suggest: { password: pw } });
			});
		},
		onOpenEntry: (entryId) => openEntryDetails(entryId),
		onNewLogin: openNewLogin,
	});
}

// Disconnect the observer when the extension context is torn down.
onTeardown(() => {
	mutationObserver?.disconnect();
	mutationObserver = null;
	if (queryTimer !== null) {
		clearTimeout(queryTimer);
		queryTimer = null;
	}
	endOperations();
	dropRelayed();
});

// Enter inside a password field that drives no real `<form>` submit (lone
// inputs, ARIA pseudo-forms) is an effective submit; capture on it too. The
// open iframe dropdown gets first dibs on the key.
document.addEventListener(
	"keydown",
	(e) => {
		if (!e.isTrusted) return;
		cancelOperations();
		endLaunch();
		// Drive the open iframe dropdown with the keyboard first.
		if (picker.handleKey(e)) return;
		if (handleRelayedKey(e)) return;
		// WAI-ARIA combobox convention: Alt+ArrowDown opens the list from the field without moving
		// the caret. Once it is open, the picker's own arrows/Enter/Escape take over above. This is
		// the keyboard path into the menu in icon mode, where the mark is pointer-only.
		if (e.altKey && e.key === "ArrowDown" && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
			// An email box that takes an alias carries a mark and says it has a list, so it opens too.
			const target = focusedCandidate() ?? focusedAliasBox();
			if (target) {
				e.preventDefault();
				openMenuFor(target);
				return;
			}
		}
		onPasswordEnter(e.key, composedTarget(e));
	},
	true,
);

try {
	api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
		// The passkey provider asks the focused tab whether it holds the frame a cross-origin
		// request came from (background/webauthn-proxy-init.ts). Only a frame of that origin says so.
		if (message?.type === "PASSKEY_FRAME_HERE") {
			if (message.origin !== location.origin) return false;
			sendResponse(true);
			return false;
		}

		if (message?.type === "CORNER_FIELD") {
			sendResponse(handleCornerField(message.payload));
			return false;
		}

		if (message?.type === "CORNER_PROMPT_SHOW") {
			handleCornerPromptShow(message.payload as CornerPromptPayload);
			sendResponse({ ok: true });
			return false;
		}

		if (message?.type === "DESKTOP_FILL") {
			// A credential the desktop app is filling on this browser's behalf. It does NOT go through
			// AUTOFILL_SELECT: that reads this browser's own index, which is empty while locked, and
			// not having to unlock twice is the entire reason the link exists. The app authorized this
			// one: the user chose the entry there, against a page this browser reported.
			const fill = message.payload as
				| { username?: string; password?: string; totp?: string | null }
				| undefined;
			// Re-read the page rather than trusting the cached model. The model is only dropped when a
			// mutation moves something field-shaped (issue #59), so a field that changed in a way this
			// frame never observed - an input whose type flipped to password, say - would leave a fill the
			// user explicitly asked for in the desktop app answering "no field to fill". This runs once,
			// on a deliberate action, where a stale answer costs more than the parse.
			invalidatePageFields();
			// The field the user left focused, else the page's own login field.
			const fields = getPageFields().login;
			const into = focusedCandidate() ?? fields.username ?? fields.password;
			const kind = into ? currentTargetKind(into) : null;
			if (!fill?.password || !into || !kind) {
				sendResponse({ ok: false, error: "no field to fill" });
				return false;
			}
			cancelFill();
			picker.remove();
			dropRelayed();
			fillForm(fill.username ?? "", fill.password, false, into);
			if (fill.totp) fillOtp(fill.totp);
			sendResponse({ ok: true });
			return false;
		}

		if (message?.type === "AUTOFILL_LAUNCH_TOP_CHECK") {
			sendResponse(launchTopCheck(message.payload));
			return false;
		}

		if (message?.type === "AUTOFILL_ENABLED") {
			// The Settings toggle, applied to a page that is already open. The same push carries the
			// click-behaviour mode, so changing either setting lands without a reload. Only a real
			// switch change re-arms the query loop; a trigger-only push must not cost a round trip.
			const payload = message.payload as { enabled?: boolean; trigger?: string } | undefined;
			const enabled = payload?.enabled !== false;
			if (enabled === autofillDisabled) applyAutofillEnabled(enabled);
			pushAutofillTrigger(payload?.trigger);
			sendResponse({ ok: true });
			return false;
		}

		if (message?.type === "AUTOFILL_TRIGGER") {
			// The trigger-only push from Settings. It must not touch the enabled switch: an
			// `AUTOFILL_ENABLED` without a trigger would default `enabled` to true and turn
			// autofill back on.
			pushAutofillTrigger((message.payload as { trigger?: unknown } | undefined)?.trigger);
			sendResponse({ ok: true });
			return false;
		}

		if (message?.type === "AUTOFILL_DENSITY") {
			// The density-only push from Settings, same contract as the trigger push above.
			pushAutofillDensity((message.payload as { density?: unknown } | undefined)?.density);
			sendResponse({ ok: true });
			return false;
		}

		if (message?.type === "AUTOFILL_SHORTCUT") {
			// The fill shortcut (#215). It reaches every frame; only the focused one answers, and it
			// asks the background fresh so the shortcut works even with page autofill switched off.
			void fillFromShortcut();
			sendResponse({ ok: true });
			return false;
		}

		if (message?.type === "VAULT_LOCK_STATE") {
			// Either direction invalidates local response and delayed-submit work. A lock→unlock
			// ABA cannot revive a request that began before the transition: cancellation invalidates
			// both the pending fill identity and delayed-submit generation.
			endOperations();
			// The background pushes lock changes here since content scripts can't watch
			// storage.session. Keep the cached flag honest and refresh whatever is open so a
			// stale "Vault locked" row clears on unlock (and stale matches hide on lock).
			const locked = (message.payload as { locked?: boolean } | undefined)?.locked === true;
			if (cachedResult) cachedResult.locked = locked;
			const focused = focusedCandidate() ?? focusedAliasBox();
			if (locked) {
				// Lock only matters when a picker is open: swap to the "Vault locked" row on the focused
				// field (or keep the strong-password suggestion, which needs no vault), or hide stale
				// matches when focus has left. A fresh lock invalidates any pending unlock.
				if (pickerIsOpen()) {
					if (focused) showLockedPicker(focused);
					else removePicker();
				}
				// The marks stay, now offering the unlock.
				refreshMarks();
				pendingUnlockField = null;
			} else {
				// Unlock: re-surface matches on the focused field, the open picker's anchor (toolbar/pop-out
				// unlock leaves the locked row up but moves focus off the page (issue #20), or the field the
				// user clicked "unlock" from (that click dismissed the picker, so there's no active host).
				const anchor = pickerIsOpen() ? anchorField() : null;
				const pending = pendingUnlockField?.isConnected ? pendingUnlockField : null;
				pendingUnlockField = null;
				const field = focused ?? anchor ?? pending;
				// An unlock the user asked for from a field is explicit; a toolbar unlock is not. In the
				// quiet modes only the explicit one reopens the panel - otherwise the mark updates and
				// the user clicks it when they are ready.
				const explicit = !!anchor || !!pending;
				removePicker();
				if (field && (autofillTrigger === "focus" || explicit)) reshowField = field;
				// The marks ask again whether or not the user is in a field: they take the unlocked
				// counts from the answer. Redrawing them before it lands would draw from the locked
				// one, which lists no logins, and take them all down until then.
				if (field || marksDrawn()) queryAutofill();
			}
			sendResponse({ ok: true });
			return false;
		}

		return false;
	});
} catch {
	// The extension context can be gone before a late injection; there is no background to serve.
}

/** Runs initial queries and wires up the focus/input/mousedown/scroll listeners that drive the dropdown. */
function bootstrap(): void {
	// An identity reaching this device while the page is open: an address form asks then.
	watchIdentitiesSeen(() => {
		if (getPageFields().identity.length > 0) queryAutofill();
	});
	queryAutofill();
	queryCornerPrompt();
	watchForLaunch();

	mutationObserver = new MutationObserver((records) => onDomChange(records));
	// Observe the stable document node so a page replacing body or documentElement
	// does not strand the observer on the old subtree.
	mutationObserver.observe(document, { childList: true, subtree: true });

	// Show on focus; this makes the email-only first step (e.g. ikea.com) work.
	document.addEventListener(
		"focusin",
		(e) => {
			// Filling a segmented OTP widget focuses each box in turn, and focus()
			// fires a *trusted* focusin: without this the dropdown reopens on the last
			// box we filled. Not the user's focus, so nothing here should react to it.
			if (isFilling()) return;
			const target = composedTarget(e);
			if (e.isTrusted && !isPickerInteractionTarget(target)) cancelSubmit();
			// Do not treat extension-picker iframe focus as page deactivation. A real focus
			// change anywhere else in the page does supersede a picker-anchor operation.
			if (
				e.isTrusted &&
				activeFill &&
				!activeFill.launch &&
				target !== activeFill.target &&
				!isPickerInteractionTarget(target)
			) {
				cancelOperations();
			}
			if (!couldBeCandidate(target) || !isKnownCandidate(target)) return;
			// Explicit focus re-arms auto-display after any prior silence.
			silenceAutoOpen = false;
			if (claimLaunch()) return;
			showFor(target);
		},
		true,
	);

	// Keyboard exit: tab off the anchor and the picker stayed up, covering whatever the
	// user moved to. The mousedown listener only ever saw pointer exits, and the rAF
	// tracker only takes a picker down when its field goes away, not when focus does.
	//
	// relatedTarget is the element taking focus, and `null` means focus left the document
	// altogether (browser chrome, the unlock pop-out). That must NOT dismiss: issue #20
	// turns on the "Vault locked" row surviving exactly that.
	document.addEventListener(
		"focusout",
		(e) => {
			// Filling a segmented OTP widget focuses each box in turn; not the user leaving.
			if (isFilling()) return;
			const anchor = anchorField();
			if (!anchor || composedTarget(e) !== anchor) return;
			const next = (e as FocusEvent).relatedTarget;
			// Focus inside our own picker (rows preventDefault to keep it on the field, but
			// don't bet the dismissal on that holding in every engine).
			if (!next || isPickerInteractionTarget(next)) return;
			// Leaving is an explicit dismissal, so a re-query can't resurrect it; focusin on
			// the next candidate field re-arms and re-anchors before anything paints.
			silenceAutoOpen = true;
			removePicker();
		},
		true,
	);

	// Surface/dismiss as the user types in an already-focused field (focusin
	// doesn't fire then).
	watchUserInput();
	document.addEventListener(
		"input",
		(e) => {
			// fillForm dispatches synthetic input/change events; reacting would
			// reopen the dropdown the user just dismissed. Only the person's own typing counts, or
			// the browser's own autofill: page script's execCommand typing is trusted too, and
			// letting it narrow the list would let a page read the rows off the picker's size.
			if (!isUserInput(e) && !isBrowserReplacement(e)) return;
			cancelOperations();
			const target = composedTarget(e);
			// What the person typed stays as typed; the browser's own autofill doesn't count.
			if (target instanceof Element && (e as InputEvent).inputType !== "insertReplacementText") {
				typedFields.add(target);
			}
			if (!couldBeCandidate(target)) return;
			if (!isFieldCandidate(getPageFields(), target) && !isAliasBox(target)) {
				// An email box stops being offered an alias once the user types their own address.
				if (target === anchorField()) removePicker();
				affordance.hide(target);
				return;
			}
			silenceAutoOpen = false;
			// Record what the user actually typed, as opposed to whatever the field merely
			// holds (a pre-filled remembered value, an autofocus default, a value page script
			// put there): only their own keystrokes narrow the login picker's filter, and only
			// in a field they moved into themselves. Otherwise a page could choose the filter and
			// read how many saved usernames it matches off the picker. Chrome's password
			// manager and the browser's own autocomplete fill a field with a trusted
			// `insertReplacementText` input; that is the browser, not the user, and a
			// browser-filled username that differs from the saved entry must not hide the
			// site's mark.
			const browserFilled = (e as InputEvent).inputType === "insertReplacementText";
			const query =
				browserFilled || !placedByUser(target)
					? undefined
					: typedQuery(typedUsernameQuery.get(target), e as InputEvent, target.value);
			if (query) typedUsernameQuery.set(target, query);
			else typedUsernameQuery.delete(target);
			if (!cachedResult) {
				queryAutofill();
				return;
			}
			if (target.value && !cachedResult.locked) {
				// User is typing their own value: get out of the way unless there are
				// multiple matches of this field's kind to disambiguate.
				const kind = fieldKind(getPageFields(), target);
				const count = entriesForKind(cachedResult, kind).length;
				if (count <= 1 && kind !== "login") {
					removePicker();
					updateMarkFor(target);
					return;
				}
			}
			showFor(target);
		},
		true,
	);

	// mousedown (not click): it fires before focusin, so a mousedown on a
	// `<label>` doesn't race us into an "open + immediate close" flash, and the
	// same listener detects re-engagement when the dropdown is closed.
	document.addEventListener(
		"pointerdown",
		(e) => {
			const target = composedTarget(e);
			if (e.isTrusted && !isPickerInteractionTarget(target)) cancelSubmit();
			if (e.isTrusted && !isPickerInteractionTarget(target)) endIdentityFillPass();
			if (e.isTrusted && activeFill && !isPickerInteractionTarget(target)) {
				cancelOperations();
			}
			// A click into a login field is the form being used, not the user moving on.
			if (e.isTrusted && !couldBeCandidate(target)) endLaunch();
		},
		true,
	);

	document.addEventListener(
		"mousedown",
		(e) => {
			const target = composedTarget(e);
			// A click on the mark retargets to its host element. Leave it alone: the mark's own
			// listener is the one that opens the panel, and hiding here would remove it mid-click.
			if (target instanceof Node && affordance.ownsNode(target)) return;
			affordance.dismissHint();
			if (e.isTrusted && !isPickerInteractionTarget(target)) cancelSubmit();
			if (e.isTrusted && activeFill && !isPickerInteractionTarget(target)) {
				if (target !== activeFill.target) cancelOperations();
			}
			// A frame never hears a click on the page around it, and focus leaving it for this page
			// looks the same as leaving the window, which keeps its picker up on purpose. So tell
			// the frames, and drop any picker this frame hosts for one of them.
			if (e.isTrusted && !(target instanceof Node && relayHostContains(target))) {
				frameRelay.dismissDescendants();
				destroyRelayHost();
			}
			const host = picker.activeHost();
			if (host) {
				if (target instanceof Node) {
					// Clicks inside a cross-origin iframe never reach here.
					if (host.contains(target)) return;
					if (picker.clickIsOnAnchor(target)) return;
				}
				silenceAutoOpen = true;
				picker.remove();
				return;
			}
			// A relayed picker has no host in this document, so a click anywhere here
			// other than its own field is a dismissal. Clicks on the rows land in the
			// top frame and never reach this listener.
			if (relayedPickerIsOpen() && target !== relayedField) {
				silenceAutoOpen = true;
				dropRelayed();
				return;
			}
			// Picker closed: a mousedown on a candidate field is re-engagement.
			if (couldBeCandidate(target) && isKnownCandidate(target)) {
				silenceAutoOpen = false;
				// Re-click on the already-focused field fires no focusin, so show ourselves.
				if (deepActiveElement() === target) showFor(target);
			}
		},
		true,
	);
	// The marks are drawn whether or not the pointer is near them. Pointing at a field or its mark
	// is still the moment to introduce the mark once and to warm the menu for the click to come.
	document.addEventListener(
		"pointerover",
		(e) => {
			if (!marksDrawn()) return;
			const target = composedTarget(e);
			const field =
				target instanceof HTMLInputElement
					? target
					: target instanceof Node
						? affordance.fieldOf(target)
						: null;
			if (field) engageMark(field);
		},
		true,
	);

	// The mark is a host element: a click on it retargets to the host and never reaches the input.
	// When the host is not over a field (the menu is collapsing, or the pointer just arrived), a
	// click in the mark's 26px zone still means "open this field's list", so treat it as the mark.
	// Without this, the filled password field's mark is a dead zone while the username menu is
	// closing over it: the click focuses the field but opens nothing.
	document.addEventListener(
		"click",
		(e) => {
			if (!e.isTrusted || autofillDisabled || autofillTrigger === "shortcut") return;
			const target = composedTarget(e);
			if (!(target instanceof HTMLInputElement)) return;
			if (!couldBeCandidate(target) || !isFieldCandidate(getPageFields(), target)) return;
			// In icon mode the zone is a mark's: a code widget's later boxes and a PIN's boxes have
			// none, and a click at their end is the user fixing a digit.
			if (autofillTrigger === "icon" && !affordance.hasMark(target)) return;
			if (!affordance.isMarkZone(target, e.clientX, e.clientY)) return;
			if (pickerIsOpen() && anchorField() === target) return;
			e.preventDefault();
			openMenuFor(target);
		},
		true,
	);

	window.addEventListener("scroll", () => repositionPicker(), true);
	window.addEventListener("resize", () => repositionPicker(), true);
	window.addEventListener(
		"pagehide",
		() => {
			endOperations();
			// Leaving the document. bfcache freezes the DOM as it stands, so a picker left
			// open comes back on the return trip showing a match set - and a lock state -
			// from before the trip.
			removePicker();
			affordance.clear();
		},
		true,
	);
	window.addEventListener("pageshow", (e) => {
		if (e.persisted) {
			endOperations();
			cachedResult = null;
			affordance.clear();
			queryAutofill();
		}
	});
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState !== "visible") {
			endOperations();
			return;
		}
		// Catch up on whatever the page rebuilt while it was hidden.
		if (!missedWhileHidden) return;
		missedWhileHidden = false;
		invalidatePageFields();
		queryAutofill();
	});
	window.addEventListener("blur", () => {
		// Moving focus into the authenticated picker iframe keeps the top document focused.
		setTimeout(() => {
			if (!document.hasFocus()) cancelOperations();
		}, 0);
	});
}

if (document.readyState === "loading") {
	document.addEventListener("DOMContentLoaded", bootstrap);
} else {
	bootstrap();
}
