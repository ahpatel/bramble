#!/usr/bin/env node
// The Firefox half of extension/page-ui-text.spec.ts: vault text in the picker's shadow fallback
// and on the update card is drawn, and the page's own text search, a user's drag-selection and the
// page's own fonts reach none of it. Each check also finds a label of the same UI, and the page's
// own text loads its own font, so a UI that isn't up, or a check that can't see, can't pass.
//
// Firefox loads the picker's extension frame under COEP, so the pages here also take the frame's
// port before the content script does, which leaves it on the shadow fallback (docs/autofill.md,
// "UI isolation").
//
// Manual, not CI: it wants a stock Firefox (see driver.mjs). Build first:
//
//   pnpm --filter @vault/platform-extension build:firefox
//   FIREFOX_BINARY=/path/to/firefox node e2e/firefox/page-ui-text.mjs

import { launch, OPENER_PAGE, serve, waitFor } from "./driver.mjs";

const COEP = {
	"cross-origin-embedder-policy": "require-corp",
	"cross-origin-opener-policy": "same-origin",
};

const TAKE_PORT = `<script>
	window.addEventListener("message", (e) => {
		if (!e.source || e.source === window || e.data?.type !== "AUTOFILL_UI_READY") return;
		e.source.postMessage({ type: "UI_CONNECT" }, "*", [new MessageChannel().port2]);
	});
</script>`;

// Fonts the page declares under every family name the page-side UI could draw with, and the
// generic keywords as quoted names; any of them our UI draws with starts loading.
const CLAIMED = ["-apple-system", "BlinkMacSystemFont", "Segoe UI", "Roboto", "Helvetica", "Arial", "system-ui", "sans-serif", "ui-monospace", "SFMono-Regular", "SF Mono", "Menlo", "Consolas", "monospace"];
const PAGE_FONTS = `<style>${[...CLAIMED, "Page Own"].map((f, i) => `@font-face { font-family: "${f}"; src: url(/fonts/${i}.woff2); }`).join("\n")}
	body, input, button { font-family: serif; }</style>`;

const LOGIN = `<!doctype html><html><head><title>login</title>${TAKE_PORT}${PAGE_FONTS}</head><body>
<form>
	<input id="user" name="username" type="text" autocomplete="username" />
	<input id="pass" name="password" type="password" autocomplete="current-password" />
</form></body></html>`;

const CHECKOUT = `<!doctype html><html><head><title>checkout</title>${TAKE_PORT}${PAGE_FONTS}</head><body>
<form>
	<input id="num" name="cardnumber" autocomplete="cc-number" />
	<input id="exp" name="expiry" autocomplete="cc-exp" />
	<input id="cvv" name="cvv" autocomplete="cc-csc" />
</form></body></html>`;

const SIGNUP = `<!doctype html><html><head><title>sign up</title>${TAKE_PORT}${PAGE_FONTS}</head><body>
<form>
	<input id="email" name="email" type="email" autocomplete="email" />
	<input id="pass" name="password" type="password" autocomplete="new-password" />
</form></body></html>`;

const CHANGE = `<!doctype html><html><head><title>change password</title>${PAGE_FONTS}</head><body>
<p id="own" hidden style='font-family: "Page Own"'>own</p>
<form id="change">
	<input id="cur" name="current-password" type="password" autocomplete="current-password" />
	<input id="new" name="new-password" type="password" autocomplete="new-password" />
	<input id="confirm" name="confirm-password" type="password" autocomplete="new-password" />
	<button type="submit" id="go">Change password</button>
</form>
<script>
	document.getElementById('change').addEventListener('submit', function (e) {
		e.preventDefault();
		setTimeout(function () { document.getElementById('change').remove(); }, 100);
	});
</script></body></html>`;

const server = await serve({
	"/opener": { body: OPENER_PAGE },
	"/login": { body: LOGIN, headers: COEP },
	"/checkout": { body: CHECKOUT, headers: COEP },
	"/signup": { body: SIGNUP, headers: COEP },
	"*": { body: CHANGE },
});
const firefox = await launch();
const PICKER = `document.getElementById("bramble-autofill-dropdown")`;
const CARD = `document.getElementById("bramble-corner-prompt")`;

let failed = 0;
function check(name, ok, detail) {
	if (!ok) failed++;
	console.log(`${ok ? "pass" : "FAIL"}  ${name}${ok ? "" : `  ${JSON.stringify(detail)}`}`);
}

/** The input labelled `label` in an extension page. */
const labelled = (label) =>
	`[...document.querySelectorAll("input")].find((i) => [...(i.labels ?? [])].some((l) => l.textContent.trim() === ${JSON.stringify(label)}) || i.getAttribute("aria-label") === ${JSON.stringify(label)})`;
const button = (name) =>
	`[...document.querySelectorAll("button")].find((b) => ${name}.test(b.textContent) || ${name}.test(b.getAttribute("aria-label") ?? ""))`;

/** Click `expression`'s element, scrolled into view first. */
async function clickInView(context, expression) {
	await firefox.evaluate(context, `(${expression}).scrollIntoView({ block: "center" }) ?? true`);
	await firefox.clickElement(context, expression);
}

/** Add an entry through the popup's own form, as extension/helpers.ts does. */
async function addEntry(popup, kind, fields, save) {
	await waitFor(() => firefox.evaluate(popup, `!!${button("/Add New/i")}`), "Add New");
	await clickInView(popup, button("/Add New/i"));
	await waitFor(() => firefox.evaluate(popup, `!!${button(kind)}`), `${kind}`);
	await clickInView(popup, button(kind));
	for (const [label, value] of fields) {
		if (label === "Website URL") await clickInView(popup, button("/Add URL/i"));
		await waitFor(() => firefox.evaluate(popup, `!!${labelled(label)}`), label);
		await clickInView(popup, labelled(label));
		await firefox.type(popup, value);
	}
	await clickInView(popup, button(save));
	const name = fields[0][1];
	await waitFor(
		() => firefox.evaluate(popup, `document.body.innerText.includes(${JSON.stringify(name)}) && !document.querySelector("form")`),
		name,
	).catch(async (error) => {
		console.error(await firefox.evaluate(popup, "document.body.innerText"));
		throw error;
	});
}

/** Which of `texts` the page's own text search finds, each searched from the top. */
const pageFinds = (tab, texts) =>
	firefox.evaluate(
		tab,
		`(() => {
			const selection = window.getSelection();
			const found = ${JSON.stringify(texts)}.filter((text) => { selection.removeAllRanges(); return window.find(text); });
			selection.removeAllRanges();
			return found;
		})()`,
	);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** The page's own fonts that something on the page has drawn with, after a moment to start. */
const fontsDrawn = async (tab) => {
	await new Promise((r) => setTimeout(r, 500));
	return firefox.evaluate(
		tab,
		`[...document.fonts].filter((f) => f.status !== "unloaded").map((f) => f.family.replace(/^"|"$/g, ""))`,
	);
};

/** What the user sees in the shadow root of `host`: its text and its generated content. */
const shown = (tab, host) =>
	firefox.inShadow(
		tab,
		host,
		`(root) => {
			const before = (el) => {
				const c = getComputedStyle(el, "::before").content;
				if (c.startsWith("attr(")) return el.getAttribute(c.slice(5, -1).trim()) ?? "";
				if (!c.startsWith('"')) return "";
				return c.slice(1, -1).replace(/\\\\([0-9a-fA-F]{1,6}) ?|\\\\(.)/g, (_, hex, ch) => hex ? String.fromCodePoint(parseInt(hex, 16)) : ch);
			};
			const walk = (node) =>
				[...node.childNodes]
					.map((n) => n.nodeType === 3 ? n.textContent : n.nodeType === 1 && n.tagName !== "STYLE" ? before(n) + " " + walk(n) : "")
					.join(" ");
			return walk(root).replace(/\\s+/g, " ");
		}`,
	);

/** Focus `field` from script, as a page can, until the shadow fallback is up. */
async function openFallback(tab, field) {
	await waitFor(async () => {
		await firefox.evaluate(
			tab,
			`(document.activeElement?.blur(), document.querySelector(${JSON.stringify(field)}).focus(), true)`,
		);
		return waitFor(() => firefox.evaluate(tab, `!!${PICKER}`), "the fallback", 2_000).catch(
			() => false,
		);
	}, "the shadow fallback", 25_000);
}

try {
	const [{ context: tab }] = await firefox.contexts();
	const local = `http://localhost:${server.port}`;
	await firefox.createVault(tab, `${local}/opener`);
	console.log((await firefox.evaluate(tab, "navigator.userAgent")).match(/Firefox\/[\d.]+/)?.[0]);

	const popup = await firefox.openExtensionPage(tab, `${local}/opener`, "popup.html");
	await addEntry(
		popup,
		"/Credit or debit card/i",
		[
			["Name", "Personal Visa"],
			["Cardholder name", "Alice Example"],
			["Card number", "4242424242424242"],
			["Month (MM)", "04"],
			["Year (YY)", "30"],
			["CVV", "123"],
		],
		"/^Save/i",
	);
	for (const [name, username] of [
		["Example Login", "alice@example.com"],
		["Org account", "org@example.com"],
	]) {
		await addEntry(
			popup,
			"/Add a new login/i",
			[
				["Name", name],
				["Website URL", "http://localhost"],
				["Username or email", username],
				["Password", `${name}-Pw-1`],
			],
			"/Save Login/i",
		);
	}
	await firefox.close(popup);
	await firefox.activate(tab);

	await firefox.goto(tab, `${local}/checkout`);
	await openFallback(tab, "#num");
	const card = await shown(tab, PICKER);
	check("the card's row is drawn", card.includes("Personal Visa") && card.includes("4242"), card);
	const cardFound = await pageFinds(tab, ["Personal Visa", "4242"]);
	check("the page's text search finds none of the card's row", same(cardFound, []), cardFound);
	const cardFonts = await fontsDrawn(tab);
	check("the page's own fonts draw none of the card's row", same(cardFonts, []), cardFonts);

	await firefox.goto(tab, `${local}/signup`);
	await openFallback(tab, "#pass");
	const suggest = await shown(tab, PICKER);
	check("the suggested password is drawn", /Use suggested password/.test(suggest), suggest);
	const suggestFonts = await fontsDrawn(tab);
	check("the page's own fonts draw none of the suggested password", same(suggestFonts, []), suggestFonts);

	await firefox.goto(tab, `${local}/login`);
	await openFallback(tab, "#user");
	const logins = await shown(tab, PICKER);
	check("the logins' rows are drawn", logins.includes("Example Login") && logins.includes("alice@example.com"), logins);
	const loginsFound = await pageFinds(tab, ["Example Login", "alice@example.com", "Org account", "org@example.com", "New login"]);
	check("the page's text search finds the picker's label and none of the logins' rows", same(loginsFound, ["New login"]), loginsFound);
	const loginFonts = await fontsDrawn(tab);
	check("the page's own fonts draw none of the logins' rows", same(loginFonts, []), loginFonts);

	await firefox.goto(tab, `${local}/account/password`);
	for (const [id, value] of [["cur", "Org account-Pw-1"], ["new", "Org-New-Pw-2"], ["confirm", "Org-New-Pw-2"]]) {
		await firefox.clickElement(tab, `document.getElementById("${id}")`);
		await firefox.type(tab, value);
	}
	await firefox.clickElement(tab, `document.getElementById("go")`);
	await waitFor(() => firefox.evaluate(tab, `!!${CARD}`), "the update card");
	const update = await shown(tab, CARD);
	check("the update card's logins are drawn", update.includes("Org account") && update.includes("org@example.com"), update);
	const vault = ["Example Login", "alice@example.com", "Org account", "org@example.com"];
	const updateFound = await pageFinds(tab, [...vault, "Save as new"]);
	check("the page's text search finds the card's label and none of its logins", same(updateFound, ["Save as new"]), updateFound);
	const updateFonts = await fontsDrawn(tab);
	check("the page's own fonts draw none of the update card", same(updateFonts, []), updateFonts);
	await firefox.evaluate(tab, `(document.getElementById("own").hidden = false, true)`);
	const ownFonts = await fontsDrawn(tab);
	check("the page's own text loads the page's own font", same(ownFonts, ["Page Own"]), ownFonts);

	const span = await firefox.inShadow(
		tab,
		CARD,
		`(root) => {
			const a = root.querySelector(".tp-title").getBoundingClientRect();
			const b = (root.querySelector(".tp-candidates") ?? root.querySelector(".tp-row")).getBoundingClientRect();
			return { from: { x: a.x + 1, y: a.y + a.height / 2 }, to: { x: b.right - 2, y: b.bottom - 2 } };
		}`,
	);
	await firefox.drag(tab, span.from, span.to);
	const selected = await firefox.evaluate(tab, "String(window.getSelection())");
	check(
		"a drag across the update card selects its title and none of its logins",
		selected.includes("Update") && vault.every((text) => !selected.includes(text)),
		selected,
	);
} catch (error) {
	failed++;
	console.error(error);
} finally {
	await firefox.quit();
	await server.close();
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
