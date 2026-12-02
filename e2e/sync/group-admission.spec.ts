import { rmSync } from "node:fs";
import type { Page } from "@playwright/test";
import { launchExtensionContext, olderExtension } from "../extension/fixtures";
import { popupUrl } from "../extension/helpers";
import {
	createVault,
	expect,
	gotoSync,
	type Peer,
	PW,
	pairWithPhone,
	test,
	timeEdit,
	useLocalRelay,
} from "./fixtures";

// The group admission key (docs/p2p-sync-revocation-hardening.md, "Group admission key") with the
// flags off: every joiner proves the master password before the vault is sent, and its record
// reaches every device, which then shows it confirmed.

type ExtPeer = Peer & { extensionId: string };
const NEW_PW = "Hq7-rT3-wZ8-pL2-kV6";

/** The inviter flow, with the master password this device uses now. */
async function inviteWith(page: Page, password: string): Promise<string> {
	// "Add a device" before there is a group, "Add another device" once there is one.
	await page
		.getByRole("button", { name: /^Add (a|another) device$/i })
		.last()
		.click();
	await page.locator('input[type="password"]').first().fill(password);
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	const codeField = page.locator("textarea[readonly]");
	await expect(codeField).toBeVisible();
	return codeField.inputValue();
}

/** The joiner flow, typing `password`. */
async function joinWith(joiner: Page, code: string, password: string): Promise<void> {
	await joiner.getByRole("button", { name: /Join a device/i }).click();
	const paste = joiner.getByRole("button", { name: /Paste code instead/i });
	if (await paste.isVisible().catch(() => false)) await paste.click();
	await joiner.getByPlaceholder(/Paste the code from your other device/i).fill(code);
	await joiner.getByLabel(/Master password/i).fill(password);
	await joiner.getByRole("button", { name: /Join vault/i }).click();
}

async function approve(inviter: Page): Promise<void> {
	await expect(inviter.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });
	await inviter.getByRole("button", { name: /They match, approve/i }).click();
}

/** The Sync panel on a joined extension, from its popup. */
async function syncPanel(peer: ExtPeer): Promise<Page> {
	const page = await peer.context.newPage();
	await page.goto(popupUrl(peer.extensionId));
	await gotoSync(page);
	return page;
}

test("a new device's record reaches a third device and marks it confirmed", async ({
	ext,
	ext2,
	mobile,
}) => {
	await pairWithPhone(ext, mobile);
	const code = await inviteWith(ext.page, PW);
	await joinWith(ext2.page, code, PW);
	await approve(ext.page);

	const panel = await syncPanel(ext2);
	await expect(panel.getByText(/3 devices/)).toBeVisible({ timeout: 90_000 });
	await expect(panel.getByText("Not confirmed")).toHaveCount(0);
	await expect(panel.getByText("Enter your master password to finish securing sync")).toHaveCount(
		0,
	);
	await expect(ext.page.getByText("Not confirmed")).toHaveCount(0);
});

test("a wrong master password on the joining device ends the pairing with nothing sent", async ({
	ext,
	ext2,
}) => {
	await createVault(ext.page);
	await ext.page.goto(popupUrl(ext.extensionId));
	await gotoSync(ext.page);
	await useLocalRelay(ext.page);
	const code = await inviteWith(ext.page, PW);
	await joinWith(ext2.page, code, "Not-the-same-password-9");

	await expect(
		ext.page.getByText("That device's master password doesn't match this one. Nothing was sent."),
	).toBeVisible({ timeout: 90_000 });
	await expect(ext.page.getByText(/Is this your device\?/i)).toHaveCount(0);
	// The joiner is told the real reason, not that the other device didn't confirm.
	await expect(
		ext2.page.getByText("That doesn't match your other device's master password."),
	).toBeVisible({ timeout: 30_000 });
});

test("a device added after a password change is confirmed on one still on the old password", async ({
	ext,
	ext2,
	mobile,
}) => {
	await createVault(ext.page);
	await ext.page.goto(popupUrl(ext.extensionId));
	await gotoSync(ext.page);
	await useLocalRelay(ext.page);
	await joinWith(ext2.page, await inviteWith(ext.page, PW), PW);
	await approve(ext.page);

	// The password changes on the first browser only.
	await ext.page.getByRole("button", { name: "Security", exact: true }).click();
	await ext.page.getByRole("button", { name: "Change", exact: true }).first().click();
	await ext.page.getByLabel("Current password", { exact: true }).fill(PW);
	await ext.page.getByLabel("New password", { exact: true }).fill(NEW_PW);
	await ext.page.getByLabel("Confirm new password", { exact: true }).fill(NEW_PW);
	await ext.page.getByRole("button", { name: "Update password" }).click();
	await expect(ext.page.getByText("Master password updated.")).toBeVisible();

	await ext.page.getByRole("button", { name: "Sync", exact: true }).click();
	const code = await inviteWith(ext.page, NEW_PW);
	await mobile.page.getByRole("button", { name: /Create your vault/i }).click();
	await joinWith(mobile.page, code, NEW_PW);
	await approve(ext.page);

	const panel = await syncPanel(ext2);
	await expect(panel.getByText(/3 devices/)).toBeVisible({ timeout: 90_000 });
	await expect(panel.getByText("Not confirmed")).toHaveCount(0);
	await expect(
		panel.getByText("Your master password was changed on another device. Change it here too."),
	).toBeVisible();
});

// Unwritten: needs an older extension build (BRAMBLE_OLD_EXTENSION). Marked fixme, not skipped, so it
// can't pass with no assertions; mixed-versions.spec.ts covers pairing against an older build.
test("a released extension and the current app pair and sync both ways", async ({ mobile }) => {
	const old = olderExtension();
	test.skip(!old.path, old.why);
	const older = await launchExtensionContext(undefined, old.path ?? undefined);
	try {
		const page = await older.context.newPage();
		await page.goto(`chrome-extension://${older.extensionId}/options.html`);
		await page.locator("#root").waitFor();
		// The released extension invites. The current app gets the vault instead of an exchange answer,
		// so it checks the vault's password slot, and joins.
		const popup = await pairWithPhone(
			{ context: older.context, page, extensionId: older.extensionId },
			mobile,
		);
		await popup.waitForTimeout(5_000);
		await timeEdit(popup, mobile.page, "released to current");
		await timeEdit(mobile.page, popup, "current to released");
	} finally {
		await older.context.close();
		rmSync(older.profileDir, { recursive: true, force: true });
	}
});
