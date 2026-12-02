/** @vitest-environment happy-dom */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { breakable } from "./breakable";

afterEach(cleanup);

/** The text with a "|" wherever it may break. */
function breaks(text: string): string {
	const { container } = render(<p>{breakable(text)}</p>);
	const p = container.querySelector("p");
	if (!p) throw new Error("nothing rendered");
	return [...p.childNodes].map((n) => (n.nodeName === "WBR" ? "|" : n.textContent)).join("");
}

describe("breakable", () => {
	it("lets an address break where it reads naturally, and keeps every character", () => {
		expect(breaks("octocat@example.com")).toBe("octocat@|example|.com");
		expect(breaks("https://www.rbcroyalbank.com/signin?next=home&lang=en")).toBe(
			"https://|www|.rbcroyalbank|.com|/signin|?next=home|&lang=en",
		);
	});

	it("leaves prose and short words alone", () => {
		expect(breaks("Meet at noon. Bring the keys.")).toBe("Meet at noon. Bring the keys.");
		expect(breaks("alice")).toBe("alice");
		expect(breaks("")).toBe("");
	});

	it("never starts a line with the address's own punctuation run", () => {
		expect(breaks(".hidden")).toBe(".hidden");
		expect(breaks("a..b")).toBe("a|..b");
	});
});
