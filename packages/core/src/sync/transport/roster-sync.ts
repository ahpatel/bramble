// Continuous sync between enrolled devices, no pairing code. In the room (from the
// stored group key) two devices exchange device static pubkeys, verify each is in
// the roster, then run Noise KK (keyed by those statics) to authenticate — a relay
// isn't in the roster, so it can't complete it. Each peer then keeps its channel
// open: it broadcasts its EntriesPayload on connect, on a re-broadcast tick, and
// receives peers' payloads continuously. The local read + merge + write happen in
// the background (fetchLocalPayload / pushRemotePayload), so this stays storage-free.
// See docs/p2p-sync.md.

import type { RosterPayload } from "..";
import type { AdmissionState } from "../admission";
import type { WaitingResult } from "../admission-store";
import { outgoingPayload } from "../entries-payload";
import type { Channel } from "./channel";
import { type HearingLog, type Hearings, hear, hearings } from "./hearing";
import type { PeerSession } from "./mesh";
import type { NostrWasm } from "./nostr-signer";
import {
	authenticateMember,
	authenticateOrHear,
	currentRoster,
	inRoster,
	type RosterHandshakeWasm,
	type Stranger,
} from "./peer-auth";
import {
	type MeshSession,
	type MeshSessionOptions,
	type PeerSource,
	startMeshSession,
} from "./peer-session";
import { judgeRosterEnvelope, type RosterVerifyWasm } from "./roster-judge";
import { recvSecure, sendSecure } from "./secure-channel";

export {
	judgeIntroduction,
	judgeRosterEnvelope,
	type RosterJudgement,
	verifyRosterEnvelope,
} from "./roster-judge";

export type RosterSyncWasm = NostrWasm & RosterHandshakeWasm & RosterVerifyWasm;
type Report = (status: string) => void;

const REBROADCAST_MS = 4000;
/**
 * What an unchanged tick carries instead of the whole envelope: it keeps the peer from being
 * reaped and applies nothing, since every version skips an envelope with neither `entries` nor
 * `roster`. Over TURN the whole vault every 4 s was most of the metered traffic. See
 * docs/sync-rebroadcast.md.
 */
const HEARTBEAT = "{}";
/** What a receiver sends when a merge failed: the sender's next tick then carries everything. */
const RESEND = JSON.stringify({ resend: true });
/** The whole envelope goes out this often regardless, for a loss nobody noticed. */
const FULL_RESEND_MS = 10 * 60_000;

export interface RosterSyncOptions {
	relayUrl: string;
	iceUrl?: string;
	groupKeyB64: string;
	devicePrivB64: string;
	devicePubB64: string;
	roster: RosterPayload;
	wasm: RosterSyncWasm;
	report: Report;
	/** Read this device's current EntriesPayload (JSON) to send to peers. */
	fetchLocalPayload: () => Promise<string>;
	/** Hand a peer's EntriesPayload (JSON) to the background to merge + persist. */
	pushRemotePayload: (json: string) => Promise<void>;
	/** Read this device's roster (JSON) to gossip alongside entries, so revocations propagate. */
	fetchLocalRoster?: () => Promise<string>;
	/** Merge a peer's roster (JSON) into the local one + persist. */
	pushRemoteRoster?: (json: string) => Promise<void>;
	/** This device's group admission state, null when it has no key yet. */
	fetchAdmission?: () => Promise<AdmissionState | null>;
	/** New devices this one could not let in yet (JSON `WaitingDevice[]`), to keep: which it kept. */
	pushWaiting?: (json: string) => Promise<WaitingResult | undefined>;
	/** Whether the user declined the device with this key: it isn't heard out again. */
	isDeclined?: (publicKey: string) => Promise<boolean>;
	/** Where the vault keeps when each device it heard out may be heard again. */
	hearingLog?: HearingLog;
	/** Take peers from here rather than the relay mesh: a local link. See PeerSource. */
	peerSource?: PeerSource;
	/** The relay mesh joiner; overridden in tests. */
	join?: MeshSessionOptions["join"];
	/** Relay only: a device to leave to the local link. Ignored with a peerSource. */
	skipPeer?: (peerPub: string) => boolean;
	/** A member passed roster-auth and its first envelope arrived, so it counts this device a member
	 * too: its device key, and the key the session is named by. */
	onAuthenticated?: (peerPub: string, remote: string) => void;
}

/** What a peer broadcast carries: entries and the roster when it changed, nothing on a heartbeat,
 * and `resend` from a receiver asking for everything again. */
interface SyncEnvelope {
	entries?: string;
	roster?: string;
	resend?: boolean;
}

/** The roster goes first: a device that only hears this one out reads no further. */
async function localEnvelope(opts: RosterSyncOptions): Promise<string> {
	const roster = opts.fetchLocalRoster ? await opts.fetchLocalRoster() : undefined;
	const entries = outgoingPayload(await opts.fetchLocalPayload());
	return JSON.stringify({ roster, entries } satisfies SyncEnvelope);
}

/** Merge what a peer sent. True when it asked for the whole envelope again. Rejects when a merge
 * fails, so the receive loop can ask for it again: nothing else will resend it. */
async function applyEnvelope(
	opts: RosterSyncOptions,
	json: string,
	local: RosterPayload,
): Promise<boolean> {
	let env: SyncEnvelope;
	try {
		env = JSON.parse(json) as SyncEnvelope;
	} catch {
		return false;
	}
	if (env.resend === true) return true;
	if (env.roster && opts.pushRemoteRoster) await applyRoster(opts, env.roster, local);
	if (env.entries) await opts.pushRemotePayload(env.entries);
	return false;
}

/** Merge a peer's roster, and keep the new devices this device could not let in yet. */
async function applyRoster(
	opts: RosterSyncOptions,
	rosterJson: string,
	local: RosterPayload,
): Promise<void> {
	const judged = await judgeRosterEnvelope(opts, rosterJson, local);
	if (judged === null) return;
	await opts.pushRemoteRoster?.(judged.roster);
	if (judged.waiting.length > 0) await opts.pushWaiting?.(JSON.stringify(judged.waiting));
}

interface AuthedPeer {
	channel: Channel;
	sessionId: number;
	/** Wall-clock of the last received envelope; drives stale reaping. */
	lastSeen: number;
	/** Reap: stop the receive loop, tear down the transport and drop its Noise session, once. */
	close: () => void;
	/** Send one message once the last is out: two at once would interleave their Noise frames. */
	send: (json: string) => Promise<void>;
	/** The last whole envelope this peer was sent; null sends the whole one next tick. */
	lastSent: string | null;
	/** When it was sent, for FULL_RESEND_MS. */
	lastFullAt: number;
}

/** What the reapers need of a peer. */
type Reapable = Pick<AuthedPeer, "lastSeen" | "close">;

// Relay-forward has no connection-liveness signal, so a peer that went away (e.g. a
// Firefox device that suspended and restarted with a fresh identity) would linger in the
// map and be broadcast to forever. Healthy peers re-broadcast every REBROADCAST_MS, so
// treat one silent for several ticks as gone.
const STALE_MS = 5 * REBROADCAST_MS;

/** The hearings of one session: who it hears out, and those it is hearing, ended with it. */
interface Hearing {
	policy: Hearings;
	pushWaiting: NonNullable<RosterSyncOptions["pushWaiting"]>;
	strangers: Set<Stranger>;
	stopped: boolean;
}

/** None on a host that couldn't keep a device waiting or check it, and none over a local link: the
 * desktop app's link carries no vault, and it has one identity for all of them, so a browser syncing
 * another vault there would be kept waiting in this one, where it can never be let in. */
function hearingFor(opts: RosterSyncOptions): Hearing | null {
	if (opts.peerSource || !opts.pushWaiting || !opts.wasm.roster_verify) return null;
	return {
		policy: hearings({ isDeclined: opts.isDeclined, log: opts.hearingLog }),
		pushWaiting: opts.pushWaiting,
		strangers: new Set(),
		stopped: false,
	};
}

export async function startRosterSync(opts: RosterSyncOptions): Promise<MeshSession> {
	const peers = new Map<string, AuthedPeer>();
	const hearing = hearingFor(opts);
	let timer: ReturnType<typeof setInterval> | undefined;
	const session = await startMeshSession({
		relayUrl: opts.relayUrl,
		iceUrl: opts.iceUrl,
		groupKeyB64: opts.groupKeyB64,
		roomLabel: "bramble/sync",
		wasm: opts.wasm,
		report: opts.report,
		epochRooms: true, // rotate the (long-lived, high-traffic) sync room per epoch
		peerSource: opts.peerSource,
		join: opts.join,
		onPeer: (peer) => syncPeer(opts, peer, peers, hearing),
		onStop: () => {
			if (timer) clearInterval(timer);
			for (const peer of peers.values()) peer.close();
			peers.clear();
			// A hearing ends with its session, and what it heard isn't kept.
			if (hearing) {
				hearing.stopped = true;
				hearing.policy.stop();
				for (const s of hearing.strangers) s.close();
			}
		},
	});
	timer = setInterval(() => {
		reapStale(opts, peers);
		void broadcast(opts, peers);
	}, REBROADCAST_MS);
	opts.report("syncing — listening for peers…");
	// broadcastNow lets the host push a local edit the instant it lands (see SYNC_BROADCAST_NOW)
	// instead of waiting up to REBROADCAST_MS — important where the host suspends between ticks.
	return { ...session, broadcastNow: () => broadcast(opts, peers) };
}

/** Drop (and tear down) peers no longer active in `roster` — a device revoked mid-session.
 * Closing the peer also breaks its receive loop, so a revoked device loses access in both
 * directions without waiting for a relock. Exported for tests. */
export function reapRevoked(
	opts: Pick<RosterSyncOptions, "report">,
	peers: Map<string, Reapable>,
	roster: RosterPayload,
): void {
	for (const [pub, peer] of peers) {
		if (!inRoster(roster, pub)) {
			opts.report(`peer ${pub.slice(0, 8)} revoked — disconnecting`);
			peer.close();
			peers.delete(pub);
		}
	}
}

/** Send every authenticated peer our envelope if it changed since it last got one, and a
 * heartbeat if not (closed channels no-op). A peer whose send fails is let go, so it can connect
 * again, and the others still get theirs. */
async function broadcast(opts: RosterSyncOptions, peers: Map<string, AuthedPeer>): Promise<void> {
	if (peers.size === 0) return;
	// Enforce revocation on the live session before sending: a device revoked since the session
	// started must stop receiving our vault now, not at the next lock/unlock.
	reapRevoked(opts, peers, await currentRoster(opts));
	if (peers.size === 0) return;
	// Built every tick, as before: comparing is what notices an edit on a host that doesn't push
	// one (desktop, mobile) and a merge that changed the vault for the other peers.
	const envelope = await localEnvelope(opts);
	const now = Date.now();
	for (const [pub, peer] of [...peers]) {
		const whole = peer.lastSent !== envelope || now - peer.lastFullAt >= FULL_RESEND_MS;
		if (whole) {
			peer.lastSent = envelope;
			peer.lastFullAt = now;
		}
		try {
			await peer.send(whole ? envelope : HEARTBEAT);
		} catch (e) {
			opts.report(`sending to ${pub.slice(0, 8)} failed, dropping: ${String(e)}`);
			peer.close();
			if (peers.get(pub) === peer) peers.delete(pub);
		}
	}
}

/** Drop peers that have gone silent past STALE_MS (see AuthedPeer). Exported for tests. */
export function reapStale(
	opts: Pick<RosterSyncOptions, "report">,
	peers: Map<string, Reapable>,
	now: number = Date.now(),
): void {
	for (const [pub, peer] of peers) {
		if (now - peer.lastSeen > STALE_MS) {
			opts.report(`peer ${pub.slice(0, 8)} idle — dropping`);
			peer.close();
			peers.delete(pub);
		}
	}
}

async function syncPeer(
	opts: RosterSyncOptions,
	peer: PeerSession,
	peers: Map<string, AuthedPeer>,
	hearing: Hearing | null,
): Promise<void> {
	const { channel } = peer;
	const { wasm } = opts;
	const authOpts = opts.peerSource ? { ...opts, skipPeer: undefined } : opts;
	const authed = hearing
		? await authenticateOrHear(authOpts, peer, hearing.policy)
		: await authenticateMember(authOpts, peer);
	if (!authed) return;
	if (authed.kind === "stranger") {
		if (!hearing) return;
		hearing.strangers.add(authed);
		try {
			await hear(
				{ ...opts, pushWaiting: hearing.pushWaiting, stopped: () => hearing.stopped },
				authed,
				hearing.policy,
			);
		} finally {
			hearing.strangers.delete(authed);
		}
		return;
	}
	const { peerPub } = authed;
	const sess = { sessionId: authed.sessionId };
	let wakeAbort: (() => void) | null = null;
	const aborted = new Promise<null>((resolve) => {
		wakeAbort = () => resolve(null);
	});
	let sendTail: Promise<void> = Promise.resolve();
	let closed = false;
	const entry: AuthedPeer = {
		channel,
		sessionId: sess.sessionId,
		lastSeen: Date.now(),
		// Its Noise session goes with it: the host keeps a bounded number, the oldest going first, and
		// one left open would in time push out a live peer's.
		close: () => {
			if (closed) return;
			closed = true;
			wakeAbort?.();
			peer.close();
			void Promise.resolve(wasm.handshake_close?.(sess.sessionId)).catch(() => {});
		},
		send: (json) => {
			const run = sendTail.then(() => sendSecure(channel, wasm, sess.sessionId, json));
			sendTail = run.catch(() => {});
			return run;
		},
		lastSent: null,
		lastFullAt: 0,
	};
	// A peer that connects again replaces the one before, which nothing would reap.
	peers.get(peerPub)?.close();
	peers.set(peerPub, entry);
	peer.onGone?.(() => {
		if (peers.get(peerPub) === entry) peers.delete(peerPub);
		entry.close();
	});

	try {
		await receive(opts, peer, peerPub, entry, aborted, peers);
	} catch (e) {
		opts.report(`sync with ${peerPub.slice(0, 8)} failed, dropping: ${String(e)}`);
	} finally {
		// However its loop ended, the peer goes, and its Noise session with it.
		if (peers.get(peerPub) === entry) peers.delete(peerPub);
		entry.close();
	}
}

/** Send a member peer our envelope, then merge what it sends until it goes. */
async function receive(
	opts: RosterSyncOptions,
	peer: PeerSession,
	peerPub: string,
	entry: AuthedPeer,
	aborted: Promise<null>,
	peers: Map<string, AuthedPeer>,
): Promise<void> {
	const { wasm } = opts;
	const { channel } = entry;
	const sess = { sessionId: entry.sessionId };
	const first = await localEnvelope(opts);
	entry.lastSent = first;
	entry.lastFullAt = Date.now();
	await entry.send(first);
	// Race each frame's (unbounded) receive against reaping, so a dropped peer's loop exits
	// instead of leaking a pending recv() forever (relay channels have no close event).
	const recvFrame = () => Promise.race([channel.recv(), aborted]);
	let proven = false;
	for (;;) {
		// recvSecure reassembles an envelope that spans multiple Noise frames (large vault).
		const envelope = await recvSecure(recvFrame, wasm, sess.sessionId);
		if (envelope === null) break;
		entry.lastSeen = Date.now();
		// Refuse inbound from a peer revoked since the handshake: don't apply its data.
		const roster = await currentRoster(opts);
		if (!inRoster(roster, peerPub)) break;
		// Only now does it count as synced: a device that holds this one in no roster only hears it
		// out, and sends nothing.
		if (!proven) {
			proven = true;
			opts.onAuthenticated?.(peerPub, peer.remotePubkey);
			opts.report(`synced with ${peerPub.slice(0, 8)} ✅`);
		}
		try {
			// Asked for everything again: the next tick sends the whole envelope.
			if (await applyEnvelope(opts, envelope, roster)) entry.lastSent = null;
		} catch (e) {
			// The sender won't send this again unless asked, so ask, and keep the session.
			opts.report(`merge from ${peerPub.slice(0, 8)} failed, asking again: ${String(e)}`);
			await entry.send(RESEND).catch(() => {});
		}
		// The envelope may have gossiped a revocation of another peer; drop it now rather than
		// waiting for the next re-broadcast tick, so a revocation propagates across the mesh at once.
		// Fresh read, not the copy above: the merge can outlast an enrollment finishing elsewhere,
		// and reaping against the pre-merge copy would close the joiner as if it were revoked.
		reapRevoked(opts, peers, await currentRoster(opts));
	}
}
