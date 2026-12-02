/** @vitest-environment happy-dom */
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { SyncBridge } from "./offscreen-core";

// The Chrome offscreen document hands peers' payloads to the background to merge. A merge that
// fails there has to fail here too: the session asks for the vault again only when it sees one,
// since peers no longer resend it every tick (docs/sync-rebroadcast.md).

const h = vi.hoisted(() => ({
	bridge: null as SyncBridge | null,
	answer: undefined as unknown,
}));

vi.mock("./offscreen-core", () => ({
	handleHostMessage: vi.fn(),
	setSyncBridge: (bridge: SyncBridge) => {
		h.bridge = bridge;
	},
}));

vi.mock("./platform-api", () => ({
	api: {
		runtime: {
			sendMessage: vi.fn(async () => h.answer),
			getURL: (path: string) => `chrome-extension://test/${path}`,
			onMessage: { addListener: () => {} },
		},
	},
}));

beforeAll(async () => {
	await import("./offscreen");
});

describe("the Chrome bridge's merges", () => {
	it("reject when the background says the merge failed", async () => {
		h.answer = { ok: false, error: "outer decrypt failed" };
		await expect(h.bridge!.pushRemotePayload("A", "{}")).rejects.toThrow("outer decrypt failed");
		await expect(h.bridge!.pushRemoteRoster("A", "{}")).rejects.toThrow("outer decrypt failed");
	});

	it("reject when nothing answers", async () => {
		h.answer = undefined;
		await expect(h.bridge!.pushRemotePayload("A", "{}")).rejects.toThrow("merge failed");
	});

	it("say when this device's admission state couldn't be read, rather than that it has no key", async () => {
		// With no key, a hearing keeps every record a stranger sends, to check once the password is
		// typed: a read that failed on a device with a key must keep nothing instead.
		h.answer = { ok: false, error: "storage unavailable" };
		await expect(h.bridge!.fetchAdmission!("A")).rejects.toThrow("storage unavailable");
		h.answer = undefined;
		await expect(h.bridge!.fetchAdmission!("A")).rejects.toThrow();
		h.answer = { ok: true, data: null };
		await expect(h.bridge!.fetchAdmission!("A")).resolves.toBeNull();
		const state = { slotId: "s", key: "K", previous: [] };
		h.answer = { ok: true, data: state };
		await expect(h.bridge!.fetchAdmission!("A")).resolves.toEqual(state);
	});

	it("resolve when it merged, or had nothing to merge into", async () => {
		h.answer = { ok: true, data: true };
		await expect(h.bridge!.pushRemotePayload("A", "{}")).resolves.toBeUndefined();
		// A session for a vault no longer open is inert, not failing: no point asking again.
		h.answer = { ok: true, data: false };
		await expect(h.bridge!.pushRemotePayload("A", "{}")).resolves.toBeUndefined();
	});
});
