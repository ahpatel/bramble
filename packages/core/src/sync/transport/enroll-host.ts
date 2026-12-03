// Enrollment orchestration over the mesh: XXpsk3 handshake (joiner=initiator), the joiner pins
// the inviter's static key, the joiner introduces itself, the user confirms the SAS, and only
// then does the inviter seal {vek, roster, entries} over the Noise session. See docs/p2p-sync.md.

import { flags } from "../../flags";
import { base64ToBytes, bytesToBase64 } from "../../util/bytes";
import { withTimeout } from "../../util/with-timeout";
import { buildVaultBytes, type VaultBuildCrypto, wrapPasswordSlot } from "../../vault/build-vault";
import { type RecoverySlot, SLOT_KIND_RECOVERY, verifierPrefix } from "../../vault-format";
import {
	decodeEnrollmentBundle,
	type EntriesPayload,
	encodeEnrollmentBundle,
	INVITE_TTL_MS,
	mayEnroll,
	type RosterEntry,
	type RosterPayload,
	type WireRecoverySlot,
} from "..";
import {
	type AdmissionRecord,
	groupAdmissionSalt,
	normalizePassword,
	recordMessage,
} from "../admission";
import { type PairingSas, pairingSas } from "../pairing-sas";
import { carriesRevokedKey, emptyRoster, mergeRosters } from "../roster";
import type { Channel } from "./channel";
import {
	type InviteAdmission,
	introduce,
	type JoinerVerdict,
	parseIntroduction,
} from "./enroll-judge";
import {
	PASSWORD_MISMATCH,
	type PakeAnswer,
	type PakeConfirm,
	type PakeWasm,
	parsePakeAnswer,
	parsePakeConfirm,
} from "./enroll-pake";
import {
	type Awaitable,
	HandshakeReadError,
	type PumpWasm,
	runInitiator,
	runResponder,
	type Session,
	UnexpectedPeerError,
} from "./handshake";
import type { PeerSession } from "./mesh";
import type { NostrWasm } from "./nostr-signer";
import {
	type MeshSession,
	type MeshSessionOptions,
	type PeerSource,
	startMeshSession,
} from "./peer-session";
import { recvSecure, sendSecure } from "./secure-channel";

// Per-frame, and machine-speed only: handshake, introduction, continuation frames.
const ENROLL_TIMEOUT_MS = 30_000;

// The joiner's wait for the first bundle frame spans the inviter's prompt, so it is human time.
// Tied to the invite timer, which is the inviter's own ceiling, so it cannot fall short of it.
const APPROVAL_WAIT_MS = INVITE_TTL_MS;

// Covers the tail of the transfer plus the joiner's Argon2 rebuild, so slacker than a frame wait.
const VAULT_ACK_TIMEOUT_MS = 60_000;

// Same barrier for the rejection notice, which only has to cover the round trip.
const REJECT_ACK_TIMEOUT_MS = 5_000;

/** The joiner's "I got your last frame". Content-free: a flush barrier, not an identity claim. */
export const RECEIPT = "bramble/enroll/received";

/** Sent on rejection so the joiner fails now instead of waiting out its approval budget. */
export const ENROLL_REJECTED = "bramble/enroll/rejected";

/** Sent in the clear when the joiner's code isn't this invite's: there is no shared key to send it
 * under. It can only end a join, which anyone on the path can do anyway. Never base64, so it can't
 * be mistaken for a sealed frame, and a build that predates it fails to open it and stops too. */
export const STALE_CODE = "bramble/enroll/stale-code";

/** The responder's read that carries the code's secret: XXpsk3 mixes the PSK into message 3. */
const CODE_READ = 2;

/** The joiner learned its code isn't the inviter's current one. */
class StaleCodeError extends Error {
	constructor() {
		super("the other device has a newer code");
		this.name = "StaleCodeError";
	}
}

/** The XXpsk3 enrollment handshake exports. Returns are Awaitable so the native
 * plugin (async bridge) and the in-webview WASM module share one interface. */
interface EnrollHandshakeWasm extends PumpWasm {
	handshake_enroll_initiator(
		privB64: string,
		pskB64: string,
	): Awaitable<{ sessionId: number; message: string }>;
	handshake_enroll_responder(privB64: string, pskB64: string): Awaitable<number>;
	handshake_encrypt(sessionId: number, plaintext: string): Awaitable<string>;
	handshake_decrypt(sessionId: number, ciphertextB64: string): Awaitable<string>;
	handshake_close(sessionId: number): Awaitable<void>;
}

/** The vault-crypto slice enrollment needs (the VEK is loaded in the wasm). */
interface CryptoWasm {
	export_vek(): Awaitable<string>;
	unlock_with_vek(vekB64: string): Awaitable<void>;
	generate_salt(): Awaitable<string>;
	generate_slot_id(): Awaitable<string>;
	wrap_vek_password(
		password: string,
		saltB64: string,
		slotIdB64: string,
		magicVersion: Uint8Array,
	): Awaitable<{ verifier: string; wrapIv: string; wrappedVek: string }>;
	encrypt_with_vek(plaintext: string): Awaitable<{ iv: string; ciphertext: string }>;
	/** Constant-time verifier check (no VEK unwrap) used to prove the joiner's typed
	 * password matches the inviter's existing master password. */
	verify_password_slot(
		password: string,
		saltB64: string,
		slotIdB64: string,
		verifierB64: string,
		magicVersion: Uint8Array,
	): Awaitable<boolean>;
}

export type EnrollWasm = NostrWasm &
	EnrollHandshakeWasm &
	CryptoWasm &
	PakeWasm & {
		/** Ed25519 verify, for the records the inviter sends: without it they are dropped. */
		roster_verify?(publicB64: string, message: string, sigB64: string): boolean | Promise<boolean>;
	};
export type EnrollRole = "inviter" | "joiner";
type Report = (status: string) => void;

interface JoinResult {
	vaultBlobB64: string;
	roster: RosterPayload;
}

export interface EnrollOptions {
	relayUrl: string;
	iceUrl?: string;
	groupKeyB64: string;
	psk: string;
	devicePrivB64: string;
	/** Inviter: this device's own Noise static public key (base64). Half the SAS input. */
	devicePubB64?: string;
	wasm: EnrollWasm;
	report: Report;
	/** Inviter: the bundle's non-secret parts (the VEK is added from the wasm here). */
	roster?: RosterPayload;
	entries?: EntriesPayload;
	/** Inviter: this vault's VEK (base64), captured when the invite starts. REQUIRED, with no
	 * export_vek() fallback: that reads whatever is loaded at SEND time, so an invite outliving a
	 * vault switch ships the wrong key. See docs/multiple-vaults.md "Enrollment". */
	vekB64?: string;
	/** Inviter: this device's own password-slot fields (base64), shipped so the joiner
	 * can prove its typed password matches. Omitted when there is no password slot. */
	passwordCheck?: { saltB64: string; slotIdB64: string; verifierB64: string };
	/** Inviter: this device's recovery slot(s) (base64), forwarded so the joiner's vault ends up with
	 * the same recovery code (they wrap the shared VEK). Omitted when there is no recovery code. */
	recoverySlots?: WireRecoverySlot[];
	/** Joiner: pin the inviter's static key, the unlock material for the rebuilt vault
	 * (a password OR a security-key slot), and this device's roster entry to hand the
	 * inviter so both rosters end up symmetric. */
	inviterPub?: string;
	password?: string;
	/** Refuse an inviter that skips the password exchange, as an older one does. */
	requirePasswordExchange?: boolean;
	ownEntry?: RosterEntry;
	/** Joiner: deliver the rebuilt (VEK-wrapped) vault blob to the host for writing. */
	onJoined?: (result: JoinResult) => void;
	/** Joiner: report a recoverable enrollment failure (e.g. the typed password did not
	 * match the existing device) so the host surfaces it instead of hanging. */
	onJoinError?: (message: string) => void;
	/** Inviter: judge the joiner and its record before anyone is asked to confirm it (see
	 * enroll-judge.ts). Without it, a joiner carrying a removed device's key could never be seated,
	 * so it is refused before anything is sent. */
	judge?: (entry: RosterEntry, record: AdmissionRecord | undefined) => Promise<JoinerVerdict>;
	/** Joiner: its group admission record, sent once the exchange has proved the password. */
	ownRecord?: AdmissionRecord;
	/** Inviter: the typed master password and the group's admission salt the exchange runs on. */
	admission?: InviteAdmission;
	/** Inviter: refuse to serve a joiner it can't check. Defaults to the flag. */
	requireAdmission?: boolean;
	/** Inviter: the joiner's introduction (`introduce`), with the record it was let in on, to add to
	 * our roster. */
	onEnrolled?: (entryJson: string) => void;
	/** Inviter: show the SAS + the joiner's label, resolving with the user's answer. REQUIRED (no
	 * "approved" fallback). `label` is joiner-chosen, so it is context, never proof. */
	approve?: (sas: PairingSas, label: string) => Promise<boolean>;
	/** Joiner: the SAS to show while the other device waits for the user to confirm it. */
	onSas?: (sas: PairingSas) => void;
	/** Inviter: the invite window closed. Fired BEFORE stop(), so the host can settle a prompt
	 * still waiting on `approve`; the UI's countdown is not authoritative (it may not be running). */
	onInviteExpired?: () => void;
	/** Inviter: a join attempt consumed the invite and failed, with a message only the user can act
	 * on. Consuming failures only: a peer that never handshakes leaves the invite live. */
	onEnrollFailed?: (message: string) => void;
	/** Inviter: an attempt failed WITHOUT consuming the invite, so the code is still good. Distinct
	 * from onEnrollFailed: the UI keeps the QR up and just notes it. */
	onEnrollAttemptFailed?: (message: string) => void;
	/** Mesh joiner + ICE fetch, overridden in tests with fakes. Same seam as MeshSessionOptions. */
	join?: MeshSessionOptions["join"];
	fetchIce?: MeshSessionOptions["fetchIce"];
	/** Take peers from here rather than the relay mesh. See PeerSource. The ceremony is unchanged:
	 * a local pipe still runs its own XXpsk3 with a fresh pairing code and its own SAS, because an
	 * older pairing of the pipe is not consent to hand over the vault today. */
	peerSource?: PeerSource;
}

export async function startEnroll(role: EnrollRole, opts: EnrollOptions): Promise<MeshSession> {
	let session: MeshSession | null = null;
	let expiry: ReturnType<typeof setTimeout> | undefined;
	// The inviter serves one device then stops itself; the joiner is stopped by the host.
	// Swapping one deadline for the other the moment the code is claimed. Until then the timer
	// bounds how long the code is CLAIMABLE, which is what it is for. After, it cannot: the
	// invite is single-use and `consumed` already refuses everyone else, so all the original
	// timer could still do was shoot down the pairing the user is in the middle of completing.
	//
	// Which is exactly what it did. The countdown starts when the code is generated, but the
	// user then has to carry it to the other device, paste it, and on the browser link type
	// their master password into a modal before the joiner even dials. Reaching the SAS prompt
	// with seconds left on a three-minute clock is ordinary, and the expiry fired between the
	// emoji appearing and the user getting back to this window, which reads as the other device
	// rejecting them. Re-arming gives the comparison its own full human-scale window, measured
	// from when there is finally something to compare.
	const restartAsApprovalDeadline = () => {
		clearTimeout(expiry);
		if (role !== "inviter") return;
		expiry = setTimeout(() => {
			opts.report("nobody confirmed the code in time: generate a new one to add a device");
			opts.onInviteExpired?.();
			session?.stop();
		}, APPROVAL_WAIT_MS);
	};
	const handlePeer = makeEnrollHandler(
		role,
		opts,
		() => session?.stop(),
		restartAsApprovalDeadline,
	);
	session = await startMeshSession({
		relayUrl: opts.relayUrl,
		iceUrl: opts.iceUrl,
		groupKeyB64: opts.groupKeyB64,
		roomLabel: "bramble/enroll",
		wasm: opts.wasm,
		report: opts.report,
		onPeer: handlePeer,
		onStop: () => clearTimeout(expiry),
		join: opts.join,
		fetchIce: opts.fetchIce,
		peerSource: opts.peerSource,
	});
	// A LOCAL timer, not a wall-clock comparison against the code's `exp`, so clock skew cannot
	// stretch the window. See docs/p2p-sync.md "Pairing code".
	if (role === "inviter") {
		expiry = setTimeout(() => {
			opts.report("invite expired: generate a new code to add a device");
			// Before stop(): a peer may be sitting on the approval prompt right now, and once the
			// session is gone there is nothing left for an "Approve" to act on.
			opts.onInviteExpired?.();
			session?.stop();
		}, INVITE_TTL_MS);
	}
	opts.report(role === "inviter" ? "waiting for a device to join…" : "connecting to inviter…");
	return session;
}

// Load the group vek into the slot, then run the op, with no await between them on the
// synchronous (extension) path. The joiner shares the offscreen wasm with the per-op seam, so a
// concurrent crypto op could otherwise clobber the loaded vek between the joiner's wraps.
//
// Mobile's calls are async, so this chains a .then instead. That is NOT because mobile has no
// contention — it has a single process-global VEK, so it has the most — but because there is no
// synchronous option there. The joiner is safe regardless: it is rebuilding a vault from a bundle,
// so the key it loads here is the one it just received, not one it looked up.
function loadThen<T>(wasm: CryptoWasm, vekB64: string, op: () => Awaitable<T>): Promise<T> {
	const r = wasm.unlock_with_vek(vekB64);
	return r instanceof Promise ? r.then(op) : Promise.resolve(op());
}

function wasmSlotCrypto(wasm: CryptoWasm, vekB64: string): VaultBuildCrypto {
	return {
		generateSalt: () => Promise.resolve(wasm.generate_salt()),
		generateSlotId: () => Promise.resolve(wasm.generate_slot_id()),
		wrapVekPassword: (i) =>
			loadThen(wasm, vekB64, () =>
				wasm.wrap_vek_password(i.password, i.saltB64, i.slotIdB64, i.magicVersion),
			),
		encryptWithVek: (p) => loadThen(wasm, vekB64, () => wasm.encrypt_with_vek(p)),
	};
}

/** The per-peer handler for ONE invite, holding the single-use claim. Exported because that
 * closure is the seam the concurrency tests drive (two peers racing one invite). */
export function makeEnrollHandler(
	role: EnrollRole,
	opts: EnrollOptions,
	stop: () => void,
	/** Inviter: the code has just been claimed and can never be claimed again. See `startEnroll`
	 * for why that is the moment the deadline has to change rather than keep running. */
	onConsumed: () => void = () => {},
): (peer: PeerSession) => Promise<void> {
	// Single use, never released: a failure downstream burns the code rather than re-arming it.
	let consumed = false;
	return async (peer: PeerSession): Promise<void> => {
		const { channel, remotePubkey } = peer;
		opts.report(`channel open with ${remotePubkey.slice(0, 8)}: authenticating…`);
		const notInviter = `⚠ ${remotePubkey.slice(0, 8)} is not the inviter, ignoring (possible MITM)`;
		const { wasm, devicePrivB64: priv, psk } = opts;
		// Required, not optional: guarding on `opts.inviterPub &&` silently disabled MITM
		// protection for a caller that forgot it.
		if (role === "joiner" && !opts.inviterPub) {
			throw new Error("enroll: joining without an inviter key to pin");
		}
		let sess: Session;
		// The session the core opened, so a handshake that never completes is closed too: it holds
		// this device's static key.
		let opened: number | null = null;
		try {
			sess = await withTimeout(
				role === "inviter"
					? runResponder(wasm, channel, async () => {
							opened = await wasm.handshake_enroll_responder(priv, psk);
							return opened;
						})
					: runInitiator(
							wasm,
							channel,
							async () => {
								const started = await wasm.handshake_enroll_initiator(priv, psk);
								opened = started.sessionId;
								return started;
							},
							opts.inviterPub,
						),
				ENROLL_TIMEOUT_MS,
				"enrollment handshake",
			);
		} catch (e) {
			if (opened !== null) await Promise.resolve(wasm.handshake_close(opened)).catch(() => {});
			// Drop just this peer. The invite stays live (it was never claimed) so the real device
			// can still arrive within the window. Staying live is NOT the same as staying silent:
			// reporting only invite-consuming failures left the inviter showing a QR with no hint
			// that an attempt had come and gone, until expiry three minutes later (issue #37).
			opts.report(
				e instanceof UnexpectedPeerError
					? notInviter
					: `⚠ handshake with ${remotePubkey.slice(0, 8)} failed: ${(e as Error).message}`,
			);
			if (role === "inviter") {
				// Every code of a vault meets in one room, so this is usually a device still holding an
				// older one (issue #283). It can't tell on its own: its side of the handshake finished.
				const otherCode = e instanceof HandshakeReadError && e.read === CODE_READ;
				opts.onEnrollAttemptFailed?.(
					otherCode
						? "A device tried to join with a different code. Use the code shown here."
						: "A device tried to connect but didn't finish. This code still works: try again from the other device.",
				);
				if (otherCode) await tellOtherCode(channel);
			}
			peer.close();
			return;
		}

		try {
			if (role === "joiner") {
				// Second line: runInitiator already refused any other key before message 3.
				if (sess.remoteStatic !== opts.inviterPub) {
					// Close only THIS peer, and leave the session running. Stopping it here let anyone
					// in the room kill every join attempt just by presenting a wrong static key: the
					// real inviter is still out there, and the pin is what tells them apart.
					opts.report(notInviter);
					peer.close();
					return;
				}
				// One inviter per join, claimed like the invite below: a fake inviter holding the key
				// could otherwise open many connections and try a password guess on each.
				if (consumed) {
					opts.report(`⚠ ignoring a second connection from the inviter's key`);
					peer.close();
					return;
				}
				consumed = true;
				if (!opts.ownEntry) throw new Error("enroll: joining without a roster entry to present");
				opts.report("authenticated ✅, waiting for confirmation on your other device…");
				try {
					await joinInviter(opts, peer, sess, opts.ownEntry);
				} catch (e) {
					// A stalled inviter used to hang the joiner forever (the host awaits `joined`).
					opts.report(`⚠ enrollment failed: ${(e as Error).message}`);
					const stale = e instanceof StaleCodeError;
					// In the clear, like the notice it answers.
					if (stale) trySend(channel, RECEIPT);
					peer.close();
					opts.onJoinError?.(
						stale
							? "That code is out of date. Copy the newest code from your other device."
							: "Pairing didn't complete. Check the code was confirmed on your other device, then generate a new one.",
					);
				}
				return;
			}

			// Check-and-set with NO await between the two statements: JS runs this stretch to
			// completion, so two peers that finish the handshake concurrently cannot both see false.
			// It has to happen here, BEFORE anything is sent, not after the transfer.
			if (consumed) {
				opts.report(`⚠ refusing ${remotePubkey.slice(0, 8)}: this invite has already been used`);
				peer.close();
				return;
			}
			consumed = true;
			onConsumed();
			opts.report("authenticated ✅, identifying the device…");
			try {
				await serveJoiner(opts, channel, sess);
			} finally {
				// Whatever happened, this invite is spent. Ends the session on the failure paths too,
				// which previously fell through to an unbounded await and left the room open.
				stop();
			}
		} finally {
			// The core holds the session's keys and any exchange it started until this.
			await Promise.resolve(wasm.handshake_close(sess.sessionId)).catch(() => {});
		}
	};
}

/** What the joiner is told when the passwords differ. */
const PASSWORD_DIFFERS = "That doesn't match your other device's master password.";
const UNPROVEN_INVITER =
	"That device didn't prove it has your master password. Update Bramble there, then try again.";

/** A send onto a channel the other side may already have closed. */
function trySend(channel: Channel, frame: string): void {
	try {
		channel.send(frame);
	} catch {}
}

/** Tell a joiner its code isn't this invite's, and give it until its answer to read that. */
async function tellOtherCode(channel: Channel): Promise<void> {
	trySend(channel, STALE_CODE);
	// Its hello may come first: it sends that before it reads anything.
	const answered = async () => {
		while ((await channel.recv()) !== RECEIPT) {}
	};
	await withTimeout(answered(), ENROLL_TIMEOUT_MS, "acknowledgement").catch(() => {});
}

/** A receive whose first wait is human time (the other device's confirm prompt), then frame time.
 * The first frame may instead be the inviter saying this code isn't its current one. */
function humanThenFrames(channel: Channel): () => Promise<string> {
	let first = true;
	return async () => {
		const ms = first ? APPROVAL_WAIT_MS : ENROLL_TIMEOUT_MS;
		const label = first ? "confirmation on the other device" : "vault transfer";
		const wasFirst = first;
		first = false;
		const frame = await withTimeout(channel.recv(), ms, label);
		if (wasFirst && frame === STALE_CODE) throw new StaleCodeError();
		return frame;
	};
}

/**
 * The joiner's side once the inviter's key is pinned: the exchange, then the vault. Nothing derived
 * from the password is sent before the inviter's confirmation checks out. An older inviter answers
 * with the vault instead, and then the vault's password slot is the check.
 */
async function joinInviter(
	opts: EnrollOptions,
	peer: PeerSession,
	sess: Session,
	ownEntry: RosterEntry,
): Promise<void> {
	const { channel } = peer;
	const { wasm } = opts;
	const sid = sess.sessionId;
	const password = normalizePassword(opts.password ?? "");
	if (!password) throw new Error("enroll: joining without the master password to prove");
	const salt = await groupAdmissionSalt(opts.groupKeyB64);
	const message = await wasm.pairing_pake_start(sid, password, salt, ownEntry.publicKey, true);
	// Hello first, so the inviter can bind it to the key we just proved. An older inviter reads the
	// entry and drops the exchange. See docs/p2p-sync.md "Version skew".
	await sendSecure(channel, wasm, sid, introduce(ownEntry, undefined, message));
	opts.onSas?.(await pairingSas(opts.psk, ownEntry.publicKey, sess.remoteStatic));
	const first = (await recvSecure(humanThenFrames(channel), wasm, sid)) ?? "";
	const answer = parsePakeAnswer(first);
	if (!answer) {
		// Without the exchange the only check is a slot verifier, which anyone holding an old copy of
		// the vault can replay. Pairing again merges this vault into the inviter's, so it never skips it.
		if (opts.requirePasswordExchange) {
			opts.report("⚠ the other device skipped the password check, aborting");
			peer.close();
			opts.onJoinError?.(UNPROVEN_INVITER);
			return;
		}
		return receiveBundle(opts, peer, sess, first);
	}
	const tag = await wasm.pairing_pake_finish(sid, answer.message);
	if (!(await wasm.pairing_pake_verify(sid, answer.confirm))) {
		opts.report("⚠ the master passwords don't match, aborting");
		await sendSecure(channel, wasm, sid, PASSWORD_MISMATCH);
		// Answer the inviter's rejection before closing, or the notice goes down with the transport.
		const reply = await recvSecure(
			() => withTimeout(channel.recv(), REJECT_ACK_TIMEOUT_MS, "acknowledgement"),
			wasm,
			sid,
		).catch(() => null);
		if (reply === ENROLL_REJECTED) await sendSecure(channel, wasm, sid, RECEIPT);
		peer.close();
		opts.onJoinError?.(PASSWORD_DIFFERS);
		return;
	}
	const confirm: PakeConfirm = {
		kind: "bramble/enroll/confirm",
		confirm: tag,
		...(opts.ownRecord ? { record: opts.ownRecord } : {}),
	};
	await sendSecure(channel, wasm, sid, JSON.stringify(confirm));
	await receiveBundle(opts, peer, sess);
}

/** The bundle's roster with only the records whose signature holds: an inviter is trusted with the
 * vault, not with vouching for devices, and a stored record is never checked again. */
async function withVerifiedRecords(
	wasm: EnrollWasm,
	roster: RosterPayload,
): Promise<RosterPayload> {
	const { records, ...rest } = roster;
	if (!records?.length) return rest;
	const verify = wasm.roster_verify;
	const held: AdmissionRecord[] = [];
	for (const record of records) {
		const { key, message } = recordMessage(record);
		const ok = verify
			? await Promise.resolve(verify(key, message, record.sig)).catch(() => false)
			: false;
		if (ok) held.push(record);
	}
	return held.length > 0 ? { ...rest, records: held } : rest;
}

/** What the inviter is told when a joiner couldn't be checked at all. */
const COULDNT_ADD = "Couldn't add that device. Nothing was sent.";

/** What the inviter is told when its judge refuses a joiner. */
const REFUSED = {
	password: "That device's master password doesn't match this one. Nothing was sent.",
	outdated:
		"That device is running an older version of Bramble: update it there, then generate a new code.",
} as const;

/** The inviter's side of one claimed invite. Every step before `sendBundle` is a gate, and the
 * order is the point: winning the race to the handshake only buys a prompt the user will reject. */
async function serveJoiner(opts: EnrollOptions, channel: Channel, sess: Session): Promise<void> {
	if (!opts.devicePubB64) throw new Error("enroll: refusing to invite without this device's key");
	if (!opts.approve) throw new Error("enroll: refusing to invite without an approval gate");
	// An inviter that can't check the joiner fails closed: it would otherwise serve anyone with the code.
	if ((opts.requireAdmission ?? flags.rosterRequireAdmission) && (!opts.judge || !opts.admission)) {
		opts.report("⚠ this device can't check a joining device, not enrolling");
		return refuse(opts, channel, sess, COULDNT_ADD);
	}
	const hello = await recvJoinerHello(opts, channel, sess);
	if (!hello) return; // reason already reported
	const { entry } = hello;
	// Only a record brings a removed device's key back; without one the roster would drop the
	// joiner the moment it was added, after the vault had gone over.
	if (opts.roster && !opts.judge && carriesRevokedKey(opts.roster, entry)) {
		opts.report("⚠ this device was removed from the group, not enrolling");
		return refuse(
			opts,
			channel,
			sess,
			"That device was removed from this sync group, and this device can't add it back. Nothing was sent.",
		);
	}
	// The joiner proves the master password before its record is read. A record in the hello itself
	// is an unproven one (an unreleased build sent it there) and is never read.
	let offered: AdmissionRecord | undefined;
	if (hello.pake && opts.admission) {
		const proof = await provePassword(opts, channel, sess, opts.admission, hello.pake);
		if (!proof) return; // refused, reason reported
		offered = proof.record;
	}
	// Before the prompt: a joiner that can't prove the master password is no question to ask anyone.
	let record: AdmissionRecord | undefined;
	if (opts.judge) {
		const verdict = await opts.judge(entry, offered).catch(() => null);
		if (verdict === null || "refused" in verdict) {
			opts.report("⚠ the joining device was refused, not enrolling");
			return refuse(opts, channel, sess, verdict === null ? COULDNT_ADD : REFUSED[verdict.refused]);
		}
		record = verdict.record;
	}
	const sas = await pairingSas(opts.psk, opts.devicePubB64, sess.remoteStatic);
	// The status line stays digits-only: it is a log, and the emoji belong where the user is
	// actually being asked to compare them.
	opts.report(`confirm this code matches on the other device: ${sas.digits}`);
	if (!(await opts.approve(sas, entry.label))) {
		// Burned, not re-armed: a rejection means the code reached someone it shouldn't have.
		opts.report("⚠ pairing rejected: this code is now dead, generate a new one");
		// Tell the joiner, or it sits on its human-scale approval wait. Discloses nothing: that peer
		// can already see it got no vault.
		await sendSecure(channel, opts.wasm, sess.sessionId, ENROLL_REJECTED);
		await awaitReceipt(opts, channel, sess, REJECT_ACK_TIMEOUT_MS);
		return;
	}
	opts.report("confirmed ✅, transferring vault…");
	const roster = mergeRosters(opts.roster ?? emptyRoster(), {
		devices: [entry],
		revoked: [],
		...(record ? { records: [record] } : {}),
	});
	await sendBundle({ ...opts, roster }, channel, sess);
	opts.onEnrolled?.(introduce(entry, record));
	opts.report("device enrolled ✅");
	// Last, and never gating the roster add above: this only holds the transport open long enough
	// for the bundle to actually leave.
	await awaitReceipt(opts, channel, sess, VAULT_ACK_TIMEOUT_MS);
}

/** Tell the user why, tell the joiner it was refused, and wait for its receipt. */
async function refuse(
	opts: EnrollOptions,
	channel: Channel,
	sess: Session,
	message: string,
): Promise<void> {
	opts.onEnrollFailed?.(message);
	await sendSecure(channel, opts.wasm, sess.sessionId, ENROLL_REJECTED);
	await awaitReceipt(opts, channel, sess, REJECT_ACK_TIMEOUT_MS);
}

/**
 * The inviter's side of the exchange: answer the joiner's message with this side's and its
 * confirmation, then check the joiner's. The joiner's record, if any, comes with it. Null once the
 * joiner has been refused.
 */
async function provePassword(
	opts: EnrollOptions,
	channel: Channel,
	sess: Session,
	admission: InviteAdmission,
	joinerMessage: string,
): Promise<{ record?: AdmissionRecord } | null> {
	const { wasm } = opts;
	const sid = sess.sessionId;
	let frame: string;
	try {
		const ownStatic = opts.devicePubB64 ?? "";
		const message = await wasm.pairing_pake_start(
			sid,
			admission.password,
			admission.saltB64,
			ownStatic,
			false,
		);
		const confirm = await wasm.pairing_pake_finish(sid, joinerMessage);
		const answer: PakeAnswer = { kind: "bramble/enroll/pake", message, confirm };
		await sendSecure(channel, wasm, sid, JSON.stringify(answer));
		frame =
			(await recvSecure(
				() => withTimeout(channel.recv(), ENROLL_TIMEOUT_MS, "password check"),
				wasm,
				sid,
			)) ?? "";
	} catch {
		opts.report("⚠ the joining device didn't finish the password check, not enrolling");
		await refuse(opts, channel, sess, COULDNT_ADD);
		return null;
	}
	const reply = parsePakeConfirm(frame);
	if (frame !== PASSWORD_MISMATCH && !reply) {
		opts.report("⚠ the joining device sent something else, not enrolling");
		await refuse(opts, channel, sess, COULDNT_ADD);
		return null;
	}
	const proven =
		reply !== null &&
		(await Promise.resolve(wasm.pairing_pake_verify(sid, reply.confirm)).catch(() => false));
	if (!proven || !reply) {
		opts.report("⚠ the joining device's master password doesn't match, not enrolling");
		await refuse(opts, channel, sess, REFUSED.password);
		return null;
	}
	return reply.record ? { record: reply.record } : {};
}

/**
 * Wait for the joiner to confirm receipt, so the transport is not torn down mid-transfer.
 *
 * `sendSecure` resolving means "handed to the channel", not "sent": the relay path only queues
 * `void publish(...)` behind two WebCrypto ops, and `mesh.stop()` closes the client synchronously.
 * A failure here is not an enrollment failure. See docs/p2p-sync.md "Pairing code".
 */
async function awaitReceipt(
	opts: EnrollOptions,
	channel: Channel,
	sess: Session,
	timeoutMs: number,
): Promise<void> {
	try {
		await recvSecure(
			() => withTimeout(channel.recv(), timeoutMs, "acknowledgement"),
			opts.wasm,
			sess.sessionId,
		);
	} catch {
		// An older joiner sends its roster entry here instead, which satisfies the wait just as well.
		opts.report("note: the other device didn't confirm receipt");
	}
}

/** Read the joiner's roster entry and bind it to the key it proved. Returns null (having reported
 * why) on a bad or absent introduction; there is deliberately no fallback to the old send-first
 * order, since an attacker could stay silent to force it. See docs/p2p-sync.md "Version skew". */
async function recvJoinerHello(
	opts: EnrollOptions,
	channel: Channel,
	sess: Session,
): Promise<{ entry: RosterEntry; record?: AdmissionRecord; pake?: string } | null> {
	let json: string;
	try {
		json =
			(await recvSecure(
				() => withTimeout(channel.recv(), ENROLL_TIMEOUT_MS, "device introduction"),
				opts.wasm,
				sess.sessionId,
			)) ?? "";
	} catch {
		opts.report("⚠ no response from the joining device");
		opts.onEnrollFailed?.("That device stopped responding. Generate a new code and try again.");
		return null;
	}
	const hello = parseIntroduction(json);
	const entry = hello?.entry ?? null;
	// Pin the entry's key to the one the joiner actually proved, so it can't seat a key it doesn't
	// control (or a third party's) into the roster. This used to run AFTER the bundle was sent,
	// which made it a roster hygiene check rather than the access check it reads as.
	if (
		!entry ||
		entry.publicKey !== sess.remoteStatic ||
		!mayEnroll(opts.roster ?? { devices: [], revoked: [] }, entry)
	) {
		opts.report("⚠ the joining device sent an invalid introduction, not enrolling");
		opts.onEnrollFailed?.(
			"That device couldn't be verified, so nothing was sent. Generate a new code and try again.",
		);
		return null;
	}
	return hello;
}

// Exported for unit tests (the mesh/handshake wrapping is covered elsewhere); these
// are the two seams carrying the new provable-password-match logic.
export async function sendBundle(
	opts: EnrollOptions,
	channel: Channel,
	sess: Session,
): Promise<void> {
	// No ambient export_vek() fallback: it reads whatever key is loaded at THIS moment, so an
	// invite that outlived a vault switch would ship the wrong vault's key. Refusing is safe (the
	// user retries the invite); sending is not (the joiner rebuilds a vault nothing can open).
	if (!opts.vekB64) throw new Error("enroll: refusing to send a bundle without an explicit VEK");
	const bundle = encodeEnrollmentBundle({
		vek: opts.vekB64,
		roster: opts.roster ?? { devices: [], revoked: [] },
		entries: opts.entries ?? { entries: [], tombstones: [] },
		primaryPasswordCheck: opts.passwordCheck,
		recoverySlots: opts.recoverySlots,
	});
	// Send only: the joiner's roster entry arrived before this (recvJoinerHello), so nothing is
	// waited on here. The caller then waits for a receipt (waitForVaultAck) purely to flush the
	// transport. That wait is bounded and sits upstream of stop(), unlike the unbounded ack this
	// replaced, which is what held the invite open indefinitely.
	await sendSecure(channel, opts.wasm, sess.sessionId, bundle);
}

export async function receiveBundle(
	opts: EnrollOptions,
	peer: PeerSession,
	sess: Session,
	/** The first message, when the caller already read it (an older inviter's vault). */
	given?: string,
): Promise<void> {
	const { channel } = peer;
	// The FIRST frame is the one the user's comparison sits in front of, so it gets the human-time
	// budget; once the bundle is flowing, a gap between frames is a stall and gets the short one.
	const first =
		given ?? (await recvSecure(humanThenFrames(channel), opts.wasm, sess.sessionId)) ?? "";
	// The user said "not my device". Confirm so the inviter can flush before it tears the
	// transport down, then fail fast instead of sitting on the approval wait until it expires.
	if (first === ENROLL_REJECTED) {
		opts.report("⚠ the other device rejected this pairing");
		await sendSecure(channel, opts.wasm, sess.sessionId, RECEIPT);
		peer.close();
		opts.onJoinError?.(
			"Your other device didn't confirm this pairing. That code is now used up. Generate a new one there and try again.",
		);
		return;
	}
	const bundle = decodeEnrollmentBundle(first);
	// The joiner's own guard. A vault whose password slot is missing, or doesn't open with the typed
	// password, is kept in no form: otherwise a fake older inviter would only have to leave the slot
	// out to get this device's record. Every released inviter sends one. Vault slots take the password
	// as typed, so both Unicode forms are tried.
	const check = bundle.primaryPasswordCheck;
	if (!check) {
		opts.report("⚠ the other device sent no password check, aborting");
		peer.close();
		opts.onJoinError?.("That device couldn't be checked. Nothing was saved.");
		return;
	}
	const typed = opts.password ?? "";
	let matches = false;
	for (const form of new Set([typed, typed.normalize("NFC"), typed.normalize("NFD")])) {
		matches = await opts.wasm.verify_password_slot(
			form,
			check.saltB64,
			check.slotIdB64,
			check.verifierB64,
			verifierPrefix(),
		);
		if (matches) break;
	}
	if (!matches) {
		opts.report("⚠ password doesn't match your existing device, aborting");
		peer.close();
		opts.onJoinError?.(PASSWORD_DIFFERS);
		return;
	}
	await opts.wasm.unlock_with_vek(bundle.vek); // adopt the group VEK (stays in the wasm)
	const slotCrypto = wasmSlotCrypto(opts.wasm, bundle.vek);
	const slot = await wrapPasswordSlot(slotCrypto, opts.password ?? "");
	// Copy the inviter's recovery slot(s) verbatim: they wrap the same (group) VEK, so the group's
	// recovery code unlocks this device too. Without this the rebuilt vault would have no recovery
	// path (it's rebuilt with just the unlock slot above).
	const recoverySlots: RecoverySlot[] = (bundle.recoverySlots ?? []).map((s) => ({
		kind: SLOT_KIND_RECOVERY,
		slotId: base64ToBytes(s.slotIdB64),
		salt: base64ToBytes(s.saltB64),
		verifier: base64ToBytes(s.verifierB64),
		wrapIv: base64ToBytes(s.wrapIvB64),
		wrappedVek: base64ToBytes(s.wrappedVekB64),
	}));
	const bytes = await buildVaultBytes(slotCrypto, [slot, ...recoverySlots], bundle.entries);
	// Flush barrier, so the inviter doesn't tear down mid-transfer (see awaitReceipt). An older
	// inviter has stopped by now and never reads it; an unread frame is cheaper than a truncation.
	await sendSecure(channel, opts.wasm, sess.sessionId, RECEIPT);
	opts.report("vault received ✅, finishing setup");
	opts.onJoined?.({
		vaultBlobB64: bytesToBase64(bytes),
		roster: await withVerifiedRecords(opts.wasm, bundle.roster),
	});
}
