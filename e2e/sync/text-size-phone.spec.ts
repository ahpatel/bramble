import { walkScreensAtEverySize } from "../extension/text-size-walk";
import { createVault, expect, test } from "./fixtures";

// Text size (docs/display-accessibility.md) at a phone's width, where iOS goes up to 312%. Here
// rather than in the extension suite because this config is the one that serves the phone app's
// web build; it pairs nothing.

test("the phone app reflows at every text size, with entry names in full", async ({ mobile }) => {
	const { page } = mobile;
	await page.setViewportSize({ width: 390, height: 844 });
	await page.getByRole("button", { name: /Create your vault/i }).click();
	await createVault(page);
	await expect(page.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible();
	expect(await walkScreensAtEverySize(page)).toEqual([]);
});
