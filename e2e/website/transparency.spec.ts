// bramble.sh/transparency fills each check's row from /api/checks (website/functions/api/checks.ts).
// Astro's dev server runs no Pages Functions, so each test answers that call itself.

import { expect, type Page, test } from "@playwright/test";

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const JOB = "https://github.com/bramble-sh/bramble/actions/runs/1/job/1";

const row = (page: Page, name: string) => page.getByRole("listitem").filter({ hasText: name });

test("shows each check's result, and an old pass as not checked recently", async ({ page }) => {
	await page.route("**/api/checks", (route) =>
		route.fulfill({
			json: {
				checks: [
					{ id: "chromium", status: "pass", at: hoursAgo(3), url: JOB },
					{ id: "firefox", status: "fail", at: hoursAgo(5) },
					// Daily checks get two days, since GitHub starts scheduled runs late.
					{ id: "android", status: "pass", at: hoursAgo(60) },
					{ id: "desktop-amd64", status: "pass", at: hoursAgo(1) },
					{ id: "desktop-arm64", status: "pass", at: hoursAgo(1) },
					{ id: "sigsum", status: "pass", at: hoursAgo(2) },
					// Hourly ones get four hours.
					{ id: "mailbox", status: "pass", at: hoursAgo(5) },
					{ id: "relay", status: "none" },
				],
			},
		}),
	);
	await page.goto("/transparency");

	await expect(row(page, "Chrome extension")).toContainText("Passing, checked 3 hours ago");
	await expect(
		row(page, "Chrome extension").getByRole("link", { name: "Report for Chrome extension" }),
	).toHaveAttribute("href", JOB);
	await expect(row(page, "Firefox extension")).toContainText("Failing, checked 5 hours ago");
	await expect(row(page, "Android app")).toContainText("Not checked recently");
	await expect(row(page, "Mailbox")).toContainText("Not checked recently");
	await expect(row(page, "Signalling relay")).toContainText("Not running yet");
	await expect(
		page.getByText("4 passing, 1 failing, 2 not checked recently, 1 not running yet."),
	).toBeVisible();
});

test("says when the results can't be loaded, and still links every report", async ({ page }) => {
	await page.route("**/api/checks", (route) =>
		route.fulfill({ status: 503, json: { error: "unavailable" } }),
	);
	await page.goto("/transparency");

	await expect(page.getByText("The latest results couldn't be loaded.")).toBeVisible();
	await expect(row(page, "Mailbox")).toContainText("Couldn't load");
	await expect(
		row(page, "Mailbox").getByRole("link", { name: "Report for Mailbox" }),
	).toHaveAttribute("href", /\/actions\/workflows\/service-watch\.yml$/);
});
