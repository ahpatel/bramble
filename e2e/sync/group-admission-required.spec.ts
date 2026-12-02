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
	pairingCodeField,
	pairWithPhone,
	test,
	timeEdit,
	useLocalRelay,
} from "./fixtures";

// Admission required (docs/p2p-sync-revocation-hardening.md, "Group admission key"): both flags ship
// on, so the current build is the one under test, in a second browser profile. The cases that need a
// released build from before admission (1.44.0) also need BRAMBLE_OLD_EXTENSION, as
// mixed-versions.spec.ts does, and skip with any other.

type ExtPeer = Peer & { extensionId: string };

async function withFlagged(run: (peer: ExtPeer) => Promise<void>): Promise<void> {
	const { context, extensionId, profileDir } = await launchExtensionContext();
	try {
		const page = await context.newPage();
		await page.goto(`chrome-extension://${extensionId}/options.html`);
		await page.locator("#root").waitFor();
		await run({ context, page, extensionId });
	} finally {
		await context.close();
		rmSync(profileDir, { recursive: true, force: true });
	}
}

async function inviteWith(page: Page, password: string): Promise<string> {
	await page
		.getByRole("button", { name: /^Add (a|another) device$/i })
		.last()
		.click();
	await page.locator('input[type="password"]').first().fill(password);
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	const codeField = pairingCodeField(page);
	await expect(codeField).toBeVisible();
	return codeField.inputValue();
}

async function joinWith(joiner: Page, code: string): Promise<void> {
	await joiner.getByRole("button", { name: /Join a device/i }).click();
	const paste = joiner.getByRole("button", { name: /Paste code instead/i });
	if (await paste.isVisible().catch(() => false)) await paste.click();
	await joiner.getByPlaceholder(/Paste the code from your other device/i).fill(code);
	await joiner.getByLabel(/Master password/i).fill(PW);
	await joiner.getByRole("button", { name: /Join vault/i }).click();
}

async function approve(inviter: Page): Promise<void> {
	await expect(inviter.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });
	await inviter.getByRole("button", { name: /They match, approve/i }).click();
}

test.describe("with admission required", () => {
	test("a flagged build keeps syncing a current-build peer both ways", async ({ mobile }) => {
		await withFlagged(async (peer) => {
			const popup = await pairWithPhone(peer, mobile);
			await popup.waitForTimeout(5_000);
			await timeEdit(popup, mobile.page, "flagged to current");
			await timeEdit(mobile.page, popup, "current to flagged");
		});
	});

	test("a flagged device with no key makes a new device wait, then lets it in when the password is typed", async ({
		ext,
		mobile,
	}) => {
		// Three devices, two pairings and a gossip round: past the suite's three minutes.
		test.setTimeout(360_000);
		await withFlagged(async (strict) => {
			// The flagged browser makes the group, and the current one joins it.
			await createVault(strict.page);
			await strict.page.goto(popupUrl(strict.extensionId));
			await gotoSync(strict.page);
			await useLocalRelay(strict.page);
			await test.step("current browser joins the flagged one", async () => {
				await joinWith(ext.page, await inviteWith(strict.page, PW));
				await approve(strict.page);
			});

			// As a device that hasn't had its password typed since updating.
			await strict.page.evaluate(async () => {
				const all = await chrome.storage.local.get(null);
				await chrome.storage.local.remove(
					Object.keys(all).filter((k) => k.startsWith("sync.admission")),
				);
			});

			// The current browser adds a phone; the flagged one can't check it yet.
			await test.step("current browser adds a phone", async () => {
				const current = await ext.context.newPage();
				await current.goto(popupUrl(ext.extensionId));
				await gotoSync(current);
				const code = await inviteWith(current, PW);
				await mobile.page.getByRole("button", { name: /Create your vault/i }).click();
				await joinWith(mobile.page, code);
				await approve(current);
			});

			// A new popup reopens on the last screen used, here Settings > Sync; the card on the vault
			// list says the same and is covered by VaultListCard's own tests.
			const list = await strict.context.newPage();
			await list.goto(popupUrl(strict.extensionId));
			const heading = list.getByRole("heading", { name: /Device sync/i });
			if (!(await heading.isVisible().catch(() => false))) await gotoSync(list);
			await test.step("the flagged browser shows the phone waiting", async () => {
				await expect(list.getByText(/is waiting to sync with this device/)).toBeVisible({
					timeout: 90_000,
				});
				await expect(list.getByText(/2 devices/)).toBeVisible();
			});
			await list.getByRole("button", { name: "Enter master password" }).click();
			await list.getByLabel("Master password").fill(PW);
			await list.getByRole("button", { name: "Continue", exact: true }).click();
			await expect(list.getByText(/is waiting to sync with this device/)).toHaveCount(0);
			await expect(list.getByText(/3 devices/)).toBeVisible({ timeout: 30_000 });
		});
	});

	/** A build from before admission: it adds devices with no record, and proves no password. */
	const preAdmission = () => olderExtension({ before: "1.45.0" });

	/** That released extension, on its options page. */
	async function released(): Promise<ExtPeer & { profileDir: string }> {
		const { context, extensionId, profileDir } = await launchExtensionContext(
			undefined,
			preAdmission().path ?? undefined,
		);
		const page = await context.newPage();
		await page.goto(`chrome-extension://${extensionId}/options.html`);
		await page.locator("#root").waitFor();
		return { context, page, extensionId, profileDir };
	}

	async function close(...peers: (ExtPeer & { profileDir: string })[]): Promise<void> {
		for (const peer of peers) {
			await peer.context.close();
			rmSync(peer.profileDir, { recursive: true, force: true });
		}
	}

	test("a device added by a released build waits on a flagged device", async ({ ext }) => {
		test.skip(!preAdmission().path, preAdmission().why);
		// Three devices, two pairings and a gossip round: past the suite's three minutes.
		test.setTimeout(360_000);
		const inviter = await released();
		const added = await released();
		try {
			await createVault(inviter.page);
			await inviter.page.goto(popupUrl(inviter.extensionId));
			await gotoSync(inviter.page);
			await useLocalRelay(inviter.page);
			await test.step("the current browser joins the released one", async () => {
				await joinWith(ext.page, await inviteWith(inviter.page, PW));
				await approve(inviter.page);
			});
			await test.step("the released browser adds another released one", async () => {
				await joinWith(added.page, await inviteWith(inviter.page, PW));
				await approve(inviter.page);
			});
			const list = await ext.context.newPage();
			await list.goto(popupUrl(ext.extensionId));
			const heading = list.getByRole("heading", { name: /Device sync/i });
			if (!(await heading.isVisible().catch(() => false))) await gotoSync(list);
			await expect(list.getByText(/is waiting to sync with this device/)).toBeVisible({
				timeout: 90_000,
			});
			await expect(
				list.getByText("Open Bramble on that device and enter your master password there."),
			).toBeVisible();
		} finally {
			await close(inviter, added);
		}
	});

	test("a flagged inviter refuses a joiner from a released build", async ({ ext }) => {
		test.skip(!preAdmission().path, preAdmission().why);
		const joiner = await released();
		try {
			await createVault(ext.page);
			await ext.page.goto(popupUrl(ext.extensionId));
			await gotoSync(ext.page);
			await useLocalRelay(ext.page);
			await joinWith(joiner.page, await inviteWith(ext.page, PW));
			await expect(
				ext.page.getByText(
					"That device is running an older version of Bramble: update it there, then generate a new code.",
				),
			).toBeVisible({ timeout: 90_000 });
			await expect(ext.page.getByText(/Is this your device\?/i)).toHaveCount(0);
		} finally {
			await close(joiner);
		}
	});
});
