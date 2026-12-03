import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, launchExtensionContext, test } from "./fixtures";
import { createVault, expectUnlocked, openPopup, seedExampleLogin } from "./helpers";
import { setTextSize, walkScreensAtEverySize } from "./text-size-walk";

// Display settings (docs/display-accessibility.md) in the extension popup: Text size, and the OS's
// contrast, contrast themes and motion settings.

test("Text size applies at once, survives reopening, and goes back to the system's", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	await page.getByRole("button", { name: "Settings", exact: true }).click();

	const size = page.getByLabel("Size", { exact: true });
	await expect(size).toHaveValue("system");
	await size.selectOption("2");
	const rootSize = () => page.evaluate(() => getComputedStyle(document.documentElement).fontSize);
	expect(await rootSize()).toBe("32px");

	await openPopup(page, extensionId);
	expect(await rootSize()).toBe("32px");

	await page.getByRole("button", { name: "Settings", exact: true }).click();
	await page.getByLabel("Size", { exact: true }).selectOption("system");
	expect(await rootSize()).toBe("16px");
});

test("the popup reflows at every text size, with entry names in full", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await page.setViewportSize({ width: 500, height: 550 });
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	expect(await walkScreensAtEverySize(page)).toEqual([]);
});

test("above the default size the overview starts folded, and stays as the user leaves it", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	const overview = page.getByRole("button", { name: "Overview" });
	await expect(overview).toHaveAttribute("aria-expanded", "true");
	// Its cards would fill a phone's first screen, ahead of the entries.
	await setTextSize(page, 2);
	await expect(overview).toHaveAttribute("aria-expanded", "false");
	await overview.click();
	await expect(overview).toHaveAttribute("aria-expanded", "true");
	await setTextSize(page, 1);
	await setTextSize(page, 2);
	await expect(overview).toHaveAttribute("aria-expanded", "true");
});

test("a long website stays on one line, cut short, at every text size", async ({
	context,
	extensionId,
}) => {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await page.setViewportSize({ width: 500, height: 550 });
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	const url = `https://www.example.com/account/settings/security/${"verylongpathsegment/".repeat(8)}`;
	await seedExampleLogin(page, url);
	await page.getByRole("button", { name: "Open Example Login" }).click();
	const field = page.locator("span", { hasText: url }).last();
	const subtitle = page.locator("p", { hasText: url }).first();
	const copy = page.getByRole("button", { name: "Copy website" });
	for (const size of [1, 3.1]) {
		await setTextSize(page, size);
		for (const line of [field, subtitle]) {
			const lineHeight = await line.evaluate((el) =>
				Number.parseFloat(getComputedStyle(el).lineHeight),
			);
			const box = await line.boundingBox();
			expect(box?.height, `at ${size * 100}%`).toBeLessThan(lineHeight * 1.5);
			await expect(line).toHaveAttribute("title", url);
		}
		// The buttons stay beside it rather than going under it.
		const [f, c] = [await field.boundingBox(), await copy.boundingBox()];
		expect(c && f && c.y < f.y + f.height).toBe(true);
	}
});

test("System follows the browser's font size", async () => {
	// Chrome's Settings, Appearance, Font size "Large" is 20px.
	const profileDir = mkdtempSync(path.join(tmpdir(), "bramble-e2e-"));
	mkdirSync(path.join(profileDir, "Default"));
	writeFileSync(
		path.join(profileDir, "Default", "Preferences"),
		JSON.stringify({ webkit: { webprefs: { default_font_size: 20 } } }),
	);
	const { context, extensionId } = await launchExtensionContext(profileDir);
	try {
		const page = await context.newPage();
		await createVault(page, extensionId);
		await openPopup(page, extensionId);
		await expectUnlocked(page);
		expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe(
			"20px",
		);
		await page.getByRole("button", { name: "Settings", exact: true }).click();
		await expect(page.getByRole("option", { name: "System (125%)" })).toBeAttached();
	} finally {
		await context.close();
		rmSync(profileDir, { recursive: true, force: true });
	}
});

/** An unlocked popup on Settings, General. */
async function openSettings(
	context: import("@playwright/test").BrowserContext,
	extensionId: string,
) {
	const page = await context.newPage();
	await createVault(page, extensionId);
	await openPopup(page, extensionId);
	await expectUnlocked(page);
	await page.getByRole("button", { name: "Settings", exact: true }).click();
	return page;
}

const contrastMore = (page: import("@playwright/test").Page) =>
	page.evaluate(() => document.documentElement.hasAttribute("data-contrast-more"));

test("Increase contrast follows the browser, or Settings when set on", async ({
	context,
	extensionId,
}) => {
	const page = await openSettings(context, extensionId);
	expect(await contrastMore(page)).toBe(false);

	await page.emulateMedia({ contrast: "more" });
	await expect.poll(() => contrastMore(page)).toBe(true);
	const muted = await page.evaluate(() =>
		getComputedStyle(document.documentElement).getPropertyValue("--muted-foreground").trim(),
	);
	expect(muted).toBe("oklch(38% 0 0)");
	await expect(page.getByRole("option", { name: "System (on)" })).toBeAttached();

	await page.emulateMedia({ contrast: "no-preference" });
	await expect.poll(() => contrastMore(page)).toBe(false);
	await page.getByLabel("Contrast", { exact: true }).selectOption("on");
	expect(await contrastMore(page)).toBe(true);
});

test("a Windows contrast theme keeps a switch's on and off apart", async ({
	context,
	extensionId,
}) => {
	const page = await openSettings(context, extensionId);
	await page.emulateMedia({ forcedColors: "active" });
	const look = (pressed: boolean) =>
		page
			.locator(`main button[aria-pressed="${pressed}"]:has(> span)`)
			.first()
			.evaluate((track) => {
				const knob = track.querySelector(":scope > span") as HTMLElement;
				return {
					track: getComputedStyle(track).backgroundColor,
					knob: getComputedStyle(knob).backgroundColor,
				};
			});
	const on = await look(true);
	const off = await look(false);
	expect(on.track).not.toBe(off.track);
	expect(on.knob).not.toBe(on.track);
	expect(off.knob).not.toBe(off.track);
});

test("Reduce Motion ends transitions as they start", async ({ context, extensionId }) => {
	const page = await openSettings(context, extensionId);
	const duration = () =>
		page
			.locator("main button[aria-pressed]")
			.first()
			.evaluate((el) => getComputedStyle(el).transitionDuration);
	expect(await duration()).not.toBe("1e-05s");
	await page.emulateMedia({ reducedMotion: "reduce" });
	expect(await duration()).toBe("1e-05s");
});

test("the picker on a page draws at the Text size chosen in Settings", async ({
	context,
	extensionId,
}) => {
	const popup = await openSettings(context, extensionId);
	await popup.getByLabel("Size", { exact: true }).selectOption("2");
	await popup.getByRole("button", { name: "Go to vault" }).click();
	await seedExampleLogin(popup);

	const page = await context.newPage();
	await page.context().route(/example\.com/, (route) =>
		route.request().resourceType() === "document"
			? route.fulfill({
					body: `<!doctype html><form><input id="user" name="username" autocomplete="username" />
							<input id="pass" type="password" autocomplete="current-password" /></form>`,
					headers: { "content-type": "text/html" },
				})
			: route.fulfill({ status: 200, body: "" }),
	);
	await page.goto("https://example.com/");
	const picker = () => page.frames().find((f) => f.url().includes("autofill-ui.html"));
	await expect(async () => {
		await page.locator("#user").click();
		expect(picker()).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const frame = picker()!;
	await expect(frame.locator("[data-entry-id]")).toBeVisible({ timeout: 10_000 });
	// 13px text at 200%, in a picker twice its usual 300px floor.
	await expect
		.poll(() =>
			frame.evaluate(() => getComputedStyle(document.querySelector(".tp-list")!).fontSize),
		)
		.toBe("26px");
	const host = await page.locator('div[id^="tp-"]').boundingBox();
	expect(host?.width).toBeGreaterThanOrEqual(600);
});
