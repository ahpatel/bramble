import { DESKTOP_ENTRY, DESKTOP_PW, desk, expect, test } from "./fixtures";
import {
	addLogin,
	desktopAddLogin,
	desktopApprove,
	desktopConnect,
	desktopEntryText,
	desktopSymbols,
	joinFromSetup,
	linkFromSettings,
	linkFromSetup,
} from "./steps";

// Rotate secret in the desktop app, with a browser linked to it (docs/vault-key-rotation.md). The
// desktop leaves the group, so nothing passes until the browser links again; linking again pairs
// the browser's vault in place and keeps what it changed meanwhile.

test.skip(
	process.platform !== "darwin",
	"macOS only: the desktop app's keychain is isolated with macOS tools",
);
test.use({ ownApp: true });

/** Settings > Security > Rotate secret in the desktop window. */
async function desktopRotate(): Promise<void> {
	await desk(`
		await front();
		await click(/^Settings$/);
		await click(/^Security$/);
		await click(/Rotate this vault's secret/);
		const form = await waitFor(() =>
			[...document.querySelectorAll("form")].find((f) => /Rotate secret/.test(f.textContent || "")),
		);
		setValue(form.querySelector('input[type="password"]'), ${JSON.stringify(DESKTOP_PW)});
		await click(/^Rotate secret$/);
		await waitFor(() => find(/I've saved it/), 25000);
		await click(/I've saved it/);
		await click(/^Go to vault$/);
	`);
}

test("the desktop rotates, and a linked browser links again keeping what it changed", async ({
	ext,
}) => {
	await desktopConnect();
	await linkFromSetup(ext.page);
	await ext.page.getByRole("button", { name: "They match" }).click();
	await desktopApprove();
	await joinFromSetup(ext.page);
	const popup = await ext.popup();
	await expect(popup.getByText(DESKTOP_ENTRY)).toBeVisible();

	await desktopRotate();
	await addLogin(popup, "Browser after rotation");
	await desktopAddLogin("Desktop after rotation");
	// Nothing passes either way until the browser links again.
	await popup.waitForTimeout(10_000);
	await expect(popup.getByText("Desktop after rotation")).toBeHidden();
	expect(await desktopEntryText("Browser after rotation")).toBe("");

	// Back in over the link, as a linked browser pairs: Disconnect, then Link, which pairs this vault
	// again under the desktop's new key.
	await popup.getByRole("button", { name: "Settings" }).click();
	await popup.getByRole("button", { name: "Sync", exact: true }).click();
	await popup.getByRole("button", { name: "Disconnect" }).last().click();
	await popup.getByRole("button", { name: "Stop using the app" }).click();
	await popup.getByRole("button", { name: "Go to vault" }).click();
	await desktopConnect();
	const shown = await linkFromSettings(popup);
	expect(await desktopSymbols()).toBe(shown);
	await popup.getByRole("button", { name: "They match" }).click();
	await desktopApprove();
	await expect(popup.getByRole("heading", { name: "Pair again" })).toBeVisible();
	const dialog = popup.getByRole("dialog");
	await dialog.getByLabel("Master password").fill(DESKTOP_PW);
	await dialog.getByRole("button", { name: "Pair again", exact: true }).click();
	await expect(popup.getByText("This vault syncs with the desktop app.")).toBeVisible({
		timeout: 60_000,
	});

	// The same vault on the browser, with both sides' changes.
	expect(((await ext.stored("vault.registry")) as { vaults: unknown[] }).vaults).toHaveLength(1);
	await popup.getByRole("button", { name: "Go to vault" }).click();
	await expect(popup.getByText("Desktop after rotation")).toBeVisible({ timeout: 30_000 });
	await expect(popup.getByText("Browser after rotation")).toBeVisible();
	await expect
		.poll(() => desktopEntryText("Browser after rotation"), { timeout: 60_000 })
		.toContain("Browser after rotation");
});
