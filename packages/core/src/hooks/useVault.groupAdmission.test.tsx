/** @vitest-environment happy-dom */
import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SyncEvent } from "../adapters/shell";
import type { Platform } from "../context/PlatformContext";
import type { AdmissionRecord } from "../sync/admission";
import { canonicalLink, isBehind, trustedKeys, unionRecords } from "../sync/admission";
import { admissionStore, type WaitingDevice, waitingReason } from "../sync/admission-store";
import { encodePairingCode } from "../sync/enrollment";
import { withSyncGroupLock } from "../sync/group-lock";
import { activeDevices, mergeRosters, type RosterEntry, type RosterPayload } from "../sync/roster";
import { PER_VAULT_SYNC_KEYS } from "../sync/sync-keys";
import { mountVault } from "../test/vault-harness";
import { VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { AdmissionUnavailableError } from "./useSyncEnrollment";

afterEach(cleanup);

// The group admission key (docs/p2p-sync-revocation-hardening.md, "Group admission key"): derived
// whenever the master password is typed, so a device can check new devices by itself. The host's
// derive and sign are stubbed: the key is `adm-<password>` and a signature `sig-<password>`.

const SLOT_ID = new Uint8Array(16).fill(7);
const SLOT_ID_B64 = btoa(String.fromCharCode(...SLOT_ID));
const b64 = (n: number, fill: number) => btoa(String.fromCharCode(...new Uint8Array(n).fill(fill)));

// The written password slot: `pending` once encoded, `current` once the write lands.
const blob = vi.hoisted(() => ({
	current: new Uint8Array(16).fill(7) as Uint8Array,
	pending: null as Uint8Array | null,
}));

vi.mock("../vault-format", async (importOriginal) => ({
	...(await importOriginal<typeof import("../vault-format")>()),
	decodeVaultBlob: () => ({
		slots: [
			{
				kind: 0x01,
				slotId: blob.current,
				salt: new Uint8Array(16).fill(9),
				verifier: new Uint8Array(32),
				wrapIv: new Uint8Array(12),
				wrappedVek: new Uint8Array(32),
			},
		],
		entriesIv: new Uint8Array(12),
		entriesCiphertext: new Uint8Array(0),
	}),
	encodeVaultBlob: (b: { slots: Array<{ kind: number; slotId: Uint8Array }> }) => {
		blob.pending = b.slots.find((x) => x.kind === 0x01)?.slotId ?? null;
		return new Uint8Array([1, 2, 3]);
	},
}));

const OWN_PUB = "b3duLXB1Yg==";
const own: RosterEntry = {
	id: "device-1",
	publicKey: OWN_PUB,
	label: "This device",
	addedAt: 1,
	hlc: { wall: 1000, counter: 0, node: "device-1" },
	sigKey: "b2xkLWtleQ==",
	sig: "b2xkLXNpZw==",
};
const peer: RosterEntry = {
	id: "device-2",
	publicKey: "cGVlci1wdWI=",
	label: "Phone",
	addedAt: 2,
	hlc: { wall: 1001, counter: 0, node: "device-2" },
};

function makePlatform(group: { groupKey: string; roster: RosterPayload } | null) {
	blob.current = new Uint8Array(16).fill(7);
	blob.pending = null;
	const failWrites = { value: false };
	/** Fails the next write of the stored group, once. */
	const failGroupWrite = { value: false };
	/** Holds the next write of the stored group until this resolves, once. */
	const holdGroupWrite: { value: Promise<void> | null } = { value: null };
	let locked = true;
	const meta = new Map<string, unknown>([
		[VAULT_REGISTRY_KEY, { vaults: [{ id: "v1", label: "", createdAt: 1 }] }],
		["sync.deviceId:v1", "device-1"],
	]);
	if (group) meta.set("sync.group:v1", group);
	const syncAdmissionPublicKey = vi.fn(async (password: string) => `adm-${password}`);
	const syncAdmissionSign = vi.fn(async (password: string) => `sig-${password}`);
	const syncDevicePublicKey = vi.fn(async () => OWN_PUB);
	let listener: ((ev: SyncEvent) => void) | null = null;
	const joinAnswer: { event: SyncEvent | null } = { event: null };
	const startEnrollJoin = vi.fn(async () => {
		if (joinAnswer.event) listener?.(joinAnswer.event);
	});
	const platform = {
		target: "chromium",
		storage: {
			getMeta: async (k: string) => structuredClone(meta.get(k)),
			setMeta: async (k: string, v: unknown) => {
				if (failGroupWrite.value && k === "sync.group:v1") {
					failGroupWrite.value = false;
					throw new Error("disk full");
				}
				const hold = k === "sync.group:v1" ? holdGroupWrite.value : null;
				holdGroupWrite.value = k === "sync.group:v1" ? null : holdGroupWrite.value;
				const value = structuredClone(v);
				await hold;
				meta.set(k, value);
			},
			removeMeta: async (k: string) => void meta.delete(k),
			hasVault: async () => true,
			readVaultBlob: async () => new Uint8Array([1]),
			writeVaultBlob: async () => {
				if (failWrites.value) throw new Error("disk full");
				if (blob.pending) blob.current = blob.pending;
			},
			restoreVaultFromBackup: async () => false,
		},
		crypto: {
			isLocked: async () => locked,
			onExternalLock: () => () => {},
			onExternalChange: () => () => {},
			unwrapVekPassword: async (i: { password: string }) => {
				locked = !i.password.startsWith("master");
				return !locked;
			},
			decryptEntries: async () => [],
			lock: async () => {
				locked = true;
			},
			generateSalt: async () => b64(16, 9),
			generateSlotId: async () => b64(16, 8),
			wrapVekPassword: async () => ({
				verifier: b64(32, 1),
				wrapIv: b64(12, 1),
				wrappedVek: b64(48, 1),
			}),
			verifyPasswordSlot: async () => true,
		},
		autofill: { clearIndex: async () => {}, setIndex: async () => {} },
		shell: {
			setActiveVault: async () => {},
			onSyncStatus: () => () => {},
			flushPendingCornerCapture: async () => false,
			syncDevicePublicKey,
			syncSigningPublicKey: async () => "bmV3LWtleQ==",
			signRoster: async () => "bmV3LXNpZw==",
			syncAdmissionPublicKey,
			syncAdmissionSign,
			startEnrollJoin,
			startEnrollInvite: vi.fn(async () => {}),
			stopSyncSpike: async () => {},
			syncRosterChanged: async () => {},
			onSyncEvent: (cb: (ev: SyncEvent) => void) => {
				listener = cb;
				return () => {
					listener = null;
				};
			},
		},
		clipboard: {},
	} as unknown as Platform;
	return {
		platform,
		failWrites,
		failGroupWrite,
		holdGroupWrite,
		meta,
		syncAdmissionPublicKey,
		syncAdmissionSign,
		syncDevicePublicKey,
		startEnrollJoin,
		joinAnswer,
	};
}

async function unlocked(
	group: { groupKey: string; roster: RosterPayload } | null,
	tweak: (platform: Platform) => void = () => {},
) {
	const p = makePlatform(group);
	tweak(p.platform);
	const vault = mountVault(p.platform);
	await waitFor(() => expect(vault.state().ready).toBe(true));
	await act(() => vault.actions().unlock("master"));
	await act(async () => {});
	await act(async () => {});
	return { ...p, ...vault };
}

/** Whether the group lock is free right now: a holder awaiting the caller keeps it. */
const lockNow = (): Promise<"free" | "held"> =>
	Promise.race([
		withSyncGroupLock(async () => "free" as const),
		new Promise<"held">((resolve) => setTimeout(() => resolve("held"), 0)),
	]);

/** `unlocked`, noting whether the group lock was free at each native call the lock mustn't wait on. */
async function unlockedWatchingLock(group: { groupKey: string; roster: RosterPayload }) {
	const calls: [string, "free" | "held"][] = [];
	const v = await unlocked(group, (platform) => {
		const shell = platform.shell as unknown as Record<string, (...a: unknown[]) => unknown>;
		for (const name of ["syncDevicePublicKey", "syncRosterChanged"]) {
			const real = shell[name] as (...a: unknown[]) => unknown;
			shell[name] = async (...a: unknown[]) => {
				calls.push([name, await lockNow()]);
				return real(...a);
			};
		}
	});
	await waitFor(() => expect(v.meta.get("sync.admission:v1")).toBeDefined());
	await act(async () => {});
	return { ...v, calls };
}

const records = (meta: Map<string, unknown>) =>
	((meta.get("sync.group:v1") as { roster: RosterPayload }).roster.records ??
		[]) as AdmissionRecord[];

describe("the group admission key", () => {
	it("a password unlock in a group derives the key and publishes this device's record", async () => {
		const { meta } = await unlocked({
			groupKey: "Z2s=",
			roster: { devices: [own, peer], revoked: [] },
		});
		await waitFor(() =>
			expect(meta.get("sync.admission:v1")).toEqual({
				slotId: SLOT_ID_B64,
				key: "adm-master",
				previous: [],
			}),
		);
		await waitFor(() => expect(records(meta)).toHaveLength(1));
		const [record] = records(meta);
		expect(record).toMatchObject({ kind: "admit", key: "adm-master", sig: "sig-master" });
		expect(record?.kind === "admit" && record.devices.map((d) => d.id)).toEqual(["device-1"]);
	});

	it("deriving and signing hold no lock the sync host waits on", async () => {
		// Argon2 and the host's signer are slow, and a native call can hang: the sync host's roster
		// merges and the devices it keeps waiting must not wait on them.
		let finish = () => {};
		const { meta } = await unlocked(
			{
				groupKey: "Z2s=",
				roster: { devices: [{ ...own, sigKey: undefined, sig: undefined }, peer], revoked: [] },
			},
			(platform) => {
				const shell = platform.shell as unknown as Record<string, unknown>;
				shell.signRoster = () =>
					new Promise<string>((resolve) => {
						finish = () => resolve("bmV3LXNpZw==");
					});
				shell.syncAdmissionPublicKey = () => new Promise<string>(() => {});
			},
		);
		let ran = false;
		await act(async () => {
			await withSyncGroupLock(async () => {
				ran = true;
			});
		});
		expect(ran).toBe(true);
		finish();
		await act(async () => {
			await withSyncGroupLock(async () => {});
		});
		expect(meta.get("sync.admission:v1")).toBeUndefined();
	});

	it("a second unlock under the same slot derives nothing", async () => {
		const v = await unlocked({ groupKey: "Z2s=", roster: { devices: [own, peer], revoked: [] } });
		await waitFor(() => expect(records(v.meta)).toHaveLength(1));
		await act(() => v.actions().lock());
		await act(() => v.actions().unlock("master"));
		await act(async () => {});
		expect(v.syncAdmissionPublicKey).toHaveBeenCalledTimes(1);
	});

	it("a vault that is not in a group derives nothing", async () => {
		const v = await unlocked(null);
		expect(v.syncAdmissionPublicKey).not.toHaveBeenCalled();
		expect(v.syncDevicePublicKey).not.toHaveBeenCalled();
	});

	it("reads this device's key and tells the host only outside the group lock", async () => {
		// Both are native calls on the desktop, a credential-store read and an IPC per browser link,
		// and the sync host waits on the lock.
		const { calls } = await unlockedWatchingLock({
			groupKey: "Z2s=",
			roster: { devices: [own, peer], revoked: [] },
		});
		expect(calls).toContainEqual(["syncDevicePublicKey", "free"]);
		expect(calls).toContainEqual(["syncRosterChanged", "free"]);
		expect(calls.filter(([, lock]) => lock === "held")).toEqual([]);
	});

	it("deriving the key drops the untrusted records it was holding", async () => {
		const junk: AdmissionRecord = {
			kind: "admit",
			key: "made-up",
			devices: [{ id: "device-2", publicKey: peer.publicKey, addedAt: 2 }],
			sig: "s",
		};
		const { meta } = await unlocked({
			groupKey: "Z2s=",
			roster: { devices: [own, peer], revoked: [], records: [junk] },
		});
		await waitFor(() =>
			expect(records(meta).map((r) => r.kind === "admit" && r.key)).toEqual(["adm-master"]),
		);
	});

	it("a password unlock keeps a member that only a record under another password keeps", async () => {
		// The desktop app paired again with the key the group once removed: a record under the
		// password of the device that let it in is all that keeps it. This device's password is another.
		const desktop: RosterEntry = { ...peer, id: "device-3" };
		const elsewhere: AdmissionRecord = {
			kind: "admit",
			key: "adm-other",
			devices: [{ id: desktop.id, publicKey: desktop.publicKey, addedAt: desktop.addedAt }],
			sig: "s",
		};
		const { meta } = await unlocked({
			groupKey: "Z2s=",
			roster: {
				devices: [own, desktop],
				revoked: [{ id: "device-2", hlc: { wall: 1, counter: 0, node: "device-1" } }],
				revokedKeys: [desktop.publicKey],
				records: [elsewhere],
			},
		});
		await waitFor(() => expect(meta.get("sync.admission:v1")).toBeDefined());
		await waitFor(() =>
			expect(records(meta).map((r) => r.kind === "admit" && r.key)).toEqual([
				"adm-master",
				"adm-other",
			]),
		);
		const roster = (meta.get("sync.group:v1") as { roster: RosterPayload }).roster;
		expect(activeDevices(roster).map((d) => d.id)).toEqual(["device-1", "device-3"]);
	});

	it("a device signing its entry for the first time is admitted with its signing key", async () => {
		const unsigned = { ...own, sigKey: undefined, sig: undefined };
		const { meta } = await unlocked({
			groupKey: "Z2s=",
			roster: { devices: [unsigned, peer], revoked: [] },
		});
		await waitFor(() => {
			const mine = records(meta).find((r) => r.kind === "admit" && r.key === "adm-master");
			expect(mine?.kind === "admit" && mine.devices[0]?.sigKey).toBe("bmV3LWtleQ==");
		});
	});

	it("a device that re-stamps its entry removes a legacy admission from it", async () => {
		const legacy = { ...own, sigKey: undefined, sig: undefined, admission: { by: "x", sig: "y" } };
		const { meta } = await unlocked({
			groupKey: "Z2s=",
			roster: { devices: [legacy, peer], revoked: [] },
		});
		await waitFor(() => {
			const stored = (meta.get("sync.group:v1") as { roster: RosterPayload }).roster.devices.find(
				(d) => d.publicKey === OWN_PUB,
			);
			expect(stored?.sig).toBe("bmV3LXNpZw==");
			expect(stored?.admission).toBeUndefined();
		});
	});

	it("deleting a vault removes its admission state and waiting list", () => {
		expect(PER_VAULT_SYNC_KEYS).toEqual(expect.arrayContaining(["sync.admission", "sync.waiting"]));
	});
});

const CODE = encodePairingCode({
	v: 1,
	groupKey: "Z3JvdXA=",
	inviterPub: "cHVi",
	psk: "cHNr",
	relay: "wss://relay.example",
});

describe("joining and inviting with the group key", () => {
	async function ready() {
		const p = makePlatform(null);
		const vault = mountVault(p.platform);
		await waitFor(() => expect(vault.state().ready).toBe(true));
		return { ...p, ...vault };
	}

	it("a joined device stores its key and its record", async () => {
		const v = await ready();
		v.joinAnswer.event = {
			kind: "joined",
			vaultBlobB64: btoa("vault"),
			roster: { devices: [peer], revoked: [] },
		};
		await act(() => v.actions().joinGroup(CODE, { kind: "password", password: "master" }));
		const calls = v.startEnrollJoin.mock.calls as unknown as Array<
			[{ ownRecord?: AdmissionRecord }]
		>;
		const sent = calls[0]?.[0];
		expect(sent?.ownRecord).toMatchObject({ kind: "admit", key: "adm-master", sig: "sig-master" });
		expect(v.meta.get("sync.admission:v1")).toEqual({
			slotId: SLOT_ID_B64,
			key: "adm-master",
			previous: [],
		});
		expect(records(v.meta).map((r) => r.kind === "admit" && r.key)).toEqual(["adm-master"]);
	});

	it("a failed join stores neither", async () => {
		const v = await ready();
		v.joinAnswer.event = { kind: "join-error", message: "nope" };
		await act(async () => {
			await expect(
				v.actions().joinGroup(CODE, { kind: "password", password: "master" }),
			).rejects.toThrow();
		});
		expect(v.meta.has("sync.admission:v1")).toBe(false);
		expect(v.meta.has("sync.group:v1")).toBe(false);
	});

	it("inviting without a way to check the joiner refuses before the code is shown", async () => {
		const v = await unlocked(
			{ groupKey: "Z2s=", roster: { devices: [own, peer], revoked: [] } },
			(p) => {
				delete (p.shell as { syncAdmissionSign?: unknown }).syncAdmissionSign;
			},
		);
		await act(async () => {
			await expect(
				v.actions().inviteDevice("wss://relay.example", undefined, "master"),
			).rejects.toBeInstanceOf(AdmissionUnavailableError);
		});
		expect(v.platform.shell.startEnrollInvite).not.toHaveBeenCalled();
	});

	it("an invite hands pairing the password in one Unicode form", async () => {
		const v = await unlocked({ groupKey: "Z2s=", roster: { devices: [own, peer], revoked: [] } });
		await waitFor(() => expect(v.meta.get("sync.admission:v1")).toBeDefined());
		await act(() =>
			v.actions().inviteDevice("wss://relay.example", undefined, "master-cafe\u0301"),
		);
		const invite = (
			v.platform.shell.startEnrollInvite as unknown as { mock: { calls: unknown[][] } }
		).mock.calls[0]?.[0] as { admission?: { password: string } };
		expect(invite.admission?.password).toBe("master-caf\u00e9");
	});

	it("a device on an old password refuses to invite", async () => {
		const moved: AdmissionRecord = {
			kind: "link",
			from: "adm-master",
			to: "adm-new",
			sig: `sig-${canonicalLink("adm-master", "adm-new")}`,
		};
		const v = await unlocked({
			groupKey: "Z2s=",
			roster: { devices: [own, peer], revoked: [], records: [moved] },
		});
		await act(async () => {
			await expect(
				v.actions().inviteDevice("wss://relay.example", undefined, "master"),
			).rejects.toThrow(/old master password/);
		});
	});
});

describe("changing the master password", () => {
	const NEW_SLOT_B64 = b64(16, 8);
	const tablet: RosterEntry = { ...peer, id: "device-3", publicKey: "dGFibGV0", label: "Tablet" };
	const admitted = (key: string, ...entries: RosterEntry[]): AdmissionRecord => ({
		kind: "admit",
		key,
		devices: entries.map((e) => ({
			id: e.id,
			publicKey: e.publicKey,
			...(e.sigKey ? { sigKey: e.sigKey } : {}),
			addedAt: e.addedAt,
		})),
		sig: "s",
	});

	async function changedSetup() {
		const v = await unlocked({
			groupKey: "Z2s=",
			roster: {
				devices: [own, peer, tablet],
				revoked: [],
				records: [admitted("adm-master", peer)],
			},
		});
		await waitFor(() => expect(v.meta.get("sync.admission:v1")).toBeDefined());
		return v;
	}

	async function changed(current: string | undefined) {
		const v = await unlocked({
			groupKey: "Z2s=",
			roster: {
				devices: [own, peer, tablet],
				revoked: [],
				records: [admitted("adm-master", peer)],
			},
		});
		await waitFor(() => expect(v.meta.get("sync.admission:v1")).toBeDefined());
		await act(() => v.actions().changeMasterPassword("master-2", current));
		return v;
	}

	it("changing the password publishes a link the old key signed", async () => {
		const v = await changed("master");
		expect(records(v.meta)).toContainEqual({
			kind: "link",
			from: "adm-master",
			to: "adm-master-2",
			sig: "sig-master",
		});
		expect(v.meta.get("sync.admission:v1")).toEqual({
			slotId: NEW_SLOT_B64,
			key: "adm-master-2",
			previous: ["adm-master"],
		});
	});

	it("devices admitted under the old key are admitted under the new one", async () => {
		const v = await changed("master");
		const mine = records(v.meta).find((r) => r.kind === "admit" && r.key === "adm-master-2");
		expect(mine?.kind === "admit" && mine.devices.map((d) => d.id).sort()).toEqual([
			"device-1",
			"device-2",
		]);
	});

	it("a device still on the old password trusts the new key, and one on the new doesn't trust the old", async () => {
		const v = await changed("master");
		expect(trustedKeys("adm-master", records(v.meta)).has("adm-master-2")).toBe(true);
		expect(trustedKeys("adm-master-2", records(v.meta)).has("adm-master")).toBe(false);
	});

	it("the same change on two devices makes one link", async () => {
		const one = await changed("master");
		const linksA = records(one.meta).filter((r) => r.kind === "link");
		cleanup();
		const two = await changed("master");
		const linksB = records(two.meta).filter((r) => r.kind === "link");
		expect(linksA).toEqual(linksB);
		expect(unionRecords(linksA, linksB)).toHaveLength(1);
	});

	it("a change with a recovery code publishes no link", async () => {
		const v = await changed(undefined);
		expect(records(v.meta).some((r) => r.kind === "link")).toBe(false);
		expect(records(v.meta).some((r) => r.kind === "admit" && r.key === "adm-master-2")).toBe(true);
	});

	it("a password change whose publish fails still succeeds, and the next unlock sends its link", async () => {
		const v = await changedSetup();
		v.failGroupWrite.value = true;
		await act(() => v.actions().changeMasterPassword("master-2", "master"));
		expect(records(v.meta).some((r) => r.kind === "link")).toBe(false);
		await act(() => v.actions().lock());
		await act(() => v.actions().unlock("master-2"));
		await waitFor(() =>
			expect(records(v.meta)).toContainEqual({
				kind: "link",
				from: "adm-master",
				to: "adm-master-2",
				sig: "sig-master",
			}),
		);
		expect(v.meta.get("sync.admission:v1")).not.toHaveProperty("pending");
	});

	it("a password change whose slot write fails publishes no link", async () => {
		const v = await unlocked({ groupKey: "Z2s=", roster: { devices: [own, peer], revoked: [] } });
		await waitFor(() => expect(v.meta.get("sync.admission:v1")).toBeDefined());
		v.failWrites.value = true;
		await act(async () => {
			await expect(v.actions().changeMasterPassword("master-2", "master")).rejects.toThrow();
		});
		expect(records(v.meta).some((r) => r.kind === "link")).toBe(false);
		expect(records(v.meta).some((r) => r.kind === "admit" && r.key === "adm-master-2")).toBe(false);
		// And this device goes on judging under the key it still has.
		expect(v.meta.get("sync.admission:v1")).toEqual({
			slotId: SLOT_ID_B64,
			key: "adm-master",
			previous: [],
		});
	});

	it("a failed slot write leaves the device on its old key", async () => {
		const v = await unlocked({ groupKey: "Z2s=", roster: { devices: [own, peer], revoked: [] } });
		await waitFor(() => expect(v.meta.get("sync.admission:v1")).toBeDefined());
		v.failWrites.value = true;
		await act(async () => {
			await expect(v.actions().changeMasterPassword("master-2", "master")).rejects.toThrow();
		});
		v.failWrites.value = false;
		await act(() => v.actions().lock());
		await act(() => v.actions().unlock("master"));
		await waitFor(() =>
			expect(v.meta.get("sync.admission:v1")).toMatchObject({
				slotId: SLOT_ID_B64,
				key: "adm-master",
			}),
		);
		const state = v.meta.get("sync.admission:v1") as { key: string; previous: string[] };
		expect(isBehind(state.key, records(v.meta), state.previous)).toBe(false);
	});
});

describe("devices waiting to be checked", () => {
	const tablet: RosterEntry = { ...peer, id: "device-3", publicKey: "dGFibGV0", label: "Tablet" };
	const recordFor = (key: string): AdmissionRecord => ({
		kind: "admit",
		key,
		devices: [{ id: tablet.id, publicKey: tablet.publicKey, addedAt: tablet.addedAt }],
		sig: "s",
	});
	async function withWaiting(key: string) {
		const p = makePlatform({ groupKey: "Z2s=", roster: { devices: [own, peer], revoked: [] } });
		p.meta.set("sync.waiting:v1", [{ entry: tablet, records: [recordFor(key)], at: Date.now() }]);
		const vault = mountVault(p.platform);
		await waitFor(() => expect(vault.state().ready).toBe(true));
		await act(() => vault.actions().unlock("master"));
		return { ...p, ...vault };
	}
	const rosterIds = (meta: Map<string, unknown>) =>
		(meta.get("sync.group:v1") as { roster: RosterPayload }).roster.devices.map((d) => d.id).sort();

	it("typing the password lets in a waiting device its key admits", async () => {
		const v = await withWaiting("adm-master");
		await waitFor(() => expect(rosterIds(v.meta)).toEqual(["device-1", "device-2", "device-3"]));
		expect(v.meta.get("sync.waiting:v1")).toEqual([]);
	});

	it("a waiting device stamped in the future isn't let in", async () => {
		const p = makePlatform({ groupKey: "Z2s=", roster: { devices: [own, peer], revoked: [] } });
		const future = {
			...tablet,
			hlc: { wall: Date.now() + 365 * 86_400_000, counter: 0, node: tablet.id },
		};
		p.meta.set("sync.waiting:v1", [
			{ entry: future, records: [recordFor("adm-master")], at: Date.now() },
		]);
		const v = { ...p, ...mountVault(p.platform) };
		await waitFor(() => expect(v.state().ready).toBe(true));
		await act(() => v.actions().unlock("master"));
		await waitFor(() => expect(v.meta.get("sync.admission:v1")).toBeDefined());
		await act(async () => {});
		expect(rosterIds(v.meta)).toEqual(["device-1", "device-2"]);
	});

	it("removing a waiting device forgets it, and no roster brings it back", async () => {
		const v = await withWaiting("adm-other");
		await waitFor(() => expect(v.meta.get("sync.admission:v1")).toBeDefined());
		await act(() => v.actions().removeWaitingDevice({ entry: tablet, introduced: false }));
		expect(v.meta.get("sync.waiting:v1")).toEqual([]);
		const { roster } = v.meta.get("sync.group:v1") as { roster: RosterPayload };
		expect(roster.revoked.map((t) => t.id)).toContain(tablet.id);
		expect(roster.revokedKeys).toEqual(expect.arrayContaining([tablet.publicKey]));
	});

	it("a waiting device admitted under another password stays, with the reason", async () => {
		const v = await withWaiting("adm-other");
		await waitFor(() => expect(v.meta.get("sync.admission:v1")).toBeDefined());
		await act(async () => {});
		expect(rosterIds(v.meta)).toEqual(["device-1", "device-2"]);
		const [waiting] = v.meta.get("sync.waiting:v1") as WaitingDevice[];
		const state = v.meta.get("sync.admission:v1") as { key: string };
		expect(waitingReason(waiting as WaitingDevice, state.key, records(v.meta))).toBe(
			"other_password",
		);
		expect(waitingReason(waiting as WaitingDevice, null, [])).toBe("no_key");
		expect(waitingReason({ ...(waiting as WaitingDevice), records: [] }, state.key, [])).toBe(
			"no_record",
		);
	});

	async function withIntroduced(key: string) {
		const p = makePlatform({ groupKey: "Z2s=", roster: { devices: [own, peer], revoked: [] } });
		p.meta.set("sync.waiting:v1", [
			{ entry: tablet, records: [recordFor(key)], at: Date.now(), introduced: true },
		]);
		const vault = mountVault(p.platform);
		await waitFor(() => expect(vault.state().ready).toBe(true));
		await act(() => vault.actions().unlock("master"));
		await waitFor(() => expect(p.meta.get("sync.admission:v1")).toBeDefined());
		await act(async () => {});
		return { ...p, ...vault };
	}

	it("typing the password doesn't let in a device that only introduced itself", async () => {
		const v = await withIntroduced("adm-master");
		expect(rosterIds(v.meta)).toEqual(["device-1", "device-2"]);
		expect((v.meta.get("sync.waiting:v1") as WaitingDevice[]).map((w) => w.entry.id)).toEqual([
			tablet.id,
		]);
	});

	it("the user lets it in, and only it", async () => {
		const v = await withIntroduced("adm-master");
		let ok = false;
		await act(async () => {
			ok = await v.actions().letInWaitingDevice(tablet);
		});
		expect(ok).toBe(true);
		expect(rosterIds(v.meta)).toEqual(["device-1", "device-2", "device-3"]);
		expect(v.meta.get("sync.waiting:v1")).toEqual([]);
		expect(records(v.meta)).toContainEqual(recordFor("adm-master"));
	});

	it("removing one that only introduced itself declines it here alone", async () => {
		// The devices a hearing surfaces are mostly the user's own: a removal in the roster would
		// evict that device from every member, on the word of the one device that didn't know it.
		const v = await withIntroduced("adm-master");
		const before = v.meta.get("sync.group:v1");
		await act(() => v.actions().removeWaitingDevice({ entry: tablet, introduced: true }));
		expect(v.meta.get("sync.group:v1")).toEqual(before);
		expect(v.meta.get("sync.introduced:v1")).toMatchObject({
			devices: [],
			declined: [{ key: tablet.publicKey }],
		});
	});

	it("removing a device that isn't waiting writes no removal", async () => {
		const v = await withWaiting("adm-other");
		await waitFor(() => expect(records(v.meta)).toHaveLength(1));
		const before = v.meta.get("sync.group:v1");
		const stranger = { ...tablet, id: "x".repeat(2 * 1024 * 1024) };
		await act(() => v.actions().removeWaitingDevice({ entry: stranger, introduced: false }));
		expect(v.meta.get("sync.group:v1")).toEqual(before);
	});

	it("letting it in doesn't undo a removal the sync host merged meanwhile", async () => {
		const v = await withIntroduced("adm-master");
		let release = () => {};
		v.holdGroupWrite.value = new Promise<void>((resolve) => {
			release = resolve;
		});
		let letIn: Promise<boolean> | undefined;
		act(() => {
			letIn = v.actions().letInWaitingDevice(tablet);
		});
		await waitFor(() => expect(v.holdGroupWrite.value).toBeNull());
		// The host merges a member's roster that removed the tablet, while Let in is writing.
		const merged = withSyncGroupLock(async () => {
			const group = v.meta.get("sync.group:v1") as { groupKey: string; roster: RosterPayload };
			const removal = {
				devices: [],
				revoked: [{ id: tablet.id, hlc: { wall: Date.now(), counter: 0, node: "device-2" } }],
				revokedKeys: [tablet.publicKey],
			};
			v.meta.set("sync.group:v1", { ...group, roster: mergeRosters(group.roster, removal) });
		});
		release();
		await act(async () => {
			await letIn;
			await merged;
		});
		const { roster } = v.meta.get("sync.group:v1") as { roster: RosterPayload };
		expect(roster.revoked.map((t) => t.id)).toContain(tablet.id);
		expect(activeDevices(roster).map((d) => d.id)).not.toContain(tablet.id);
	});

	it("lets in only the device the user saw: another under that id is refused", async () => {
		const v = await withIntroduced("adm-master");
		let ok = true;
		await act(async () => {
			ok = await v.actions().letInWaitingDevice({ ...tablet, publicKey: "pk-other" });
		});
		expect(ok).toBe(false);
		expect(rosterIds(v.meta)).toEqual(["device-1", "device-2"]);
	});

	it("removes only the device the user saw, as the kind it was shown as", async () => {
		const v = await withIntroduced("adm-master");
		const before = { group: v.meta.get("sync.group:v1"), waiting: v.meta.get("sync.waiting:v1") };
		let done = true;
		// Shown as one a member's roster named: Remove would have written a removal to every device.
		await act(async () => {
			done = await v.actions().removeWaitingDevice({ entry: tablet, introduced: false });
		});
		expect(done).toBe(false);
		await act(async () => {
			done = await v.actions().removeWaitingDevice({
				entry: { ...tablet, publicKey: "pk-other" },
				introduced: true,
			});
		});
		expect(done).toBe(false);
		expect(v.meta.get("sync.group:v1")).toEqual(before.group);
		expect(v.meta.get("sync.waiting:v1")).toEqual(before.waiting);
		expect(v.meta.get("sync.introduced:v1")).toBeUndefined();
	});

	it("typing the password drops the records one that introduced itself has under another key", async () => {
		// Kept while this device had no key, to check once it had one: anyone holding the group key can
		// sign such a record under a key it made up, and kept, it would hold a place for thirty days.
		const v = await withIntroduced("adm-other");
		const store = admissionStore(
			{ getMeta: async (k: string) => v.meta.get(k) as never, setMeta: async () => {} },
			(k) => `${k}:v1`,
		);
		const [w] = await store.waiting();
		expect(w?.entry.id).toBe(tablet.id);
		expect(w?.records).toEqual([]);
	});

	it("Let in and Remove tell the host only outside the group lock", async () => {
		const p = makePlatform({ groupKey: "Z2s=", roster: { devices: [own, peer], revoked: [] } });
		p.meta.set("sync.waiting:v1", [
			{ entry: tablet, records: [recordFor("adm-master")], at: Date.now(), introduced: true },
		]);
		const calls: ("free" | "held")[] = [];
		(p.platform.shell as unknown as Record<string, unknown>).syncRosterChanged = async () => {
			calls.push(await lockNow());
		};
		const v = { ...p, ...mountVault(p.platform) };
		await waitFor(() => expect(v.state().ready).toBe(true));
		await act(() => v.actions().unlock("master"));
		await waitFor(() => expect(v.meta.get("sync.admission:v1")).toBeDefined());
		await act(async () => {});
		await act(async () => {
			expect(await v.actions().letInWaitingDevice(tablet)).toBe(true);
		});
		await act(() => v.actions().removeDevice(tablet.id));
		const named = { ...tablet, id: "device-4", publicKey: "bmFtZWQ=" };
		v.meta.set("sync.waiting:v1", [{ entry: named, records: [], at: Date.now() }]);
		await act(async () => {
			expect(await v.actions().removeWaitingDevice({ entry: named, introduced: false })).toBe(true);
		});
		expect(calls.length).toBeGreaterThanOrEqual(3);
		expect(calls.filter((lock) => lock === "held")).toEqual([]);
	});

	it("letting in one no record this device trusts names changes nothing", async () => {
		const v = await withIntroduced("adm-other");
		let ok = true;
		await act(async () => {
			ok = await v.actions().letInWaitingDevice(tablet);
		});
		expect(ok).toBe(false);
		expect(rosterIds(v.meta)).toEqual(["device-1", "device-2"]);
	});
});
