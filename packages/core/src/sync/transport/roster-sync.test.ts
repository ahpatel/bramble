import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { identityWasm, peerPipe, rosterOf } from "../../test/transport-fakes";
import { decodeRoster, encodeRoster, type RosterEntry, type RosterPayload } from "..";
import type { AdmissionRecord } from "../admission";
import type { Channel } from "./channel";
import type { PeerSession } from "./mesh";
import { currentRoster } from "./peer-auth";
import type { MeshSession } from "./peer-session";
import {
	judgeIntroduction,
	judgeRosterEnvelope,
	type RosterSyncWasm,
	reapRevoked,
	reapStale,
	startRosterSync,
	verifyRosterEnvelope,
} from "./roster-sync";

const fakeChannel: Channel = { send: () => {}, recv: () => new Promise<string>(() => {}) };

/** A roster whose active devices carry the given public keys. */
const rosterWith = (pubkeys: string[]): RosterPayload => ({
	devices: pubkeys.map((pk, i) => ({
		id: `d${i}`,
		publicKey: pk,
		label: `d${i}`,
		addedAt: 0,
		hlc: { wall: i, counter: 0, node: `d${i}` },
	})),
	revoked: [],
});

describe("reapStale", () => {
	it("drops peers silent past the stale window and keeps fresh ones", () => {
		const now = 1_000_000;
		const staleClose = vi.fn();
		const freshClose = vi.fn();
		const peers = new Map([
			[
				"staleaaaa",
				{ channel: fakeChannel, sessionId: 1, lastSeen: now - 60_000, close: staleClose },
			],
			[
				"freshbbbb",
				{ channel: fakeChannel, sessionId: 2, lastSeen: now - 1_000, close: freshClose },
			],
		]);

		reapStale({ report: () => {} }, peers, now);

		expect(peers.has("staleaaaa")).toBe(false);
		expect(peers.has("freshbbbb")).toBe(true);
		expect(staleClose).toHaveBeenCalledOnce();
		expect(freshClose).not.toHaveBeenCalled();
	});
});

describe("currentRoster (revocation takes effect on a live session)", () => {
	it("reads the roster fresh from fetchLocalRoster, not the frozen snapshot", async () => {
		const stale = rosterWith(["revokedpk", "activepk"]);
		const fresh = rosterWith(["activepk"]); // revokedpk has since been removed
		const r = await currentRoster({
			roster: stale,
			fetchLocalRoster: async () => encodeRoster(fresh),
		});
		expect(r.devices.map((d) => d.publicKey)).toEqual(["activepk"]);
	});

	it("falls back to the initial snapshot when fetchLocalRoster is absent or unparseable", async () => {
		const snap = rosterWith(["snappk"]);
		expect(await currentRoster({ roster: snap })).toEqual(snap);
		expect(await currentRoster({ roster: snap, fetchLocalRoster: async () => "" })).toEqual(snap);
	});
});

describe("verifyRosterEnvelope (Item A: reject impersonation before merge)", () => {
	const entry = (id: string, sigKey?: string, sig?: string): RosterEntry => ({
		id,
		publicKey: `pk-${id}`,
		label: id,
		addedAt: 0,
		hlc: { wall: 1, counter: 0, node: id },
		...(sigKey ? { sigKey } : {}),
		...(sig ? { sig } : {}),
	});
	// Mock the host Ed25519 verdict: a sig of "valid" verifies, anything else fails.
	const wasm = {
		roster_verify: async (_p: string, _m: string, sig: string) => sig === "valid",
	} as unknown as RosterSyncWasm;
	const opts = (local: RosterPayload) => ({
		roster: local,
		fetchLocalRoster: async () => encodeRoster(local),
		wasm,
	});

	it("drops a gossiped entry that swaps a known signing device's key (impersonation)", async () => {
		const local: RosterPayload = { devices: [entry("laptop", "sk-laptop", "valid")], revoked: [] };
		const remote: RosterPayload = {
			devices: [entry("laptop", "sk-attacker", "valid")],
			revoked: [],
		};
		const out = await verifyRosterEnvelope(opts(local), encodeRoster(remote));
		expect(out).not.toBeNull();
		expect(decodeRoster(out as string).devices).toEqual([]);
	});

	it("keeps a valid same-key signed update", async () => {
		const local: RosterPayload = { devices: [entry("laptop", "sk-laptop", "valid")], revoked: [] };
		const remote: RosterPayload = { devices: [entry("laptop", "sk-laptop", "valid")], revoked: [] };
		const out = await verifyRosterEnvelope(opts(local), encodeRoster(remote));
		expect(decodeRoster(out as string).devices.map((d) => d.id)).toEqual(["laptop"]);
	});

	it("returns null on an unparseable roster", async () => {
		expect(await verifyRosterEnvelope(opts(rosterWith([])), "not json")).toBeNull();
	});
});

describe("judgeRosterEnvelope (the group admission key)", () => {
	const entry = (id: string, wall = 5): RosterEntry => ({
		id,
		publicKey: `pk-${id}`,
		label: id,
		addedAt: 1,
		hlc: { wall, counter: 0, node: id },
		sigKey: `sk-${id}`,
		sig: "valid",
	});
	const admit = (key: string, sig: string, ...entries: RosterEntry[]): AdmissionRecord => ({
		kind: "admit",
		key,
		devices: entries.map((e) => ({
			id: e.id,
			publicKey: e.publicKey,
			sigKey: e.sigKey,
			addedAt: e.addedAt,
		})),
		sig,
	});
	const wasm = {
		roster_verify: async (_p: string, _m: string, sig: string) => sig === "valid",
	} as unknown as RosterSyncWasm;
	const laptop = entry("laptop", 1);
	const local: RosterPayload = { devices: [laptop], revoked: [] };
	const state = (key: string | null) =>
		key === null ? null : { slotId: "s", key, previous: [] as string[] };
	const judge = (
		remote: RosterPayload,
		own: string | null,
		require: { signatures?: boolean; admission?: boolean } = {},
		host = wasm,
	) =>
		judgeRosterEnvelope(
			{ roster: local, wasm: host, fetchAdmission: async () => state(own) },
			encodeRoster(remote),
			local,
			require,
		);
	const devicesOf = (json: string) =>
		decodeRoster(json)
			.devices.map((d) => d.id)
			.sort();
	const on = { admission: true };

	it("a known device on a revoked key whose record this device doesn't keep waits instead of vanishing", async () => {
		const readded = entry("readded");
		const here: RosterPayload = { devices: [laptop, readded], revoked: [] };
		const record = admit("K9", "valid", readded);
		const remote: RosterPayload = {
			devices: [laptop],
			revoked: [],
			revokedKeys: [readded.publicKey],
			records: [record],
		};
		const judged = await judgeRosterEnvelope(
			{ roster: here, wasm, fetchAdmission: async () => state("K1") },
			encodeRoster(remote),
			here,
		);
		expect(judged?.waiting.map((w) => [w.entry.id, w.records])).toEqual([["readded", [record]]]);
	});

	it("one on a revoked key that no record names waits too, as one an older version added", async () => {
		const readded = entry("readded");
		const here: RosterPayload = { devices: [laptop, readded], revoked: [] };
		const remote: RosterPayload = {
			devices: [laptop],
			revoked: [],
			revokedKeys: [readded.publicKey],
		};
		const judged = await judgeRosterEnvelope(
			{ roster: here, wasm, fetchAdmission: async () => state("K1") },
			encodeRoster(remote),
			here,
		);
		expect(judged?.waiting.map((w) => [w.entry.id, w.records])).toEqual([["readded", []]]);
	});

	it("a waiting device keeps the records under keys this device already holds, ahead of junk", async () => {
		const tablet = entry("tablet");
		const here: RosterPayload = {
			devices: [laptop],
			revoked: [],
			records: [admit("K", "valid", laptop)],
		};
		const junk = ["J1", "J2", "J3", "J4"].map((k) => admit(k, "valid", tablet));
		const real = admit("K", "valid", tablet);
		const remote: RosterPayload = {
			devices: [laptop, tablet],
			revoked: [],
			records: [...junk, real],
		};
		// No key yet: this device can't tell which record is real, so it keeps the tablet waiting.
		const judged = await judgeRosterEnvelope(
			{ roster: here, wasm, fetchAdmission: async () => state(null) },
			encodeRoster(remote),
			here,
			on,
		);
		expect(judged?.waiting[0]?.records).toContainEqual(real);
	});

	it("checks at most 256 new record signatures in one roster", async () => {
		let checked = 0;
		const counting = {
			roster_verify: async (_p: string, message: string, sig: string) => {
				if (message.includes("group-admission")) checked++;
				return sig === "valid";
			},
		} as unknown as RosterSyncWasm;
		const records = Array.from({ length: 300 }, (_, i) => admit(`F${i}`, "valid", laptop));
		await judge({ devices: [laptop], revoked: [], records }, "K1", {}, counting);
		expect(checked).toBe(256);
	});

	it("a roster judged twice checks each record's signature once", async () => {
		const checked: string[] = [];
		const counting = {
			roster_verify: async (_p: string, message: string, sig: string) => {
				if (message.includes("group-admission")) checked.push(sig);
				return sig === "valid";
			},
		} as unknown as RosterSyncWasm;
		const remote: RosterPayload = {
			devices: [laptop],
			revoked: [],
			records: [admit("K9", "valid", laptop), admit("K8", "junk", laptop)],
		};
		await judge(remote, "K1", {}, counting);
		const first = checked.length;
		expect(first).toBe(2);
		await judge(remote, "K1", {}, counting);
		expect(checked).toHaveLength(first);
	});

	it("a record with a bad signature is dropped before anything reads it", async () => {
		const phone = entry("phone");
		const out = await judge(
			{ devices: [laptop, phone], revoked: [], records: [admit("K", "forged", phone)] },
			"K",
			on,
		);
		expect(decodeRoster(out?.roster ?? "").records).toBeUndefined();
		expect(out?.waiting.map((w) => w.entry.id)).toEqual(["phone"]);
	});

	it("with admission required, a device admitted under this device's key is let in", async () => {
		const phone = entry("phone");
		const out = await judge(
			{ devices: [laptop, phone], revoked: [], records: [admit("K", "valid", phone)] },
			"K",
			on,
		);
		expect(devicesOf(out?.roster ?? "")).toEqual(["laptop", "phone"]);
		expect(out?.waiting).toEqual([]);
	});

	it("a new device heard of without its record waits, and is let in when the record arrives", async () => {
		const phone = entry("phone");
		const first = await judge({ devices: [laptop, phone], revoked: [] }, "K", on);
		expect(devicesOf(first?.roster ?? "")).toEqual(["laptop"]);
		expect(first?.waiting.map((w) => w.entry.id)).toEqual(["phone"]);
		const later = await judge(
			{ devices: [phone], revoked: [], records: [admit("K", "valid", phone)] },
			"K",
			on,
		);
		expect(devicesOf(later?.roster ?? "")).toEqual(["phone"]);
	});

	it("a device with no key refuses a new device and keeps syncing the ones it knows", async () => {
		const phone = entry("phone");
		const out = await judge(
			{ devices: [entry("laptop", 9), phone], revoked: [], records: [admit("K", "valid", phone)] },
			null,
			on,
		);
		expect(devicesOf(out?.roster ?? "")).toEqual(["laptop"]);
		expect(out?.waiting.map((w) => w.entry.id)).toEqual(["phone"]);
		expect(out?.waiting[0]?.records).toEqual([admit("K", "valid", phone)]);
	});

	it("with the flags off, a new device is let in with or without a record", async () => {
		const out = await judge(
			{
				devices: [laptop, entry("phone"), entry("tablet")],
				revoked: [],
				records: [admit("K", "valid", entry("phone"))],
			},
			null,
		);
		expect(devicesOf(out?.roster ?? "")).toEqual(["laptop", "phone", "tablet"]);
		expect(out?.waiting).toEqual([]);
	});

	it("a host without roster_verify refuses rosters once either flag is on", async () => {
		const bare = {} as RosterSyncWasm;
		const remote = { devices: [laptop], revoked: [] };
		expect(await judge(remote, "K", { signatures: true }, bare)).toBeNull();
		expect(await judge(remote, "K", { admission: true }, bare)).toBeNull();
		expect(await judge(remote, "K", {}, bare)).not.toBeNull();
	});

	it("an incoming roster's records are cut to the ones this device keeps", async () => {
		const phone = entry("phone");
		const out = await judge(
			{
				devices: [laptop, phone],
				revoked: [],
				records: [admit("K", "valid", phone), admit("J", "valid", phone)],
			},
			"K",
		);
		expect(decodeRoster(out?.roster ?? "").records).toEqual([admit("K", "valid", phone)]);
	});
});

describe("judgeIntroduction (a peer this device's roster doesn't hold)", () => {
	const entry = (id: string, extra: Partial<RosterEntry> = {}): RosterEntry => ({
		id,
		publicKey: `pk-${id}`,
		label: id,
		addedAt: 1,
		hlc: { wall: 5, counter: 0, node: id },
		sigKey: `sk-${id}`,
		sig: "valid",
		...extra,
	});
	const admit = (key: string, sig: string, ...entries: RosterEntry[]): AdmissionRecord => ({
		kind: "admit",
		key,
		devices: entries.map((e) => ({
			id: e.id,
			publicKey: e.publicKey,
			sigKey: e.sigKey,
			addedAt: e.addedAt,
		})),
		sig,
	});
	const wasm = {
		roster_verify: async (_p: string, _m: string, sig: string) => sig === "valid",
	} as unknown as RosterSyncWasm;
	const laptop = entry("laptop");
	const phone = entry("phone");
	const keyed = { slotId: "s", key: "K", previous: [] as string[] };
	const hear = (
		remote: RosterPayload,
		{
			here = { devices: [laptop], revoked: [] } as RosterPayload,
			own = keyed as typeof keyed | null,
			host = wasm,
		} = {},
	) =>
		judgeIntroduction(
			{ roster: here, wasm: host, fetchAdmission: async () => own },
			encodeRoster(remote),
			phone.publicKey,
		);
	const theirs = (
		records: AdmissionRecord[] = [admit("K", "valid", phone)],
		devices = [phone, laptop],
	) => ({
		devices,
		revoked: [],
		records,
	});

	it("keeps the device itself waiting, with the records that name it", async () => {
		const tablet = entry("tablet");
		const heard = await hear(
			theirs([admit("K", "valid", phone), admit("K", "valid", tablet)], [phone, tablet, laptop]),
		);
		expect(heard).toMatchObject({
			entry: phone,
			records: [admit("K", "valid", phone)],
			introduced: true,
		});
	});

	it("also when this device has no key yet, to let in once the password is typed", async () => {
		expect((await hear(theirs(), { own: null }))?.entry.id).toBe("phone");
	});

	it("never takes its word on removals or anyone else's keys: only its own entry is kept", async () => {
		const remote: RosterPayload = {
			...theirs(),
			revoked: [{ id: "laptop", hlc: { wall: 9, counter: 0, node: "phone" } }],
			revokedKeys: [laptop.publicKey],
		};
		const heard = await hear(remote);
		expect(heard?.entry).toEqual(phone);
		expect(Object.keys(heard ?? {}).sort()).toEqual(["at", "entry", "introduced", "records"]);
	});

	it("refuses an entry that isn't signed by it", async () => {
		const unsigned = { ...phone, sigKey: undefined, sig: undefined };
		expect(await hear(theirs(undefined, [unsigned, laptop]))).toBeNull();
		expect(await hear(theirs(undefined, [{ ...phone, sig: "forged" }, laptop]))).toBeNull();
	});

	it("refuses a roster with no entry for its key, or two", async () => {
		expect(await hear(theirs(undefined, [laptop]))).toBeNull();
		const twin = entry("phone-2", { publicKey: phone.publicKey });
		expect(await hear(theirs(undefined, [phone, twin, laptop]))).toBeNull();
	});

	it("refuses a removed device, and an id a member holds under another key", async () => {
		const removed = {
			devices: [laptop],
			revoked: [{ id: "phone", hlc: { wall: 9, counter: 0, node: "laptop" } }],
		};
		expect(await hear(theirs(), { here: removed })).toBeNull();
		const taken = {
			devices: [laptop, entry("phone", { publicKey: "pk-other", sigKey: "sk-other" })],
			revoked: [],
		};
		expect(await hear(theirs(), { here: taken })).toBeNull();
	});

	it("refuses one that claims a member's signing key", async () => {
		const claims = { ...phone, sigKey: laptop.sigKey };
		expect(await hear(theirs(undefined, [claims, laptop]))).toBeNull();
	});

	it("refuses an entry stamped in the future", async () => {
		const ahead = { ...phone, hlc: { wall: Date.now() + 86_400_000, counter: 0, node: "phone" } };
		expect(await hear(theirs([admit("K", "valid", ahead)], [ahead, laptop]))).toBeNull();
	});

	it("refuses a device on a removed key, even one a record it trusts names", async () => {
		// Only a member's roster brings a removed key back.
		for (const key of [phone.publicKey, phone.sigKey as string]) {
			const here = { devices: [laptop], revoked: [], revokedKeys: [key] };
			expect(await hear(theirs(), { here })).toBeNull();
		}
	});

	it("drops records whose signature fails, and keeps only those it trusts", async () => {
		const junk = ["J1", "J2", "J3", "J4"].map((k) => admit(k, "valid", phone));
		const records = [...junk, admit("F", "forged", phone), admit("K", "valid", phone)];
		expect((await hear(theirs(records)))?.records).toEqual([admit("K", "valid", phone)]);
		// With no key it can't tell which to trust, and keeps four.
		const unkeyed = await hear(theirs(records), { own: null });
		expect(unkeyed?.records).toHaveLength(4);
		expect(unkeyed?.records).not.toContainEqual(admit("F", "forged", phone));
	});

	it("hears nothing on a host that can't check signatures", async () => {
		expect(await hear(theirs(), { host: {} as RosterSyncWasm })).toBeNull();
	});

	it("checks no signature but its entry's and the records naming it", async () => {
		const verify = vi.fn(async (_p: string, _m: string, sig: string) => sig === "valid");
		const host = { roster_verify: verify } as unknown as RosterSyncWasm;
		const others = Array.from({ length: 10 }, (_, n) => admit(`L${n}`, "valid", laptop));
		await hear(theirs([...others, admit("K", "valid", phone)]), { host });
		expect(verify).toHaveBeenCalledTimes(2);
	});
});

describe("reapRevoked", () => {
	it("closes and drops a peer no longer in the current roster; keeps active members", () => {
		const revokedClose = vi.fn();
		const activeClose = vi.fn();
		const peers = new Map([
			["revokedpk", { channel: fakeChannel, sessionId: 1, lastSeen: 0, close: revokedClose }],
			["activepk", { channel: fakeChannel, sessionId: 2, lastSeen: 0, close: activeClose }],
		]);

		reapRevoked({ report: () => {} }, peers, rosterWith(["activepk"]));

		expect(peers.has("revokedpk")).toBe(false);
		expect(peers.has("activepk")).toBe(true);
		expect(revokedClose).toHaveBeenCalledOnce();
		expect(activeClose).not.toHaveBeenCalled();
	});
});

// The vault goes out whole only when it changed since a peer last got it; the other ticks carry a
// heartbeat. See docs/sync-rebroadcast.md. Real sessions over in-memory pipes, on fake timers.
describe("what each tick sends", () => {
	const TICK = 4000;
	const sessions: MeshSession[] = [];

	/** One device: its vault is `vault.payload`, and every payload a peer sends it lands in `got`. */
	async function device(
		pub: string,
		peers: PeerSession[],
		vault: { payload: string },
		merge: (json: string) => Promise<void> = async () => {},
	) {
		const got: string[] = [];
		const session = await startRosterSync({
			relayUrl: "wss://relay.invalid",
			groupKeyB64: "unused",
			devicePrivB64: `priv-${pub}`,
			devicePubB64: pub,
			roster: rosterOf(["aaaa", "bbbb", "cccc"]),
			wasm: identityWasm(),
			report: () => {},
			fetchLocalPayload: async () => vault.payload,
			pushRemotePayload: async (json) => {
				await merge(json);
				got.push(json);
			},
			peerSource: async ({ onPeer }) => {
				for (const peer of peers) onPeer(peer);
				return { stop() {} };
			},
		});
		sessions.push(session);
		return got;
	}

	/** Two ends of a pipe, renamed for the device each end is talking to. */
	const pipe = (from: string, to: string) => {
		const { a, b } = peerPipe();
		return { [from]: { ...a, remotePubkey: to }, [to]: { ...b, remotePubkey: from } } as Record<
			string,
			PeerSession
		>;
	};

	beforeEach(() => vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "Date"] }));
	afterEach(() => {
		for (const s of sessions.splice(0)) s.stop();
		vi.useRealTimers();
	});

	it("reports each peer it authenticates", async () => {
		const ab = pipe("aaaa", "bbbb");
		await device("aaaa", [ab.aaaa!], { payload: "a" });
		const authed: string[] = [];
		sessions.push(
			await startRosterSync({
				relayUrl: "wss://relay.invalid",
				groupKeyB64: "unused",
				devicePrivB64: "priv-bbbb",
				devicePubB64: "bbbb",
				roster: rosterOf(["aaaa", "bbbb", "cccc"]),
				wasm: identityWasm(),
				report: () => {},
				fetchLocalPayload: async () => "b",
				pushRemotePayload: async () => {},
				peerSource: async ({ onPeer }) => {
					onPeer(ab.bbbb!);
					return { stop() {} };
				},
				onAuthenticated: (pub) => authed.push(pub),
			}),
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(authed).toEqual(["aaaa"]);
	});

	it("drops a peer whose source says it has gone, and stops reading the vault for it", async () => {
		// Each read reaches the extension's worker, and that worker must go idle to be replaced.
		const ab = pipe("aaaa", "bbbb");
		await device("aaaa", [ab.aaaa!], { payload: "a" });
		let gone: () => void = () => {};
		let reads = 0;
		let closes = 0;
		sessions.push(
			await startRosterSync({
				relayUrl: "wss://relay.invalid",
				groupKeyB64: "unused",
				devicePrivB64: "priv-bbbb",
				devicePubB64: "bbbb",
				roster: rosterOf(["aaaa", "bbbb", "cccc"]),
				wasm: identityWasm(),
				report: () => {},
				fetchLocalPayload: async () => {
					reads++;
					return "b";
				},
				pushRemotePayload: async () => {},
				peerSource: async ({ onPeer }) => {
					onPeer({
						...ab.bbbb!,
						close: () => {
							closes++;
						},
						onGone: (cb) => {
							gone = cb;
						},
					});
					return { stop() {} };
				},
			}),
		);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(reads).toBeGreaterThan(0);

		gone();
		const before = reads;
		await vi.advanceTimersByTimeAsync(TICK * 3);

		expect(reads).toBe(before);
		expect(closes).toBe(1);
	});

	it("says which session each peer authenticated on", async () => {
		// Over the desktop link the session is named by the browser's link key, not its roster key:
		// the desktop pins an old link to the vault the browser just proved it is in.
		const ab = pipe("aaaa", "bbbb");
		await device("aaaa", [ab.aaaa!], { payload: "a" });
		const authed: [string, string][] = [];
		sessions.push(
			await startRosterSync({
				relayUrl: "wss://relay.invalid",
				groupKeyB64: "unused",
				devicePrivB64: "priv-bbbb",
				devicePubB64: "bbbb",
				roster: rosterOf(["aaaa", "bbbb", "cccc"]),
				wasm: identityWasm(),
				report: () => {},
				fetchLocalPayload: async () => "b",
				pushRemotePayload: async () => {},
				peerSource: async ({ onPeer }) => {
					onPeer({ ...ab.bbbb!, remotePubkey: "link-key-of-aaaa" });
					return { stop() {} };
				},
				onAuthenticated: (pub, remote) => authed.push([pub, remote]),
			}),
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(authed).toEqual([["aaaa", "link-key-of-aaaa"]]);
	});

	it("ignores skipPeer over a local peer source", async () => {
		const ab = pipe("aaaa", "bbbb");
		await device("aaaa", [ab.aaaa!], { payload: "from-a" });
		const got: string[] = [];
		sessions.push(
			await startRosterSync({
				relayUrl: "wss://relay.invalid",
				groupKeyB64: "unused",
				devicePrivB64: "priv-bbbb",
				devicePubB64: "bbbb",
				roster: rosterOf(["aaaa", "bbbb", "cccc"]),
				wasm: identityWasm(),
				report: () => {},
				fetchLocalPayload: async () => "b",
				pushRemotePayload: async (json) => {
					got.push(json);
				},
				peerSource: async ({ onPeer }) => {
					onPeer(ab.bbbb!);
					return { stop() {} };
				},
				skipPeer: () => true,
			}),
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(got).toEqual(["from-a"]);
	});

	it("puts the roster ahead of the vault, so a device that only hears it out stops there", async () => {
		const ab = pipe("aaaa", "bbbb");
		const sent: string[] = [];
		const send = ab.aaaa!.channel.send.bind(ab.aaaa!.channel);
		const aEnd = {
			...ab.aaaa!,
			channel: {
				...ab.aaaa!.channel,
				send: (m: string) => {
					sent.push(m);
					send(m);
				},
			},
		};
		sessions.push(
			await startRosterSync({
				relayUrl: "wss://relay.invalid",
				groupKeyB64: "unused",
				devicePrivB64: "priv-aaaa",
				devicePubB64: "aaaa",
				roster: rosterOf(["aaaa", "bbbb"]),
				wasm: identityWasm(),
				report: () => {},
				fetchLocalPayload: async () => "vault",
				pushRemotePayload: async () => {},
				fetchLocalRoster: async () => encodeRoster(rosterOf(["aaaa", "bbbb"])),
				peerSource: async ({ onPeer }) => {
					onPeer(aEnd);
					return { stop() {} };
				},
			}),
		);
		await device("bbbb", [ab.bbbb!], { payload: "b" });
		await vi.advanceTimersByTimeAsync(0);
		const envelope = sent.find((m) => m.includes('"entries"'));
		expect(envelope?.startsWith('{"roster":')).toBe(true);
	});

	it("sends an unchanged vault once, and keeps the peer with heartbeats", async () => {
		const ab = pipe("aaaa", "bbbb");
		const vaultA = { payload: "vault-1" };
		await device("aaaa", [ab.aaaa!], vaultA);
		const gotB = await device("bbbb", [ab.bbbb!], { payload: "b" });
		await vi.advanceTimersByTimeAsync(0);
		expect(gotB).toEqual(["vault-1"]);

		// Long past the 20 s a silent peer is dropped after: heartbeats kept it.
		await vi.advanceTimersByTimeAsync(10 * TICK);
		expect(gotB).toEqual(["vault-1"]);
		vaultA.payload = "vault-2";
		await vi.advanceTimersByTimeAsync(TICK);
		expect(gotB).toEqual(["vault-1", "vault-2"]);
	});

	it("passes a merged change on to the next device", async () => {
		const ab = pipe("aaaa", "bbbb");
		const bc = pipe("bbbb", "cccc");
		const vaultA = { payload: "a-1" };
		const vaultB = { payload: "b-1" };
		await device("aaaa", [ab.aaaa!], vaultA);
		// B's merge rewrites its own vault, which is what makes its next tick a change for C.
		await device("bbbb", [ab.bbbb!, bc.bbbb!], vaultB, async (json) => {
			vaultB.payload = `b+${json}`;
		});
		const gotC = await device("cccc", [bc.cccc!], { payload: "c" });
		await vi.advanceTimersByTimeAsync(0);
		vaultA.payload = "a-2";
		await vi.advanceTimersByTimeAsync(2 * TICK);
		expect(gotC.at(-1)).toBe("b+a-2");
	});

	it("passes a change on between two sessions over one vault, as across the desktop link", async () => {
		// The desktop app and the extension each run one session per transport (relay and local
		// link) over the same vault. A change merged through one is the other's to send on: here A
		// reaches only B's first session, and C only B's second.
		const ab = pipe("aaaa", "bbbb");
		const bc = pipe("bbbb", "cccc");
		const vaultA = { payload: "a-1" };
		const vaultB = { payload: "b-1" };
		const merge = async (json: string) => {
			vaultB.payload = `b+${json}`;
		};
		await device("aaaa", [ab.aaaa!], vaultA);
		await device("bbbb", [ab.bbbb!], vaultB, merge);
		await device("bbbb", [bc.bbbb!], vaultB, merge);
		const gotC = await device("cccc", [bc.cccc!], { payload: "c" });
		await vi.advanceTimersByTimeAsync(0);
		vaultA.payload = "a-2";
		await vi.advanceTimersByTimeAsync(2 * TICK);
		expect(gotC.at(-1)).toBe("b+a-2");
	});

	it("sends everything again when a merge fails", async () => {
		const ab = pipe("aaaa", "bbbb");
		await device("aaaa", [ab.aaaa!], { payload: "vault-1" });
		let failures = 1;
		const attempts: string[] = [];
		await device("bbbb", [ab.bbbb!], { payload: "b" }, async (json) => {
			attempts.push(json);
			if (failures-- > 0) throw new Error("background asleep");
		});
		await vi.advanceTimersByTimeAsync(0);
		expect(attempts).toEqual(["vault-1"]);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(attempts).toEqual(["vault-1", "vault-1"]);
		await vi.advanceTimersByTimeAsync(3 * TICK);
		expect(attempts).toHaveLength(2);
	});

	it("sends an unchanged vault again after 10 minutes, for a loss nobody noticed", async () => {
		const ab = pipe("aaaa", "bbbb");
		await device("aaaa", [ab.aaaa!], { payload: "vault-1" });
		const gotB = await device("bbbb", [ab.bbbb!], { payload: "b" });
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(10 * 60_000 - 2 * TICK);
		expect(gotB).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(3 * TICK);
		expect(gotB).toEqual(["vault-1", "vault-1"]);
	});
});
