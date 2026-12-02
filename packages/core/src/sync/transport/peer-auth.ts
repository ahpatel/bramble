// The authentication every ongoing session runs on a fresh peer, whatever it then carries: swap
// device static keys, check the peer is in the CURRENT roster, then complete Noise KK keyed by
// those statics. A relay is not in the roster, so it can never complete it. Shared by entry sync
// and blob sync so the two cannot drift into two ideas of who may connect. See docs/p2p-sync.md.

import { withTimeout } from "../../util/with-timeout";
import { decodeRoster, type RosterPayload } from "..";
import { type Awaitable, type PumpWasm, runInitiator, runResponder } from "./handshake";
import type { PeerSession } from "./mesh";

/** The Noise KK roster-auth + transport exports. Returns are Awaitable so the native
 * plugin (async bridge) and the in-webview WASM module share one interface. */
export interface RosterHandshakeWasm extends PumpWasm {
	handshake_start_initiator(
		privB64: string,
		remotePubB64: string,
	): Awaitable<{
		sessionId: number;
		message: string;
	}>;
	handshake_start_responder(privB64: string, remotePubB64: string): Awaitable<number>;
	handshake_encrypt(sessionId: number, plaintext: string): Awaitable<string>;
	handshake_decrypt(sessionId: number, ciphertextB64: string): Awaitable<string>;
	/** Drop a session's keys. Every host has it; a stand-in may not. */
	handshake_close?(sessionId: number): Awaitable<void>;
}

// The relay is best-effort live fan-out (ephemeral, no store), so a frame dropped mid
// handshake would hang recv() forever. Bound the handshake; on timeout we abandon this
// attempt and the periodic resume (Firefox keep-alive / a peer's re-announce) retries.
const HANDSHAKE_TIMEOUT_MS = 15_000;

export interface PeerAuthOptions {
	devicePrivB64: string;
	devicePubB64: string;
	roster: RosterPayload;
	/** Read this device's roster (JSON), so a revocation applies to a live session. */
	fetchLocalRoster?: () => Promise<string>;
	wasm: RosterHandshakeWasm;
	report: (status: string) => void;
	/** Close this peer before any handshake: it is reachable on the local link instead. */
	skipPeer?: (peerPub: string) => boolean;
}

/** A peer the roster holds, that proved its key. */
export interface MemberPeer {
	kind: "member";
	peerPub: string;
	sessionId: number;
}

/**
 * A peer the roster doesn't hold, that proved its key, kept only to be heard out. It can be read and
 * closed, and nothing can be sent to it: whatever it is, it gets nothing from this device.
 */
export interface Stranger {
	kind: "stranger";
	peerPub: string;
	/** Its next frame as it arrived, still encrypted; null once it's closed. */
	recv(): Promise<string | null>;
	/** A frame's Noise ciphertext, decrypted, in the order it was sent. */
	decrypt(ciphertext: string): Promise<string>;
	/** Drop its Noise session. */
	forget(): Promise<void>;
	/** Close the transport, and wake a recv waiting on it. */
	close(): void;
}

/** Who to hear out: asked before any handshake with a peer the roster doesn't hold. */
export interface HearingGate {
	mayHear(peerPub: string, roster: RosterPayload): Awaitable<boolean>;
	/** The handshake with a peer `mayHear` let through failed. */
	abandon?(peerPub: string): void;
}

export function inRoster(roster: RosterPayload, pubkey: string): boolean {
	return roster.devices.some((d) => d.publicKey === pubkey);
}

/** The CURRENT roster membership, read fresh each time (fetchLocalRoster hits storage) so a
 * revocation takes effect on a live session instead of at the next lock/unlock. Falls back to
 * the initial snapshot when fetchLocalRoster is not wired or returns something unparseable. */
export async function currentRoster(
	opts: Pick<PeerAuthOptions, "roster" | "fetchLocalRoster">,
): Promise<RosterPayload> {
	if (!opts.fetchLocalRoster) return opts.roster;
	try {
		return decodeRoster(await opts.fetchLocalRoster());
	} catch {
		return opts.roster;
	}
}

/** Whether a claimed key could be one: base64 as long as this device's own. A relay frame that
 * arrived first, or any other string, isn't worth a handshake. */
function keyShaped(claimed: string, own: string): boolean {
	return claimed.length === own.length && /^[A-Za-z0-9+/]+={0,2}$/.test(claimed);
}

/** Swap keys, check the roster, and finish the handshake: with members, and with a peer the roster
 * doesn't hold only when `gate` says to hear it. */
async function authenticate(
	opts: PeerAuthOptions,
	peer: PeerSession,
	gate?: HearingGate,
): Promise<{ peerPub: string; sessionId: number; member: boolean } | null> {
	const { channel } = peer;
	const { wasm, devicePrivB64: priv, devicePubB64: pub } = opts;
	channel.send(pub);
	let heard: string | null = null;
	// The Noise session a handshake starts, dropped on every path that doesn't hand it on: one the
	// host makes after the attempt was given up is dropped as it arrives.
	let opened: number | null = null;
	let given = false;
	const drop = (sessionId: number) =>
		void Promise.resolve(wasm.handshake_close?.(sessionId)).catch(() => {});
	const track = <T extends number | { sessionId: number }>(started: T): T => {
		const id = typeof started === "number" ? started : started.sessionId;
		if (given) drop(id);
		else opened = id;
		return started;
	};
	try {
		const peerPub = await withTimeout(channel.recv(), HANDSHAKE_TIMEOUT_MS, "roster-auth");
		if (opts.skipPeer?.(peerPub)) {
			opts.report(`${peerPub.slice(0, 8)} is on the local link, not over the relay`);
			if (peer.skip) peer.skip();
			else peer.close();
			return null;
		}
		// Gate on the CURRENT roster (read fresh), so a device revoked since this session started
		// cannot (re-)authenticate against a stale snapshot.
		const roster = await currentRoster(opts);
		const member = inRoster(roster, peerPub);
		if (!member) {
			const shaped = keyShaped(peerPub, pub);
			if (!(shaped && gate && (await gate.mayHear(peerPub, roster)))) {
				if (shaped) opts.report(`⚠ ${peerPub.slice(0, 8)} not in roster, ignoring`);
				peer.close();
				return null;
			}
			heard = peerPub;
		}
		const sess = await withTimeout(
			pub < peerPub
				? runInitiator(wasm, channel, async () =>
						track(await wasm.handshake_start_initiator(priv, peerPub)),
					)
				: runResponder(wasm, channel, async () =>
						track(await wasm.handshake_start_responder(priv, peerPub)),
					),
			HANDSHAKE_TIMEOUT_MS,
			"handshake",
		);
		return { peerPub, sessionId: sess.sessionId, member };
	} catch (e) {
		// A stalled/failed handshake: abandon this attempt cleanly instead of hanging.
		given = true;
		if (opened !== null) drop(opened);
		if (heard !== null) gate?.abandon?.(heard);
		opts.report(`handshake failed: ${(e as Error).message}`);
		peer.close();
		return null;
	}
}

/** Authenticate one peer as a member, or close it (reporting why) and resolve null. A peer the
 * roster doesn't hold is never heard here. */
export async function authenticateMember(
	opts: PeerAuthOptions,
	peer: PeerSession,
): Promise<MemberPeer | null> {
	const authed = await authenticate(opts, peer);
	if (!authed?.member) return null;
	return { kind: "member", peerPub: authed.peerPub, sessionId: authed.sessionId };
}

/** Authenticate one peer: a member, a stranger `gate` lets this device hear out, or null with the
 * peer closed and the reason reported. */
export async function authenticateOrHear(
	opts: PeerAuthOptions,
	peer: PeerSession,
	gate: HearingGate,
): Promise<MemberPeer | Stranger | null> {
	const authed = await authenticate(opts, peer, gate);
	if (!authed) return null;
	const { peerPub, sessionId } = authed;
	if (authed.member) return { kind: "member", peerPub, sessionId };
	let wake: (() => void) | null = null;
	const closed = new Promise<null>((resolve) => {
		wake = () => resolve(null);
	});
	return {
		kind: "stranger",
		peerPub,
		recv: () => Promise.race([peer.channel.recv(), closed]),
		decrypt: async (ciphertext) => opts.wasm.handshake_decrypt(sessionId, ciphertext),
		forget: async () => {
			await Promise.resolve(opts.wasm.handshake_close?.(sessionId)).catch(() => {});
		},
		close: () => {
			wake?.();
			peer.close();
		},
	};
}
