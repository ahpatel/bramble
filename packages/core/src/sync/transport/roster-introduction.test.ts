// The 2026-12-01 report, played out with the real sessions, judge and merges: a device whose roster
// lacks two members (the only device that could have told it, LS9w0dXh, is offline) meets them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeRelay, identityWasm, peerPipe, relayWasm } from "../../test/transport-fakes";
import { canonicalRosterEntry, decodeRoster, encodeRoster, mergeRemoteRoster } from "..";
import {
	type AdmissionRecord,
	type AdmissionState,
	admits,
	admittedDevice,
	canonicalAdmit,
	trustedKeys,
} from "../admission";
import {
	admitWaiting,
	mergeWaiting,
	type WaitingDevice,
	WaitingListSchema,
} from "../admission-store";
import type { RosterEntry, RosterPayload } from "../roster";
import type { PeerSession } from "./mesh";
import type { MeshSession } from "./peer-session";
import { type RosterSyncOptions, type RosterSyncWasm, startRosterSync } from "./roster-sync";

const TICK = 4000;
const NOV_28 = Date.UTC(2026, 10, 28);
const DEC_1 = Date.UTC(2026, 11, 1);

/** A stand-in for Ed25519: a signature is the key and the message it signs. */
const sign = (key: string, message: string) => `${key}|${message}`;
const wasm = (): RosterSyncWasm =>
	relayWasm({
		...identityWasm(),
		roster_verify: (key: string, message: string, sig: string) => sig === sign(key, message),
	});

const entry = (id: string, publicKey: string, addedAt = NOV_28): RosterEntry => {
	const unsigned: RosterEntry = {
		id,
		publicKey,
		label: id,
		addedAt,
		hlc: { wall: addedAt, counter: 0, node: id },
		sigKey: `sig-${publicKey}`,
	};
	return { ...unsigned, sig: sign(`sig-${publicKey}`, canonicalRosterEntry(unsigned)) };
};
const admit = (key: string, ...entries: RosterEntry[]): AdmissionRecord => {
	const devices = entries.map(admittedDevice);
	return { kind: "admit", key, devices, sig: sign(key, canonicalAdmit(devices)) };
};

interface Device {
	pub: string;
	roster: RosterPayload;
	waiting: WaitingDevice[];
	state: AdmissionState | null;
	/** Vaults this device merged from a peer. */
	merged: string[];
	log: string[];
}

const device = (pub: string, roster: RosterPayload, key: string | null): Device => ({
	pub,
	roster,
	waiting: [],
	state: key === null ? null : { slotId: "slot", key, previous: [] },
	merged: [],
	log: [],
});

const sessions: MeshSession[] = [];

async function run(
	d: Device,
	peers: PeerSession[],
	host: RosterSyncWasm = wasm(),
	overrides: Partial<RosterSyncOptions> = {},
): Promise<void> {
	sessions.push(
		await startRosterSync({
			relayUrl: "wss://relay.invalid",
			groupKeyB64: "unused",
			devicePrivB64: `priv-${d.pub}`,
			devicePubB64: d.pub,
			roster: d.roster,
			wasm: host,
			report: (line) => d.log.push(line),
			fetchLocalPayload: async () => `vault-of-${d.pub}`,
			pushRemotePayload: async (json) => {
				d.merged.push(json);
			},
			fetchLocalRoster: async () => encodeRoster(d.roster),
			pushRemoteRoster: async (json) => {
				d.roster = mergeRemoteRoster(d.roster, decodeRoster(json));
			},
			fetchAdmission: async () => d.state,
			pushWaiting: async (json) => {
				d.waiting = mergeWaiting(d.waiting, WaitingListSchema.parse(JSON.parse(json)));
			},
			// Over the relay: a session hears out a device the roster doesn't hold only there.
			join: async (mesh) => {
				for (const peer of peers) mesh.onPeer(peer);
				return { stop() {} };
			},
			...overrides,
		}),
	);
}

/** Connect every pair of these devices, then let a few ticks pass. */
async function meet(...devices: Device[]): Promise<void> {
	const ends = new Map<Device, PeerSession[]>(devices.map((d) => [d, []]));
	for (let i = 0; i < devices.length; i++) {
		for (let j = i + 1; j < devices.length; j++) {
			const [x, y] = [devices[i]!, devices[j]!];
			const { a, b } = peerPipe();
			ends.get(x)!.push({ ...a, remotePubkey: y.pub });
			ends.get(y)!.push({ ...b, remotePubkey: x.pub });
		}
	}
	for (const d of devices) await run(d, ends.get(d)!);
	await vi.advanceTimersByTimeAsync(3 * TICK);
}

function stopAll(): void {
	for (const s of sessions.splice(0)) s.stop();
}

const pubs = (r: RosterPayload) => r.devices.map((d) => d.publicKey).sort();

describe("a member that was never told about two devices (report of 2026-12-01)", () => {
	// One master password everywhere, so one group admission key.
	const K = "K";
	const W = entry("ls9", "LS9w0dXh"); // Windows 0.23.0, offline
	const Y = entry("ywk", "yWkabXxI"); // Firefox 1.42.0
	const A = entry("i2u", "I2u3ertS"); // Android 0.36.0
	const I = entry("imk", "I/mkoG7g", DEC_1); // Firefox, joined from the Android on Dec 1

	let y: Device;
	let a: Device;
	let i: Device;

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "Date"] });
		vi.setSystemTime(DEC_1 + 3_600_000);
		y = device("yWkabXxI", { devices: [Y, W], revoked: [], records: [admit(K, Y)] }, K);
		const theirs: RosterPayload = {
			devices: [A, I, Y, W],
			revoked: [],
			records: [admit(K, A), admit(K, I)],
		};
		a = device("I2u3ertS", theirs, K);
		i = device("I/mkoG7g", theirs, K);
	});
	afterEach(() => {
		stopAll();
		vi.useRealTimers();
	});

	it("shows them waiting on the device that refuses them, instead of refusing in silence", async () => {
		// Over the relay, as the mesh brings them together at each announce: one stranger is heard at
		// a time, and the other at the next.
		const relays = new Map([y, a, i].map((d) => [d, fakeRelay()]));
		for (const [d, relay] of relays) await run(d, [], wasm(), { join: relay.join });
		const connect = (x: Device, z: Device) => {
			const { a: toZ, b: toX } = peerPipe();
			relays.get(x)?.dial({ ...toZ, remotePubkey: z.pub });
			relays.get(z)?.dial({ ...toX, remotePubkey: x.pub });
		};
		for (const round of [1, 2]) {
			connect(y, a);
			connect(y, i);
			if (round === 1) connect(a, i);
			await vi.advanceTimersByTimeAsync(30_000);
		}

		expect(pubs(y.roster)).toEqual(["LS9w0dXh", "yWkabXxI"]);
		expect(y.waiting.map((w) => w.entry.publicKey).sort()).toEqual(["I/mkoG7g", "I2u3ertS"]);
		expect(y.waiting.every((w) => w.introduced === true)).toBe(true);
		const named = y.waiting.find((w) => w.entry.id === A.id);
		expect(named?.records).toEqual([admit(K, A)]);
		// Nothing crossed while they were strangers to it: no vault either way.
		expect(y.merged).toEqual([]);
		expect(a.merged).not.toContain("vault-of-yWkabXxI");
		expect(i.merged).not.toContain("vault-of-yWkabXxI");
		// The two that know each other still sync.
		expect(a.merged).toContain("vault-of-I/mkoG7g");
	});

	it("letting one in heals the rest: its roster brings the other, and each side's records spread", async () => {
		await meet(y, a, i);
		const out = admitWaiting(y.roster, y.waiting, y.state!, new Set([A.id]));
		expect(out.letIn.map((w) => w.entry.id)).toEqual([A.id]);
		y.roster = out.roster;
		y.waiting = out.waiting;
		stopAll();

		await meet(y, a, i);

		expect(pubs(y.roster)).toEqual(["I/mkoG7g", "I2u3ertS", "LS9w0dXh", "yWkabXxI"]);
		expect(y.merged).toContain("vault-of-I2u3ertS");
		// The others now hold the record that confirms yWkabXxI; the Windows device stays unconfirmed.
		for (const d of [a, i]) {
			const records = d.roster.records ?? [];
			expect(admits(Y, records, trustedKeys(K, records))).toBe(true);
			expect(admits(W, records, trustedKeys(K, records))).toBe(false);
		}
	});

	it("can't be let in from a device on another master password", async () => {
		y.state = { slotId: "slot", key: "K-other", previous: [] };
		y.roster = { ...y.roster, records: [admit("K-other", Y)] };
		await meet(y, a);
		expect(y.waiting.map((w) => w.entry.id)).toEqual([A.id]);
		expect(admitWaiting(y.roster, y.waiting, y.state, new Set([A.id])).letIn).toEqual([]);
	});
});

describe("who a device hears out", () => {
	const K = "K";
	const Y = entry("ywk", "yWkabXxI");
	const A = entry("i2u", "I2u3ertS");
	let y: Device;
	let a: Device;

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "Date"] });
		vi.setSystemTime(DEC_1);
		y = device("yWkabXxI", { devices: [Y], revoked: [], records: [admit(K, Y)] }, K);
		a = device("I2u3ertS", { devices: [A, Y], revoked: [], records: [admit(K, A)] }, K);
	});
	afterEach(() => {
		stopAll();
		vi.useRealTimers();
	});

	it("not a device whose key the group removed: no handshake, nothing waits", async () => {
		y.roster = { ...y.roster, revokedKeys: [A.publicKey] };
		const host = wasm();
		const shakes = [
			vi.spyOn(host, "handshake_start_initiator"),
			vi.spyOn(host, "handshake_start_responder"),
		];
		const { a: endY, b: endA } = peerPipe();
		await run(y, [{ ...endY, remotePubkey: a.pub }], host);
		await run(a, [{ ...endA, remotePubkey: y.pub }]);
		await vi.advanceTimersByTimeAsync(3 * TICK);
		expect(y.waiting).toEqual([]);
		for (const shake of shakes) expect(shake).not.toHaveBeenCalled();
		expect(y.log).toContain("⚠ I2u3ertS not in roster, ignoring");
	});

	/** Both sessions, and a way to connect them again later, as the mesh does on the next announce. */
	async function dialing(host = wasm()) {
		const relays = { [y.pub]: fakeRelay(), [a.pub]: fakeRelay() };
		await run(y, [], host, { join: relays[y.pub]?.join });
		await run(a, [], wasm(), { join: relays[a.pub]?.join });
		const shakes = [
			vi.spyOn(host, "handshake_start_initiator"),
			vi.spyOn(host, "handshake_start_responder"),
		];
		return {
			connect: async () => {
				const { a: endY, b: endA } = peerPipe();
				relays[y.pub]?.dial({ ...endY, remotePubkey: a.pub });
				relays[a.pub]?.dial({ ...endA, remotePubkey: y.pub });
				await vi.advanceTimersByTimeAsync(TICK);
			},
			handshakes: () => shakes.reduce((n, s) => n + s.mock.calls.length, 0),
		};
	}
	const waits = () => y.log.filter((l) => l.endsWith("waiting to be let in")).length;

	it("one it kept waiting isn't heard again for six hours, then is", async () => {
		const peers = await dialing();
		await peers.connect();
		expect(waits()).toBe(1);
		const shaken = peers.handshakes();
		await vi.advanceTimersByTimeAsync(3_600_000);
		await peers.connect();
		expect(peers.handshakes()).toBe(shaken);
		expect(y.log.at(-1)).toBe("⚠ I2u3ertS not in roster, ignoring");
		await vi.advanceTimersByTimeAsync(5 * 3_600_000);
		await peers.connect();
		expect(waits()).toBe(2);
	});

	it("none on a host that can't keep a device waiting: refused as before", async () => {
		const { a: endY, b: endA } = peerPipe();
		await run(y, [{ ...endY, remotePubkey: a.pub }], wasm(), { pushWaiting: undefined });
		await run(a, [{ ...endA, remotePubkey: y.pub }]);
		await vi.advanceTimersByTimeAsync(3 * TICK);
		expect(y.log).toContain("⚠ I2u3ertS not in roster, ignoring");
		expect(y.log.some((l) => l.includes("waiting"))).toBe(false);
	});
});
