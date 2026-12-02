import { afterEach, describe, expect, it, vi } from "vitest";
import { identityWasm, peerPipe, rosterOf } from "../../test/transport-fakes";
import type { PeerSession } from "./mesh";
import { authenticateMember, authenticateOrHear, type HearingGate } from "./peer-auth";

describe("authenticateMember skipPeer", () => {
	it("closes a peer it is told to skip before any handshake", async () => {
		const { a, b, closed } = peerPipe();
		const wasm = identityWasm();
		const init = vi.spyOn(wasm, "handshake_start_initiator");
		const resp = vi.spyOn(wasm, "handshake_start_responder");
		const reports: string[] = [];
		b.channel.send("bbbb");

		const result = await authenticateMember(
			{
				devicePrivB64: "priv-aaaa",
				devicePubB64: "aaaa",
				roster: rosterOf(["aaaa", "bbbb"]),
				wasm,
				report: (r) => reports.push(r),
				skipPeer: (pub) => pub === "bbbb",
			},
			a,
		);

		expect(result).toBeNull();
		expect(closed()).toBe(1);
		expect(init).not.toHaveBeenCalled();
		expect(resp).not.toHaveBeenCalled();
		expect(reports).toContain("bbbb is on the local link, not over the relay");
	});

	it("skips it for good where the transport can, so its next hello does not reconnect", async () => {
		const { a, b, closed } = peerPipe();
		const skip = vi.fn();
		b.channel.send("bbbb");

		await authenticateMember(
			{
				devicePrivB64: "priv-aaaa",
				devicePubB64: "aaaa",
				roster: rosterOf(["aaaa", "bbbb"]),
				wasm: identityWasm(),
				report: () => {},
				skipPeer: (pub) => pub === "bbbb",
			},
			{ ...a, skip },
		);

		expect(skip).toHaveBeenCalledOnce();
		expect(closed()).toBe(0);
	});

	it("authenticates a peer skipPeer does not name", async () => {
		const { a, b } = peerPipe();
		const side = (pub: string, peer: typeof a) =>
			authenticateMember(
				{
					devicePrivB64: `priv-${pub}`,
					devicePubB64: pub,
					roster: rosterOf(["aaaa", "bbbb"]),
					wasm: identityWasm(),
					report: () => {},
					skipPeer: (other) => other === "cccc",
				},
				peer,
			);
		const [fromA, fromB] = await Promise.all([side("aaaa", a), side("bbbb", b)]);
		expect(fromA?.peerPub).toBe("bbbb");
		expect(fromB?.peerPub).toBe("aaaa");
	});
});

describe("a peer the roster doesn't hold", () => {
	const opts = (pub: string, roster: string[]) => ({
		devicePrivB64: `priv-${pub}`,
		devicePubB64: pub,
		roster: rosterOf(roster),
		wasm: identityWasm(),
		report: () => {},
	});
	const gate = (hear: boolean, asked: string[] = []): HearingGate => ({
		mayHear: (p) => {
			asked.push(p);
			return hear;
		},
	});

	it("is closed before any handshake by a member-only session, whatever it is", async () => {
		// File sync authenticates this way: it has nothing that could hear a stranger out.
		const { a, b, closed } = peerPipe();
		const o = opts("aaaa", ["aaaa"]);
		const init = vi.spyOn(o.wasm, "handshake_start_initiator");
		b.channel.send("bbbb");
		expect(await authenticateMember(o, a)).toBeNull();
		expect(closed()).toBe(1);
		expect(init).not.toHaveBeenCalled();
	});

	it("is closed before any handshake unless the gate says to hear it", async () => {
		const { a, b, closed } = peerPipe();
		b.channel.send("bbbb");
		expect(await authenticateOrHear(opts("aaaa", ["aaaa"]), a, gate(false))).toBeNull();
		expect(closed()).toBe(1);
	});

	it("proves who it is with the handshake, and can be read but not written to", async () => {
		const { a, b } = peerPipe();
		const asked: string[] = [];
		const [fromA, fromB] = await Promise.all([
			authenticateOrHear(opts("aaaa", ["aaaa"]), a, gate(true, asked)),
			authenticateOrHear(opts("bbbb", ["aaaa", "bbbb"]), b, gate(true)),
		]);
		expect(asked).toEqual(["bbbb"]);
		expect(fromB).toMatchObject({ kind: "member", peerPub: "aaaa" });
		expect(fromA).toMatchObject({ kind: "stranger", peerPub: "bbbb" });
		expect(Object.keys(fromA ?? {}).sort()).toEqual([
			"close",
			"decrypt",
			"forget",
			"kind",
			"peerPub",
			"recv",
		]);
	});

	it("isn't asked about, or shaken hands with, when what it sent isn't shaped like a key", async () => {
		const asked: string[] = [];
		for (const junk of ["bm9pc2UtYmVhdA==", "aaa", "ct1~{}", "aa a"]) {
			const { a, b, closed } = peerPipe();
			const o = opts("aaaa", ["aaaa"]);
			const init = vi.spyOn(o.wasm, "handshake_start_initiator");
			const resp = vi.spyOn(o.wasm, "handshake_start_responder");
			b.channel.send(junk);
			expect(await authenticateOrHear(o, a, gate(true, asked))).toBeNull();
			expect(closed()).toBe(1);
			expect(init).not.toHaveBeenCalled();
			expect(resp).not.toHaveBeenCalled();
		}
		expect(asked).toEqual([]);
	});
});

describe("a stranger's Noise session", () => {
	it("is dropped with forget, and close wakes a read waiting on it", async () => {
		const { a, b } = peerPipe();
		const wasm = { ...identityWasm(), handshake_close: vi.fn() };
		const [stranger] = await Promise.all([
			authenticateOrHear(
				{
					devicePrivB64: "priv-aaaa",
					devicePubB64: "aaaa",
					roster: rosterOf(["aaaa"]),
					wasm,
					report: () => {},
				},
				a,
				{ mayHear: () => true },
			),
			authenticateOrHear(
				{
					devicePrivB64: "priv-bbbb",
					devicePubB64: "bbbb",
					roster: rosterOf(["aaaa", "bbbb"]),
					wasm: identityWasm(),
					report: () => {},
				},
				b as PeerSession,
				{ mayHear: () => false },
			),
		]);
		if (stranger?.kind !== "stranger") throw new Error("expected a stranger");
		const waiting = stranger.recv();
		stranger.close();
		expect(await waiting).toBeNull();
		await stranger.forget();
		expect(wasm.handshake_close).toHaveBeenCalledWith(1);
	});
});

describe("a handshake that doesn't finish", () => {
	afterEach(() => vi.useRealTimers());
	const opts = (wasm: ReturnType<typeof identityWasm>) => ({
		devicePrivB64: "priv-aaaa",
		devicePubB64: "aaaa",
		roster: rosterOf(["aaaa"]),
		wasm,
		report: () => {},
	});

	it("drops the Noise session it started when the other side's message doesn't open", async () => {
		const { a, b } = peerPipe();
		const wasm = {
			...identityWasm(),
			handshake_read: () => {
				throw new Error("bad message");
			},
			handshake_close: vi.fn(),
		};
		b.channel.send("bbbb");
		b.channel.send("not noise");
		expect(await authenticateOrHear(opts(wasm), a, { mayHear: () => true })).toBeNull();
		expect(wasm.handshake_close).toHaveBeenCalledWith(1);
	});

	it("drops the session of one that stalls, even when the host made it after giving up", async () => {
		vi.useFakeTimers();
		const { a, b } = peerPipe();
		let made = (_id: number) => {};
		const wasm = {
			...identityWasm(),
			// A native call that answers late, after the handshake timed out.
			handshake_start_initiator: () =>
				new Promise<{ sessionId: number; message: string }>((resolve) => {
					made = (id) => resolve({ sessionId: id, message: "open" });
				}),
			handshake_close: vi.fn(),
		};
		b.channel.send("bbbb");
		const result = authenticateOrHear(opts(wasm), a, { mayHear: () => true });
		await vi.advanceTimersByTimeAsync(16_000);
		expect(await result).toBeNull();
		made(7);
		await vi.advanceTimersByTimeAsync(0);
		expect(wasm.handshake_close).toHaveBeenCalledWith(7);
	});
});
