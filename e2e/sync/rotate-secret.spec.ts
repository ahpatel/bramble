import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Page } from "@playwright/test";
import { lock, popupUrl, unlock } from "../extension/helpers";
import {
	addLogin,
	createVault,
	expect,
	gotoSync,
	invite,
	type Peer,
	PW,
	pairWithPhone,
	reopenMobile,
	test,
	useLocalRelay,
} from "./fixtures";

// Settings > Security > Rotate secret, with the devices it leaves behind (docs/vault-key-rotation.md).
// The rotating device leaves its sync group, so nothing passes between it and the others until each
// pairs again; pairing again keeps what that device changed in the meantime.

/** Rotate from Settings > Security, returning the new emergency code. */
async function rotate(page: Page): Promise<string> {
	await page.getByRole("button", { name: "Settings" }).click();
	await page.getByRole("button", { name: "Security", exact: true }).click();
	await page.getByRole("button", { name: /Rotate this vault's secret/i }).click();
	await page.getByRole("textbox", { name: "Master password" }).fill(PW);
	await page.getByRole("button", { name: /^Rotate secret$/i }).click();
	const code = await page.locator("p.font-mono").innerText({ timeout: 60_000 });
	await page.getByRole("button", { name: /I've saved it/i }).click();
	return code;
}

/** Settings > Sync > Pair again, with a code from the device that rotated. */
async function pairAgain(page: Page, code: string): Promise<void> {
	await gotoSync(page);
	await page.getByRole("button", { name: "Pair again" }).click();
	const dialog = page.getByRole("dialog");
	const paste = dialog.getByRole("button", { name: /Paste code instead/i });
	if (await paste.isVisible().catch(() => false)) await paste.click();
	await dialog.getByPlaceholder(/Paste the code from your other device/i).fill(code);
	await dialog.getByLabel(/Master password/i).fill(PW);
	await dialog.getByRole("button", { name: "Pair again" }).click();
}

/** Approve the joiner on the inviter's Sync panel. */
async function approve(inviter: Page): Promise<void> {
	await expect(inviter.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });
	await inviter.getByRole("button", { name: /They match, approve/i }).click();
}

const toList = (page: Page) => page.getByRole("button", { name: "Go to vault" }).click();

const back = (page: Page) =>
	page
		.getByRole("button", { name: /^(Back|Go back)/i })
		.first()
		.click();

test("a device cut off by a rotation pairs again and keeps what it changed", async ({
	ext,
	mobile,
}) => {
	const popup = await pairWithPhone(ext, mobile);
	await addLogin(popup, "Shared login");
	await expect(mobile.page.getByText("Shared login")).toBeVisible({ timeout: 60_000 });

	// The phone changes something the laptop never hears, then goes away.
	await lock(popup);
	await addLogin(mobile.page, "Phone before rotation");
	await mobile.page.close();

	await unlock(popup, PW);
	await rotate(popup);
	// This device has left sync: the Sync panel offers to start again.
	await ext.page.reload();
	await gotoSync(ext.page);
	await expect(ext.page.getByRole("button", { name: /^Add a device$/i })).toBeVisible();
	await back(popup);
	await addLogin(popup, "Laptop after rotation");

	// Nothing passes either way now, in a phone that still thinks it is in the group.
	await reopenMobile(mobile);
	await unlock(mobile.page, PW);
	await addLogin(mobile.page, "Phone after rotation");
	await mobile.page.waitForTimeout(10_000);
	await expect(mobile.page.getByText("Laptop after rotation")).toBeHidden();
	await expect(popup.getByText("Phone after rotation")).toBeHidden();

	const code = await invite(ext.page);

	// Joining from the vault picker would leave the phone's changes behind in its old vault.
	await mobile.page.getByRole("button", { name: "Lock vault", exact: true }).click();
	await mobile.page.getByRole("button", { name: /Create another vault/i }).click();
	await mobile.page
		.getByRole("button", { name: /Join a device/i })
		.first()
		.click();
	const paste = mobile.page.getByRole("button", { name: /Paste code instead/i });
	if (await paste.isVisible().catch(() => false)) await paste.click();
	await mobile.page.getByPlaceholder(/Paste the code from your other device/i).fill(code);
	await mobile.page.getByLabel(/Master password/i).fill(PW);
	await mobile.page.getByRole("button", { name: /Join vault/i }).click();
	await expect(mobile.page.getByText(/choose Pair again in Settings > Sync/i)).toBeVisible();

	await mobile.page.reload();
	await mobile.page.locator("#root").waitFor();
	await unlock(mobile.page, PW);
	await pairAgain(mobile.page, code);
	// The symbols to compare stay up on the device pairing again, while its group is held.
	await expect(mobile.page.getByRole("dialog").getByText("Check this matches")).toBeVisible({
		timeout: 90_000,
	});
	await approve(ext.page);
	await expect(mobile.page.getByRole("dialog")).toBeHidden({ timeout: 90_000 });

	const everything = [
		"Shared login",
		"Phone before rotation",
		"Laptop after rotation",
		"Phone after rotation",
	];
	await back(mobile.page);
	for (const name of everything) {
		await expect(mobile.page.getByText(name)).toBeVisible({ timeout: 60_000 });
		await expect(popup.getByText(name)).toBeVisible({ timeout: 60_000 });
	}
	// One vault on the phone: the same one, now under the new key.
	await mobile.page.getByRole("button", { name: "Lock vault", exact: true }).click();
	await expect(mobile.page.getByRole("button", { name: /Choose a different vault/i })).toBeHidden();
	await unlock(mobile.page, PW);

	// And they sync from here on.
	await addLogin(popup, "After pairing again");
	await expect(mobile.page.getByText("After pairing again")).toBeVisible({ timeout: 60_000 });
});

const FILE = {
	name: "insurance.pdf",
	body: Buffer.from(Uint8Array.from({ length: 200 * 1024 + 17 }, (_, i) => (i * 13) % 251)),
};

/** Open the entry's attachment in this popup and return its bytes. */
async function openedBytes(popup: Page): Promise<Buffer> {
	await popup.getByText("Passport").first().click();
	const open = popup.getByRole("button", { name: "Open attachment" });
	await expect(open).toBeEnabled({ timeout: 120_000 });
	const downloading = popup.waitForEvent("download");
	await open.click();
	const bytes = readFileSync((await (await downloading).path()) as string);
	await back(popup);
	return bytes;
}

/** A detached popup on the extension's vault list. */
async function popupFor(peer: Peer & { extensionId: string }): Promise<Page> {
	const popup = await peer.context.newPage();
	await popup.goto(`${popupUrl(peer.extensionId)}?detached=1`);
	await expect(popup.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible();
	return popup;
}

test("attachments keep opening after a rotation, and on a device that pairs again", async ({
	ext,
	ext2,
}) => {
	test.setTimeout(300_000);
	await createVault(ext.page);
	const popup = await popupFor(ext);
	await addLogin(popup, "Passport");
	await popup.getByText("Passport").click();
	const source = path.join(mkdtempSync(path.join(tmpdir(), "bramble-rotate-")), FILE.name);
	writeFileSync(source, FILE.body);
	await popup.locator('input[type="file"]').setInputFiles(source);
	await expect(popup.getByText(FILE.name)).toBeVisible({ timeout: 60_000 });
	await back(popup);

	await ext.page.goto(popupUrl(ext.extensionId));
	await gotoSync(ext.page);
	await useLocalRelay(ext.page);
	await ext2.page.getByRole("button", { name: /Join a device/i }).click();
	await ext2.page
		.getByPlaceholder(/Paste the code from your other device/i)
		.fill(await invite(ext.page));
	await ext2.page.getByLabel(/Master password/i).fill(PW);
	await ext2.page.getByRole("button", { name: /Join vault/i }).click();
	await approve(ext.page);
	await expect(ext2.page.getByRole("heading", { name: "Vault unlocked" })).toBeVisible({
		timeout: 90_000,
	});
	const other = await popupFor(ext2);
	expect((await openedBytes(other)).equals(FILE.body)).toBe(true);

	await rotate(popup);
	await back(popup);
	expect((await openedBytes(popup)).equals(FILE.body)).toBe(true);
	await lock(popup);
	await unlock(popup, PW);
	expect((await openedBytes(popup)).equals(FILE.body)).toBe(true);

	await ext.page.reload();
	await gotoSync(ext.page);
	const code = await invite(ext.page);
	await pairAgain(other, code);
	await approve(ext.page);
	await expect(other.getByRole("dialog")).toBeHidden({ timeout: 90_000 });
	await toList(other);
	expect((await openedBytes(other)).equals(FILE.body)).toBe(true);
	await lock(other);
	await unlock(other, PW);
	expect((await openedBytes(other)).equals(FILE.body)).toBe(true);
});
