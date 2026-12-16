import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import { cornerColors, cornerTint, createVault, expectUnlocked, openPopup } from "./helpers";

// The save card and its Username box draw in the colours Bramble draws with: Settings > Appearance's
// Mode and the vault's palette. The autofill menu uses the same palette but takes its light/dark
// choice from the field (autofill-inline.spec.ts).

const PROMPT = "#bramble-corner-prompt";

// Signs in without navigating, so the card lands on this document.
const LOGIN = `<!doctype html><html><head><title>login</title></head><body>
	<form id="login">
		<input id="user" name="username" type="text" autocomplete="username" />
		<input id="pass" name="password" type="password" autocomplete="current-password" />
		<button type="submit">Sign in</button>
	</form>
	<script>
		document.getElementById('login').addEventListener('submit', function (e) {
			e.preventDefault();
			setTimeout(function () { document.getElementById('login').remove(); }, 100);
		});
	</script>
</body></html>`;

async function serve(page: Page): Promise<void> {
	await page
		.context()
		.route(/example\.com/, (route) =>
			route.request().resourceType() === "document"
				? route.fulfill({ body: LOGIN, headers: { "content-type": "text/html" } })
				: route.fulfill({ status: 200, body: "" }),
		);
}

test("the save card and its Username box draw in the vault's palette and the Theme mode", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await popup.getByRole("button", { name: "Settings", exact: true }).click();
	await popup.getByLabel("Mode", { exact: true }).selectOption("dark");
	await popup.getByLabel("Colors", { exact: true }).selectOption("catppuccin-mocha");

	const page = await context.newPage();
	await serve(page);
	await page.goto("https://example.com/");
	await page.locator("#user").fill("alice@example.com");
	await page.locator("#pass").fill("Alice-Pw-0001");
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(page.locator(PROMPT)).toBeAttached({ timeout: 10_000 });

	// Mocha's card and text, dark, though the browser is light.
	await expect
		.poll(() => cornerColors(page, ".tp-card"), { timeout: 10_000 })
		.toEqual({ background: "rgb(49, 50, 68)", ink: "rgb(205, 214, 244)", dark: true });
	// The frame can attach a beat after the card is painted; until it does, the poll goes again.
	const box = async () => {
		const frame = page.frames().find((f) => f.url().includes("corner-field.html"));
		if (!frame) return null;
		return frame.evaluate(() => {
			const input = document.querySelector("input")!;
			return { ink: getComputedStyle(input).color, dark: input.classList.contains("tp-dark") };
		});
	};
	await expect.poll(box, { timeout: 10_000 }).toEqual({ ink: "rgb(205, 214, 244)", dark: true });

	// Light mode in Settings repaints the open card and its box in Latte.
	await popup.getByLabel("Mode", { exact: true }).selectOption("light");
	await expect
		.poll(() => cornerColors(page, ".tp-card"))
		.toEqual({ background: "rgb(239, 241, 245)", ink: "rgb(76, 79, 105)", dark: false });
	await expect.poll(box).toEqual({ ink: "rgb(76, 79, 105)", dark: false });
});

test("the save card is in the open vault's tint, as the app is", async ({
	context,
	extensionId,
}) => {
	const popup = await context.newPage();
	await createVault(popup, extensionId);
	await openPopup(popup, extensionId);
	await expectUnlocked(popup);
	await popup.getByRole("button", { name: "Settings", exact: true }).click();
	await popup
		.getByRole("radiogroup", { name: "Vault color" })
		.getByRole("radio", { name: "Sky" })
		.click();

	const page = await context.newPage();
	await serve(page);
	await page.goto("https://example.com/");
	await page.locator("#user").fill("alice@example.com");
	await page.locator("#pass").fill("Alice-Pw-0001");
	await page.getByRole("button", { name: "Sign in" }).click();
	await expect(page.locator(PROMPT)).toBeAttached({ timeout: 10_000 });

	// Sky's hue in its deep shade, on "Not now".
	await expect
		.poll(() => cornerTint(page), { timeout: 10_000 })
		.toEqual({ tint: "tp-tint-sky", ink: expect.stringMatching(/ 235\)$/) });

	// Another colour in Settings repaints the open card.
	await popup
		.getByRole("radiogroup", { name: "Vault color" })
		.getByRole("radio", { name: "Leaf" })
		.click();
	await expect
		.poll(() => cornerTint(page))
		.toEqual({ tint: "tp-tint-leaf", ink: expect.stringMatching(/ 135\)$/) });

	// Legacy has no tint: the app goes back to its old type and corners, and the card to black and
	// white, whatever the vault's colour.
	const button = popup.getByRole("button", { name: "Delete this vault" });
	await expect(popup.locator("html")).toHaveCSS("font-size", "18.24px");
	await popup.getByLabel("Colors", { exact: true }).selectOption("legacy");
	await expect(popup.locator("html")).toHaveCSS("font-size", "16px");
	await expect(popup.locator("body")).not.toHaveCSS("font-family", /Inter/);
	await expect(button).toHaveCSS("border-radius", "8px");
	await expect
		.poll(() => cornerTint(page))
		.toEqual({ tint: "tp-tint-mono", ink: "rgb(23, 23, 23)" });
});
