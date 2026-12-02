import { STRONG_PW } from "../extension/helpers";
import { setTextSize, walkScreensAtEverySize } from "../extension/text-size-walk";
import { APP_ID, adbShell, attachApp, expect, stopApp, test } from "./fixtures";

// The phone's display settings in the real Android WebView (docs/display-accessibility.md, "Device
// checks owed"). This MUTATES the device: it changes the system font size, Bold Text, contrast and
// Remove animations, and puts each back at the end; and it makes a throwaway vault, deleted at the
// end.

test.use({ actionTimeout: 30_000 });

type Setting = readonly [namespace: "system" | "secure" | "global", key: string, off: string];
const FONT_SCALE: Setting = ["system", "font_scale", "1.0"];
const BOLD: Setting = ["secure", "font_weight_adjustment", "0"];
const CONTRAST: Setting = ["secure", "contrast_level", "0.0"];
// What Remove animations turns to 0, with the window and transition scales.
const MOTION: Setting = ["global", "animator_duration_scale", "1.0"];

const read = ([ns, key]: Setting) => adbShell(`settings get ${ns} ${key}`);
const put = ([ns, key]: Setting, value: string) => adbShell(`settings put ${ns} ${key} ${value}`);

/** The app's DisplaySettings plugin, as the page sees it. */
type Native = {
	Capacitor: { Plugins: { DisplaySettings: { get(): Promise<{ textScale: number }> } } };
};

/** Put a setting back as it was. The phone ignores a deleted setting rather than going back to the
 * default, so a setting that was never set goes to its default first, then is deleted once that
 * has applied. */
async function restore(setting: Setting, value: string) {
	if (value !== "null") return put(setting, value);
	put(setting, setting[2]);
	await new Promise((resolve) => setTimeout(resolve, 2_000));
	adbShell(`settings delete ${setting[0]} ${setting[1]}`);
}

test("the app follows the phone's display settings and stays unlocked", async () => {
	test.setTimeout(900_000);
	const saved = [FONT_SCALE, BOLD, CONTRAST, MOTION].map((s) => [s, read(s)] as const);
	const label = `e2e-text-${Date.now().toString(36)}`;
	// The WebView takes its own text zoom from the font size once, when it is made, so this starts
	// the app at the phone's largest size.
	for (const setting of [BOLD, CONTRAST, MOTION]) put(setting, setting[2]);
	put(FONT_SCALE, "2.0");
	stopApp();
	const app = await attachApp().catch(async (e) => {
		for (const [setting, value] of saved) await restore(setting, value);
		throw e;
	});
	const { page } = app;
	const lockButton = page.getByRole("button", { name: "Lock vault", exact: true });
	const root = () =>
		page.evaluate(() => {
			const html = document.documentElement;
			return {
				size: Number.parseFloat(getComputedStyle(html).fontSize),
				large: html.hasAttribute("data-text-large"),
				bold: html.hasAttribute("data-bold-text"),
				contrast: html.hasAttribute("data-contrast-more"),
			};
		});
	const rootSize = async () => (await root()).size;
	let created = false;

	try {
		await test.step("started at the phone's 200%, text is sized once", async () => {
			const scale = await page.evaluate(
				async () =>
					(await (window as unknown as Native).Capacitor.Plugins.DisplaySettings.get()).textScale,
			);
			// Android grows 16sp body text by less than the setting's 200%.
			expect(scale).toBeGreaterThan(1.6);
			// The WebView's zoom would multiply this again (56px rather than 28px at 200%).
			await expect.poll(rootSize).toBeCloseTo(16 * scale, 0);
			console.log(`root font size started at the phone's 200%: ${await rootSize()}px`);
			put(FONT_SCALE, FONT_SCALE[2]);
			await expect.poll(rootSize).toBe(16);
		});

		if (await lockButton.isVisible().catch(() => false)) await lockButton.click();
		const switchLink = page.getByRole("button", { name: /Choose a different vault/i });
		if (await switchLink.isVisible().catch(() => false)) await switchLink.click();
		await page
			.getByRole("button", { name: /Create (new|another) vault/i })
			.first()
			.click();
		await page.getByLabel("Vault name").fill(label);
		await page.getByLabel("Master password", { exact: true }).fill(STRONG_PW);
		await page.getByLabel("Confirm master password").fill(STRONG_PW);
		await page.getByRole("button", { name: "Create vault", exact: true }).click();
		await page.getByRole("button", { name: /I've saved it/i }).click();
		await expect(lockButton).toBeVisible({ timeout: 60_000 });
		created = true;

		await test.step("a font size change reaches the open app, which stays unlocked", async () => {
			const pid = adbShell(`pidof ${APP_ID}`);
			const loaded = await page.evaluate(() => performance.timeOrigin);
			await expect.poll(rootSize).toBe(16);
			put(FONT_SCALE, "1.5");
			await expect.poll(rootSize).toBeGreaterThan(16 * 1.3);
			expect((await root()).large).toBe(true);
			put(FONT_SCALE, "2.0");
			await expect.poll(rootSize).toBeGreaterThan(16 * 1.6);
			expect(adbShell(`pidof ${APP_ID}`)).toBe(pid);
			expect(await page.evaluate(() => performance.timeOrigin)).toBe(loaded);
			await expect(lockButton).toBeVisible();
		});

		await test.step("Bold Text and the contrast level reach the open app", async () => {
			// A contrast change swaps the theme overlays, which restarts an activity that doesn't
			// handle assetsPaths and reloads the page.
			const loaded = await page.evaluate(() => performance.timeOrigin);
			put(BOLD, "300");
			await expect.poll(async () => (await root()).bold).toBe(true);
			put(BOLD, BOLD[2]);
			await expect.poll(async () => (await root()).bold).toBe(false);
			put(CONTRAST, "1.0");
			await expect.poll(async () => (await root()).contrast).toBe(true);
			put(CONTRAST, CONTRAST[2]);
			await expect.poll(async () => (await root()).contrast).toBe(false);
			expect(await page.evaluate(() => performance.timeOrigin)).toBe(loaded);
			await expect(lockButton).toBeVisible();
		});

		await test.step("Remove animations reaches the open app", async () => {
			// The WebView reads it into prefers-reduced-motion only as it starts.
			const motion = () =>
				page.evaluate(() => ({
					marked: document.documentElement.hasAttribute("data-reduce-motion"),
					duration: getComputedStyle(document.body).transitionDuration,
				}));
			put(MOTION, "0");
			await expect.poll(async () => (await motion()).marked).toBe(true);
			expect((await motion()).duration).toBe("1e-05s");
			put(MOTION, MOTION[2]);
			await expect.poll(async () => (await motion()).marked).toBe(false);
		});

		await test.step("Text size in Settings wins over the phone's, and is shared", async () => {
			put(FONT_SCALE, "1.5");
			await expect.poll(rootSize).toBeLessThan(16 * 1.6);
			const system = await rootSize();
			await page.getByRole("button", { name: "Settings", exact: true }).click();
			await page.getByRole("button", { name: "General", exact: true }).click();
			const size = page.getByLabel("Size", { exact: true });
			await expect(size).toHaveValue("system");
			await size.selectOption("2");
			await expect.poll(rootSize).toBe(32);
			const prefs = () =>
				adbShell(`run-as ${APP_ID} sh -c 'cat shared_prefs/bramble.display.xml 2>/dev/null; true'`);
			await expect.poll(prefs).toContain('name="textSize" value="2.0"');
			await size.selectOption("system");
			await expect.poll(rootSize).toBe(system);
			await expect.poll(prefs).not.toContain("textSize");
			await page.getByRole("button", { name: "Go to vault" }).click();
		});

		await test.step("every screen reflows at every size, with names in full", async () => {
			put(FONT_SCALE, "1.0");
			expect(await walkScreensAtEverySize(page)).toEqual([]);
			await setTextSize(page, "system");
		});
	} finally {
		for (const [setting, value] of saved) await restore(setting, value);
		if (created) {
			try {
				if (!(await lockButton.isVisible().catch(() => false))) {
					const field = page.locator('input[type="password"]').first();
					await field.fill(STRONG_PW);
					await field.press("Enter");
					await expect(lockButton).toBeVisible({ timeout: 60_000 });
				}
				await page.getByRole("button", { name: "Settings", exact: true }).click();
				await page.getByRole("button", { name: "General", exact: true }).click();
				await page
					.getByRole("button", { name: /Delete this vault/i })
					.first()
					.click();
				await page.getByLabel(/Master password/i).fill(STRONG_PW);
				await page
					.getByRole("button", { name: /Delete this vault/i })
					.last()
					.click();
				await expect(page.getByText(/Choose a vault|Welcome to Bramble/i).first()).toBeVisible();
			} catch {
				// Leave it rather than flailing: a stray vault named e2e-text-* is obvious.
			}
		}
		await app.detach().catch(() => {});
	}
});
