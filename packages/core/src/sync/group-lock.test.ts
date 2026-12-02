import { afterEach, describe, expect, it, vi } from "vitest";
import { withVaultWriteLock } from "../vault/write-lock";
import { withSyncGroupLock } from "./group-lock";

function gate() {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

/** A stand-in for the browser's Web Locks: one holder per name, in request order. */
function stubLocks(): string[] {
	const names: string[] = [];
	const chains = new Map<string, Promise<unknown>>();
	const request = (name: string, run: () => Promise<unknown>) => {
		names.push(name);
		const next = (chains.get(name) ?? Promise.resolve()).then(run);
		chains.set(
			name,
			next.catch(() => {}),
		);
		return next;
	};
	vi.stubGlobal("navigator", { locks: { request } });
	return names;
}

afterEach(() => vi.unstubAllGlobals());

describe.each([
	["without navigator.locks", () => vi.stubGlobal("navigator", {})],
	["with navigator.locks", () => void stubLocks()],
])("withSyncGroupLock, %s", (_name, install) => {
	it("runs one writer of the group at a time, and lets go after one throws", async () => {
		install();
		const g = gate();
		const order: string[] = [];
		const first = withSyncGroupLock(async () => {
			order.push("first:start");
			await g.opened;
			order.push("first:end");
		});
		const failing = withSyncGroupLock(async () => {
			throw new Error("boom");
		});
		const second = withSyncGroupLock(async () => {
			order.push("second:start");
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(order).toEqual(["first:start"]);
		g.open();
		await expect(failing).rejects.toThrow("boom");
		await Promise.all([first, second]);
		expect(order).toEqual(["first:start", "first:end", "second:start"]);
	});

	it("doesn't wait on a vault write, nor a vault write on it", async () => {
		install();
		const g = gate();
		const held = withSyncGroupLock(() => g.opened);
		await expect(withVaultWriteLock(async () => "written")).resolves.toBe("written");
		g.open();
		await held;
	});
});

it("asks the browser for one lock, bramble:sync-group", async () => {
	const names = stubLocks();
	await withSyncGroupLock(async () => {});
	expect(names).toEqual(["bramble:sync-group"]);
});
