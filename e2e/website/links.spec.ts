// Links to a part of a page: a FAQ answer on the home page, and any section heading on the docs,
// blog and plain pages. Replies on GitHub and in forums point at these, so a link has to land on
// the right place and show it.

import { expect, test } from "@playwright/test";

test("a link to a FAQ question opens its answer", async ({ page }) => {
	await page.goto("/#faq-google-play");
	const question = page.getByRole("button", {
		name: "Why isn't Bramble on the Google Play Store?",
		exact: true,
	});
	await expect(question).toHaveAttribute("aria-expanded", "true");
	await expect(page.getByRole("link", { name: "keepandroidopen.org" })).toBeInViewport();
});

test("each question's button copies its link and opens it", async ({ page, context }) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.goto("/");
	const question = page.getByRole("button", { name: "Is Bramble really free?", exact: true });
	await expect(question).toHaveAttribute("aria-expanded", "false");

	await page.getByRole("button", { name: "Copy link to “Is Bramble really free?”" }).click();
	await expect(page.getByRole("status").filter({ hasText: "Link copied" })).toBeAttached();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/\/#faq-free$/);
	await expect(question).toHaveAttribute("aria-expanded", "true");
});

test("a link on the same page opens its question and closes the open one", async ({ page }) => {
	await page.goto("/#faq-free");
	await page.evaluate(() => {
		location.hash = "faq-servers";
	});
	const servers = page.getByRole("button", {
		name: "Does anything get sent to your servers?",
		exact: true,
	});
	await expect(servers).toHaveAttribute("aria-expanded", "true");
	await expect(
		page.getByRole("button", { name: "Is Bramble really free?", exact: true }),
	).toHaveAttribute("aria-expanded", "false");
});

test("headings on a hand-written page get ids and links", async ({ page }) => {
	await page.goto("/transparency#security-problems");
	const heading = page.getByRole("heading", { name: "Security problems", exact: true });
	await expect(heading).toHaveAttribute("id", "security-problems");
	await expect(heading).toBeInViewport();
	await expect(page.getByRole("link", { name: "Link to “Releases”" })).toHaveAttribute(
		"href",
		"#releases",
	);
});

test("docs and blog headings keep their ids and get links", async ({ page }) => {
	await page.goto("/docs/export-your-vault");
	await expect(page.getByRole("link", { name: "Link to “Export as KeePass”" })).toHaveAttribute(
		"href",
		"#export-as-keepass",
	);
	await expect(page.getByRole("heading", { name: "Export as KeePass", exact: true })).toBeVisible();

	// A heading quoting the app keeps its quotes in the link's name.
	await page.goto("/docs/android-autofill-not-showing-logins");
	await expect(page.getByRole("link", { name: "Link to ““No sign-in info””" })).toBeAttached();

	await page.goto("/blog/the-mailbox");
	await expect(
		page.getByRole("link", { name: "Link to “A mailbox, not a cloud”" }),
	).toHaveAttribute("href", "#a-mailbox-not-a-cloud");
});

test("the chevron after the copy button still opens and closes the question", async ({ page }) => {
	await page.goto("/#faq");
	const question = page.getByRole("button", { name: "Is it open source?", exact: true });
	const header = page.locator("[data-slot=accordion-header]", { has: question });
	const box = await header.boundingBox();
	if (!box) throw new Error("no header");
	await page.mouse.click(box.x + box.width - 10, box.y + box.height / 2);
	await expect(question).toHaveAttribute("aria-expanded", "true");
	await page.mouse.click(box.x + box.width - 10, box.y + box.height / 2);
	await expect(question).toHaveAttribute("aria-expanded", "false");
});
