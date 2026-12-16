import type { Frame, Page } from "@playwright/test";
import { markMetrics } from "../../clients/extension/src/content/mark";
import { expect, test } from "./fixtures";
import {
	countBackgroundMessages,
	createVault,
	drawnMarks,
	entryRow,
	extensionSees,
	markCenter,
	markOn,
	openPopup,
	pickerStillUp,
	seedExampleCard,
	seedExampleLogin,
	shadowMenuHas,
	waitOutPickerClickGuard,
} from "./helpers";

// The quiet default: a mark in the field and a compact menu only when the mark is clicked. The
// mark lives in a closed shadow root, so the
// assertions here are about what the user can do (Enter completes, the click opens the panel) and
// about the frame's own look, not about reading the shadow's text.

const SQUARE_LOGIN = `<!doctype html><html><head><title>login</title><style>
	body { margin: 40px; background: #eef0f3; }
	form { width: 340px; }
	input {
		display: block; width: 100%; height: 42px; box-sizing: border-box;
		border: 1px solid rgb(185, 192, 201); border-radius: 0;
		padding: 0 44px 0 11px;
		font: 14px Georgia, "Times New Roman", serif;
		color: rgb(23, 32, 43); background: rgb(255, 255, 255);
	}
	input + input { margin-top: 12px; }
</style></head><body>
	<form>
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
		<button type="submit">Sign in</button>
	</form>
</body></html>`;

const CLEARABLE_LOGIN = `<!doctype html><html><head><title>login</title><style>
	body { margin: 40px; background: #eef0f3; }
	form { width: 340px; }
	.wrap { position: relative; margin-top: 12px; }
	input {
		display: block; width: 100%; height: 42px; box-sizing: border-box;
		border: 1px solid rgb(185, 192, 201); border-radius: 0;
		padding: 0 80px 0 11px;
		font: 14px Georgia, "Times New Roman", serif;
		color: rgb(23, 32, 43); background: rgb(255, 255, 255);
	}
	.clear {
		position: absolute; right: 30px; top: 50%; transform: translateY(-50%);
		width: 26px; height: 26px; display: none; border: 0;
		background: rgb(238, 240, 243); color: rgb(23, 32, 43);
		font: 16px sans-serif; cursor: pointer;
	}
	.wrap.has-value .clear { display: block; }
</style></head><body>
	<form>
		<div class="wrap" id="user-wrap">
			<input id="user" name="username" type="text" autocomplete="username" />
			<button type="button" class="clear" aria-label="Clear">x</button>
		</div>
		<div class="wrap">
			<input id="pass" name="password" type="password" autocomplete="current-password" />
		</div>
		<button type="submit">Sign in</button>
	</form>
	<script>
		const user = document.querySelector("#user");
		const wrap = document.querySelector("#user-wrap");
		user.addEventListener("input", () => wrap.classList.toggle("has-value", !!user.value));
	</script>
</body></html>`;

const CLEARABLE_RTL_LOGIN = `<!doctype html><html dir="rtl"><head><title>login</title><style>
	body { margin: 40px; background: #eef0f3; }
	form { width: 340px; }
	.wrap { position: relative; margin-top: 12px; }
	input {
		display: block; width: 100%; height: 42px; box-sizing: border-box;
		border: 1px solid rgb(185, 192, 201); border-radius: 0;
		padding: 0 11px 0 80px;
		font: 14px Georgia, "Times New Roman", serif;
		color: rgb(23, 32, 43); background: rgb(255, 255, 255);
	}
	.clear {
		position: absolute; left: 30px; top: 50%; transform: translateY(-50%);
		width: 26px; height: 26px; display: none; border: 0;
		background: rgb(238, 240, 243); color: rgb(23, 32, 43);
		font: 16px sans-serif; cursor: pointer;
	}
	.wrap.has-value .clear { display: block; }
</style></head><body>
	<form>
		<div class="wrap" id="user-wrap">
			<input id="user" name="username" type="text" autocomplete="username" />
			<button type="button" class="clear" aria-label="Clear">x</button>
		</div>
		<div class="wrap">
			<input id="pass" name="password" type="password" autocomplete="current-password" />
		</div>
		<button type="submit">Sign in</button>
	</form>
	<script>
		const user = document.querySelector("#user");
		const wrap = document.querySelector("#user-wrap");
		user.addEventListener("input", () => wrap.classList.toggle("has-value", !!user.value));
	</script>
</body></html>`;

const ROUNDED_LOGIN = `<!doctype html><html><head><title>login</title><style>
	body { margin: 40px; background: #f7f6fd; }
	form { width: 340px; }
	input {
		display: block; width: 100%; height: 44px; box-sizing: border-box;
		border: 1px solid rgb(230, 228, 242); border-radius: 12px;
		padding: 0 48px 0 13px;
		font: 14px ui-sans-serif, system-ui, sans-serif;
		color: rgb(29, 27, 46); background: rgb(243, 242, 249);
	}
	input + input { margin-top: 12px; }
</style></head><body>
	<form>
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
		<button type="submit">Sign in</button>
	</form>
</body></html>`;

const DARK_LOGIN = `<!doctype html><html><head><title>login</title><style>
	:root { color-scheme: dark; }
	body { margin: 40px; background: #101216; color: #f3f4f6; }
	form { width: 340px; }
	input {
		display: block; width: 100%; height: 42px; box-sizing: border-box;
		border: 1px solid #3a4048; border-radius: 8px;
		padding: 0 44px 0 11px;
		font: 14px ui-sans-serif, system-ui, sans-serif;
		color: #f3f4f6; background: #15171c;
	}
	input + input { margin-top: 12px; }
</style></head><body>
	<form>
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
		<button type="submit">Sign in</button>
	</form>
</body></html>`;

const CENTER_NARROW_LOGIN = `<!doctype html><html><head><title>login</title><style>
	body { margin: 40px; background: #eef0f3; }
	form { width: 300px; }
	input {
		display: block; width: 240px; height: 42px; box-sizing: border-box;
		border: 1px solid rgb(185, 192, 201); border-radius: 0;
		padding: 0 44px 0 11px;
		font: 14px Georgia, "Times New Roman", serif;
		color: rgb(23, 32, 43); background: rgb(255, 255, 255);
	}
	input + input { margin-top: 12px; }
</style></head><body>
	<form>
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
		<button type="submit">Sign in</button>
	</form>
</body></html>`;

const CENTER_WIDE_LOGIN = `<!doctype html><html><head><title>login</title><style>
	body { margin: 40px; background: #eef0f3; }
	form { width: 540px; }
	input {
		display: block; width: 480px; height: 42px; box-sizing: border-box;
		border: 1px solid rgb(185, 192, 201); border-radius: 0;
		padding: 0 44px 0 11px;
		font: 14px Georgia, "Times New Roman", serif;
		color: rgb(23, 32, 43); background: rgb(255, 255, 255);
	}
	input + input { margin-top: 12px; }
</style></head><body>
	<form>
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
		<button type="submit">Sign in</button>
	</form>
</body></html>`;

async function serve(page: Page, html: string, host = "example\\.com"): Promise<void> {
	await page
		.context()
		.route(new RegExp(host), (route) =>
			route.request().resourceType() === "document"
				? route.fulfill({ body: html, headers: { "content-type": "text/html" } })
				: route.fulfill({ status: 200, body: "" }),
		);
}

function pickerFrame(page: Page): Frame | undefined {
	return page.frames().find((f) => f.url().includes("autofill-ui.html"));
}

/** How far the picker's host is from centered on the field, in CSS px. */
async function menuCenterOffset(page: Page): Promise<number> {
	const field = await page.locator("#user").boundingBox();
	const menu = await page.locator('div[id^="tp-"]').boundingBox();
	if (!field || !menu) return Number.POSITIVE_INFINITY;
	return Math.abs(menu.x + menu.width / 2 - (field.x + field.width / 2));
}

/** Every mark host on the page, drawn or not. They are in page light DOM; their shadow roots are
 *  closed, as designed. */
function markHost(page: Page) {
	return page.locator('div[id^="bmk-"]');
}

/** Click the leaf inside the field: the host is pointer-events:none, the button is not. */
async function clickMark(page: Page): Promise<void> {
	const at = await markCenter(page.locator("#user"));
	await page.mouse.click(at.x, at.y);
}

/** Click the mark inside an arbitrary field (the password field after a fill, for example). */
async function clickMarkIn(page: Page, selector: string): Promise<void> {
	const at = await markCenter(page.locator(selector));
	await page.mouse.click(at.x, at.y);
}

/** Click the mark at the inset it was actually drawn at, after a site control may have moved it. */
async function clickMarkAt(page: Page, selector: string): Promise<void> {
	const field = page.locator(selector);
	const rtl = await field.evaluate((el) => getComputedStyle(el).direction === "rtl");
	// Click the field at its text start: on a narrow field the mark covers the middle.
	const size = (await field.boundingBox())!;
	const start = { x: rtl ? size.width - 3 : 3, y: size.height / 2 };
	await field.click({ position: start });
	await field.hover({ position: start });
	const mark = await markOn(field);
	const box = await field.boundingBox();
	expect(box).not.toBeNull();
	const inset = await mark.evaluate((el) =>
		Number.parseFloat(getComputedStyle(el).getPropertyValue("--mark-inset")),
	);
	const half = markMetrics(box!.height).button / 2;
	const x = rtl ? box!.x + inset + half : box!.x + box!.width - inset - half;
	await page.mouse.click(x, box!.y + box!.height / 2);
}

/** The pref the background reads per query; the shared fixture starts every other spec in focus. */
async function setTrigger(popup: Page, trigger: "icon" | "focus" | "shortcut"): Promise<void> {
	// The quiet icon mode's older specs exercise the compact rows; the focus and shortcut modes
	// use the comfortable default. The density setting itself has its own spec.
	await popup.evaluate(
		(next) =>
			chrome.storage.local.set({
				"pref.autofillTrigger": next,
				"pref.autofillDensity": next === "icon" ? "compact" : "comfortable",
			}),
		trigger,
	);
}

async function seedLogin(
	popup: Page,
	name: string,
	username: string,
	password: string,
	url = "https://example.com",
) {
	await popup.getByRole("button", { name: /Add New/i }).click();
	await popup.getByRole("button", { name: /Add a new login/i }).click();
	await popup.getByLabel("Name", { exact: true }).fill(name);
	await popup.getByRole("button", { name: /Add URL/i }).click();
	await popup.getByLabel("Website URL", { exact: true }).fill(url);
	await popup.getByLabel("Username or email", { exact: true }).fill(username);
	await popup.getByLabel("Password", { exact: true }).fill(password);
	await popup.getByRole("button", { name: /Save Login/i }).click();
	await expect(entryRow(popup, name)).toBeVisible();
}

async function fillShortcut(context: import("@playwright/test").BrowserContext) {
	const sw = context.serviceWorkers()[0];
	expect(sw).toBeDefined();
	await sw!.evaluate(async () => {
		const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
		(
			chrome.commands.onCommand as unknown as {
				dispatch: (command: string, tab?: chrome.tabs.Tab) => void;
			}
		).dispatch("fill-login", tab);
	});
}

// The menu's app look on a light field: the field chooses the light scheme, and the radius, type
// and icons stay Bramble's. The avatar is the app's soft tile: one of its 64 tones.
const BRAMBLE_LOOK = {
	radius: "20px",
	surface: "rgb(255, 255, 255)",
	systemFont: true,
	avatarTone: true,
};

async function menuLook(frame: Frame): Promise<typeof BRAMBLE_LOOK> {
	return frame.evaluate(() => {
		const list = getComputedStyle(document.querySelector(".tp-list")!);
		const avatar = document.querySelector(".tp-item .tp-avatar")!;
		const tile = getComputedStyle(avatar);
		return {
			radius: list.borderTopLeftRadius,
			surface: list.backgroundColor,
			systemFont: list.fontFamily.startsWith("system-ui"),
			avatarTone:
				/\btp-ic-(?:[0-9]|[1-5][0-9]|6[0-3])\b/.test(avatar.className) &&
				tile.backgroundColor !== "rgba(0, 0, 0, 0)" &&
				tile.color !== "rgb(255, 255, 255)",
		};
	});
}

test("quiet mode: Tab keeps its native focus move, and the menu keeps Bramble's own look", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	// Both fields wear a mark as soon as the page is answered, before the user is in either.
	await expect(drawnMarks(page)).toHaveCount(2);
	await page.locator("#user").click();

	// The one-time introduction was shown when the user came into the field and reported back, so
	// it will not follow the user to every site.
	await expect
		.poll(() =>
			popup.evaluate(() =>
				chrome.storage.local
					.get("pref.autofillIconHintSeen")
					.then((r) => r["pref.autofillIconHintSeen"]),
			),
		)
		.toBe(true);
	// The mark is parked exactly over the field.
	const fieldBox = await page.locator("#user").boundingBox();
	const markBox = await (await markOn(page.locator("#user"))).boundingBox();
	expect(markBox).not.toBeNull();
	expect(markBox!.x).toBeCloseTo(fieldBox!.x, 0);
	expect(markBox!.width).toBeCloseTo(fieldBox!.width, 0);

	// Nothing opened on focus: the quiet mode draws no panel. The picker iframe is preloaded
	// while the mark is up, so "no panel" means its host stays hidden, not that no frame exists.
	await expect
		.poll(() =>
			page.evaluate(
				() => document.querySelector<HTMLElement>('div[id^="tp-"]')?.style.display ?? "gone",
			),
		)
		.toBe("none");

	// Tab is the browser's: it moves focus to the password field and fills nothing.
	await page.locator("#user").fill("ali");
	await page.keyboard.press("Tab");
	await expect(page.locator("#pass")).toBeFocused();
	await expect(page.locator("#user")).toHaveValue("ali");
	await expect(page.locator("#pass")).toHaveValue("");

	// Clear it and open the menu with the mark.
	await page.locator("#user").fill("");
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });
	// The panel aligns with the field, not inset by the iframe document's default margin.
	const menuBox = await page.locator('div[id^="tp-"]').boundingBox();
	expect(menuBox).not.toBeNull();
	expect(menuBox!.width).toBeCloseTo(fieldBox!.width, 0);

	// The app's shape and type, not the square serif field's: 20px corners, the system font, and
	// the entry's own tone. The light field chose the light scheme.
	expect(await menuLook(frame)).toEqual(BRAMBLE_LOOK);

	await waitOutPickerClickGuard(page);
	await frame.locator("[data-entry-id]").click();
	await expect(page.locator("#user")).toHaveValue("alice@example.com");
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");
});

test("a fully typed username keeps Enter as the form's submit", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	// The form reports its own submit, so the assertion does not depend on navigation.
	await serve(page, GUARDED_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	// The whole saved username, not a prefix: there is no completion to accept, so Enter submits.
	await page.locator("#user").fill("alice@example.com");
	await page.keyboard.press("Enter");
	await expect
		.poll(() => page.evaluate(() => (window as { __submitted?: boolean }).__submitted))
		.toBe(true);

	await expect(page.locator("#pass")).toHaveValue("");
	await expect(page.locator("#user")).toHaveValue("alice@example.com");
});

const CARD_CHECKOUT = `<!doctype html><html><head><title>checkout</title><style>
	body { margin: 40px; }
	form { width: 340px; }
	input {
		display: block; width: 100%; height: 42px; box-sizing: border-box; margin-top: 12px;
		padding: 0 44px 0 11px; font: 14px Georgia, serif; color: rgb(23, 32, 43);
		background: rgb(255, 255, 255); border: 1px solid rgb(185, 192, 201); border-radius: 0;
	}
</style></head><body>
	<form>
		<input id="number" name="cardnumber" autocomplete="cc-number" />
		<input id="exp" name="exp-date" autocomplete="cc-exp" />
		<input id="cvc" name="cvc" autocomplete="cc-csc" />
	</form>
</body></html>`;

const GUARDED_LOGIN = SQUARE_LOGIN.replace(
	"<form>",
	'<form onsubmit="event.preventDefault(); window.__submitted = true">',
);

test("Enter on an empty field submits without filling", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, GUARDED_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	// The mark is up, but an empty field draws nothing: a page that focuses its own username
	// field on load must not let a stray Enter fill the account.
	await markOn(page.locator("#user"));
	await expect(page.locator("#user")).toHaveValue("");
	await page.keyboard.press("Enter");
	await expect
		.poll(() => page.evaluate(() => (window as { __submitted?: boolean }).__submitted))
		.toBe(true);

	await expect(page.locator("#user")).toHaveValue("");
	await expect(page.locator("#pass")).toHaveValue("");
});

test("a rounded, tinted field keeps the app's shape and icons", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, ROUNDED_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });
	expect(await menuLook(frame)).toEqual(BRAMBLE_LOOK);
});

test("the menu draws in the vault's palette, in the field's scheme", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");
	await popup.getByRole("button", { name: "Settings", exact: true }).click();
	await popup.getByLabel("Mode", { exact: true }).selectOption("dark");
	await popup.getByLabel("Colors", { exact: true }).selectOption("catppuccin-mocha");

	const colorsOf = (frame: Frame) =>
		frame.evaluate(() => {
			const list = document.querySelector(".tp-list")!;
			const cs = getComputedStyle(list);
			return {
				dark: list.classList.contains("tp-dark"),
				surface: cs.backgroundColor,
				ink: getComputedStyle(list.querySelector(".tp-name")!).color,
			};
		});

	// A light-only sign-in keeps Mocha's light flavour (Latte) even though Bramble is in dark mode.
	const lightPage = await context.newPage();
	await serve(lightPage, SQUARE_LOGIN);
	await lightPage.goto("https://example.com/");
	await lightPage.locator("#user").click();
	await clickMark(lightPage);
	await expect.poll(() => pickerFrame(lightPage), { timeout: 20_000 }).toBeDefined();
	const lightFrame = pickerFrame(lightPage)!;
	await expect(lightFrame.locator(".tp-item")).toHaveCount(1, { timeout: 10_000 });
	expect(await colorsOf(lightFrame)).toEqual({
		dark: false,
		surface: "rgb(239, 241, 245)",
		ink: "rgb(76, 79, 105)",
	});

	// A dark field gets Mocha's dark flavour, still in dark mode.
	const darkPage = await context.newPage();
	await serve(darkPage, DARK_LOGIN);
	await darkPage.goto("https://example.com/");
	await darkPage.locator("#user").click();
	await clickMark(darkPage);
	await expect.poll(() => pickerFrame(darkPage), { timeout: 20_000 }).toBeDefined();
	const darkFrame = pickerFrame(darkPage)!;
	await expect(darkFrame.locator(".tp-item")).toHaveCount(1, { timeout: 10_000 });
	expect(await colorsOf(darkFrame)).toEqual({
		dark: true,
		surface: "rgb(49, 50, 68)",
		ink: "rgb(205, 214, 244)",
	});

	// Switching the app to Light and then Colors to Bramble repaints the palette but not the dark
	// field's scheme: the menu stays dark in Bramble's dark surface, while the save card follows
	// the app. Polling the changed surface waits for the palette change to reach the menu.
	await popup.getByLabel("Mode", { exact: true }).selectOption("light");
	await popup.getByLabel("Colors", { exact: true }).selectOption("bramble");
	await expect
		.poll(() => colorsOf(darkFrame))
		.toEqual({
			dark: true,
			surface: "oklch(0.285 0.012 255)",
			ink: "oklch(0.97 0.0048 255)",
		});

	// Bramble's own colours on the light field are the light tokens again.
	await expect.poll(async () => (await colorsOf(lightFrame)).surface).toBe("rgb(255, 255, 255)");
});

test("the menu centers on a narrow field", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, CENTER_NARROW_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect.poll(() => pickerFrame(page), { timeout: 20_000 }).toBeDefined();
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });

	// The 280px compact menu is wider than the 240px field: 20px on each side, not 40px right.
	await expect.poll(() => menuCenterOffset(page)).toBeLessThanOrEqual(1);
});

test("the menu centers on a wide field", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, CENTER_WIDE_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect.poll(() => pickerFrame(page), { timeout: 20_000 }).toBeDefined();
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });

	// The 400px compact menu is narrower than the 480px field: 40px inset on each side.
	await expect.poll(() => menuCenterOffset(page)).toBeLessThanOrEqual(1);
});

test("focus mode still opens the panel on focus; shortcut mode draws nothing", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await setTrigger(popup, "focus");

	await page.reload();
	await page.locator("#user").click();
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	// Focus mode keeps the old list-on-focus behaviour: no in-field mark.
	await expect(markHost(page)).toHaveCount(0);

	await setTrigger(popup, "shortcut");
	await page.reload();
	await page.locator("#user").click();
	await expect(markHost(page)).toHaveCount(0);
	expect(pickerFrame(page)).toBeUndefined();

	// The shortcut still fills without any on-page UI. The poll re-sends because the first press
	// can land before the fresh query has answered; with one login, a repeat is harmless.
	await expect
		.poll(
			async () => {
				await fillShortcut(context);
				return page.locator("#user").inputValue();
			},
			{ timeout: 10_000 },
		)
		.toBe("alice@example.com");
});

test("changing the click behaviour updates an open page without a reload", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await expect.poll(() => pickerFrame(page), { timeout: 10_000 }).toBeDefined();

	// Change the mode through the real Settings control, not storage: the background must push
	// the new mode to the tab that is already open.
	await popup.getByRole("button", { name: "Settings" }).click();
	await popup.getByRole("button", { name: "General", exact: true }).click();
	await popup.getByRole("combobox", { name: "Show" }).selectOption("icon");

	// The iframe host is kept for reuse, so the menu is closed when its host is hidden, not when
	// the frame disappears.
	await expect
		.poll(
			() =>
				page.evaluate(() => {
					const host = document.querySelector<HTMLElement>('div[id^="tp-"]');
					return host ? host.style.display : "gone";
				}),
			{ timeout: 10_000 },
		)
		.toBe("none");
	await page.bringToFront();
	// Both fields get their marks without a reload.
	await expect(drawnMarks(page)).toHaveCount(2);
});

test("the dropdown rows setting switches the menu between comfortable and compact", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedLogin(popup, "Bank of America - Dad", "dad@example.com", "s3cr3t-pw-01");
	await seedLogin(popup, "Bank of America - Mom", "mom@example.com", "s3cr3t-pw-02");
	await popup.getByRole("button", { name: "Settings" }).click();
	await popup.getByRole("button", { name: "General", exact: true }).click();
	// The fixture starts in focus mode with comfortable rows; this spec drives both controls.
	await popup.getByRole("combobox", { name: "Show" }).selectOption("icon");
	const rows = popup.getByRole("combobox", { name: "Rows" });
	await expect(rows).toHaveValue("comfortable");

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect.poll(() => pickerFrame(page), { timeout: 10_000 }).toBeDefined();
	const frame = pickerFrame(page)!;
	// Comfortable gives each title its own row, so the two accounts are distinguishable.
	await expect(frame.locator(".tp-item")).toHaveCount(2, { timeout: 10_000 });
	await expect(frame.locator(".tp-item-compact")).toHaveCount(0);
	await expect(frame.locator(".tp-name", { hasText: "Bank of America - Dad" })).toBeVisible();
	await expect(frame.locator(".tp-name", { hasText: "Bank of America - Mom" })).toBeVisible();

	// The open menu follows the setting without a reopen.
	await rows.selectOption("compact");
	await expect.poll(() => frame.locator(".tp-item-compact").count(), { timeout: 10_000 }).toBe(2);
	await expect(
		frame.locator(".tp-item-compact .tp-name", { hasText: "Bank of America - Dad" }),
	).toHaveAttribute("title", "Bank of America - Dad");

	// A page that loads with compact already saved must still open on the mark's first click.
	// The density sync must not open a menu for a merely focused field: the mark would read that
	// click as "close" and the page would look like the picker never opened.
	const fresh = await context.newPage();
	await serve(fresh, SQUARE_LOGIN);
	await fresh.goto("https://example.com/");
	await fresh.locator("#user").click();
	await clickMark(fresh);
	await expect.poll(() => pickerFrame(fresh), { timeout: 10_000 }).toBeDefined();
	await expect(pickerFrame(fresh)!.locator(".tp-item-compact")).toHaveCount(2, {
		timeout: 10_000,
	});
});

test("comfortable rows stay two-line on a short field", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedLogin(popup, "Bank of America - Dad", "dad@example.com", "s3cr3t-pw-01");
	await setTrigger(popup, "icon");
	// The fixture sets compact for icon mode; this spec is about the comfortable setting on a short
	// field. Row density is the setting, never the field's height.
	await popup.evaluate(() => chrome.storage.local.set({ "pref.autofillDensity": "comfortable" }));

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await page.addStyleTag({ content: "input { height: 32px; }" });
	await page.locator("#user").click();
	await clickMark(page);
	await expect.poll(() => pickerFrame(page), { timeout: 10_000 }).toBeDefined();
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item")).toHaveCount(1, { timeout: 10_000 });
	await expect(frame.locator(".tp-item-compact")).toHaveCount(0);
	expect(await menuLook(frame)).toEqual(BRAMBLE_LOOK);
});

test("the login last used on the site leads the next menu", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedLogin(popup, "Work account", "alice@example.com", "work-pw-01");
	await seedLogin(popup, "Personal", "alice.personal@example.com", "home-pw-02");
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });

	// Pick the second login explicitly, not whichever happens to be first.
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item-compact")).toHaveCount(2, { timeout: 10_000 });
	await waitOutPickerClickGuard(page);
	await frame.getByText("Personal", { exact: true }).click();
	await expect(page.locator("#user")).toHaveValue("alice.personal@example.com", {
		timeout: 10_000,
	});

	// Reopened at once, before the pick's refresh behind the closed menu is back. The site's
	// last-used login must still lead, marked "Used here".
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const reopened = pickerFrame(page)!;
	const first = reopened.locator(".tp-item-compact").first();
	await expect(first).toContainText("Personal", { timeout: 10_000 });
	await expect(first).toContainText("Used here");
});

test("a row's open action opens the entry details without filling", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = pickerFrame(page)!;
	await expect(frame.locator("[data-entry-id]")).toHaveCount(1, { timeout: 10_000 });
	await waitOutPickerClickGuard(page);

	const opened = context.waitForEvent("page");
	// The open action shares the row's trailing slot and appears on hover.
	await frame.locator("[data-entry-id]").first().hover();
	await frame.locator("[data-tp-open-entry]").click();
	const details = await opened;
	await expect(details).toHaveURL(/popup\.html\?detached=1/);
	// The window is wide enough to list the entry beside it: its title is the h2.
	await expect(details.getByRole("heading", { level: 2, name: "Example Login" })).toBeVisible({
		timeout: 15_000,
	});
	// Opening the entry is a navigation, not a pick: the page field must be untouched.
	await expect(page.locator("#user")).toHaveValue("");
});

test("a field near the bottom opens the menu above it, fully inside the viewport", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const bottom = `<!doctype html><html><head><style>
		html, body { height: 100%; margin: 0; }
		form { position: absolute; left: 40px; top: calc(100vh - 110px); width: 340px; }
		input { display:block; width:100%; height:42px; box-sizing:border-box; border:1px solid rgb(185,192,201); border-radius:0; padding:0 44px 0 11px; font:14px Georgia, serif; color:rgb(23,32,43); background:rgb(255,255,255); }
	</style></head><body>
	<form><input id="user" type="text" autocomplete="username"><input id="pass" type="password" autocomplete="current-password"></form>
	</body></html>`;
	const page = await context.newPage();
	await serve(page, bottom);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });

	// Placed once the frame reports its height, a round trip after it opens.
	const field = (await page.locator("#user").boundingBox())!;
	const menu = page.locator('div[id^="tp-"]');
	await expect.poll(async () => (await menu.boundingBox())?.height ?? 0).toBeGreaterThan(20);
	await expect
		.poll(async () => {
			const box = (await menu.boundingBox())!;
			return box.y + box.height;
		})
		.toBeLessThanOrEqual(field.y);
	expect((await menu.boundingBox())!.y).toBeGreaterThan(0);
});

test("a menu taller than both gaps is capped and scrolls, not clipped", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	for (let i = 0; i < 6; i++) {
		await seedLogin(popup, `Account ${i}`, `user${i}@example.com`, `pw-${i}`);
	}
	await setTrigger(popup, "icon");

	// A 360px viewport with the field at 150px: 168px below, 150 above, and six rows (~372px)
	// fit on neither side.
	const shortViewport = `<!doctype html><html><head><style>
		html, body { height: 100%; margin: 0; }
		form { position: absolute; left: 40px; top: 150px; width: 340px; }
		input { display:block; width:100%; height:42px; box-sizing:border-box; border:1px solid rgb(185,192,201); border-radius:0; padding:0 44px 0 11px; font:14px Georgia, serif; color:rgb(23,32,43); background:rgb(255,255,255); }
	</style></head><body>
	<form><input id="user" type="text" autocomplete="username"><input id="pass" type="password" autocomplete="current-password"></form>
	</body></html>`;
	const page = await context.newPage();
	await page.setViewportSize({ width: 900, height: 360 });
	await serve(page, shortViewport);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item-compact")).toHaveCount(6, { timeout: 10_000 });

	// The list scrolls inside itself rather than drawing past the window edge, once the page has
	// capped it from the height the frame reports.
	await expect
		.poll(() =>
			frame.evaluate(() => {
				const el = document.querySelector<HTMLElement>(".tp-list")!;
				return el.scrollHeight > el.clientHeight;
			}),
		)
		.toBe(true);
	const menu = page.locator('div[id^="tp-"]');
	await expect
		.poll(async () => {
			const box = (await menu.boundingBox())!;
			return box.y >= 0 && box.y + box.height <= 360;
		})
		.toBe(true);
});

test("a second open action moves the existing Bramble window instead of duplicating it", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedLogin(popup, "Work account", "alice@example.com", "work-pw-01");
	await seedLogin(popup, "Personal", "alice.personal@example.com", "home-pw-02");
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	await waitOutPickerClickGuard(page);

	const opened = context.waitForEvent("page");
	await pickerFrame(page)!.locator("[data-entry-id]").first().hover();
	await pickerFrame(page)!.locator("[data-tp-open-entry]").first().click();
	const details = await opened;
	await expect(details.getByRole("heading", { level: 2, name: "Work account" })).toBeVisible({
		timeout: 15_000,
	});

	await page.bringToFront();
	await page.locator("#user").click();
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	await waitOutPickerClickGuard(page);
	await pickerFrame(page)!.locator("[data-entry-id]").nth(1).hover();
	await pickerFrame(page)!.locator("[data-tp-open-entry]").nth(1).click();

	await expect(details.getByRole("heading", { level: 2, name: "Personal" })).toBeVisible({
		timeout: 10_000,
	});
	expect(context.pages().filter((p) => p.url().includes("popup.html?detached=1"))).toHaveLength(1);
});

test("typing narrows an open quiet-mode menu", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedLogin(popup, "Work account", "alice@example.com", "work-pw-01");
	await seedLogin(popup, "Personal", "alice.personal@example.com", "home-pw-02");
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item-compact")).toHaveCount(2, { timeout: 10_000 });

	// A real keystroke narrows the open menu, as it does in the focus-mode panel.
	await page.locator("#user").fill("alice.p");
	await expect(frame.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });
	await expect(frame.locator(".tp-item-compact").first()).toContainText("Personal");

	// The menu is open, so the pick goes through the menu's own path, not the submit key.
	await waitOutPickerClickGuard(page);
	await frame.locator(".tp-item-compact").first().click();
	await expect(page.locator("#user")).toHaveValue("alice.personal@example.com");
	await expect(page.locator("#pass")).toHaveValue("home-pw-02");

	// The pick ends the typed filter: the mark reopens the full list, not just the chosen entry.
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	await expect(pickerFrame(page)!.locator(".tp-item-compact")).toHaveCount(2, { timeout: 10_000 });
});

test("typing with one saved login keeps the filtered menu", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });

	// One login used to remove the menu on the first keystroke; the filtered list stays now.
	await page.keyboard.type("ali");
	await expect(frame.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });
	await expect(frame.locator(".tp-item-compact").first()).toContainText("alice@example.com");

	// The menu is the way in: the typed text narrows it, and a row click fills the login.
	await waitOutPickerClickGuard(page);
	await frame.locator(".tp-item-compact").first().click();
	await expect(page.locator("#user")).toHaveValue("alice@example.com");
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");
});

test("Alt+ArrowDown opens the menu from the field and Escape closes it", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	const field = page.locator("#user");
	await field.click();
	await markOn(field);

	// The field advertises the list without entering the Tab order.
	await expect(field).toHaveAttribute("aria-haspopup", "listbox");
	await expect(field).toHaveAttribute("aria-expanded", "false");

	await page.keyboard.press("Alt+ArrowDown");
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	await expect(field).toHaveAttribute("aria-expanded", "true");
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });

	await page.keyboard.press("Escape");
	await expect(field).toHaveAttribute("aria-expanded", "false");
});

test("the mark in a filled password field opens the menu", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	// A menu that opens above the field re-pins its origin when its height settles, which
	// restarts the click guard. Wait for the host transform to stop changing, then out the
	// guard, before picking.
	let transform = "";
	await expect
		.poll(
			async () => {
				const now = await page
					.locator("div[id^='tp-']")
					.first()
					.evaluate((el) => el.style.transform);
				const same = now === transform;
				transform = now;
				return same;
			},
			{ timeout: 10_000 },
		)
		.toBe(true);
	await waitOutPickerClickGuard(page);
	await pickerFrame(page)!.locator(".tp-item-compact").first().click();
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");

	// The password field has a mark of its own: a click on it opens the menu for that field.
	await clickMarkIn(page, "#pass");
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });
});

test("the password field's mark reopens after a pick from that field", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#pass").click();
	await markOn(page.locator("#pass"));
	await clickMarkIn(page, "#pass");
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = pickerFrame(page)!;
	await waitOutPickerClickGuard(page);
	await frame.locator(".tp-item-compact").first().click();
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");

	// No focus click first: click the mark that the chip just extended from.
	await clickMarkIn(page, "#pass");
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	await expect(pickerFrame(page)!.locator(".tp-item-compact")).toHaveCount(1, {
		timeout: 10_000,
	});
});

test("clicking the password mark switches the open username menu", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	// A menu that opens above the field re-pins its origin when its height settles, which
	// restarts the click guard. Wait for the host transform to stop changing, then out the
	// guard, before picking.
	let transform = "";
	await expect
		.poll(
			async () => {
				const now = await page
					.locator("div[id^='tp-']")
					.first()
					.evaluate((el) => el.style.transform);
				const same = now === transform;
				transform = now;
				return same;
			},
			{ timeout: 10_000 },
		)
		.toBe(true);
	await waitOutPickerClickGuard(page);
	await pickerFrame(page)!.locator(".tp-item-compact").first().click();
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");

	// The username menu is open, then the pointer moves to the filled password field's mark.
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });

	// The menu covers the password field. A click on the row over the password mark must switch the
	// menu to the password instead of picking the row. The row's open button keeps its own click; the
	// field's 44px end padding puts the mark left of it here.
	await waitOutPickerClickGuard(page);
	await clickMarkIn(page, "#pass");
	await expect
		.poll(() =>
			page.evaluate(() =>
				document.querySelector<HTMLInputElement>("#pass")?.getAttribute("aria-expanded"),
			),
		)
		.toBe("true");
});

test("the password mark switches an above-opening username menu", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const bottom = `<!doctype html><html><head><style>
		html, body { height: 100%; margin: 0; }
		form { position: absolute; left: 40px; top: calc(100vh - 110px); width: 340px; }
		input { display:block; width:100%; height:42px; box-sizing:border-box; border:1px solid rgb(185,192,201); border-radius:0; padding:0 44px 0 11px; font:14px Georgia, serif; color:rgb(23,32,43); background:rgb(255,255,255); }
	</style></head><body>
	<form><input id="user" type="text" autocomplete="username"><input id="pass" type="password" autocomplete="current-password"></form>
	</body></html>`;
	const page = await context.newPage();
	await serve(page, bottom);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	// A menu that opens above the field re-pins its origin when its height settles, which
	// restarts the click guard. Wait for the host transform to stop changing, then out the
	// guard, before picking.
	let transform = "";
	await expect
		.poll(
			async () => {
				const now = await page
					.locator("div[id^='tp-']")
					.first()
					.evaluate((el) => el.style.transform);
				const same = now === transform;
				transform = now;
				return same;
			},
			{ timeout: 10_000 },
		)
		.toBe(true);
	await waitOutPickerClickGuard(page);
	await pickerFrame(page)!.locator(".tp-item-compact").first().click();
	await expect(page.locator("#pass")).toHaveValue("s3cr3t-pw-01");

	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });

	await clickMarkIn(page, "#pass");
	await expect
		.poll(() =>
			page.evaluate(() =>
				document.querySelector<HTMLInputElement>("#pass")?.getAttribute("aria-expanded"),
			),
		)
		.toBe("true");
});

test("a 200% zoom menu keeps the entry name readable", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const narrow = `<!doctype html><html><head><title>login</title><style>
		body { margin: 20px; background: #eef0f3; }
		form { width: 120px; }
		input { display: block; width: 100%; height: 42px; box-sizing: border-box; border: 1px solid rgb(185,192,201); border-radius: 0; padding: 0 44px 0 8px; font: 14px Georgia, serif; color: rgb(23,32,43); background: rgb(255,255,255); }
		input + input { margin-top: 12px; }
	</style></head><body>
	<form><input id="user" type="text" autocomplete="username"><input id="pass" type="password" autocomplete="current-password"></form>
	</body></html>`;
	const page = await context.newPage();
	await page.setViewportSize({ width: 160, height: 700 });
	await serve(page, narrow);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await markOn(page.locator("#user"));
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });
	const metrics = await frame.evaluate(() => {
		const row = document.querySelector(".tp-item-compact")!;
		const name = row.querySelector(".tp-name")!;
		const avatar = row.querySelector(".tp-avatar") as HTMLElement;
		const list = document.querySelector(".tp-list")!;
		return {
			listW: Math.round(list.getBoundingClientRect().width),
			nameW: Math.round(name.getBoundingClientRect().width),
			avatarDisplay: getComputedStyle(avatar).display,
			overflow: row.scrollWidth > row.clientWidth + 1,
		};
	});
	expect(metrics.listW).toBeLessThan(200);
	expect(metrics.avatarDisplay).toBe("none");
	expect(metrics.nameW).toBeGreaterThan(40);
	expect(metrics.overflow).toBe(false);
});

test("COEP fallback: shadow keyboard navigation", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await page.route(/example\.com/, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({
					body: SQUARE_LOGIN,
					headers: {
						"content-type": "text/html",
						"Cross-Origin-Embedder-Policy": "require-corp",
						"Cross-Origin-Opener-Policy": "same-origin",
					},
				})
			: route.fulfill({ status: 200, body: "" }),
	);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await markOn(page.locator("#user"));
	await clickMark(page);
	// COEP keeps the extension's frame out, so the menu falls back to a shadow root in the page.
	await expect(page.locator("#bramble-autofill-dropdown")).toHaveCount(1);
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await expect(page.locator("#user")).toHaveValue("alice@example.com");
});

test("COEP fallback: a hidden shadow menu cannot be picked with the keyboard", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await page.route(/example\.com/, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({
					body: SQUARE_LOGIN,
					headers: {
						"content-type": "text/html",
						"Cross-Origin-Embedder-Policy": "require-corp",
						"Cross-Origin-Opener-Policy": "same-origin",
					},
				})
			: route.fulfill({ status: 200, body: "" }),
	);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await markOn(page.locator("#user"));
	await clickMark(page);
	const host = page.locator("#bramble-autofill-dropdown");
	await expect(host).toHaveCount(1);
	const picks = await countBackgroundMessages(context, "AUTOFILL_SELECT");
	// The host is in page light DOM, so the page can hide it even though its shadow root is
	// closed. ArrowDown + Enter must not fill from a menu the user cannot see.
	const hidden = await page.addStyleTag({
		content: "#bramble-autofill-dropdown { opacity: 0 !important; }",
	});
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	expect(await pickerStillUp(host)).toBe(true);
	await expect(page.locator("#user")).toHaveValue("");

	// Shown again, the same keys fill, and that is the only pick.
	await hidden.evaluate((el) => el.remove());
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await expect(page.locator("#user")).toHaveValue("alice@example.com");
	expect(await picks()).toBe(1);
});

test("COEP fallback: a click through a decoy over the menu does not fill; the keyboard does", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await page.route(/example\.com/, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({
					body: SQUARE_LOGIN,
					headers: {
						"content-type": "text/html",
						"Cross-Origin-Embedder-Policy": "require-corp",
						"Cross-Origin-Opener-Policy": "same-origin",
					},
				})
			: route.fulfill({ status: 200, body: "" }),
	);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await markOn(page.locator("#user"));
	await clickMark(page);
	const host = page.locator("#bramble-autofill-dropdown");
	await expect(host).toHaveCount(1);
	const menu = await host.boundingBox();
	expect(menu).not.toBeNull();
	const picks = await countBackgroundMessages(context, "AUTOFILL_SELECT");
	// Up long enough that only the decoy can refuse the click.
	await waitOutPickerClickGuard(page, host);
	// Painted over the menu, so the user aims at it, and clicks pass straight through it to the
	// row. No hit test sees it; Chromium's IntersectionObserver v2 does.
	await page.evaluate(() => {
		const decoy = document.createElement("div");
		decoy.style.cssText =
			"position:fixed;inset:0;z-index:2147483647;pointer-events:none;background:rgba(255,255,255,0.6)";
		document.body.appendChild(decoy);
	});
	await extensionSees(host, false);
	// The first row sits at the top of the menu. Refused as covered, the click leaves the menu up
	// and says to use the keyboard.
	await page.mouse.click(menu!.x + menu!.width / 2, menu!.y + 30);
	expect(await pickerStillUp(host)).toBe(true);
	expect(await shadowMenuHas(page, ".tp-hint")).toBe(true);
	await expect(page.locator("#user")).toHaveValue("");

	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await expect(page.locator("#user")).toHaveValue("alice@example.com");
	expect(await picks()).toBe(1);
});

test("the username mark reopens after a pick from its menu", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await markOn(page.locator("#user"));
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = pickerFrame(page)!;
	await expect(frame.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });
	await waitOutPickerClickGuard(page);
	await frame.locator(".tp-item-compact").first().click();
	// Click the mark immediately, while the pick is still collapsing and filling.
	await clickMark(page);
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	await expect(pickerFrame(page)!.locator(".tp-item-compact")).toHaveCount(1, {
		timeout: 10_000,
	});
});

test("the marks keep reopening across alternating password and username picks", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");

	for (const [selector, expected] of [
		["#pass", "s3cr3t-pw-01"],
		["#user", "alice@example.com"],
		["#pass", "s3cr3t-pw-01"],
		["#user", "alice@example.com"],
	] as const) {
		await clickMarkIn(page, selector);
		await expect(async () => {
			expect(pickerFrame(page)).toBeDefined();
		}).toPass({ timeout: 20_000 });
		const frame = pickerFrame(page)!;
		await expect(frame.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });
		// The host must open full-width. A finished collapse animation used to leave its
		// scale(0.02) fill-forwards end state on the reused host, so every menu after the
		// first pick opened as an invisible ~7x2 sliver: rendered, clickable by coordinate,
		// and invisible to a human.
		const hostWidth = await page.evaluate(() => {
			const hosts = document.querySelectorAll('div[id^="tp-"]');
			const host = hosts[hosts.length - 1];
			return host ? host.getBoundingClientRect().width : 0;
		});
		expect(hostWidth, "the menu host opened full-width, not a collapse sliver").toBeGreaterThan(
			100,
		);
		await waitOutPickerClickGuard(page);
		await frame.locator(".tp-item-compact").first().click();
		// The pick releases the native autocomplete at once, not after the collapse: the next
		// mark click must see the token the page declared.
		const declared = selector === "#pass" ? "current-password" : "username";
		await expect(page.locator(selector)).toHaveAttribute("autocomplete", declared);
		await expect(page.locator(selector)).toHaveValue(expected, { timeout: 10_000 });
		// Let the pick's collapse animation FINISH before the next open: the host is hidden once
		// it has. The animation ends through its onfinish path here, not the cancel path a fast
		// reopen takes; a menu opened after a finished collapse used to inherit its scale(0.02)
		// end state and open as an invisible sliver.
		await expect
			.poll(() =>
				page.evaluate(() => {
					const hosts = document.querySelectorAll<HTMLElement>('div[id^="tp-"]');
					const host = hosts[hosts.length - 1];
					return !host || getComputedStyle(host).display === "none";
				}),
			)
			.toBe(true);
	}
});

test("the mark steps left of a site's clear control and keeps reopening", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, CLEARABLE_LOGIN);
	await page.goto("https://example.com/");

	// First open: the field is empty, so the clear control is absent and the mark sits at the
	// base inset.
	await clickMarkAt(page, "#user");
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const first = pickerFrame(page)!;
	await expect(first.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });
	await waitOutPickerClickGuard(page);
	await first.locator(".tp-item-compact").first().click();
	await expect(page.locator("#user")).toHaveValue("alice@example.com");

	// The fill gives the field a value, so the page's clear control now covers the base spot.
	// The next open must step left of it, or the click lands on the clear button and the menu
	// never opens.
	await clickMarkAt(page, "#user");
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	await expect(pickerFrame(page)!.locator(".tp-item-compact")).toHaveCount(1, {
		timeout: 10_000,
	});
});

const SHORT_LOGIN = `<!doctype html><html><head><title>Sign in</title><style>
	body { margin: 40px; }
	form { width: 340px; }
	input {
		display: block; width: 244px; height: 17.5px; box-sizing: border-box;
		padding: 0; border: 0; font: 14px Georgia, "Times New Roman", serif;
	}
</style></head><body>
	<form id="challenge-form" method="post" autocomplete="on">
		<label for="username">Username, email or phone number</label>
		<input id="username" type="text" name="username" value="" autocomplete="" />
		<button type="submit" name="signin">Next</button>
	</form>
</body></html>`;

test("the mark shows on a short identifier-first field", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedLogin(popup, "Yahoo", "alice@yahoo.com", "s3cr3t-pw-01", "https://yahoo.com");
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, SHORT_LOGIN, "login\\.yahoo\\.com");
	await page.goto("https://login.yahoo.com/");
	await page.locator("#username").click();
	// Yahoo's input is 17.5px tall inside a taller control. The mark must still draw.
	await markOn(page.locator("#username"));

	await clickMarkAt(page, "#username");
	await expect.poll(() => pickerFrame(page), { timeout: 10_000 }).toBeDefined();
	await expect(pickerFrame(page)!.locator(".tp-item-compact")).toHaveCount(1, {
		timeout: 10_000,
	});
});

const IDENTIFIER_FIRST = `<!doctype html><html><head><title>Sign in</title><style>
	#user { width: 320px; box-sizing: border-box; }
</style></head><body>
	<form id="f">
		<input id="user" name="username" type="text" autocomplete="username" />
		<button type="submit">Next</button>
	</form>
	<script>
		document.getElementById("f").addEventListener("submit", (e) => {
			e.preventDefault();
			window.__submitted = true;
		});
	</script>
</body></html>`;

test("Enter submits on an identifier-first page", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, IDENTIFIER_FIRST);
	await page.goto("https://example.com/");
	await page.locator("#user").fill("al");
	await markOn(page.locator("#user"));
	await page.keyboard.press("Enter");

	// Enter has no Bramble behavior here: it completes nothing and fills nothing, and the page's
	// own submit runs so the identifier-first step can advance.
	await expect(page.locator("#user")).toHaveValue("al");
	await expect
		.poll(() => page.evaluate(() => (window as { __submitted?: boolean }).__submitted))
		.toBe(true);
});

const NARROW_LOGIN = `<!doctype html><html><head><title>Sign in</title><style>
	body { margin: 40px; }
	input { height: 24px; font: 14px Georgia, serif; }
	#user { width: 40px; }
</style></head><body>
	<form>
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
	</form>
</body></html>`;

test("the mark shows on a narrow field and overlaps the text", async ({ context, extensionId }) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, NARROW_LOGIN);
	await page.goto("https://example.com/");
	// At the text start: once the pointer is over this field the mark covers its middle.
	await page.locator("#user").click({ position: { x: 3, y: 12 } });
	// The field is 40px wide, under the old 88px floor. The mark overlaps the text instead of
	// disappearing, and its inset keeps the button inside the field.
	await markOn(page.locator("#user"));

	await clickMarkAt(page, "#user");
	await expect.poll(() => pickerFrame(page), { timeout: 10_000 }).toBeDefined();
	await expect(pickerFrame(page)!.locator(".tp-item-compact")).toHaveCount(1, {
		timeout: 10_000,
	});
});

test("the mark steps right of a site's clear control in an RTL field", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, CLEARABLE_RTL_LOGIN);
	await page.goto("https://example.com/");

	await clickMarkAt(page, "#user");
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const first = pickerFrame(page)!;
	await expect(first.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });
	await waitOutPickerClickGuard(page);
	await first.locator(".tp-item-compact").first().click();
	await expect(page.locator("#user")).toHaveValue("alice@example.com");

	// The clear control now sits at the inline end (the left, in RTL). The mark must step right
	// of it, the mirrored move of the LTR case above.
	await clickMarkAt(page, "#user");
	await expect(async () => {
		expect(pickerFrame(page)).toBeDefined();
	}).toPass({ timeout: 20_000 });
	await expect(pickerFrame(page)!.locator(".tp-item-compact")).toHaveCount(1, {
		timeout: 10_000,
	});
});

const OFFSET_BODY_LOGIN = `<!doctype html><html><head><title>Sign in</title><style>
	html, body { margin: 0; }
	body { position: fixed; top: -37px; left: 120px; right: 0; bottom: 0; }
	form { width: 340px; margin: 80px; }
	input { display: block; width: 300px; height: 40px; box-sizing: border-box; }
</style></head><body>
	<form>
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
	</form>
</body></html>`;

test("the mark and menu align on a page that positions the body", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, OFFSET_BODY_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await expect(drawnMarks(page)).toHaveCount(2, { timeout: 10_000 });
	const field = await page.locator("#user").boundingBox();
	expect(field).not.toBeNull();
	const marks = await drawnMarks(page).evaluateAll((hosts) =>
		hosts.map((host) => {
			const box = host.getBoundingClientRect();
			return { x: box.x, y: box.y };
		}),
	);
	// The body is fixed at left 120px / top -37px. The hosts translate from the body's origin,
	// so without the containing-block probe they would sit 120px right and 37px up.
	expect(
		marks.some((mark) => Math.abs(mark.x - field!.x) < 2 && Math.abs(mark.y - field!.y) < 2),
	).toBe(true);

	await clickMarkAt(page, "#user");
	await expect.poll(() => pickerFrame(page), { timeout: 10_000 }).toBeDefined();
	const picker = await page.locator('div[id^="tp-"]').boundingBox();
	expect(picker).not.toBeNull();
	expect(Math.abs(picker!.x - field!.x)).toBeLessThan(2);
	expect(Math.abs(picker!.y - (field!.y + field!.height + 2))).toBeLessThan(3);
	await expect(pickerFrame(page)!.locator(".tp-item-compact")).toHaveCount(1, {
		timeout: 10_000,
	});
});

test("the shipped default fills a login and a card with no stored trigger", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedLogin(popup, "Work account", "alice@example.com", "work-pw-01");
	await seedExampleCard(popup);
	// Remove the fixture's focus-mode value: the background then reads the shipped default and
	// normalizes the missing value itself, which is the path a fresh install takes.
	await popup.evaluate(() => chrome.storage.local.remove("pref.autofillTrigger"));

	const page = await context.newPage();
	await serve(page, SQUARE_LOGIN);
	await page.goto("https://example.com/");
	await page.locator("#user").click();
	await markOn(page.locator("#user"));
	await expect
		.poll(() =>
			page.evaluate(
				() => document.querySelector<HTMLElement>('div[id^="tp-"]')?.style.display ?? "gone",
			),
		)
		.not.toBe("block");

	// Typing draws no completion and no panel; the mark is the way in, and a row click fills the
	// login, exactly as a fresh install would.
	await page.locator("#user").fill("a");
	await expect(page.locator("#user")).toHaveValue("a");
	await page.locator("#user").fill("");
	await clickMark(page);
	await expect.poll(() => pickerFrame(page), { timeout: 10_000 }).toBeDefined();
	await waitOutPickerClickGuard(page);
	await pickerFrame(page)!.locator("[data-entry-id]").first().click();
	await expect(page.locator("#user")).toHaveValue("alice@example.com");
	await expect(page.locator("#pass")).toHaveValue("work-pw-01");

	// A card field's mark opens the card list and fills it, still with no trigger stored.
	const card = await context.newPage();
	await serve(card, CARD_CHECKOUT);
	await card.goto("https://example.com/");
	await card.locator("#number").click();
	await markOn(card.locator("#number"));
	await clickMarkIn(card, "#number");
	await expect.poll(() => pickerFrame(card), { timeout: 10_000 }).toBeDefined();
	const frame = pickerFrame(card)!;
	await expect(frame.locator("[data-entry-id]")).toHaveCount(1, { timeout: 10_000 });
	await waitOutPickerClickGuard(card);
	await frame.locator("[data-entry-id]").first().click();
	await expect(card.locator("#number")).toHaveValue("4242424242424242", { timeout: 10_000 });
});

test("an opaque pointer-events-none overlay cannot turn Enter into a password fill", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, GUARDED_LOGIN);
	await page.goto("https://example.com/");
	// The reviewer's repro: an opaque overlay the hit test skips. `markTrustworthy` cannot see
	// through it, and no page-side check can, so Enter is capped at the username on purpose.
	await page.evaluate(() => {
		const overlay = document.createElement("div");
		overlay.style.cssText =
			"position: fixed; inset: 0; background: #fff; z-index: 2147483647; pointer-events: none;";
		document.body.appendChild(overlay);
	});
	// Keep the fixture in place: Enter runs the form's own submit now, and this test is about
	// what Enter does not do.
	await page.evaluate(() => {
		document.querySelector("form")?.addEventListener("submit", (e) => e.preventDefault());
	});
	await page.locator("#user").click();
	await page.locator("#user").fill("al");
	await page.keyboard.press("Enter");

	// Enter has no Bramble behavior under the overlay: no completion, no fill, no secret.
	await expect(page.locator("#user")).toHaveValue("al");
	await expect(page.locator("#pass")).toHaveValue("");
});

const EYE = encodeURIComponent(
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><circle cx="10" cy="10" r="8" fill="black"/></svg>',
);

/** A login whose username field draws an icon in its own background, `right 10px`, 20px wide. */
const BACKGROUND_ICON_LOGIN = `<!doctype html><html><head><title>login</title><style>
	body { margin: 40px; }
	input {
		display: block; width: 340px; height: 42px; box-sizing: border-box; margin-top: 12px;
		padding: 0 11px; border: 1px solid rgb(185, 192, 201);
	}
	#user { background: #fff url("data:image/svg+xml,${EYE}") no-repeat right 10px center / 20px 20px; }
</style></head><body>
	<form>
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
	</form>
</body></html>`;

/** A login with a site control over the field's last 12px: it covers the edge of the mark's spot,
 *  not its centre. */
const EDGE_CONTROL_LOGIN = `<!doctype html><html><head><title>login</title><style>
	body { margin: 40px; }
	.wrap { position: relative; width: 340px; margin-top: 12px; }
	input {
		display: block; width: 100%; height: 42px; box-sizing: border-box;
		padding: 0 11px; border: 1px solid rgb(185, 192, 201);
	}
	.flag { position: absolute; right: 2px; top: 50%; transform: translateY(-50%); width: 10px; height: 20px; background: #d33; }
</style></head><body>
	<form>
		<div class="wrap"><input id="user" name="username" type="text" autocomplete="username" /><span class="flag"></span></div>
		<div class="wrap"><input id="pass" name="password" type="password" autocomplete="current-password" /></div>
	</form>
</body></html>`;

/** A login whose fields keep 43px clear at their end, as Apple's sign-in does. The username field
 *  has an icon in it that ignores the pointer; the password field has nothing there. */
const END_PADDING_LOGIN = `<!doctype html><html><head><title>login</title><style>
	body { margin: 40px; }
	.wrap { position: relative; width: 460px; margin-top: 12px; }
	input {
		display: block; width: 100%; height: 56px; box-sizing: border-box;
		padding: 0 43px 0 15px; border: 1px solid rgb(134, 134, 139); border-radius: 12px;
	}
	.icon { position: absolute; right: 12px; top: 18px; width: 20px; height: 20px; pointer-events: none; }
</style></head><body>
	<form>
		<div class="wrap"><input id="user" name="username" type="text" autocomplete="username" /><svg class="icon" viewBox="0 0 20 20"><circle cx="10" cy="10" r="8" /></svg></div>
		<div class="wrap"><input id="pass" name="password" type="password" autocomplete="current-password" /></div>
	</form>
</body></html>`;

/** The mark button's viewport box, from its host's inset and size. */
async function markBox(page: Page, selector: string): Promise<{ left: number; right: number }> {
	const field = (await page.locator(selector).boundingBox())!;
	const { inset, size } = await (await markOn(page.locator(selector))).evaluate((el) => {
		const cs = getComputedStyle(el);
		return {
			inset: Number.parseFloat(cs.getPropertyValue("--mark-inset")),
			size: Number.parseFloat(cs.getPropertyValue("--mark-size")),
		};
	});
	const right = field.x + field.width - inset;
	return { left: right - size, right };
}

test("the mark clears an icon the field draws in its own background", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, BACKGROUND_ICON_LOGIN);
	await page.goto("https://example.com/");
	await clickMarkAt(page, "#user");
	await expect.poll(() => pickerFrame(page), { timeout: 10_000 }).toBeDefined();
	await expect(pickerFrame(page)!.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });

	// The icon covers the field's last 10 to 30px; the mark sits wholly left of it.
	const field = (await page.locator("#user").boundingBox())!;
	expect((await markBox(page, "#user")).right).toBeLessThanOrEqual(field.x + field.width - 30);
});

test("the mark clears an icon in the field's end padding, and keeps to the edge of empty padding", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, END_PADDING_LOGIN);
	await page.goto("https://example.com/");
	await markOn(page.locator("#user"));
	await markOn(page.locator("#pass"));

	// The icon covers the username field's last 12 to 32px; the mark sits wholly left of it.
	const user = (await page.locator("#user").boundingBox())!;
	expect((await markBox(page, "#user")).right).toBeLessThanOrEqual(user.x + user.width - 32);
	// Nothing is drawn in the password field's padding, so the mark keeps its usual gap.
	const pass = (await page.locator("#pass").boundingBox())!;
	const { inset } = markMetrics(pass.height);
	expect((await markBox(page, "#pass")).right).toBeCloseTo(pass.x + pass.width - inset, 0);

	// It opens the menu from there.
	await clickMarkAt(page, "#pass");
	await expect.poll(() => pickerFrame(page), { timeout: 10_000 }).toBeDefined();
	await expect(pickerFrame(page)!.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });
});

test("the mark steps past a site control that covers only the edge of its spot", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, EDGE_CONTROL_LOGIN);
	await page.goto("https://example.com/");
	await clickMarkAt(page, "#user");
	await expect.poll(() => pickerFrame(page), { timeout: 10_000 }).toBeDefined();
	await expect(pickerFrame(page)!.locator(".tp-item-compact")).toHaveCount(1, { timeout: 10_000 });

	// The control spans the field's last 2 to 12px. The mark's base spot reaches 6px from the
	// edge, so it must step past the control instead of sitting partly under it.
	const field = (await page.locator("#user").boundingBox())!;
	expect((await markBox(page, "#user")).right).toBeLessThanOrEqual(field.x + field.width - 12);
});

const STICKY_HEADER_LOGIN = `<!doctype html><html><head><title>login</title><style>
	body { margin: 0; height: 3000px; background: #eef0f3; }
	header { position: sticky; top: 0; height: 120px; background: rgb(30, 30, 30); z-index: 10; }
	form { margin: 300px 40px 0; width: 340px; }
	input { display: block; width: 100%; height: 42px; box-sizing: border-box; }
	input + input { margin-top: 12px; }
</style></head><body>
	<header></header>
	<form>
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
	</form>
</body></html>`;

test("the marks are on every field from the start, and none floats over a header that covers its field", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, STICKY_HEADER_LOGIN);
	await page.goto("https://example.com/");
	// No focus, no pointer: the answer alone draws both.
	await markOn(page.locator("#user"));
	await markOn(page.locator("#pass"));
	await expect(drawnMarks(page)).toHaveCount(2);

	// Scroll the username field under the sticky header; the password field stays clear of it.
	await page.evaluate(() => window.scrollTo(0, 340));
	await expect(drawnMarks(page)).toHaveCount(1);
	await markOn(page.locator("#pass"));

	await page.evaluate(() => window.scrollTo(0, 0));
	await expect(drawnMarks(page)).toHaveCount(2);
});

const MODAL_LOGIN = `<!doctype html><html><head><title>login</title><style>
	body { margin: 40px; }
	#modal { display: none; width: 340px; }
	#modal.open { display: block; }
	input { display: block; width: 100%; height: 42px; box-sizing: border-box; margin-top: 12px; }
</style></head><body>
	<button id="open" type="button">Sign in</button>
	<div id="modal">
		<form>
			<input id="user" name="username" type="text" autocomplete="username" />
			<input id="pass" name="password" type="password" autocomplete="current-password" />
		</form>
	</div>
	<script>
		document.getElementById("open").addEventListener("click", () => {
			document.getElementById("modal").classList.add("open");
		});
	</script>
</body></html>`;

test("a form the page reveals gets its marks, and the open menu covers the mark under it", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await seedExampleLogin(popup);
	await setTrigger(popup, "icon");

	const page = await context.newPage();
	await serve(page, MODAL_LOGIN);
	await page.goto("https://example.com/");
	// The form is in the page but hidden, and a class change shows it: no node is added, so only
	// the marks' own tracking can notice. The field is already marked as a combobox, so the page's
	// answer is in; nothing is drawn while the form is hidden.
	await expect(page.locator("#user")).toHaveAttribute("aria-haspopup", "listbox", {
		timeout: 10_000,
	});
	await expect(drawnMarks(page)).toHaveCount(0);
	await page.locator("#open").click();
	await markOn(page.locator("#user"));
	await markOn(page.locator("#pass"));

	// The username menu opens over the password field. Its host is drawn above the marks, so the
	// password field's mark is under the menu, not on top of it.
	await clickMark(page);
	await expect.poll(() => pickerFrame(page), { timeout: 10_000 }).toBeDefined();
	await expect(pickerFrame(page)!.locator(".tp-item-compact")).toHaveCount(1, {
		timeout: 10_000,
	});
	const at = await markCenter(page.locator("#pass"));
	const top = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id ?? "", at);
	expect(top).toMatch(/^tp-/);
});
