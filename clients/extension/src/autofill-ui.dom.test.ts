/**
 * @vitest-environment jsdom
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { VOUCH_DELAY_MS } from "./content/visibility-vouch";

// The picker document sits in the page's DOM, so `window.parent` is the page and anything
// arriving on it may be the page's own script (GHSA-mvjj-4qqq-xr7h). Only the port the content
// script hands over may drive it. See docs/autofill.md.

const PAGE_ORIGIN = "https://example.com";
const MATCH = { id: "entry-1", name: "Example", secondary: "user@example.com" };

Element.prototype.scrollIntoView = () => {};

// jsdom has no IntersectionObserver. This one stands in for Chromium's v2, and the tests say
// what the browser would report.
let observerInit: Record<string, unknown> = {};
let reportVisible: (isVisible: boolean) => void = () => {
	throw new Error("the picker never observed its visibility");
};
class FakeIntersectionObserver {
	constructor(cb: (entries: { isVisible: boolean }[]) => void, init: Record<string, unknown>) {
		observerInit = init;
		reportVisible = (isVisible) => cb([{ isVisible }]);
	}
	observe(): void {}
	disconnect(): void {}
}
Object.defineProperty(FakeIntersectionObserver.prototype, "trackVisibility", { value: false });
(globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = FakeIntersectionObserver;

// Catch the document mousedown listener as it is added: jsdom will not mark an event trusted,
// so the click tests hand it a stand-in that is.
let mousedown: ((e: Event) => void) | null = null;
const addEventListener = document.addEventListener.bind(document);
document.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => {
	if (type === "mousedown") mousedown = fn;
	addEventListener(type, fn, opts);
}) as typeof document.addEventListener;
history.replaceState(null, "", `/autofill-ui.html?parentOrigin=${encodeURIComponent(PAGE_ORIGIN)}`);
// jsdom's top window is its own parent, so this sees everything posted to the page.
const toPage: unknown[] = [];
vi.spyOn(window, "postMessage").mockImplementation(((m: unknown) => {
	toPage.push(m);
}) as typeof window.postMessage);
await import("./autofill-ui");
document.addEventListener = addEventListener;

function fromPage(data: unknown, ports: MessagePort[] = []): void {
	const e = new MessageEvent("message", { data, origin: PAGE_ORIGIN, source: window });
	Object.defineProperty(e, "ports", { value: ports });
	window.dispatchEvent(e);
}

// The port the iframe adopted, kept for the cases after the hand-over.
let adopted: { port: MessagePort; received: unknown[] } | null = null;
afterAll(() => adopted?.port.close());

function connect(): { port: MessagePort; received: unknown[] } {
	const { port1, port2 } = new MessageChannel();
	const received: unknown[] = [];
	port1.onmessage = (e) => received.push(e.data);
	fromPage({ type: "UI_CONNECT" }, [port2]);
	return { port: port1, received };
}

describe("autofill-ui: who may drive the picker", () => {
	it("ignores rows and keys posted on the page window", async () => {
		fromPage({ type: "RENDER_MATCHES", matches: [MATCH] });
		fromPage({ type: "UI_KEY", key: "ArrowDown" });
		fromPage({ type: "UI_KEY", key: "Enter" });
		await new Promise((r) => setTimeout(r, 0));

		expect(toPage).not.toContainEqual(expect.objectContaining({ type: "UI_PICK" }));
		expect(document.querySelector("[data-entry-id]")).toBeNull();
	});

	it("takes rows and keys over the port it is handed, and answers there", async () => {
		const { port, received } = connect();
		port.postMessage({ type: "RENDER_MATCHES", matches: [MATCH] });
		port.postMessage({ type: "UI_KEY", key: "ArrowDown" });
		port.postMessage({ type: "UI_KEY", key: "Enter" });

		await vi.waitFor(() =>
			expect(received).toContainEqual({ type: "UI_PICK", entryId: MATCH.id, otpOnly: false }),
		);
		expect(received[0]).toEqual({ type: "UI_CONNECTED" });
		expect(toPage).not.toContainEqual(expect.objectContaining({ type: "UI_PICK" }));
		adopted = { port, received };
	});

	it("does not let a second port take the channel over", async () => {
		const { port, received } = connect();
		port.postMessage({ type: "RENDER_MATCHES", matches: [MATCH] });
		port.postMessage({ type: "UI_KEY", key: "ArrowDown" });
		port.postMessage({ type: "UI_KEY", key: "Enter" });
		await new Promise((r) => setTimeout(r, 20));

		expect(received).toEqual([]);
		port.close();
	});
});

describe("autofill-ui: the menu's scheme", () => {
	it("paints the scheme the render carries, not the app's Theme", async () => {
		if (!adopted) throw new Error("the port was never adopted");
		const list = () => document.querySelector(".tp-list");

		adopted.port.postMessage({ type: "RENDER_MATCHES", matches: [MATCH], scheme: "light" });
		await vi.waitFor(() => expect(list()?.classList.contains("tp-dark")).toBe(false));

		adopted.port.postMessage({ type: "RENDER_MATCHES", matches: [MATCH], scheme: "dark" });
		await vi.waitFor(() => expect(list()?.classList.contains("tp-dark")).toBe(true));
	});
});

// Chromium can vouch that the picker is unobscured and unfiltered on screen (IntersectionObserver
// v2), which catches a pointer-events: none decoy painted over it that no hit test sees. Clicks
// wait for that; keyboard picks are deliberate and do not.
describe("autofill-ui: clicks need the browser to vouch the picker is visible", () => {
	function clickRow(): void {
		const row = document.querySelector("[data-entry-id]");
		if (!row || !mousedown) throw new Error("no row rendered");
		const inner = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
		mousedown(
			new Proxy(inner, {
				get(event, property) {
					if (property === "isTrusted") return true;
					if (property === "target") return row;
					const value = Reflect.get(event, property, event);
					return typeof value === "function" ? value.bind(event) : value;
				},
			}),
		);
	}

	let since = 0;
	beforeEach(async () => {
		if (!adopted) throw new Error("the hand-over case did not leave a port");
		// Cleared first, so the wait below is for THIS render and not the last case's rows.
		document.body.innerHTML = "";
		adopted.port.postMessage({ type: "RENDER_MATCHES", matches: [MATCH] });
		await vi.waitFor(() => expect(document.querySelector("[data-entry-id]")).not.toBeNull());
		since = adopted.received.length;
	});
	const sent = () => adopted!.received.slice(since);

	it("asks the browser to track visibility", () => {
		expect(observerInit).toMatchObject({ trackVisibility: true });
		// The e2e click guards are sized from the content script's delay.
		expect(observerInit.delay).toBe(VOUCH_DELAY_MS);
	});

	it("keeps the badge and the open action in one trailing slot", async () => {
		adopted!.port.postMessage({
			type: "RENDER_MATCHES",
			matches: [{ ...MATCH, id: "entry-2" }],
			carriedId: "entry-2",
		});
		await vi.waitFor(() => expect(document.querySelector(".tp-trail .tp-badge")).not.toBeNull());
		expect(document.querySelector(".tp-trail .tp-open")).not.toBeNull();
	});

	it("refuses a click while the browser reports it obscured, and points to the keyboard", async () => {
		reportVisible(false);

		clickRow();
		await new Promise((r) => setTimeout(r, 20));

		expect(sent()).not.toContainEqual(expect.objectContaining({ type: "UI_PICK" }));
		expect(document.querySelector(".tp-hint")?.textContent).toBe("pickerUseKeyboard");
	});

	it("takes a click once the browser has reported it visible for a moment, marked as a click", async () => {
		let clock = performance.now();
		const now = vi.spyOn(performance, "now").mockImplementation(() => clock);
		try {
			reportVisible(true);
			clock += 100;
			// A decoy lifted just before the click: the user aimed at what the decoy showed.
			clickRow();
			await new Promise((r) => setTimeout(r, 20));
			expect(sent()).not.toContainEqual(expect.objectContaining({ type: "UI_PICK" }));
			expect(document.querySelector(".tp-hint")).toBeNull();

			clock += 500;
			clickRow();
		} finally {
			now.mockRestore();
		}

		await vi.waitFor(() =>
			expect(sent()).toContainEqual({
				type: "UI_PICK",
				entryId: MATCH.id,
				otpOnly: false,
				pointer: true,
			}),
		);
	});

	it("does not hold keyboard picks to it", async () => {
		reportVisible(false);

		adopted!.port.postMessage({ type: "UI_KEY", key: "ArrowDown" });
		adopted!.port.postMessage({ type: "UI_KEY", key: "Enter" });

		await vi.waitFor(() =>
			expect(sent()).toContainEqual({ type: "UI_PICK", entryId: MATCH.id, otpOnly: false }),
		);
	});
});

describe("autofill-ui: an identity menu on a sign-up's email box", () => {
	it("lists the identities, then the alias row, and ends with what a pick sends", async () => {
		if (!adopted) throw new Error("the hand-over case did not leave a port");
		document.body.innerHTML = "";
		adopted.port.postMessage({
			type: "RENDER_MATCHES",
			matches: [MATCH],
			alias: { state: "idle" },
			fills: "Fills name and email",
		});
		await vi.waitFor(() => expect(document.querySelector(".tp-fills")).not.toBeNull());
		const rows = [...document.querySelectorAll(".tp-list > *")].map((el) =>
			el.classList.contains("tp-fills")
				? "fills"
				: el.classList.contains("tp-alias")
					? "alias"
					: el.getAttribute("data-entry-id"),
		);
		expect(rows).toEqual([MATCH.id, "alias", "fills"]);
		expect(document.querySelector(".tp-fills")?.textContent).toBe("Fills name and email");
	});
});

describe("autofill-ui: the new-login link", () => {
	function clickNewLogin(): void {
		const link = document.querySelector("[data-tp-new-login]");
		if (!link || !mousedown) throw new Error("no link rendered");
		const inner = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
		mousedown(
			new Proxy(inner, {
				get(event, property) {
					if (property === "isTrusted") return true;
					if (property === "target") return link;
					const value = Reflect.get(event, property, event);
					return typeof value === "function" ? value.bind(event) : value;
				},
			}),
		);
	}

	it("renders last, small, and opens the form on a click", async () => {
		if (!adopted) throw new Error("the hand-over case did not leave a port");
		document.body.innerHTML = "";
		adopted.port.postMessage({ type: "RENDER_MATCHES", matches: [MATCH], newLogin: true });
		await vi.waitFor(() => expect(document.querySelector("[data-tp-new-login]")).not.toBeNull());
		const list = document.querySelector(".tp-list");
		expect(list?.lastElementChild?.hasAttribute("data-tp-new-login")).toBe(true);
		expect(list?.lastElementChild?.classList.contains("tp-item")).toBe(false);

		const since = adopted.received.length;
		clickNewLogin();
		await vi.waitFor(() =>
			expect(adopted!.received.slice(since)).toContainEqual({ type: "UI_NEW_LOGIN" }),
		);
	});

	// Enter must never open a window: the arrow keys stay on the logins.
	it("is out of the keyboard's reach", async () => {
		document.body.innerHTML = "";
		adopted!.port.postMessage({ type: "RENDER_MATCHES", matches: [MATCH], newLogin: true });
		await vi.waitFor(() => expect(document.querySelector("[data-tp-new-login]")).not.toBeNull());
		const since = adopted!.received.length;
		for (const key of ["ArrowDown", "ArrowDown", "ArrowDown", "Enter"]) {
			adopted!.port.postMessage({ type: "UI_KEY", key });
		}
		await vi.waitFor(() =>
			expect(adopted!.received.slice(since)).toContainEqual({
				type: "UI_PICK",
				entryId: MATCH.id,
				otpOnly: false,
			}),
		);
		adopted!.port.postMessage({ type: "UI_KEY", key: "ArrowUp" });
		adopted!.port.postMessage({ type: "UI_KEY", key: "Enter" });
		await new Promise((r) => setTimeout(r, 20));
		expect(adopted!.received.slice(since)).not.toContainEqual({ type: "UI_NEW_LOGIN" });
	});

	it("is absent unless asked for", async () => {
		document.body.innerHTML = "";
		adopted!.port.postMessage({ type: "RENDER_MATCHES", matches: [MATCH] });
		await vi.waitFor(() => expect(document.querySelector("[data-entry-id]")).not.toBeNull());
		expect(document.querySelector("[data-tp-new-login]")).toBeNull();
	});
});

// Whoever holds the port is untrusted plumbing: a page that wins the race for it (or posts rows
// through it) must not get markup into this extension-origin document.
describe("autofill-ui: a render with the wrong shape draws nothing", () => {
	const MARKUP = '<img id="evil" src="x"><meta http-equiv="refresh" content="0;url=popup.html">';
	const settle = () => new Promise((r) => setTimeout(r, 20));

	beforeEach(() => {
		if (!adopted) throw new Error("the hand-over case did not leave a port");
		document.body.innerHTML = "";
	});

	it("drops rows whose fields are not text", async () => {
		for (const matches of [
			[{ id: MATCH.id, name: [MARKUP], secondary: "" }],
			[{ id: MATCH.id, name: "x", secondary: { html: MARKUP } }],
			[{ id: [MARKUP], name: "x", secondary: "" }],
			"not a list",
		]) {
			adopted!.port.postMessage({ type: "RENDER_MATCHES", matches });
		}
		adopted!.port.postMessage({ type: "RENDER_MATCHES", matches: [MATCH], fills: [MARKUP] });
		adopted!.port.postMessage({
			type: "RENDER_MATCHES",
			matches: [MATCH],
			alias: { state: "error", message: [MARKUP] },
		});
		adopted!.port.postMessage({
			type: "RENDER_MATCHES",
			matches: [MATCH],
			suggest: { password: [MARKUP] },
		});
		await settle();

		expect(document.querySelector("[data-entry-id]")).toBeNull();
		expect(document.querySelector("#evil, meta")).toBeNull();
	});

	it("still draws markup sent as text as text", async () => {
		adopted!.port.postMessage({
			type: "RENDER_MATCHES",
			matches: [{ id: MATCH.id, name: MARKUP, secondary: MARKUP }],
		});
		await vi.waitFor(() => expect(document.querySelector("[data-entry-id]")).not.toBeNull());

		expect(document.querySelector("#evil, meta")).toBeNull();
		expect(document.querySelector(".tp-name")?.textContent).toBe(MARKUP);
	});
});

// The background sends a row's built-in icon as the custom properties the app's .site-icon reads
// (core's siteIconVars). They go into a style attribute, so only that exact shape is drawn.
describe("autofill-ui: built-in icons", () => {
	const ICON = {
		"--si-img": 'url("/assets/sprite-DH_zHt51.webp")',
		"--si-size": "2600% 2600%",
		"--si-pos": "37.5% 0%",
	};
	const DARK = {
		"--si-dark-img": 'url("/assets/sprite-dark-DIfXJs3o.webp")',
		"--si-dark-size": "1700% 100%",
		"--si-dark-pos": "43.75% 0%",
	};
	const settle = () => new Promise((r) => setTimeout(r, 20));
	const render = (icon: unknown) =>
		adopted!.port.postMessage({ type: "RENDER_MATCHES", matches: [{ ...MATCH, icon }] });

	beforeEach(() => {
		if (!adopted) throw new Error("the hand-over case did not leave a port");
		document.body.innerHTML = "";
	});

	it("draws the icon in place of the coloured tile", async () => {
		render(ICON);
		await vi.waitFor(() => expect(document.querySelector(".tp-site-icon")).not.toBeNull());
		const tile = document.querySelector<HTMLElement>(".tp-site-icon")!;
		expect(tile.style.getPropertyValue("--si-img")).toBe(ICON["--si-img"]);
		expect(tile.style.getPropertyValue("--si-pos")).toBe(ICON["--si-pos"]);
		expect(tile.classList.contains("tp-site-icon-dark")).toBe(false);
		expect(tile.textContent).toBe("");
		expect(document.querySelector(".tp-ic")).toBeNull();
	});

	it("draws the dark version where there is one", async () => {
		render({ ...ICON, ...DARK });
		await vi.waitFor(() => expect(document.querySelector(".tp-site-icon-dark")).not.toBeNull());
		const tile = document.querySelector<HTMLElement>(".tp-site-icon-dark")!;
		expect(tile.style.getPropertyValue("--si-dark-pos")).toBe(DARK["--si-dark-pos"]);
	});

	it("draws nothing for an icon that isn't what the background sends", async () => {
		for (const icon of [
			{ ...ICON, "--si-img": 'url("https://tracker.example/pixel.webp")' },
			{ ...ICON, "--si-img": 'url("/assets/../popup.html")' },
			{ ...ICON, "--si-pos": "0% 0%; background: red" },
			{ ...ICON, "--si-size": 2600 },
			{ "--si-img": ICON["--si-img"] },
			{ ...ICON, "--si-dark-img": DARK["--si-dark-img"] },
			"github.com",
		]) {
			render(icon);
		}
		await settle();
		expect(document.querySelector("[data-entry-id]")).toBeNull();
	});
});
