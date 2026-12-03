import { describe, expect, it } from "vitest";
import {
	FORMER_GROUPS_KEY,
	formerGroups,
	groupFingerprint,
	sameVault,
	withFormerGroup,
} from "./former-groups";

const at = (wall: number) => ({ wall, counter: 0, node: "n" });

describe("former groups", () => {
	it("names a group without its key, the same way every time", async () => {
		const a = await groupFingerprint("Z3JvdXAtYQ==");
		expect(a).toBe(await groupFingerprint("Z3JvdXAtYQ=="));
		expect(a).not.toBe(await groupFingerprint("Z3JvdXAtYg=="));
		expect(a).toMatch(/^[0-9a-f]{32}$/);
		expect(a).not.toContain("Z3JvdXAtYQ");
	});

	it("adds a group once, newest last, keeping the vault's other settings", () => {
		const settings = { "vault.name": { hlc: at(1), value: "Home" } };
		const once = withFormerGroup(settings, "aa", at(2));
		const twice = withFormerGroup(withFormerGroup(once, "bb", at(3)), "aa", at(4));
		expect(formerGroups(twice)).toEqual(["bb", "aa"]);
		expect(twice["vault.name"]).toEqual(settings["vault.name"]);
		expect(twice[FORMER_GROUPS_KEY]?.hlc).toEqual(at(4));
	});

	it("keeps the newest sixteen", () => {
		let settings = {};
		for (let i = 0; i < 20; i++) settings = withFormerGroup(settings, `g${i}`, at(i));
		expect(formerGroups(settings)).toEqual(Array.from({ length: 16 }, (_, i) => `g${i + 4}`));
	});

	it("reads nothing from a value another build wrote wrong", () => {
		expect(formerGroups(undefined)).toEqual([]);
		expect(formerGroups({ [FORMER_GROUPS_KEY]: { hlc: at(1), value: "aa" } })).toEqual([]);
		expect(formerGroups({ [FORMER_GROUPS_KEY]: { hlc: at(1), value: ["aa", 3] } })).toEqual(["aa"]);
	});

	it("matches a code to a vault only on a group they share", () => {
		expect(sameVault(["aa", "bb"], ["cc", "bb"])).toBe(true);
		expect(sameVault(["aa"], ["bb"])).toBe(false);
		expect(sameVault(undefined, ["aa"])).toBe(false);
		expect(sameVault([], [])).toBe(false);
	});
});
