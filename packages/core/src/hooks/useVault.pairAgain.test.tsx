/** @vitest-environment happy-dom */
import { act, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "../context/PlatformContext";
import { encodePairingCode } from "../sync/enrollment";
import { groupFingerprint } from "../sync/former-groups";
import { mountVaultActions } from "../test/vault-harness";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";

afterEach(cleanup);

// Pairing again after another device rotated the key: this vault takes the group's key, and what it
// changed that the group never heard is re-sealed under that key and merged in, in one write. The
// order is the correctness argument, as in rotation: this vault's own entries can only be read
// before the group's vault arrives, because the sync host may load the group's key with it.

const OLD_GROUP = "b2xkLWdyb3Vw";
const NEW_GROUP = "bmV3LWdyb3Vw";
const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
const filled = (n: number, v: number) => new Uint8Array(n).fill(v);

/** Ciphertext tags: the first byte says which payload, and which key opens it. */
const OWN = 1;
const ARRIVED = 2;
const SEALED = 3;

let blobs: Record<number, unknown> = {};
const encoded: { slots: { slotId: Uint8Array }[] }[] = [];

vi.mock("../vault-format", async (importOriginal) => ({
	...(await importOriginal<typeof import("../vault-format")>()),
	decodeVaultBlob: (bytes: Uint8Array) => blobs[bytes[0] as number],
	encodeVaultBlob: (blob: { slots: { slotId: Uint8Array }[] }) => {
		encoded.push(blob);
		blobs[7] = blob;
		return new Uint8Array([7]);
	},
}));

const slot = (fill: number) => ({
	kind: 1,
	slotId: filled(16, fill),
	salt: filled(16, fill),
	verifier: filled(32, fill),
	wrapIv: filled(12, fill),
	wrappedVek: filled(48, fill),
});

const stamp = (wall: number, node: string) => ({ wall, counter: 0, node });
const envelope = (id: string, wall: number, node: string) => ({
	id,
	wrappedDek: "w",
	dekIv: "d",
	ciphertext: id,
	iv: "i",
	hlc: stamp(wall, node),
	vv: { [node]: stamp(wall, node) },
});

interface Harness {
	platform: Platform;
	steps: string[];
	sealed: string[];
	meta: Record<string, unknown>;
	writes: number;
	locks: number;
}

function makePlatform(
	over: {
		ownSettings?: object;
		joinError?: string;
		failVerify?: boolean;
		/** The group's vault arrives but won't open: a failure past the handshake, before any write. */
		arrivedUnreadable?: boolean;
		restoreFails?: boolean;
		/** The other device never answers: the host says nothing at all. */
		silentJoin?: boolean;
		ownPayload?: object;
		group?: string | null;
	} = {},
): Harness {
	const h: Harness = {
		platform: null as unknown as Platform,
		steps: [],
		sealed: [],
		meta: {
			[VAULT_REGISTRY_KEY]: { vaults: [{ id: "v1", label: "", createdAt: 1 }] },
		},
		writes: 0,
		locks: 0,
	};
	if (over.group !== null)
		h.meta["sync.group:v1"] = { groupKey: over.group ?? OLD_GROUP, roster: {} };
	h.meta["sync.deviceId:v1"] = "phone";
	encoded.length = 0;
	blobs = {
		1: { slots: [slot(1)], entriesIv: filled(12, 1), entriesCiphertext: filled(32, OWN) },
		9: { slots: [slot(9)], entriesIv: filled(12, 9), entriesCiphertext: filled(32, ARRIVED) },
	};
	let onDisk = 1;
	let loaded: "own" | "group" = "own";
	const ownPayload = over.ownPayload ?? {
		entries: [envelope("mine", 5, "phone")],
		tombstones: [],
		...(over.ownSettings ? { settings: over.ownSettings } : {}),
	};
	const groupPayload = { entries: [envelope("theirs", 6, "laptop")], tombstones: [] };
	const listeners = new Set<(e: unknown) => void>();
	const storage = {
		hasVaultHandle: vi.fn(async () => true),
		getMeta: vi.fn(async (k: string) => h.meta[k]),
		setMeta: vi.fn(async (k: string, v: unknown) => {
			h.meta[k] = v;
			h.steps.push(`set:${k}`);
		}),
		removeMeta: vi.fn(async (k: string) => {
			delete h.meta[k];
			h.steps.push(`remove:${k}`);
		}),
		readVaultBlob: vi.fn(async () => new Uint8Array([onDisk])),
		writeVaultBlob: vi.fn(async (bytes: Uint8Array) => {
			h.writes++;
			h.steps.push("write");
			onDisk = bytes[0] as number;
		}),
		restoreVaultFromBackup: vi.fn(async () => {
			h.steps.push("restore");
			if (over.restoreFails) throw new Error("disk full");
			onDisk = 1;
			return true;
		}),
	};
	const crypto = {
		isLocked: vi.fn(async () => false),
		onExternalLock: vi.fn(() => () => {}),
		onExternalChange: vi.fn(() => () => {}),
		verifyPasswordSlot: vi.fn(async () => !(over.failVerify && h.steps.includes("write"))),
		unwrapVekPassword: vi.fn(async (i: { slotIdB64: string }) => {
			h.steps.push(`unwrap:${i.slotIdB64 === b64([...filled(16, 9)]) ? "arrived" : "other"}`);
			loaded = "group";
			return true;
		}),
		lock: vi.fn(async () => {
			h.locks++;
			h.steps.push("lock");
		}),
		generateSalt: vi.fn(async () => b64([...filled(16, 4)])),
		generateSlotId: vi.fn(async () => b64([...filled(16, 4)])),
		encryptEntry: vi.fn(async () => ({
			ciphertext: `sealed-under-${loaded}`,
			iv: "i",
			wrappedDek: "w",
			dekIv: "d",
		})),
		encryptWithVek: vi.fn(async (plaintext: string) => {
			h.sealed.push(plaintext);
			h.steps.push(`seal:${loaded}`);
			return { iv: b64([...filled(12, 3)]), ciphertext: b64([...filled(32, SEALED)]) };
		}),
		decryptWithVek: vi.fn(async (_iv: string, ct: string) => {
			const tag = atob(ct).charCodeAt(0);
			if (tag === OWN && loaded === "own") return JSON.stringify(ownPayload);
			if (tag === ARRIVED && loaded === "group" && !over.arrivedUnreadable) {
				return JSON.stringify(groupPayload);
			}
			if (tag === SEALED && loaded === "group") return h.sealed.at(-1) as string;
			throw new Error("aead::Error");
		}),
		decryptEntries: vi.fn(async (ps: { ciphertext: string }[]) => {
			h.steps.push(`decrypt-entries:${loaded}`);
			return ps.map(() => JSON.stringify({ type: "note", name: "n" }));
		}),
	};
	const shell = {
		setActiveVault: vi.fn(async () => {}),
		getActiveVault: vi.fn(async () => "v1"),
		flushPendingCornerCapture: vi.fn(async () => {}),
		stopSyncSpike: vi.fn(async () => {
			h.steps.push("stop-sync");
		}),
		syncNow: vi.fn(async () => {
			h.steps.push("sync-now");
		}),
		syncDevicePublicKey: vi.fn(async () => "cHVi"),
		onSyncEvent: vi.fn((cb: (e: unknown) => void) => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		}),
		startEnrollJoin: vi.fn(async () => {
			h.steps.push("handshake");
			if (over.silentJoin) return;
			if (h.meta["sync.group:v1"]) h.steps.push("old-group-still-stored");
			if (h.meta["sync.held:v1"]) h.steps.push("held-on-disk");
			queueMicrotask(() => {
				for (const cb of [...listeners]) {
					cb(
						over.joinError
							? { kind: "join-error", message: over.joinError }
							: {
									kind: "joined",
									vaultBlobB64: b64([9]),
									roster: { devices: [], revoked: [] },
								},
					);
				}
			});
		}),
	};
	h.platform = {
		storage,
		crypto,
		autofill: { clearIndex: vi.fn(async () => {}), setIndex: vi.fn(async () => {}) },
		shell,
		clipboard: {},
	} as unknown as Platform;
	return h;
}

async function actions(h: Harness) {
	const get = mountVaultActions(h.platform);
	await act(async () => {});
	return get;
}

async function codeFor(was: string[]) {
	return encodePairingCode({
		v: 1,
		groupKey: NEW_GROUP,
		inviterPub: "cHVi",
		psk: "cHNr",
		relay: "wss://relay.example",
		was,
	});
}

const lastSealed = (h: Harness) =>
	JSON.parse(h.sealed.at(-1) as string) as {
		entries: { id: string; ciphertext: string }[];
	};

describe("pairAgain", () => {
	it("re-seals this vault's own changes under the group's key and merges them in, in one write", async () => {
		const h = makePlatform();
		const get = await actions(h);
		const code = await codeFor([await groupFingerprint(OLD_GROUP)]);
		h.steps.length = 0;

		await act(async () => {
			await get().pairAgain(code, "hunter2");
		});

		// Read under its own key BEFORE the group's vault arrives; sealed only once it is loaded.
		expect(h.steps.indexOf("decrypt-entries:own")).toBeGreaterThanOrEqual(0);
		expect(h.steps.indexOf("decrypt-entries:own")).toBeLessThan(h.steps.indexOf("handshake"));
		expect(h.steps.indexOf("handshake")).toBeLessThan(h.steps.indexOf("unwrap:arrived"));
		expect(h.steps.indexOf("unwrap:arrived")).toBeLessThan(h.steps.indexOf("seal:group"));
		expect(h.writes).toBe(1);

		const merged = lastSealed(h);
		expect(merged.entries.map((e) => e.id).sort()).toEqual(["mine", "theirs"]);
		expect(merged.entries.find((e) => e.id === "mine")?.ciphertext).toBe("sealed-under-group");
		// The group's slots: this device's new password slot and the group's emergency code.
		expect(encoded.at(-1)?.slots.map((s) => s.slotId[0])).toEqual([9]);
	});

	// A key load starts a host's sync with whatever group is stored: it must find none meanwhile,
	// or the old group's devices could merge into the vault as it changes key.
	it("keeps the old group out of storage while the key changes", async () => {
		const h = makePlatform();
		const get = await actions(h);
		await act(async () => {
			await get().pairAgain(await codeFor([await groupFingerprint(OLD_GROUP)]), "hunter2");
		});
		expect(h.steps).toContain("handshake");
		expect(h.steps).not.toContain("old-group-still-stored");
	});

	it("takes its place in the group and syncs from there", async () => {
		const h = makePlatform();
		const get = await actions(h);
		const code = await codeFor([await groupFingerprint(OLD_GROUP)]);
		h.steps.length = 0;

		await act(async () => {
			await get().pairAgain(code, "hunter2");
		});

		expect((h.meta["sync.group:v1"] as { groupKey: string }).groupKey).toBe(NEW_GROUP);
		expect(h.steps.indexOf("write")).toBeLessThan(h.steps.indexOf("set:sync.group:v1"));
		// Only the password exchange proves the inviter knows the password; a slot check replays.
		expect(h.platform.shell.startEnrollJoin).toHaveBeenCalledWith(
			expect.objectContaining({ requirePasswordExchange: true }),
		);
		expect(h.steps.at(-1)).toBe("sync-now");
		expect(h.locks).toBe(0);
	});

	// A vault that itself rotated earlier knows the group it left; that is the same vault too.
	it("takes a code from a group that replaced one this vault left", async () => {
		const left = await groupFingerprint("ZWFybGllcg==");
		const h = makePlatform({
			group: null,
			ownSettings: { "vault.formerGroups": { hlc: stamp(1, "phone"), value: [left] } },
		});
		const get = await actions(h);
		await act(async () => {
			await get().pairAgain(await codeFor([left]), "hunter2");
		});
		expect(h.writes).toBe(1);
	});

	it("refuses a code from another vault before touching anything", async () => {
		const h = makePlatform();
		const get = await actions(h);
		const code = await codeFor([await groupFingerprint("c29tZW9uZS1lbHNl")]);
		h.steps.length = 0;

		await act(async () => {
			await expect(get().pairAgain(code, "hunter2")).rejects.toThrow(/different vault/i);
		});
		expect(h.steps).toEqual([]);
	});

	it("refuses a code with no former groups, from a vault never rotated", async () => {
		const h = makePlatform();
		const get = await actions(h);
		h.steps.length = 0;
		await act(async () => {
			await expect(get().pairAgain(await codeFor([]), "hunter2")).rejects.toThrow(
				/different vault/i,
			);
		});
		expect(h.steps).toEqual([]);
	});

	it("refuses the wrong password before stopping sync", async () => {
		const h = makePlatform();
		(h.platform.crypto.verifyPasswordSlot as ReturnType<typeof vi.fn>).mockResolvedValue(false);
		const get = await actions(h);
		const code = await codeFor([await groupFingerprint(OLD_GROUP)]);
		h.steps.length = 0;
		await act(async () => {
			await expect(get().pairAgain(code, "nope")).rejects.toThrow(/incorrect/i);
		});
		expect(h.steps).not.toContain("stop-sync");
	});

	// The other device said no, or the code ran out: nothing arrived, so nothing changed here, and
	// this vault goes back to syncing with the group it was in.
	it("leaves the vault as it was when the join fails, and resumes its old sync", async () => {
		const h = makePlatform({ joinError: "Your other device didn't confirm this pairing." });
		const get = await actions(h);
		const code = await codeFor([await groupFingerprint(OLD_GROUP)]);
		h.steps.length = 0;

		await act(async () => {
			await expect(get().pairAgain(code, "hunter2")).rejects.toThrow(/didn't confirm/i);
		});
		expect(h.writes).toBe(0);
		expect(h.locks).toBe(0);
		expect(h.steps).toContain("sync-now");
		expect((h.meta["sync.group:v1"] as { groupKey: string }).groupKey).toBe(OLD_GROUP);
		// The same device in it: the handshake's fresh id is dropped.
		expect(h.meta["sync.deviceId:v1"]).toBe("phone");
	});

	// The backup is the last save's until this flow writes: restoring before then would lose it.
	it("restores nothing when it fails before writing, and goes back into its group", async () => {
		const h = makePlatform({ arrivedUnreadable: true });
		const get = await actions(h);
		const code = await codeFor([await groupFingerprint(OLD_GROUP)]);
		await act(async () => {
			await expect(get().pairAgain(code, "hunter2")).rejects.toThrow(/nothing was changed/i);
		});
		expect(h.writes).toBe(0);
		expect(h.steps).not.toContain("restore");
		expect(h.locks).toBe(1);
		expect((h.meta["sync.group:v1"] as { groupKey: string }).groupKey).toBe(OLD_GROUP);
		expect(h.meta["sync.held:v1"]).toBeUndefined();
	});

	// The old group would hear from a vault under the new key: the lost device is in it.
	it("stays out of the old group when a write can't be undone", async () => {
		const h = makePlatform({ failVerify: true, restoreFails: true });
		const get = await actions(h);
		const code = await codeFor([await groupFingerprint(OLD_GROUP)]);
		await act(async () => {
			await expect(get().pairAgain(code, "hunter2")).rejects.toThrow(/nothing was changed/i);
		});
		expect(h.meta["sync.group:v1"]).toBeUndefined();
		expect(h.meta["sync.held:v1"]).toBeDefined();
	});

	// A window closed mid-way must not take the group with it.
	it("keeps the held group on disk while the key changes, and lets it go once paired", async () => {
		const h = makePlatform();
		const get = await actions(h);
		await act(async () => {
			await get().pairAgain(await codeFor([await groupFingerprint(OLD_GROUP)]), "hunter2");
		});
		expect(h.steps).toContain("held-on-disk");
		expect(h.meta["sync.held:v1"]).toBeUndefined();
	});

	// A stale code or an unreachable relay: the host never says anything, and Pair again holds the
	// vault's write lock while it waits. It gives up, and the vault goes back into its group.
	it("gives up on a join nobody answers, and goes back into its group", async () => {
		const h = makePlatform({ silentJoin: true });
		const get = await actions(h);
		const code = await codeFor([await groupFingerprint(OLD_GROUP)]);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			let failure: unknown;
			const pairing = get()
				.pairAgain(code, "hunter2")
				.catch((e: unknown) => {
					failure = e;
				});
			await vi.waitFor(() => expect(h.steps).toContain("handshake"));
			await vi.advanceTimersByTimeAsync(6 * 60_000);
			await pairing;
			expect(String(failure)).toMatch(/didn't answer/);
		} finally {
			vi.useRealTimers();
		}
		expect(h.writes).toBe(0);
		expect(h.steps).toContain("stop-sync");
		expect((h.meta["sync.group:v1"] as { groupKey: string }).groupKey).toBe(OLD_GROUP);
	});

	// Past the handshake the group's key may be loaded: a failure restores the file and locks, so
	// the next unlock loads this vault's own key again.
	it("restores and locks when the merged vault doesn't verify", async () => {
		const h = makePlatform({ failVerify: true });
		const get = await actions(h);
		const code = await codeFor([await groupFingerprint(OLD_GROUP)]);

		await act(async () => {
			await expect(get().pairAgain(code, "hunter2")).rejects.toThrow(/nothing was changed/i);
		});
		expect(h.steps).toContain("restore");
		expect(h.locks).toBe(1);
		expect((h.meta["sync.group:v1"] as { groupKey: string }).groupKey).toBe(OLD_GROUP);
	});
});

describe("joining with a code for a vault here whose key was changed", () => {
	it("pairs the open vault again instead of adding a new one", async () => {
		const h = makePlatform();
		const get = await actions(h);
		const code = await codeFor([await groupFingerprint(OLD_GROUP)]);

		let opened = "";
		await act(async () => {
			opened = await get().startJoin(code, { kind: "password", password: "hunter2" });
		});
		expect(opened).toBe("v1");
		expect((h.meta[VAULT_REGISTRY_KEY] as { vaults: unknown[] }).vaults).toHaveLength(1);
		expect(h.writes).toBe(1);
	});

	it("names the vault to open when it isn't the one open", async () => {
		const h = makePlatform();
		(h.platform.crypto.isLocked as ReturnType<typeof vi.fn>).mockResolvedValue(true);
		const get = await actions(h);
		const code = await codeFor([await groupFingerprint(OLD_GROUP)]);
		await act(async () => {
			await expect(
				get().startJoin(code, { kind: "password", password: "hunter2" }),
			).rejects.toThrow(/Pair again in Settings/);
		});
		expect(h.writes).toBe(0);
	});
});

describe("a key change cut short", () => {
	// Its window closed with the group held. The key never changed, so the next unlock puts it back.
	it("goes back into its group at the next unlock when the key never changed", async () => {
		const h = makePlatform({ group: null });
		const slotId = b64([...filled(16, 1)]);
		h.meta["sync.held:v1"] = {
			items: [["sync.group", { groupKey: OLD_GROUP, roster: {} }]],
			slotId,
		};
		(h.platform.crypto as unknown as { unwrapVekPassword: unknown }).unwrapVekPassword = vi.fn(
			async () => true,
		);
		const get = await actions(h);
		await act(async () => {
			await get().unlock("hunter2");
		});
		expect((h.meta["sync.group:v1"] as { groupKey: string }).groupKey).toBe(OLD_GROUP);
		expect(h.meta["sync.held:v1"]).toBeUndefined();
	});

	it("lets the group go when the key did change", async () => {
		const h = makePlatform({ group: null });
		h.meta["sync.held:v1"] = {
			items: [["sync.group", { groupKey: OLD_GROUP, roster: {} }]],
			slotId: b64([...filled(16, 8)]),
		};
		(h.platform.crypto as unknown as { unwrapVekPassword: unknown }).unwrapVekPassword = vi.fn(
			async () => true,
		);
		const get = await actions(h);
		await act(async () => {
			await get().unlock("hunter2");
		});
		expect(h.meta["sync.group:v1"]).toBeUndefined();
		expect(h.meta["sync.held:v1"]).toBeUndefined();
	});
});
