// A member's Noise session lives as long as its peer does. The crypto host keeps 1024 sessions at
// most, the oldest going first, so one never closed would in time push out a live member's, whose
// sends then fail. Over real sessions on in-memory pipes and fake timers.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeRelay, identityWasm, peerPipe, relayWasm, rosterOf } from "../../test/transport-fakes";
import { encodeRoster } from "..";
import type { RosterPayload } from "../roster";
import type { PeerSession } from "./mesh";
import type { MeshSession } from "./peer-session";
import { type RosterSyncWasm, startRosterSync } from "./roster-sync";

const TICK = 4000;
const Y = "yyyy";
const A = "aaaa";
const B = "bbbb";

/** A crypto host that numbers its sessions, and can lose one as the bounded registry does. */
function host() {
	let next = 1;
	const closed: number[] = [];
	const lost = new Set<number>();
	const gone = (sid: number) => lost.has(sid) || closed.includes(sid);
	const wasm = {
		...relayWasm(identityWasm()),
		handshake_start_initiator: () => ({ sessionId: next++, message: "open" }),
		handshake_start_responder: () => next++,
		handshake_encrypt: (sid: number, pt: string) => {
			if (gone(sid)) throw new Error("unknown session");
			return pt;
		},
		handshake_decrypt: (sid: number, ct: string) => {
			if (gone(sid)) throw new Error("unknown session");
			return ct;
		},
		handshake_close: (sid: number) => {
			closed.push(sid);
		},
	} as RosterSyncWasm;
	return { wasm, closed, lost };
}

interface Device {
	pub: string;
	host: ReturnType<typeof host>;
	relay: ReturnType<typeof fakeRelay>;
	session: MeshSession;
	/** The entries payloads it merged, by sender. */
	got: string[];
	payload: string;
}

const sessions: MeshSession[] = [];
async function device(pub: string, roster: RosterPayload): Promise<Device> {
	const relay = fakeRelay();
	const d = { pub, host: host(), relay, got: [], payload: `v1-of-${pub}` } as unknown as Device;
	d.session = await startRosterSync({
		relayUrl: "wss://relay.invalid",
		groupKeyB64: "unused",
		devicePrivB64: `priv-${pub}`,
		devicePubB64: pub,
		roster,
		wasm: d.host.wasm,
		report: () => {},
		fetchLocalPayload: async () => JSON.stringify({ entries: [d.payload], tombstones: [] }),
		pushRemotePayload: async (json) => {
			d.got.push(json);
		},
		fetchLocalRoster: async () => encodeRoster(roster),
		join: relay.join,
	});
	sessions.push(d.session);
	return d;
}
function connect(x: Device, y: Device): { x: PeerSession; y: PeerSession } {
	const { a, b } = peerPipe();
	const ends = { x: { ...a, remotePubkey: y.pub }, y: { ...b, remotePubkey: x.pub } };
	x.relay.dial(ends.x);
	y.relay.dial(ends.y);
	return ends;
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setInterval", "setTimeout", "Date"] });
});
afterEach(() => {
	for (const s of sessions.splice(0)) s.stop();
	vi.useRealTimers();
});

const all = rosterOf([Y, A, B]);

describe("a member's Noise session", () => {
	it("is dropped when its peer goes quiet and is reaped", async () => {
		const y = await device(Y, all);
		const a = await device(A, all);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(y.got).toHaveLength(1);
		a.session.stop();
		await vi.advanceTimersByTimeAsync(30_000);
		expect(y.host.closed).toEqual([1]);
	});

	it("is dropped when the session stops", async () => {
		const y = await device(Y, all);
		const a = await device(A, all);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		y.session.stop();
		expect(y.host.closed).toEqual([1]);
	});

	it("is dropped when the same peer connects again", async () => {
		const y = await device(Y, all);
		const a = await device(A, all);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		expect(y.host.closed).toEqual([1]);
	});
});

describe("a send that fails", () => {
	it("doesn't keep the others from what changed", async () => {
		const y = await device(Y, all);
		const a = await device(A, all);
		const b = await device(B, all);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(TICK);
		connect(y, b);
		await vi.advanceTimersByTimeAsync(TICK);
		// The host lost A's session, as its bounded registry does to the oldest.
		y.host.lost.add(1);
		y.payload = "v2-of-yyyy";
		await vi.advanceTimersByTimeAsync(TICK);
		expect(b.got.at(-1)).toContain("v2-of-yyyy");
		// A is let go, so it can connect again with a session that works.
		expect(y.host.closed).toContain(1);
		connect(y, a);
		await vi.advanceTimersByTimeAsync(2 * TICK);
		expect(a.got.at(-1)).toContain("v2-of-yyyy");
	});
});
