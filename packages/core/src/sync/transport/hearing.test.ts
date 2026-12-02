// Hearing out a device the roster doesn't hold (docs/p2p-sync-revocation-hardening.md, "A device the
// roster doesn't hold"), over real sessions on in-memory pipes and fake timers. Waiting devices are
// kept by the admission store, as every host keeps them.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeRelay, identityWasm, peerPipe, relayWasm } from "../../test/transport-fakes";
import { canonicalRosterEntry, decodeRoster, encodeRoster, mergeRemoteRoster } from "..";
import {
	type AdmissionRecord,
	type AdmissionState,
	admittedDevice,
	canonicalAdmit,
} from "../admission";
import { admissionStore, liveWaiting, WaitingListSchema } from "../admission-store";
import type { RosterEntry, RosterPayload } from "../roster";
import { makeChannel } from "./channel";
import { hear, hearings, ROSTER_CHARS, readIntroduction } from "./hearing";
import type { PeerSession } from "./mesh";
import type { MeshSession } from "./peer-session";
import { type RosterSyncOptions, type RosterSyncWasm, startRosterSync } from "./roster-sync";

const TICK = 4000;
const DEC_1 = Date.UTC(2026, 11, 1);
const HOUR = 3_600_000;
/** A stand-in for Ed25519: a signature is the key and the message it signs. */
const sign = (key: string, message: string) => `${key}|${message}`;
/** Keys in these tests are 8 characters; the real Noise refuses a "key" of any other shape. */
const looksLikeKey = (k: string) => /^[A-Za-z0-9+/]{8}$/.test(k);
const wasm = (): RosterSyncWasm => {
	const base = relayWasm(identityWasm());
	return {
		...base,
		roster_verify: (key: string, message: string, sig: string) => sig === sign(key, message),
		handshake_start_initiator: (priv: string, remote: string) => {
			if (!looksLikeKey(remote)) throw new Error("bad remote static");
			return base.handshake_start_initiator(priv, remote);
		},
		handshake_start_responder: (priv: string, remote: string) => {
			if (!looksLikeKey(remote)) throw new Error("bad remote static");
			return base.handshake_start_responder(priv, remote);
		},
		handshake_close: () => {},
	} as RosterSyncWasm;
};
const entry = (id: string, publicKey: string, addedAt = DEC_1 - 86_400_000): RosterEntry => {
	const unsigned: RosterEntry = {
		id,
		publicKey,
		label: id.slice(0, 16),
		addedAt,
		hlc: { wall: addedAt, counter: 0, node: id.slice(0, 16) },
		sigKey: `sig-${publicKey}`,
	};
	return { ...unsigned, sig: sign(`sig-${publicKey}`, canonicalRosterEntry(unsigned)) };
};
const admit = (key: string, ...entries: RosterEntry[]): AdmissionRecord => {
	const devices = entries.map(admittedDevice);
	return { kind: "admit", key, devices, sig: sign(key, canonicalAdmit(devices)) };
};
const keyed = (key: string): AdmissionState => ({ slotId: "slot", key, previous: [] });

interface Device {
	pub: string;
	roster: RosterPayload;
	state: AdmissionState | null;
	log: string[];
	envelopesSent: number;
	store: ReturnType<typeof admissionStore>;
	authenticated: string[];
}
/** A device whose waiting list the admission store keeps, over its roster as `sync.group`. */
function device(pub: string, roster: RosterPayload, key: string | null): Device {
	const meta = new Map<string, unknown>();
	const d = {
		pub,
		roster,
		state: key === null ? null : keyed(key),
		log: [],
		envelopesSent: 0,
		authenticated: [],
	} as unknown as Device;
	d.store = admissionStore(
		{
			getMeta: async <T>(k: string) =>
				(k === "sync.group"
					? { groupKey: "g", roster: d.roster }
					: k === "sync.admission"
						? d.state
						: structuredClone(meta.get(k))) as T,
			setMeta: async (k: string, v: unknown) => {
				if (k === "sync.group") d.roster = (v as { roster: RosterPayload }).roster;
				else meta.set(k, structuredClone(v));
			},
		},
		(k) => k,
	);
	return d;
}

const sessions: MeshSession[] = [];
async function run(
	d: Device,
	where: Partial<RosterSyncOptions>,
	host: RosterSyncWasm = wasm(),
): Promise<MeshSession> {
	const session = await startRosterSync({
		relayUrl: "wss://relay.invalid",
		groupKeyB64: "unused",
		devicePrivB64: `priv-${d.pub}`,
		devicePubB64: d.pub,
		roster: d.roster,
		wasm: host,
		report: (line) => d.log.push(line),
		fetchLocalPayload: async () => {
			d.envelopesSent++;
			return `vault-of-${d.pub}`;
		},
		pushRemotePayload: async () => {},
		fetchLocalRoster: async () => encodeRoster(d.roster),
		pushRemoteRoster: async (json) => {
			d.roster = mergeRemoteRoster(d.roster, decodeRoster(json));
		},
		fetchAdmission: async () => d.state,
		pushWaiting: (json) => d.store.addWaiting(WaitingListSchema.parse(JSON.parse(json))),
		isDeclined: (publicKey) => d.store.isDeclined(publicKey),
		onAuthenticated: (pub) => d.authenticated.push(pub),
		...where,
	});
	sessions.push(session);
	return session;
}
/** A device's sessions over the relay, and a way to connect two of them as an announce does. */
const relays = new Map<string, ReturnType<typeof fakeRelay>>();
async function onRelay(d: Device, host?: RosterSyncWasm): Promise<MeshSession> {
	const relay = fakeRelay();
	relays.set(d.pub, relay);
	return run(d, { join: relay.join }, host);
}
/** A device's session over a fresh relay, with some options of its own. */
async function runWith(
	d: Device,
	host: RosterSyncWasm,
	extra: Partial<RosterSyncOptions>,
): Promise<MeshSession> {
	const relay = fakeRelay();
	relays.set(d.pub, relay);
	return run(d, { join: relay.join, ...extra }, host);
}
function connect(x: Device, y: Device): { x: PeerSession; y: PeerSession } {
	const { a, b } = peerPipe();
	const ends = { x: { ...a, remotePubkey: y.pub }, y: { ...b, remotePubkey: x.pub } };
	relays.get(x.pub)?.dial(ends.x);
	relays.get(y.pub)?.dial(ends.y);
	return ends;
}
const waitingIds = async (d: Device) => (await d.store.waiting()).map((w) => w.entry.id);

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "Date"] });
	vi.setSystemTime(DEC_1);
});
afterEach(() => {
	for (const s of sessions.splice(0)) s.stop();
	relays.clear();
	vi.useRealTimers();
});

const K = "K";
const Y = entry("ywk", "yWkabXxI");
const A = entry("i2u", "I2u3ertS");
/** Y knows only itself; A knows both, and so thinks Y a member. */
const pair = () => ({
	y: device("yWkabXxI", { devices: [Y], revoked: [], records: [admit(K, Y)] }, K),
	a: device("I2u3ertS", { devices: [A, Y], revoked: [], records: [admit(K, A)] }, K),
});

describe("the desktop link has no vault in it", () => {
	it("a browser syncing another vault isn't kept waiting in the vault the desktop has open", async () => {
		// The desktop has one sync identity for all its vaults (clients/desktop/src/sync/keys.ts); the
		// extension has one per vault. Both vaults are synced between the two; the desktop has Work
		// open, the browser Personal.
		const desk = entry("desk", "DeskKey1");
		const browserWork = entry("bw", "BrowWork");
		const browserPersonal = entry("bp", "BrowPers");
		const work = device(
			"DeskKey1",
			{ devices: [desk, browserWork], revoked: [], records: [admit("K-work", desk, browserWork)] },
			"K-work",
		);
		const personal = device(
			"BrowPers",
			{
				devices: [desk, browserPersonal],
				revoked: [],
				records: [admit("K-personal", desk, browserPersonal)],
			},
			"K-personal",
		);
		const { a, b } = peerPipe();
		await run(work, {
			peerSource: async ({ onPeer }) => {
				onPeer({ ...a, remotePubkey: "desktop" });
				return { stop() {} };
			},
		});
		await run(personal, {
			peerSource: async ({ onPeer }) => {
				onPeer({ ...b, remotePubkey: "desktop" });
				return { stop() {} };
			},
		});
		await vi.advanceTimersByTimeAsync(3 * TICK);
		expect(await work.store.waiting()).toEqual([]);
	});

	it("turns away a device the roster doesn't hold over the link before any handshake", async () => {
		const { y, a } = pair();
		const host = wasm();
		const shakes = [
			vi.spyOn(host, "handshake_start_initiator"),
			vi.spyOn(host, "handshake_start_responder"),
		];
		const { a: endY, b: endA } = peerPipe();
		await run(
			y,
			{
				peerSource: async ({ onPeer }) => {
					onPeer({ ...endY, remotePubkey: a.pub });
					return { stop() {} };
				},
			},
			host,
		);
		await run(a, {
			peerSource: async ({ onPeer }) => {
				onPeer({ ...endA, remotePubkey: y.pub });
				return { stop() {} };
			},
		});
		await vi.advanceTimersByTimeAsync(3 * TICK);
		expect(await y.store.waiting()).toEqual([]);
		for (const shake of shakes) expect(shake).not.toHaveBeenCalled();
		expect(y.log).toContain("⚠ I2u3ertS not in roster, ignoring");

		// The same two over the relay: there, it is heard.
		await onRelay(y);
		await onRelay(a);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(3 * TICK);
		expect(await waitingIds(y)).toEqual([A.id]);
	});
});

describe("hearings over time", () => {
	it("a device this one removed is not heard, whole envelope and all, every ten minutes", async () => {
		const R = entry("rmv", "RmvdDev1");
		// Removed here before revokedKeys existed (any removal by a build before 2026-11-29): a
		// tombstone, no key. R was never told, so it still counts this device a member.
		const y = device(
			"yWkabXxI",
			{
				devices: [Y],
				revoked: [{ id: R.id, hlc: { wall: DEC_1 - 1000, counter: 0, node: "ywk" } }],
				records: [admit(K, Y)],
			},
			K,
		);
		const r = device("RmvdDev1", { devices: [R, Y], revoked: [], records: [admit(K, R)] }, K);
		const yHost = wasm();
		const shakes = [
			vi.spyOn(yHost, "handshake_start_initiator"),
			vi.spyOn(yHost, "handshake_start_responder"),
		];
		// What R sends Y: count whole envelopes on the wire (they carry "entries").
		let wholeEnvelopes = 0;
		await onRelay(y, yHost);
		await onRelay(r);
		// The mesh brings them together at every announce (30 s) for an hour.
		for (let t = 0; t < 120; t++) {
			const { a, b } = peerPipe();
			const recv = a.channel.recv.bind(a.channel);
			const seen = {
				...a,
				remotePubkey: r.pub,
				channel: {
					...a.channel,
					recv: async () => {
						const m = await recv();
						if (m.includes('"entries"')) wholeEnvelopes++;
						return m;
					},
				},
			};
			relays.get(y.pub)?.dial(seen);
			relays.get(r.pub)?.dial({ ...b, remotePubkey: y.pub });
			await vi.advanceTimersByTimeAsync(30_000);
		}
		const handshakes = shakes.reduce((n, s) => n + s.mock.calls.length, 0);
		// Its id is tombstoned here, so no hearing can ever keep it: it's refused every time.
		expect(await y.store.waiting()).toEqual([]);
		expect({ handshakes, wholeEnvelopes }).toEqual({ handshakes: 1, wholeEnvelopes: 1 });
	});

	it("a stranger that never sent a key doesn't use up the hearings", async () => {
		const { y, a } = pair();
		await onRelay(y);
		await onRelay(a);
		// What a relay peer recreated by a stray frame looks like: its first message is no key.
		for (let n = 0; n < 8; n++) {
			const { channel, push } = makeChannel(() => {});
			relays.get(y.pub)?.dial({ remotePubkey: `stray${n}`, initiator: false, channel, close() {} });
			push(`bm9pc2Ut${n}YmVhdA==`);
			await vi.advanceTimersByTimeAsync(10);
		}
		connect(y, a);
		await vi.advanceTimersByTimeAsync(3 * TICK);
		expect(await waitingIds(y)).toEqual([A.id]);
	});

	it("a hearing over relay-forward doesn't spend the hearings on the stranger's own heartbeats", async () => {
		const { y, a } = pair();
		// Noise ciphertexts differ every time; a stand-in that keeps that, and fails on plaintext.
		let n = 0;
		const noisy = (): RosterSyncWasm => ({
			...wasm(),
			handshake_encrypt: (_s: number, pt: string) => `ct${n++}~${pt}`,
			handshake_decrypt: (_s: number, ct: string) => {
				const at = ct.indexOf("~");
				if (!ct.startsWith("ct") || at < 0) throw new Error("decrypt failed");
				return ct.slice(at + 1);
			},
		});
		await onRelay(y, noisy());
		await onRelay(a, noisy());
		// Relay-forward: A's relay peer for Y lives on (relay channels have no close), while Y's side
		// is a relay peer that a closed one is replaced by on the next frame (mesh.ensureRelayPeer).
		let toA: (d: string) => void = () => {};
		let current: { push: (d: string) => void; closed: boolean } | null = null;
		let spawned = 0;
		const deliverToY = (d: string) => {
			if (!current || current.closed) {
				const yEnd = makeChannel((m) => toA(m));
				const state = { push: yEnd.push, closed: false };
				current = state;
				spawned++;
				relays.get(y.pub)?.dial({
					remotePubkey: a.pub,
					initiator: false,
					channel: yEnd.channel,
					close: () => {
						state.closed = true;
					},
				});
			}
			current.push(d);
		};
		const aEnd = makeChannel(deliverToY);
		toA = aEnd.push;
		relays
			.get(a.pub)
			?.dial({ remotePubkey: y.pub, initiator: true, channel: aEnd.channel, close() {} });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await waitingIds(y)).toEqual([A.id]);
		const failed = y.log.filter((l) => l.startsWith("handshake failed")).length;
		// One connection, one hearing: none for frames that came after it closed.
		expect({ spawned, failed }).toEqual({ spawned: 1, failed: 0 });
	});

	it("a final refusal is heard again only once this device's roster changes", async () => {
		const { y, a } = pair();
		// Its own entry is unsigned: refused, and nothing on the wire will change that soon.
		const { sig: _unsigned, ...unsigned } = A;
		a.roster = { ...a.roster, devices: [unsigned, Y] };
		await onRelay(y);
		await onRelay(a);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		a.roster = { ...a.roster, devices: [A, Y] };
		for (const _ of [1, 2, 3]) {
			await vi.advanceTimersByTimeAsync(2 * HOUR);
			connect(y, a);
			await vi.advanceTimersByTimeAsync(TICK);
		}
		expect(await y.store.waiting()).toEqual([]);
		// Its roster moves on (here, a record arrives): heard at the next meeting, and kept.
		y.roster = { ...y.roster, records: [...(y.roster.records ?? []), admit("K2", Y)] };
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(await waitingIds(y)).toEqual([A.id]);
	});

	it("one whose hearing failed on the way is heard again in ten minutes, then later each time", async () => {
		const y = device("yWkabXxI", { devices: [Y], revoked: [], records: [admit(K, Y)] }, K);
		const yHost = wasm();
		// Y's key sorts after A's, so Y answers A's handshake.
		const shakes = vi.spyOn(yHost, "handshake_start_responder");
		await onRelay(y, yHost);
		/** A connects, finishes the handshake, and is gone before its envelope is across. */
		const attempt = async () => {
			const { channel, push } = makeChannel(() => {});
			relays.get(y.pub)?.dial({ remotePubkey: A.publicKey, initiator: false, channel, close() {} });
			push(A.publicKey);
			push("open");
			await vi.advanceTimersByTimeAsync(130_000);
		};
		await attempt(); // fails 10 s in, when its first frame is due: next at 610 s
		expect(shakes).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(470_000);
		await attempt(); // at 600 s: too soon
		expect(shakes).toHaveBeenCalledTimes(1);
		await attempt(); // at 730 s: heard, fails at 740 s, and now waits twenty minutes, to 1940 s
		expect(shakes).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1_040_000);
		await attempt(); // at 1900 s: too soon
		expect(shakes).toHaveBeenCalledTimes(2);
		await attempt(); // at 2030 s
		expect(shakes).toHaveBeenCalledTimes(3);
	});

	it("one the user declined isn't shaken hands with again", async () => {
		const { y, a } = pair();
		const yHost = wasm();
		await onRelay(y, yHost);
		await onRelay(a);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(await waitingIds(y)).toEqual([A.id]);
		await y.store.decline(A.id);
		const shakes = [
			vi.spyOn(yHost, "handshake_start_initiator"),
			vi.spyOn(yHost, "handshake_start_responder"),
		];
		await vi.advanceTimersByTimeAsync(7 * HOUR);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		for (const shake of shakes) expect(shake).not.toHaveBeenCalled();
		expect(await y.store.waiting()).toEqual([]);
	});
});

describe("what a hearing costs", () => {
	it("one stranger at a time, and eight at most in ten minutes", async () => {
		const y = device("yWkabXxI", { devices: [Y], revoked: [], records: [admit(K, Y)] }, K);
		const yHost = wasm();
		const shakes = [
			vi.spyOn(yHost, "handshake_start_initiator"),
			vi.spyOn(yHost, "handshake_start_responder"),
		];
		const handshakes = () => shakes.reduce((n, s) => n + s.mock.calls.length, 0);
		await onRelay(y, yHost);
		const strangers = Array.from({ length: 9 }, (_, n) => {
			const e = entry(`s${n}`, `Strang0${n}`);
			return device(`Strang0${n}`, { devices: [e, Y], revoked: [], records: [admit(K, e)] }, K);
		});
		for (const s of strangers) await onRelay(s);
		const [slow, ...rest] = strangers as [Device, ...Device[]];
		// The first is slow: its envelope is seven seconds behind its handshake.
		const slowEnds = peerPipeHeldAfter(2, 7_000);
		relays.get(y.pub)?.dial({ ...slowEnds.a, remotePubkey: slow.pub });
		relays.get(slow.pub)?.dial({ ...slowEnds.b, remotePubkey: y.pub });
		await vi.advanceTimersByTimeAsync(TICK);
		expect(handshakes()).toBe(1);
		// The rest knock while it is heard: turned away before any handshake, in line for later.
		for (const s of rest) connect(y, s);
		await vi.advanceTimersByTimeAsync(2_000);
		expect(handshakes()).toBe(1);
		expect(await y.store.waiting()).toEqual([]);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(await waitingIds(y)).toEqual(["s0"]);
		// They come back at each announce, every 30 s, and the first in line is heard each time.
		for (let round = 0; round < 9; round++) {
			const kept = new Set(await waitingIds(y));
			for (const s of rest) if (!kept.has(s.roster.devices[0]?.id ?? "")) connect(y, s);
			await vi.advanceTimersByTimeAsync(30_000);
		}
		expect(await waitingIds(y)).toHaveLength(8);
		expect(handshakes()).toBe(8);
	});

	it("a stranger whose handshake fails hands its turn back at once", async () => {
		const { y, a } = pair();
		await onRelay(y);
		await onRelay(a);
		// It claims a key and never answers the handshake, which gives up after fifteen seconds.
		const { channel, push } = makeChannel(() => {});
		relays.get(y.pub)?.dial({ remotePubkey: "Xstrangr", initiator: false, channel, close() {} });
		push("Xstrangr");
		await vi.advanceTimersByTimeAsync(16_000);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(await waitingIds(y)).toEqual([A.id]);
	});

	it("a stranger's failures are remembered while others are heard", async () => {
		const y = device("yWkabXxI", { devices: [Y], revoked: [], records: [admit(K, Y)] }, K);
		const yHost = wasm();
		const shakes = vi.spyOn(yHost, "handshake_start_responder");
		const ofA = () => shakes.mock.calls.filter(([, remote]) => remote === A.publicKey).length;
		await onRelay(y, yHost);
		const attempt = async () => {
			const { channel, push } = makeChannel(() => {});
			relays.get(y.pub)?.dial({ remotePubkey: A.publicKey, initiator: false, channel, close() {} });
			push(A.publicKey);
			push("open");
			await vi.advanceTimersByTimeAsync(130_000);
		};
		await attempt(); // fails at 120 s: next at 720 s
		await vi.advanceTimersByTimeAsync(610_000);
		// Another stranger is heard once A's first wait is over, before A comes back.
		const b = entry("bbb", "BStrangr");
		const other = device("BStrangr", { devices: [b, Y], revoked: [], records: [admit(K, b)] }, K);
		await onRelay(other);
		connect(y, other);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(await waitingIds(y)).toEqual(["bbb"]);
		await attempt(); // at 744 s: fails again at 864 s, its second in a row: twenty minutes
		expect(ofA()).toBe(2);
		await vi.advanceTimersByTimeAsync(626_000);
		await attempt(); // at 1500 s: still within them
		expect(ofA()).toBe(2);
	});

	it("a heard peer is sent nothing after the handshake", async () => {
		const { y, a } = pair();
		await onRelay(y);
		await onRelay(a);
		const { a: endY, b: endA } = peerPipe();
		const sent: string[] = [];
		const send = endY.channel.send.bind(endY.channel);
		relays.get(y.pub)?.dial({
			...endY,
			remotePubkey: a.pub,
			channel: {
				...endY.channel,
				send: (m: string) => {
					sent.push(m);
					send(m);
				},
			},
		});
		relays.get(a.pub)?.dial({ ...endA, remotePubkey: y.pub });
		await vi.advanceTimersByTimeAsync(10 * TICK);
		expect(await waitingIds(y)).toEqual([A.id]);
		// Its key, then the one handshake message its seat sends: identity Noise's "open" or "answer".
		expect(sent).toHaveLength(2);
		expect(sent[0]).toBe(y.pub);
		expect(["open", "answer"]).toContain(sent[1]);
		// And the device it only heard doesn't take it for a member it synced with.
		expect(a.authenticated).toEqual([]);
		expect(a.log.some((l) => l.startsWith("synced with"))).toBe(false);
	});

	it("drops the Noise session of each hearing", async () => {
		const { y, a } = pair();
		const yHost = wasm();
		const close = vi.spyOn(yHost, "handshake_close" as never);
		await onRelay(y, yHost);
		await onRelay(a);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(await waitingIds(y)).toEqual([A.id]);
		expect(close).toHaveBeenCalledWith(1);
	});

	it("a hearing ends with its session, and keeps nothing it heard", async () => {
		const { y, a } = pair();
		const ySession = await onRelay(y);
		await onRelay(a);
		const ends = peerPipeHeldAfter(2, 30_000);
		let closed = 0;
		relays.get(y.pub)?.dial({ ...ends.a, remotePubkey: a.pub, close: () => void closed++ });
		relays.get(a.pub)?.dial({ ...ends.b, remotePubkey: y.pub });
		await vi.advanceTimersByTimeAsync(TICK);
		ySession.stop();
		await vi.advanceTimersByTimeAsync(0);
		// Closed at once, not when its envelope finally arrives.
		expect(closed).toBeGreaterThan(0);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(await y.store.waiting()).toEqual([]);
		expect(y.log.some((l) => l.includes("waiting to be let in"))).toBe(false);
	});
});

describe("a full waiting list", () => {
	it("entries the roster now holds don't keep a new device off the list", async () => {
		// Eight devices heard earlier and since brought in by members' rosters: hidden from Settings
		// (liveWaiting), so the user can't remove them, and kept for thirty days.
		const old = Array.from({ length: 8 }, (_, n) => entry(`old${n}`, `OldDev0${n}`));
		const y = device(
			"yWkabXxI",
			{ devices: [Y, ...old], revoked: [], records: [admit(K, Y, ...old)] },
			K,
		);
		await y.store.setWaiting(
			old.map((e, n) => ({
				entry: e,
				records: [admit(K, e)],
				at: DEC_1 - 86_400_000 + n,
				introduced: true as const,
			})),
		);
		expect(liveWaiting(await y.store.waiting(), y.roster, DEC_1)).toEqual([]);
		const a = device("I2u3ertS", { devices: [A, Y], revoked: [], records: [admit(K, A)] }, K);
		await onRelay(y);
		await onRelay(a);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(3 * TICK);
		// The hearing says it kept A, and won't hear it again for six hours...
		expect(y.log).toContain("⚠ I2u3ertS not in roster, waiting to be let in");
		// ...so A had better be on the list the user sees.
		expect(liveWaiting(await y.store.waiting(), y.roster).map((w) => w.entry.id)).toEqual([A.id]);
	});

	it("one there was no room for is heard again soon, not in six hours", async () => {
		const y = device("yWkabXxI", { devices: [Y], revoked: [], records: [admit(K, Y)] }, K);
		const others = Array.from({ length: 8 }, (_, n) => entry(`w${n}`, `Waiting${n}`));
		await y.store.setWaiting(
			others.map((e, n) => ({
				entry: e,
				records: [admit(K, e)],
				at: DEC_1 - HOUR + n,
				introduced: true,
			})),
		);
		const a = device("I2u3ertS", { devices: [A, Y], revoked: [], records: [admit(K, A)] }, K);
		await onRelay(y);
		await onRelay(a);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(y.log).toContain("⚠ I2u3ertS not in roster, ignoring");
		await y.store.decline("w0");
		await vi.advanceTimersByTimeAsync(11 * 60_000);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(await waitingIds(y)).toContain(A.id);
	});
});

describe("someone holding only the group key", () => {
	/** A knock under a key never seen: a handshake, then nothing. Returns the key. */
	let knocks = 0;
	function knock(y: Device, first?: string): string {
		const { channel, push } = makeChannel(() => {});
		const key = `Evil${String(knocks++).padStart(4, "0")}`;
		relays.get(y.pub)?.dial({ remotePubkey: key, initiator: false, channel, close() {} });
		push(key);
		push("open");
		if (first !== undefined) push(first);
		return key;
	}
	const ignored = (d: Device, key: string) => d.log.includes(`⚠ ${key} not in roster, ignoring`);

	it("can't keep a device from being heard by going silent, back under a new key each time", async () => {
		const { y, a } = pair();
		await onRelay(y);
		await onRelay(a);
		const start = Date.now();
		// The re-review's attack: one knock at a time, the next the moment a hearing ends.
		let current = knock(y);
		for (let s = 1; s <= 600 && !(await waitingIds(y)).includes(A.id); s++) {
			if (ignored(y, current)) current = knock(y);
			if (s % 30 === 7) connect(y, a);
			await vi.advanceTimersByTimeAsync(1000);
		}
		expect(await waitingIds(y)).toEqual([A.id]);
		expect(Date.now() - start).toBeLessThan(2 * 60_000);
	});

	it("can't use up the hearings with junk that is refused at once", async () => {
		const { y, a } = pair();
		await onRelay(y);
		await onRelay(a);
		for (let i = 0; i < 24; i++) {
			knock(y, "[");
			await vi.advanceTimersByTimeAsync(50);
		}
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(await waitingIds(y)).toEqual([A.id]);
	});

	it("can't keep the list full past the master password with what it sent before it", async () => {
		// The review's proof: eight knocks on a device with no key yet, each with a record under a key
		// made up for it, kept to check once the password is typed.
		const y = device("yWkabXxI", { devices: [Y], revoked: [], records: [admit(K, Y)] }, null);
		await onRelay(y);
		for (let n = 0; n < 8; n++) {
			const J = entry(`j${n}`, `JunkDev${n}`);
			const j = device(
				`JunkDev${n}`,
				{ devices: [J, Y], revoked: [], records: [admit(`MadeUp${n}`, J)] },
				null,
			);
			await onRelay(j);
			connect(y, j);
			await vi.advanceTimersByTimeAsync(TICK);
		}
		expect(await y.store.waiting()).toHaveLength(8);
		// The password is typed; a month later the user's own device comes.
		y.state = keyed(K);
		for (const s of sessions.splice(0)) s.stop();
		vi.setSystemTime(DEC_1 + 29 * 86_400_000);
		await onRelay(y);
		const a = device("I2u3ertS", { devices: [A, Y], revoked: [], records: [admit(K, A)] }, K);
		await onRelay(a);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(await waitingIds(y)).toEqual([A.id]);
		expect(y.log).toContain("⚠ I2u3ertS not in roster, waiting to be let in");
	});

	it("gets nothing kept when this device's admission state can't be read", async () => {
		// A failed read isn't "no key yet", which would keep every record it sent.
		const y = device("yWkabXxI", { devices: [Y], revoked: [], records: [admit(K, Y)] }, K);
		await runWith(y, wasm(), {
			fetchAdmission: async () => {
				throw new Error("storage unavailable");
			},
		});
		const J = entry("j0", "JunkDev0");
		const j = device(
			"JunkDev0",
			{ devices: [J, Y], revoked: [], records: [admit("MadeUp", J)] },
			null,
		);
		await onRelay(j);
		connect(y, j);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(await y.store.waiting()).toEqual([]);
	});

	it("can't hold a hearing by sending slowly", async () => {
		const { y, a } = pair();
		await onRelay(y);
		await onRelay(a);
		// The first frame of a vault an older version sends first, then a little every few seconds.
		const { channel, push } = makeChannel(() => {});
		relays.get(y.pub)?.dial({ remotePubkey: "SlowDrip", initiator: false, channel, close() {} });
		push("SlowDrip");
		push("open");
		const piece = "e".repeat(32_000);
		push(JSON.stringify({ i: 0, n: 1000, c: `{"entries":"${piece}` }));
		for (let i = 1; i < 6; i++) {
			await vi.advanceTimersByTimeAsync(5_000);
			push(JSON.stringify({ i, n: 1000, c: piece }));
		}
		expect(ignored(y, "SlowDrip")).toBe(true);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(await waitingIds(y)).toEqual([A.id]);
	});
});

describe("a device with no record of its own", () => {
	it("is heard again in half an hour, for the record its master password signs", async () => {
		const y = device("yWkabXxI", { devices: [Y], revoked: [], records: [admit(K, Y)] }, K);
		// Biometric unlock since it updated: its master password never typed, so no record names it.
		const a = device("I2u3ertS", { devices: [A, Y], revoked: [] }, K);
		await onRelay(y);
		await onRelay(a);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		const [bare] = await y.store.waiting();
		expect(bare?.records).toEqual([]);
		// Its user types the password there, which signs one.
		a.roster = { ...a.roster, records: [admit(K, A)] };
		await vi.advanceTimersByTimeAsync(20 * 60_000);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect((await y.store.waiting())[0]?.records).toEqual([]);
		await vi.advanceTimersByTimeAsync(11 * 60_000);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect((await y.store.waiting())[0]?.records).toEqual([admit(K, A)]);
	});

	it("doesn't use up the hearings", async () => {
		const y = device("yWkabXxI", { devices: [Y], revoked: [], records: [admit(K, Y)] }, K);
		await onRelay(y);
		for (let n = 0; n < 12; n++) {
			const e = entry(`b${n}`, `BareDev${n}`);
			const bare = device(`BareDev${n}`, { devices: [e, Y], revoked: [] }, null);
			await onRelay(bare);
			connect(y, bare);
			await vi.advanceTimersByTimeAsync(TICK);
		}
		const a = device("I2u3ertS", { devices: [A, Y], revoked: [], records: [admit(K, A)] }, K);
		await onRelay(a);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(await waitingIds(y)).toContain(A.id);
	});

	it("doesn't use up the hearings when there's no room for it either", async () => {
		// The review's proof: eight with no record, each finding the list full, closed the window.
		const y = device("yWkabXxI", { devices: [Y], revoked: [], records: [admit(K, Y)] }, K);
		const named = Array.from({ length: 8 }, (_, n) => entry(`w${n}`, `Waiting${n}`));
		await y.store.setWaiting(
			named.map((e, n) => ({ entry: e, records: [], at: DEC_1 - HOUR + n })),
		);
		await onRelay(y);
		for (let n = 0; n < 8; n++) {
			const e = entry(`b${n}`, `BareDev${n}`);
			const bare = device(`BareDev${n}`, { devices: [e, Y], revoked: [] }, null);
			await onRelay(bare);
			connect(y, bare);
			await vi.advanceTimersByTimeAsync(TICK);
		}
		expect(y.log).toContain("⚠ BareDev7 not in roster, ignoring");
		// The list gets room again, and the user's own device is heard.
		await y.store.setWaiting([]);
		const a = device("I2u3ertS", { devices: [A, Y], revoked: [], records: [admit(K, A)] }, K);
		await onRelay(a);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(await waitingIds(y)).toEqual([A.id]);
	});
});

describe("when a device is heard again", () => {
	it("is remembered by the vault, not the session", async () => {
		const y = device("yWkabXxI", { devices: [Y], revoked: [], records: [admit(K, Y)] }, K);
		// Its own entry is unsigned: refused, for a day.
		const { sig: _unsigned, ...unsigned } = A;
		const a = device("I2u3ertS", { devices: [unsigned, Y], revoked: [] }, K);
		const stored = new Map<string, unknown>();
		const hearingLog = {
			load: async () => stored.get("log"),
			save: async (log: unknown) => {
				stored.set("log", structuredClone(log));
			},
		};
		const yHost = wasm();
		const shakes = vi.spyOn(yHost, "handshake_start_responder");
		const first = await runWith(y, yHost, { hearingLog });
		await onRelay(a);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(shakes).toHaveBeenCalledTimes(1);
		// A lock and unlock, or Sync now: a new session, within the day.
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		first.stop();
		const before = a.envelopesSent;
		await runWith(y, yHost, { hearingLog });
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(shakes).toHaveBeenCalledTimes(1);
		expect(a.envelopesSent).toBe(before);
	});

	it("is remembered for 256 devices at most", async () => {
		const saved: unknown[] = [];
		const policy = hearings({
			log: { load: async () => undefined, save: async (l) => void saved.push(l) },
		});
		const roster = { devices: [Y], revoked: [] };
		for (let n = 0; n < 300; n++)
			policy.heard(`Key${String(n).padStart(5, "0")}`, "refused", roster);
		await vi.advanceTimersByTimeAsync(0);
		const last = saved.at(-1) as { after: unknown[] };
		expect(last.after).toHaveLength(256);
	});
});

describe("a hearing that hangs", () => {
	/** What `mayHear` answers within ten seconds, or undefined while it hasn't. */
	async function answerOf(policy: ReturnType<typeof hearings>): Promise<boolean | undefined> {
		let answer: boolean | undefined;
		void Promise.resolve(policy.mayHear("Strang01", { devices: [Y], revoked: [] })).then((a) => {
			answer = a;
		});
		await vi.advanceTimersByTimeAsync(10_000);
		return answer;
	}

	it("doesn't wait on a declined check that never answers: it isn't heard this time", async () => {
		const policy = hearings({ isDeclined: () => new Promise<boolean>(() => {}) });
		expect(await answerOf(policy)).toBe(false);
	});

	it("doesn't wait on a hearing log that never loads", async () => {
		const hung = { load: () => new Promise<unknown>(() => {}), save: async () => {} };
		expect(await answerOf(hearings({ log: hung, isDeclined: async () => false }))).toBe(true);
	});

	it("gives the turn back when keeping its device never answers", async () => {
		const y = device("yWkabXxI", { devices: [Y], revoked: [], records: [admit(K, Y)] }, K);
		const { a } = pair();
		const B = entry("bbb", "BStrangr");
		const b = device("BStrangr", { devices: [B, Y], revoked: [], records: [admit(K, B)] }, K);
		let pushes = 0;
		// The first keep never comes back, as when the group lock's holder awaits a hung native call.
		await runWith(y, wasm(), {
			pushWaiting: (json) => {
				pushes++;
				if (pushes === 1) return new Promise(() => {});
				return y.store.addWaiting(WaitingListSchema.parse(JSON.parse(json)));
			},
		});
		await onRelay(a);
		await onRelay(b);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(pushes).toBe(1);
		for (let i = 0; i < 4; i++) {
			connect(y, b);
			await vi.advanceTimersByTimeAsync(30_000);
		}
		expect(await waitingIds(y)).toEqual([B.id]);
	});
});

describe("reading a stranger's first message", () => {
	/** A stranger whose frames are `frames`, decrypted as they are (identity Noise). */
	const stranger = (frames: string[]) => {
		let next = 0;
		let decrypted = 0;
		return {
			recv: async () => frames[next++] ?? null,
			decrypt: async (c: string) => {
				decrypted += c.length;
				return c;
			},
			decrypted: () => decrypted,
		};
	};
	const framed = (parts: string[]) =>
		parts.map((c, i) => JSON.stringify({ i, n: parts.length, c }));
	const roster = encodeRoster({ devices: [A, Y], revoked: [], records: [admit(K, A)] });

	it("reads no more than 16 MiB of it, whatever the frames claim to carry", async () => {
		// The cap counted frames, but a frame may carry 65,519 bytes, not the sender's usual 32 KiB.
		const plain = "a".repeat(65_519);
		const s = stranger(framed(Array.from({ length: 512 }, () => plain)));
		expect(await readIntroduction(s)).toBe("refused");
		expect(s.decrypted()).toBeLessThanOrEqual(16 * 1024 * 1024 + 65_519);
	});

	it("stops at the roster, which this version sends first, before the vault", async () => {
		const envelope = JSON.stringify({ roster, entries: "e".repeat(200_000) });
		const parts = envelope.match(/[\s\S]{1,32768}/g) ?? [];
		const s = stranger(framed(parts));
		expect(await readIntroduction(s)).toBe(roster);
		expect(s.decrypted()).toBeLessThan(40_000);
	});

	it("finds the roster behind the vault an older version sends first, without parsing the vault", async () => {
		const entries = JSON.stringify({ entries: [{ id: "x", ciphertext: '"quoted" \\ escaped' }] });
		const envelope = JSON.stringify({ entries, roster });
		const parts = envelope.match(/[\s\S]{1,1000}/g) ?? [];
		expect(await readIntroduction(stranger(framed(parts)))).toBe(roster);
		// One that fits a single frame goes as one bare ciphertext.
		expect(await readIntroduction(stranger([envelope]))).toBe(roster);
	});

	it("refuses what isn't a sync envelope, without parsing it whole", async () => {
		for (const bad of [
			"[".repeat(90_000),
			JSON.stringify({ roster: { devices: [] } }),
			JSON.stringify({ entries: "e" }),
			`{"roster":"${"r".repeat(ROSTER_CHARS + 1)}"}`,
			'{"ro\\ster":"x"}',
		]) {
			const parts = bad.match(/[\s\S]{1,32768}/g) ?? [];
			expect(await readIntroduction(stranger(framed(parts)))).toBe("refused");
		}
	});

	it("says it failed, not refused, when the stranger goes before its roster is across", async () => {
		const envelope = JSON.stringify({ entries: "e".repeat(70_000), roster });
		const parts = envelope.match(/[\s\S]{1,32768}/g) ?? [];
		expect(await readIntroduction(stranger(framed(parts).slice(0, 2)))).toBe("failed");
	});
});

/** Two connected ends, "a" for this device and "b" for the stranger, where everything b sends after
 * its first `pass` messages arrives `ms` late. */
function peerPipeHeldAfter(pass: number, ms: number): { a: PeerSession; b: PeerSession } {
	let pushA: (d: string) => void = () => {};
	let pushB: (d: string) => void = () => {};
	let sentByB = 0;
	const endA = makeChannel((d) => pushB(d));
	const endB = makeChannel((d) => {
		if (++sentByB <= pass) pushA(d);
		else setTimeout(() => pushA(d), ms);
	});
	pushA = endA.push;
	pushB = endB.push;
	return {
		a: { remotePubkey: "b", initiator: true, channel: endA.channel, close() {} },
		b: { remotePubkey: "a", initiator: false, channel: endB.channel, close() {} },
	};
}

describe("hearing out one stranger", () => {
	it("keeps nothing it judged after its session stopped", async () => {
		const life = { stopped: false };
		const pushWaiting = vi.fn(async () => ({ kept: [A.id], full: [] }));
		const envelope = JSON.stringify({
			roster: encodeRoster({ devices: [A, Y], revoked: [], records: [admit(K, A)] }),
			entries: "",
		});
		const frames = [envelope];
		const s = {
			kind: "stranger" as const,
			peerPub: A.publicKey,
			recv: async () => frames.shift() ?? null,
			decrypt: async (c: string) => c,
			forget: async () => {},
			close: () => {},
		};
		await hear(
			{
				roster: { devices: [Y], revoked: [], records: [admit(K, Y)] },
				wasm: wasm(),
				// The session stops while the stranger is being judged.
				fetchAdmission: async () => {
					life.stopped = true;
					return keyed(K);
				},
				report: () => {},
				pushWaiting,
				stopped: () => life.stopped,
			},
			s,
			hearings(),
		);
		expect(pushWaiting).not.toHaveBeenCalled();
	});
});
