/** @vitest-environment happy-dom */
import { act, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Platform } from "../context/PlatformContext";
import { groupFingerprint } from "../sync/former-groups";
import { mountVaultActions } from "../test/vault-harness";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";

afterEach(cleanup);

// Rotating the vault key is the one operation here that can leave a vault nobody can open: the old
// key is replaced in memory, so anything not re-sealed before that becomes unreadable, and the
// slots and the entries have to end up in the SAME file. These pin the ordering and the rollback,
// which is where an unrecoverable bug would live rather than in the crypto itself.

const b64 = (n: number) => btoa(String.fromCharCode(...new Uint8Array(n).fill(7)));

// The on-disk byte layout is not under test; routing and ordering are. Held in a module variable
// the mock reads, so each harness can seed the slots it wants.
let blobForRead: unknown = null;
/** Every blob written, before encoding, so a test can see which entries a write carried. */
const encoded: { entriesCiphertext: Uint8Array }[] = [];

vi.mock("../vault-format", async (importOriginal) => ({
	...(await importOriginal<typeof import("../vault-format")>()),
	decodeVaultBlob: () => blobForRead,
	encodeVaultBlob: (blob: { entriesCiphertext: Uint8Array }) => {
		encoded.push(blob);
		return new Uint8Array([1, 2, 3]);
	},
}));
const ceremony = vi.hoisted(() => ({ create: null as null | (() => Promise<unknown>) }));
vi.mock("../vault/webauthn-ceremony", async (importOriginal) => ({
	...(await importOriginal<typeof import("../vault/webauthn-ceremony")>()),
	createPrfCredential: () => ceremony.create?.(),
}));

interface Harness {
	platform: Platform;
	writes: number;
	restores: number;
	locks: number;
	rotated: number;
	/** Ordered log, so "sealed before written" is assertable rather than assumed. */
	steps: string[];
	/** Every outer payload sealed, in order. */
	sealed: string[];
}

function makePlatform(
	over: {
		failVerify?: boolean;
		failWrite?: boolean;
		payload?: object;
		failReload?: boolean;
		/** The vault's sync group key, when it is in one. */
		group?: string;
		/** Whether an attachment opens, given its record, once the key has been rotated or not. */
		fileOpens?: (record: { wrappedFek: string }, rotated: boolean) => boolean;
		/** What moving each attachment's key to the new one returns, in order. */
		movedKeys?: ({ wrappedFek: string; fekIv: string } | null)[] | null;
		/** Biometric unlock is armed for the vault. */
		biometric?: boolean;
		restoreFails?: boolean;
	} = {},
): Harness {
	const h: Harness = {
		platform: null as unknown as Platform,
		writes: 0,
		restores: 0,
		locks: 0,
		rotated: 0,
		steps: [],
		sealed: [],
	};
	const registry = { vaults: [{ id: "v1", label: "", createdAt: 1 }] };
	const meta: Record<string, unknown> = over.group
		? { "sync.group:v1": { groupKey: over.group, roster: {} }, "sync.admission:v1": { key: "k" } }
		: {};
	// A blob with one password slot and some entries ciphertext, which is all rotation reads.
	const blob = {
		slots: [
			{
				kind: 1,
				slotId: new Uint8Array(16).fill(1),
				salt: new Uint8Array(16).fill(2),
				verifier: new Uint8Array(32).fill(3),
				wrapIv: new Uint8Array(12).fill(4),
				wrappedVek: new Uint8Array(48).fill(5),
			},
		],
		entriesIv: new Uint8Array(12).fill(6),
		entriesCiphertext: new Uint8Array(32).fill(7),
	};
	const storage = {
		hasVaultHandle: vi.fn(async () => true),
		getMeta: vi.fn(async (k: string) => (k === VAULT_REGISTRY_KEY ? registry : meta[k])),
		setMeta: vi.fn(async (k: string, v: unknown) => {
			meta[k] = v;
			h.steps.push(`set:${k}`);
		}),
		removeMeta: vi.fn(async (k: string) => {
			delete meta[k];
			h.steps.push(`remove:${k}`);
		}),
		readVaultBlob: vi.fn(async () => new Uint8Array([1])),
		writeVaultBlob: vi.fn(async () => {
			h.writes++;
			h.steps.push("write");
			if (over.failWrite) throw new Error("disk full");
		}),
		restoreVaultFromBackup: vi.fn(async () => {
			h.restores++;
			h.steps.push("restore");
			if (over.restoreFails) throw new Error("disk full");
			return true;
		}),
	};
	const crypto = {
		isLocked: vi.fn(async () => false),
		onExternalLock: vi.fn(() => () => {}),
		onExternalChange: vi.fn(() => () => {}),
		// The same call verifies the password up front AND the slot after writing, so failing it
		// outright would never get as far as a write. Pass the pre-flight, fail the post-write one.
		verifyPasswordSlot: vi.fn(async () => {
			if (!over.failVerify) return true;
			return !h.steps.includes("write");
		}),
		rotateVek: vi.fn(async () => {
			h.rotated++;
			h.steps.push("rotate");
			return b64(32);
		}),
		lock: vi.fn(async () => {
			h.locks++;
			h.steps.push("lock");
		}),
		generateSalt: vi.fn(async () => b64(16)),
		generateSlotId: vi.fn(async () => b64(16)),
		wrapVekWebauthn: vi.fn(async () => ({
			verifier: b64(32),
			wrapIv: b64(12),
			wrappedVek: b64(48),
		})),
		wrapVekPassword: vi.fn(async () => ({
			verifier: b64(32),
			wrapIv: b64(12),
			wrappedVek: b64(48),
		})),
		encryptEntry: vi.fn(async () => ({
			ciphertext: h.rotated ? "sealed-under-new-key" : b64(16),
			iv: b64(12),
			wrappedDek: b64(48),
			dekIv: b64(12),
		})),
		encryptWithVek: vi.fn(async (plaintext: string) => {
			h.sealed.push(plaintext);
			h.steps.push("seal");
			return { iv: b64(12), ciphertext: b64(32) };
		}),
		decryptWithVek: vi.fn(async () => {
			// After a verified write, the reload that follows fails once: a display problem, not a
			// rollback. Only once, since a save reads the disk to merge into it, and a vault that can
			// never be read again is a different failure (a save then refuses to write blind).
			if (over.failReload && h.steps.includes("verified") && !h.steps.includes("reload-failed")) {
				h.steps.push("reload-failed");
				throw new Error("reload failed");
			}
			if (h.steps.includes("write")) h.steps.push("verified");
			return JSON.stringify(over.payload ?? { entries: [], tombstones: [] });
		}),
		openVaultBackup: vi.fn(async (input: { files: unknown[]; file: { slotId: string } }) => {
			h.steps.push(`move-file-keys:${input.file.slotId}`);
			if (over.movedKeys === null) return null;
			return { entries: [], files: over.movedKeys ?? input.files.map(() => null) };
		}),
		decryptEntries: vi.fn(async (ps: { ciphertext: string }[]) => {
			h.steps.push(`decrypt:${ps.map((p) => p.ciphertext).join(",")}`);
			return ps.map(() => JSON.stringify({ type: "note", name: "n" }));
		}),
	};
	h.platform = {
		storage,
		crypto,
		autofill: { clearIndex: vi.fn(async () => {}), setIndex: vi.fn(async () => {}) },
		shell: {
			setActiveVault: vi.fn(async () => {}),
			getActiveVault: vi.fn(async () => "v1"),
			flushPendingCornerCapture: vi.fn(async () => {}),
			stopSyncSpike: vi.fn(async () => {
				h.steps.push("stop-sync");
			}),
		},
		clipboard: {},
		...(over.biometric
			? {
					biometric: {
						isAvailable: async () => true,
						isEnabled: async () => !h.steps.includes("biometric-off"),
						disable: async () => {
							h.steps.push("biometric-off");
						},
					},
				}
			: {}),
		...(over.fileOpens
			? {
					files: {
						forVault: () => ({
							sealer: {
								describe: async (record: { wrappedFek: string }) => {
									if (!over.fileOpens?.(record, h.rotated > 0)) throw new Error("won't open");
									return { name: "f", mime: "text/plain", size: 1 };
								},
							},
						}),
					},
				}
			: {}),
	} as unknown as Platform;
	blobForRead = blob;
	return h;
}

async function actions(h: Harness) {
	const get = mountVaultActions(h.platform);
	await act(async () => {});
	return get;
}

describe("rotateSecret", () => {
	it("re-seals the entries BEFORE the single write, and writes once", async () => {
		// Order is the correctness argument: the new key exists only in memory, so the entries have
		// to be re-sealed under it and land in the same file as the new slots. Two writes would
		// leave a vault whose slots open with the new key and whose entries only open with the old,
		// with the backup already spent on the first.
		const h = makePlatform();
		const get = await actions(h);

		await act(async () => {
			await get()
				.rotateSecret("hunter2")
				.catch(() => {});
		});

		expect(h.rotated).toBe(1);
		expect(h.writes).toBe(1);
		expect(h.steps.indexOf("rotate")).toBeLessThan(h.steps.indexOf("seal"));
		expect(h.steps.indexOf("seal")).toBeLessThan(h.steps.indexOf("write"));
	});

	// Sibling versions are sealed under DEKs the old key wraps; once it is gone they can't be
	// opened to re-seal, so rotation has to read them first (docs/sync-conflicts.md).
	it("opens sibling versions before the old key goes", async () => {
		const stamp = { wall: 1, counter: 0, node: "n" };
		const env = (ciphertext: string) => ({
			id: "a",
			wrappedDek: "w",
			dekIv: "d",
			ciphertext,
			iv: "i",
			hlc: { ...stamp, wall: ciphertext === "shown" ? 2 : 1 },
			vv: { [ciphertext]: { ...stamp, wall: ciphertext === "shown" ? 2 : 1 } },
		});
		const h = makePlatform({
			payload: { entries: [env("shown")], tombstones: [], conflicts: [env("sibling")] },
		});
		const get = await actions(h);
		await act(async () => {
			await get()
				.rotateSecret("hunter2")
				.catch(() => {});
		});
		expect(h.steps).toContain("decrypt:sibling");
		expect(h.steps.indexOf("decrypt:sibling")).toBeLessThan(h.steps.indexOf("rotate"));
	});

	// The in-memory siblings are still sealed under the old key until a reload replaces them. If
	// that reload fails, the next write must not put the old-key envelopes back on disk.
	it("keeps the re-sealed siblings in memory even when the reload fails", async () => {
		const stamp = { wall: 1, counter: 0, node: "n" };
		const env = (ciphertext: string, wall: number) => ({
			id: "a",
			wrappedDek: "w",
			dekIv: "d",
			ciphertext,
			iv: "i",
			hlc: { ...stamp, wall },
			vv: { [ciphertext]: { ...stamp, wall } },
		});
		const h = makePlatform({
			payload: { entries: [env("shown", 2)], tombstones: [], conflicts: [env("sibling", 1)] },
			failReload: true,
		});
		const get = await actions(h);
		await act(async () => {
			await get().rotateSecret("hunter2");
		});
		await act(async () => {
			await get().addEntry({ type: "note", name: "after" });
		});
		const last = JSON.parse(h.sealed[h.sealed.length - 1] as string);
		expect(last.conflicts.map((c: { ciphertext: string }) => c.ciphertext)).toEqual([
			"sealed-under-new-key",
		]);
	});

	it("returns a fresh recovery code, because the old one can no longer work", async () => {
		const h = makePlatform();
		const get = await actions(h);

		let code = "";
		await act(async () => {
			code = await get().rotateSecret("hunter2");
		});

		expect(code.length).toBeGreaterThan(0);
	});

	// Sealed under the key that just went, it would never open again, and a vault whose own moves out
	// can't be read takes no moves in. Those entries simply stay where they are.
	it("drops what it had moving out to another vault, sealed under the old key", async () => {
		const h = makePlatform();
		const get = await actions(h);
		await act(async () => {
			await get().rotateSecret("hunter2");
		});
		expect(h.steps).toContain("remove:transfer.out:v1");
	});

	it("restores and locks when the written vault does not verify", async () => {
		// The dangerous failure: a file on disk that cannot be opened. Restoring is half of the
		// recovery; locking is the other half, because the key held in memory is the new one and
		// the restored file knows nothing about it.
		const h = makePlatform({ failVerify: true });
		const get = await actions(h);

		await act(async () => {
			await expect(get().rotateSecret("hunter2")).rejects.toThrow(/nothing was changed/i);
		});

		expect(h.restores).toBe(1);
		expect(h.locks).toBe(1);
	});

	it("restores when the write itself fails", async () => {
		const h = makePlatform({ failWrite: true });
		const get = await actions(h);

		await act(async () => {
			await expect(get().rotateSecret("hunter2")).rejects.toThrow(/nothing was changed/i);
		});

		expect(h.restores).toBe(1);
		expect(h.locks).toBe(1);
	});

	it("refuses a wrong password without touching the key", async () => {
		const h = makePlatform();
		h.platform.crypto.verifyPasswordSlot = vi.fn(async () => false);
		const get = await actions(h);

		await act(async () => {
			await expect(get().rotateSecret("wrong")).rejects.toThrow(/incorrect/i);
		});

		expect(h.rotated).toBe(0);
		expect(h.writes).toBe(0);
	});

	// The lost device is in the group: after a rotation nothing may reach it, entries or settings,
	// and the other devices need to know the vault they pair again with is this one.
	it("leaves the sync group, after stopping it, and remembers the group in the vault", async () => {
		const h = makePlatform({ group: "Z3JvdXAtYQ==" });
		const get = await actions(h);
		await act(async () => {
			await get().rotateSecret("hunter2");
		});
		// Out of the group before the key changes: a host that starts syncing meanwhile finds none.
		expect(h.steps).toContain("remove:sync.group:v1");
		expect(h.steps).toContain("remove:sync.admission:v1");
		expect(h.steps).toContain("stop-sync");
		expect(h.steps.indexOf("remove:sync.group:v1")).toBeLessThan(h.steps.indexOf("rotate"));
		expect(h.steps.indexOf("stop-sync")).toBeLessThan(h.steps.indexOf("rotate"));
		expect(h.steps).not.toContain("set:sync.group:v1");
		const sealed = JSON.parse(h.sealed.at(-1) as string) as {
			settings?: Record<string, { value: unknown }>;
		};
		expect(sealed.settings?.["vault.formerGroups"]?.value).toEqual([
			await groupFingerprint("Z3JvdXAtYQ=="),
		]);
	});

	// It holds the old key, which no longer opens anything.
	it("turns biometric unlock off once the new key is written", async () => {
		const h = makePlatform({ biometric: true });
		const get = await actions(h);
		await act(async () => {
			await get().rotateSecret("hunter2");
		});
		expect(h.steps.indexOf("write")).toBeLessThan(h.steps.indexOf("biometric-off"));
	});

	// The old group would hear from a vault under the new key: the lost device is in it.
	it("stays out of the old group when its write can't be undone", async () => {
		const h = makePlatform({ group: "Z3JvdXAtYQ==", failVerify: true, restoreFails: true });
		const get = await actions(h);
		await act(async () => {
			await expect(get().rotateSecret("hunter2")).rejects.toThrow(/nothing was changed/i);
		});
		expect(h.steps).not.toContain("set:sync.group:v1");
	});

	it("keeps the group it leaves on disk until the new key is written, then lets it go", async () => {
		const h = makePlatform({ group: "Z3JvdXAtYQ==" });
		const get = await actions(h);
		await act(async () => {
			await get().rotateSecret("hunter2");
		});
		expect(h.steps).toContain("set:sync.held:v1");
		expect(h.steps.indexOf("set:sync.held:v1")).toBeLessThan(h.steps.indexOf("rotate"));
		expect(h.steps.indexOf("write")).toBeLessThan(h.steps.lastIndexOf("remove:sync.held:v1"));
	});

	it("stays out of sync it isn't in", async () => {
		const h = makePlatform();
		const get = await actions(h);
		await act(async () => {
			await get().rotateSecret("hunter2");
		});
		expect(h.steps).not.toContain("stop-sync");
		expect(h.steps).not.toContain("remove:sync.group:v1");
		const sealed = JSON.parse(h.sealed.at(-1) as string) as { settings?: object };
		expect(sealed.settings).toBeUndefined();
	});

	// A failed rotation keeps the group: the vault on disk is the old one, still the group's.
	it("keeps the group when the rotation rolls back", async () => {
		const h = makePlatform({ group: "Z3JvdXAtYQ==", failVerify: true });
		const get = await actions(h);
		await act(async () => {
			await expect(get().rotateSecret("hunter2")).rejects.toThrow(/nothing was changed/i);
		});
		expect(h.steps.indexOf("restore")).toBeLessThan(h.steps.indexOf("set:sync.group:v1"));
		expect(h.steps).toContain("set:sync.admission:v1");
	});
});

describe("rotateSecret with attachments", () => {
	const file = (id: string, wrappedFek: string) => ({
		id,
		hlc: { wall: 1, counter: 0, node: "n" },
		entryId: "e",
		hash: "a".repeat(64),
		size: 10,
		wrappedFek,
		fekIv: "iv",
		noncePrefix: "np",
		metaBlob: "m",
		metaIv: "mi",
	});
	const vaultWith = (...files: ReturnType<typeof file>[]) => ({
		entries: [],
		tombstones: [],
		files,
	});
	/** A key opens under the old vault key if it is an "old" one, under the new if it was moved. */
	const opens = (r: { wrappedFek: string }, rotated: boolean) =>
		rotated ? r.wrappedFek.startsWith("moved") : r.wrappedFek.startsWith("old");

	// Each file's sealed bytes and name stay as they are; only its key is wrapped again.
	it("moves every attachment's key to the new vault key, from the old one's password slot", async () => {
		const h = makePlatform({
			payload: vaultWith(file("f1", "old-1"), file("f2", "old-2")),
			fileOpens: opens,
			movedKeys: [
				{ wrappedFek: "moved-1", fekIv: "iv-1" },
				{ wrappedFek: "moved-2", fekIv: "iv-2" },
			],
		});
		const get = await actions(h);
		await act(async () => {
			await get().rotateSecret("hunter2");
		});
		expect(h.steps.indexOf("rotate")).toBeLessThan(
			h.steps.findIndex((s) => s.startsWith("move-file-keys")),
		);
		// The old blob's password slot (slotId filled with 1s) is what opens the old key.
		expect(h.steps).toContain(
			`move-file-keys:${btoa(String.fromCharCode(...new Uint8Array(16).fill(1)))}`,
		);
		const sealed = JSON.parse(h.sealed.at(-1) as string) as {
			files: { id: string; wrappedFek: string; fekIv: string; metaBlob: string; hash: string }[];
		};
		expect(sealed.files.map((f) => [f.id, f.wrappedFek, f.fekIv])).toEqual([
			["f1", "moved-1", "iv-1"],
			["f2", "moved-2", "iv-2"],
		]);
		expect(sealed.files.every((f) => f.metaBlob === "m" && f.hash === "a".repeat(64))).toBe(true);
		expect(h.writes).toBe(1);
		expect(h.restores).toBe(0);
	});

	// One that already wouldn't open can't be lost further, and mustn't stop the rotation.
	it("carries an attachment that already wouldn't open as it was", async () => {
		const h = makePlatform({
			payload: vaultWith(file("f1", "old-1"), file("f2", "broken")),
			fileOpens: opens,
			movedKeys: [{ wrappedFek: "moved-1", fekIv: "iv-1" }, null],
		});
		const get = await actions(h);
		await act(async () => {
			await get().rotateSecret("hunter2");
		});
		const sealed = JSON.parse(h.sealed.at(-1) as string) as { files: { wrappedFek: string }[] };
		expect(sealed.files.map((f) => f.wrappedFek)).toEqual(["moved-1", "broken"]);
	});

	// The failure that matters: a file that opened before and wouldn't after is a lost file. Nothing
	// was written, so nothing is restored: the backup is the last save's, and putting it back would
	// lose that save.
	it("rolls back when an attachment that opened before wouldn't after", async () => {
		const h = makePlatform({
			payload: vaultWith(file("f1", "old-1")),
			fileOpens: opens,
			movedKeys: [{ wrappedFek: "wrong", fekIv: "iv-1" }],
		});
		const get = await actions(h);
		await act(async () => {
			await expect(get().rotateSecret("hunter2")).rejects.toThrow(/nothing was changed/i);
		});
		expect(h.writes).toBe(0);
		expect(h.restores).toBe(0);
		expect(h.locks).toBe(1);
	});

	it("rolls back when the old key won't open to move them", async () => {
		const h = makePlatform({
			payload: vaultWith(file("f1", "old-1")),
			fileOpens: opens,
			movedKeys: null,
		});
		const get = await actions(h);
		await act(async () => {
			await expect(get().rotateSecret("hunter2")).rejects.toThrow(/nothing was changed/i);
		});
		expect(h.writes).toBe(0);
		expect(h.restores).toBe(0);
		expect(h.locks).toBe(1);
	});

	// The view's copy of the manifest still holds the old keys until a reload; the next save must
	// not put them back.
	it("keeps the moved keys in memory even when the reload fails", async () => {
		const h = makePlatform({
			payload: vaultWith(file("f1", "old-1")),
			fileOpens: opens,
			movedKeys: [{ wrappedFek: "moved-1", fekIv: "iv-1" }],
			failReload: true,
		});
		const get = await actions(h);
		await act(async () => {
			await get().rotateSecret("hunter2");
		});
		await act(async () => {
			await get().addEntry({ type: "note", name: "after" });
		});
		const last = JSON.parse(h.sealed.at(-1) as string) as { files: { wrappedFek: string }[] };
		expect(last.files.map((f) => f.wrappedFek)).toEqual(["moved-1"]);
	});
});

// A write that starts from an earlier read must not put that read back over what another view or a
// sync saved meanwhile (docs/mailbox-service.md).
describe("writes that start from an earlier read", () => {
	/** The blob as it is after another writer saved an entry: other entries ciphertext. */
	const savedMeanwhile = () => ({
		...(blobForRead as object),
		entriesCiphertext: new Uint8Array(32).fill(9),
	});

	it("registering a security key keeps an entry saved during the ceremony", async () => {
		const h = makePlatform();
		const get = await actions(h);
		const later = savedMeanwhile();
		ceremony.create = async () => {
			blobForRead = later;
			return {
				credentialId: new Uint8Array(16).fill(1),
				salt: new Uint8Array(32).fill(2),
				hmacSecret: new Uint8Array(32).fill(3),
				synced: false,
			};
		};
		await act(async () => {
			await get().registerWebauthnKey("Key");
		});
		expect(encoded.at(-1)?.entriesCiphertext).toEqual(later.entriesCiphertext);
	});

	it("changing the password keeps an entry saved meanwhile", async () => {
		const h = makePlatform();
		const get = await actions(h);
		const later = savedMeanwhile();
		const wrap = h.platform.crypto.wrapVekPassword as unknown as ReturnType<typeof vi.fn>;
		wrap.mockImplementationOnce(async () => {
			blobForRead = later;
			return { verifier: b64(32), wrapIv: b64(12), wrappedVek: b64(48) };
		});
		await act(async () => {
			await get().changeMasterPassword("correct horse battery staple");
		});
		expect(encoded.at(-1)?.entriesCiphertext).toEqual(later.entriesCiphertext);
	});

	it("rotating the key keeps an entry saved meanwhile", async () => {
		const entry = (id: string, wall: number) => ({
			id,
			wrappedDek: "w",
			dekIv: "d",
			ciphertext: id,
			iv: "i",
			hlc: { wall, counter: 0, node: "n" },
		});
		const payload = { entries: [entry("x", 1)], tombstones: [] as unknown[] };
		const h = makePlatform({ payload });
		const get = await actions(h);
		// Another view saves y after this one loaded, and this one never reloads.
		payload.entries.push(entry("y", 2));
		await act(async () => {
			await get().rotateSecret("hunter2");
		});
		const sealed = JSON.parse(h.sealed.at(-1) as string) as { entries: { id: string }[] };
		expect(sealed.entries.map((e) => e.id).sort()).toEqual(["x", "y"]);
	});
});
