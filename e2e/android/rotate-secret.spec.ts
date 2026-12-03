import { rmSync } from "node:fs";
import type { BrowserContext, Page } from "@playwright/test";
import { launchExtensionContext } from "../extension/fixtures";
import { addLogin, lock, optionsUrl, popupUrl, STRONG_PW, unlock } from "../extension/helpers";
import { adbReverse, attachApp, expect, stopApp, test } from "./fixtures";

// Rotate secret and Pair again with the real app on a device as one side: the native crypto core
// moving a vault to a new key, the Android storage adapter, and the app's sync host leaving one group
// and joining another (docs/vault-key-rotation.md). First the extension rotates and the phone pairs
// again keeping what it changed meanwhile; then the phone rotates and the extension pairs again.
//
// This MUTATES the device: it joins a throwaway vault, deleted at the end; a failure part-way leaves
// it behind to clear by hand. The device's other vaults stay locked throughout.

test.use({ actionTimeout: 30_000 });
const RELAY = "ws://localhost:7400";

interface Extension {
	context: BrowserContext;
	page: Page;
	extensionId: string;
	profileDir: string;
}

async function openSync(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Settings" }).click();
	await page.getByRole("button", { name: "Sync", exact: true }).click();
	await expect(page.getByRole("heading", { name: /Device sync/i })).toBeVisible();
}

const toList = (page: Page) => page.getByRole("button", { name: "Go to vault" }).click();

/** Settings > Sync > Add a device, returning the code. */
async function invite(page: Page): Promise<string> {
	await openSync(page);
	await page
		.getByRole("button", { name: /^Add (a|another) device$/i })
		.last()
		.click();
	await page.locator('input[type="password"]').first().fill(STRONG_PW);
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	return page.locator("textarea[readonly]").inputValue();
}

async function rotate(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Settings" }).click();
	await page.getByRole("button", { name: "Security", exact: true }).click();
	await page.getByRole("button", { name: /Rotate this vault's secret/i }).click();
	await page.getByRole("textbox", { name: "Master password" }).fill(STRONG_PW);
	await page.getByRole("button", { name: /^Rotate secret$/i }).click();
	await expect(page.locator("p.font-mono")).toBeVisible({ timeout: 90_000 });
	await page.getByRole("button", { name: /I've saved it/i }).click();
	await toList(page);
}

async function pairAgain(page: Page, code: string): Promise<void> {
	await openSync(page);
	await page.getByRole("button", { name: "Pair again" }).click();
	const dialog = page.getByRole("dialog");
	const paste = dialog.getByRole("button", { name: /Paste code instead/i });
	if (await paste.isVisible().catch(() => false)) await paste.click();
	await dialog.getByPlaceholder(/Paste the code from your other device/i).fill(code);
	await dialog.getByLabel(/Master password/i).fill(STRONG_PW);
	await dialog.getByRole("button", { name: "Pair again" }).click();
}

async function approve(page: Page): Promise<void> {
	await expect(page.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });
	await page.getByRole("button", { name: /match, approve/i }).click();
}

/** Every name on both pages, once sync has had its chance. */
async function bothShow(pages: Page[], names: string[]): Promise<void> {
	for (const page of pages) {
		for (const name of names) await expect(page.getByText(name)).toBeVisible({ timeout: 90_000 });
	}
}

test("rotating and pairing again between the extension and the app on a device", async () => {
	test.setTimeout(20 * 60_000);
	const stopReverse = adbReverse(7400);
	let app = await attachApp();
	let ext: Extension | undefined;
	let joined = false;

	try {
		const { context, extensionId, profileDir } = await launchExtensionContext();
		const page = await context.newPage();
		await page.goto(optionsUrl(extensionId));
		const pw = page.locator('input[type="password"]');
		await pw.nth(0).fill(STRONG_PW);
		await pw.nth(1).fill(STRONG_PW);
		await page.getByRole("button", { name: "Create vault" }).click();
		await page.getByRole("button", { name: /I've saved it/i }).click();
		await page.goto(popupUrl(extensionId));
		ext = { context, page, extensionId, profileDir };
		await addLogin(page, "Shared login");
		await openSync(page);
		await page
			.getByRole("button", { name: /Advanced/i })
			.first()
			.click();
		await page.getByLabel(/Nostr relay URL/i).fill(RELAY);
		await page.getByLabel(/TURN \/ ICE servers URL/i).fill("");
		await toList(page);
		const first = await invite(page);

		const device = () => app.page;
		const picker = device().getByRole("heading", { name: /Choose a vault/i });
		const switchLink = device().getByRole("button", { name: /Choose a different vault/i });
		await expect(picker.or(switchLink).first()).toBeVisible();
		if (!(await picker.isVisible())) await switchLink.click();
		await device()
			.getByRole("button", { name: /Create new vault/i })
			.click();
		await device()
			.getByRole("button", { name: /Join a device/i })
			.click();
		const paste = device().getByRole("button", { name: /Paste code instead/i });
		if (await paste.isVisible().catch(() => false)) await paste.click();
		await device()
			.getByPlaceholder(/Paste the code from your other device/i)
			.fill(first);
		await device()
			.getByLabel(/Master password/i)
			.fill(STRONG_PW);
		await device()
			.getByRole("button", { name: /Join vault/i })
			.click();
		await approve(page);
		await expect(device().getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
			timeout: 90_000,
		});
		joined = true;
		await bothShow([device()], ["Shared login"]);
		await toList(page);

		await test.step("the extension rotates; the phone pairs again with what it changed", async () => {
			// The phone changes something the extension never hears, then is away.
			await lock(page);
			await addLogin(device(), "Phone before rotation");
			await app.detach();
			stopApp();
			await unlock(page, STRONG_PW);
			await rotate(page);
			await addLogin(page, "Laptop after rotation");

			app = await attachApp();
			await unlock(device(), STRONG_PW);
			await addLogin(device(), "Phone after rotation");
			const code = await invite(page);
			await pairAgain(device(), code);
			await approve(page);
			await expect(device().getByRole("dialog")).toBeHidden({ timeout: 120_000 });
			await toList(device());
			await toList(page);
			await bothShow(
				[page, device()],
				["Shared login", "Phone before rotation", "Laptop after rotation", "Phone after rotation"],
			);
		});

		await test.step("the phone rotates; the extension pairs again", async () => {
			await rotate(device());
			await addLogin(device(), "Phone after its rotation");
			await addLogin(page, "Laptop while cut off");
			const code = await invite(device());
			await pairAgain(page, code);
			await approve(device());
			await expect(page.getByRole("dialog")).toBeHidden({ timeout: 120_000 });
			await toList(page);
			await toList(device());
			await bothShow([page, device()], ["Phone after its rotation", "Laptop while cut off"]);
			// And the phone opens on its new key after a lock.
			await device().getByRole("button", { name: "Lock vault", exact: true }).click();
			await unlock(device(), STRONG_PW);
			await bothShow([device()], ["Shared login", "Laptop while cut off"]);
		});
	} finally {
		// Remove only the vault this test joined; it is the active one.
		if (joined) {
			try {
				const device = app.page;
				const lockButton = device.getByRole("button", { name: "Lock vault", exact: true });
				if (!(await lockButton.isVisible().catch(() => false))) await unlock(device, STRONG_PW);
				await device.getByRole("button", { name: "Settings" }).click();
				await device.getByRole("button", { name: "General", exact: true }).click();
				await device
					.getByRole("button", { name: /Delete this vault/i })
					.first()
					.click();
				await device.getByLabel(/Master password/i).fill(STRONG_PW);
				await device
					.getByRole("button", { name: /Delete this vault/i })
					.last()
					.click();
				await expect(device.getByText(/Choose a vault|Welcome to Bramble/i).first()).toBeVisible();
			} catch {
				// Leave it rather than flailing: a stray vault is obvious and can be deleted by hand.
			}
		}
		if (ext) {
			await ext.context.close();
			rmSync(ext.profileDir, { recursive: true, force: true });
		}
		await app.detach().catch(() => {});
		stopReverse();
	}
});
