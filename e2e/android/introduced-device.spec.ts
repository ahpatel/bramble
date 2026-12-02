import { rmSync } from "node:fs";
import type { BrowserContext, Page } from "@playwright/test";
import { launchExtensionContext } from "../extension/fixtures";
import { optionsUrl, popupUrl, unlock } from "../extension/helpers";
import {
	addLogin,
	createVault,
	enterCode,
	gotoSync,
	PW,
	pairingCodeField,
	useLocalRelay,
} from "../sync/fixtures";
import { adbReverse, attachApp, expect, stopApp, test } from "./fixtures";

// The report of 2026-12-01 on the real app (docs/p2p-sync-revocation-hardening.md, "A device the
// roster doesn't hold"), both ways round: the phone as the device a browser doesn't know, and the
// phone as the one that doesn't know a browser. The Noise handshake, the hearing's frame reader and
// the stored introduction run through the uniffi core and the Android storage adapter here.
//
// This MUTATES the device: each test joins a throwaway vault and deletes it at the end. A failure
// part way can leave it behind for you to delete.

const RELAY = "ws://localhost:7400";

// The config sets none, so a blocked click would wait out the whole test.
test.use({ actionTimeout: 30_000 });

interface Browser {
	context: BrowserContext;
	page: Page;
	extensionId: string;
	profileDir: string;
}

async function launchBrowser(): Promise<Browser> {
	const { context, extensionId, profileDir } = await launchExtensionContext();
	const page = await context.newPage();
	await page.goto(optionsUrl(extensionId));
	await page.locator("#root").waitFor();
	return { context, page, extensionId, profileDir };
}

/** A new page on a browser's popup, on whatever route it restores. */
async function popup(b: Browser): Promise<Page> {
	const page = await b.context.newPage();
	await page.goto(`${popupUrl(b.extensionId)}?detached=1`);
	await page.locator("#root").waitFor();
	return page;
}

/** The pairing code from a browser's Sync settings, already open on `page`. */
async function codeFrom(page: Page): Promise<string> {
	const another = page.getByRole("button", { name: /^Add another device$/i });
	if (await another.isVisible().catch(() => false)) await another.click();
	else
		await page
			.getByRole("button", { name: /^Add a device$/i })
			.last()
			.click();
	await page.locator('input[type="password"]').first().fill(PW);
	await page.getByRole("button", { name: "Continue", exact: true }).click();
	const code = await pairingCodeField(page).inputValue();
	const { relay } = JSON.parse(
		Buffer.from(code.replace("bramble-pair-1.", ""), "base64").toString("utf8"),
	) as { relay: string };
	expect(relay, "the code must name the local relay, not production").toBe(RELAY);
	return code;
}

async function approve(inviter: Page): Promise<void> {
	await expect(inviter.getByText(/Is this your device\?/i)).toBeVisible({ timeout: 90_000 });
	await inviter.getByRole("button", { name: /They match, approve/i }).click();
}

/** A vault on `b`, on the local relay, with its Sync settings open on `b.page`. */
async function firstBrowser(b: Browser): Promise<Page> {
	await createVault(b.page);
	const list = await popup(b);
	await expect(list.getByRole("button", { name: /Add New/i })).toBeVisible();
	await b.page.goto(popupUrl(b.extensionId));
	await gotoSync(b.page);
	await useLocalRelay(b.page);
	return list;
}

async function browserJoins(inviter: Page, joiner: Browser): Promise<void> {
	const code = await codeFrom(inviter);
	await joiner.page.getByRole("button", { name: /Join a device/i }).click();
	await enterCode(joiner.page, code);
	await approve(inviter);
	await expect(joiner.page.getByRole("heading", { name: "Vault unlocked" })).toBeVisible({
		timeout: 90_000,
	});
	await joiner.page.waitForTimeout(6_000);
}

async function phoneJoins(inviter: Page, device: Page): Promise<void> {
	const code = await codeFrom(inviter);
	const picker = device.getByRole("heading", { name: /Choose a vault/i });
	const switchLink = device.getByRole("button", { name: /Choose a different vault/i });
	await expect(picker.or(switchLink).first()).toBeVisible();
	if (!(await picker.isVisible())) await switchLink.click();
	await device.getByRole("button", { name: /Create new vault/i }).click();
	await device.getByRole("button", { name: /Join a device/i }).click();
	await enterCode(device, code);
	await approve(inviter);
	await expect(device.getByRole("button", { name: "Lock vault", exact: true })).toBeVisible({
		timeout: 90_000,
	});
	await device.waitForTimeout(6_000);
}

/** Lock a vault list, which stops its sync. */
async function lock(page: Page): Promise<void> {
	await page.getByRole("button", { name: "Lock vault", exact: true }).click();
	await expect(page.getByRole("button", { name: "Unlock Vault" })).toBeVisible();
}

/** The newcomer waiting on `list`'s device: the card, then its row in Settings, then Let in. */
async function letIn(list: Page, devices: number): Promise<void> {
	await expect(list.getByText(/is waiting to sync with this device/)).toBeVisible({
		timeout: 150_000,
	});
	await expect(list.getByRole("button", { name: "Let in", exact: true })).toHaveCount(0);
	await list.getByRole("button", { name: "Review", exact: true }).click();
	await expect(list.getByText("A device is waiting to sync with this device")).toBeVisible();
	await expect(list.getByText("Let it in if it's yours.")).toBeVisible();
	await expect(list.getByText(/^\S{4} \S{4} \S{4} \S{4}$/)).toHaveCount(1);
	await list.getByRole("button", { name: /^Let .+ in$/ }).click();
	await expect(list.getByText(/is waiting to sync with this device/)).toHaveCount(0);
	await expect(list.getByText(new RegExp(`${devices} devices`))).toBeVisible({ timeout: 30_000 });
	await list.getByRole("button", { name: "Go to vault" }).click();
}

/** Delete the throwaway vault the phone joined: the active one. */
async function deleteJoined(device: Page): Promise<void> {
	await device.getByRole("button", { name: "Settings" }).click();
	await device.getByRole("button", { name: "General", exact: true }).click();
	await device
		.getByRole("button", { name: /Delete this vault/i })
		.first()
		.click();
	await device.getByLabel(/Master password/i).fill(PW);
	await device
		.getByRole("button", { name: /Delete this vault/i })
		.last()
		.click();
	await expect(device.getByText(/Choose a vault|Welcome to Bramble/i).first()).toBeVisible();
}

/** The app on the phone, which a test may restart. */
interface Phone {
	page: Page;
	/** Set once it holds the throwaway vault, so the cleanup deletes it. */
	joined: boolean;
	/** Stop the app outright, the way swiping it away would. */
	stop(): Promise<void>;
	/** Start it again, on the vault it last had open. */
	start(): Promise<void>;
}

/** Two browsers and the phone, cleaned up whatever happens. */
async function withDevices(run: (a: Browser, b: Browser, phone: Phone) => Promise<void>) {
	const stopReverse = adbReverse(7400);
	const a = await launchBrowser();
	const b = await launchBrowser();
	let attached: Awaited<ReturnType<typeof attachApp>> | undefined = await attachApp();
	const phone: Phone = {
		page: attached.page,
		joined: false,
		async stop() {
			await attached?.detach();
			attached = undefined;
			stopApp();
		},
		async start() {
			attached = await attachApp();
			phone.page = attached.page;
		},
	};
	try {
		await run(a, b, phone);
	} finally {
		if (phone.joined) {
			try {
				if (!attached) await phone.start();
				const unlockButton = phone.page.getByRole("button", { name: "Unlock Vault" });
				if (await unlockButton.isVisible().catch(() => false)) await unlock(phone.page, PW);
				await deleteJoined(phone.page);
			} catch {
				// Leave it rather than flailing: a stray vault is obvious and harmless.
			}
		}
		await attached?.detach();
		for (const x of [a, b]) {
			await x.context.close();
			rmSync(x.profileDir, { recursive: true, force: true });
		}
		stopReverse();
	}
}

test("the phone, added while a browser was away, waits on that browser and syncs once let in", async () => {
	test.setTimeout(600_000);
	await withDevices(async (a, b, app) => {
		const listA = await firstBrowser(a);
		await browserJoins(a.page, b);

		await test.step("the first browser locks, and the second adds the phone", async () => {
			await lock(listA);
			await b.page.goto(popupUrl(b.extensionId));
			await gotoSync(b.page);
			await phoneJoins(b.page, app.page);
			app.joined = true;
		});

		await test.step("the second browser goes away, and the first unlocks", async () => {
			const listB = await popup(b);
			await lock(listB);
			await unlock(listA, PW);
		});

		await test.step("the first browser hears the phone out and lets it in", async () => {
			await letIn(listA, 3);
		});

		await test.step("and the phone and the first browser sync", async () => {
			const name = `From the phone ${Date.now().toString(36)}`;
			await addLogin(app.page, name);
			await expect(listA.getByText(name)).toBeVisible({ timeout: 120_000 });
			const back = `From the browser ${Date.now().toString(36)}`;
			await addLogin(listA, back);
			await expect(app.page.getByText(back)).toBeVisible({ timeout: 60_000 });
		});
	});
});

test("a browser added while the phone was away waits on the phone and syncs once let in", async () => {
	test.setTimeout(600_000);
	await withDevices(async (a, b, app) => {
		const listA = await firstBrowser(a);
		await phoneJoins(a.page, app.page);
		app.joined = true;

		await test.step("the phone goes away, and the first browser adds a second", async () => {
			await app.stop();
			await browserJoins(a.page, b);
		});

		await test.step("the first browser goes away, and the phone comes back", async () => {
			await lock(listA);
			// Relaunched on the vault it last had open: the one it joined.
			await app.start();
			await unlock(app.page, PW);
		});

		await test.step("the phone hears the second browser out and lets it in", async () => {
			await letIn(app.page, 3);
		});

		await test.step("and the phone and the second browser sync", async () => {
			const listB = await popup(b);
			await expect(listB.getByRole("button", { name: /Add New/i })).toBeVisible();
			const name = `From the browser ${Date.now().toString(36)}`;
			await addLogin(listB, name);
			await expect(app.page.getByText(name)).toBeVisible({ timeout: 120_000 });
			const back = `From the phone ${Date.now().toString(36)}`;
			await addLogin(app.page, back);
			await expect(listB.getByText(back)).toBeVisible({ timeout: 60_000 });
		});
	});
});
