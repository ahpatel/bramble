import { describe, expect, it, vi } from "vitest";
import { base64ToBytes, bytesToBase64 } from "../../util/bytes";
import { decodeVaultBlob, findRecoverySlots } from "../../vault-format";
import type { AdmissionRecord } from "../admission";
import {
	decodeEnrollmentBundle,
	encodeEnrollmentBundle,
	INVITE_TTL_MS,
	type WireRecoverySlot,
} from "../enrollment";
import { emptyEntriesPayload } from "../entries-payload";
import { pairingSas } from "../pairing-sas";
import { addDevice, emptyRoster, type RosterEntry } from "../roster";
import { type Channel, makeChannel } from "./channel";
import {
	ENROLL_REJECTED,
	type EnrollOptions,
	type EnrollWasm,
	makeEnrollHandler,
	RECEIPT,
	receiveBundle,
	STALE_CODE,
	sendBundle,
	startEnroll,
} from "./enroll-host";
import { introduce, parseIntroduction } from "./enroll-judge";
import { PASSWORD_MISMATCH } from "./enroll-pake";
import type { Session } from "./handshake";
import type { PeerSession } from "./mesh";
import { CHUNK_BYTES } from "./secure-channel";

// Covers the provable same-password enforcement added to enrollment: the inviter
// ships its password-slot verifier in the bundle, and the joiner proves its typed
// password matches before adopting the VEK. The mesh/handshake plumbing is covered
// in peer-session.test + the Rust handshake tests; here the wasm is a stub with an
// identity Noise transport so the JSON bundle round-trips through the channel.

const b64 = (len: number) => bytesToBase64(new Uint8Array(len));

/**
 * Turn the event loop under fake timers until `cond` holds, without advancing the clock. For
 * waiting on a promise chain that includes real WebCrypto, where a fixed number of ticks is a
 * race rather than a barrier.
 *
 * Bounded in real time rather than iterations. The previous bound of 200 spins buys about 5ms of
 * real time, which is enough only because on an idle machine the crypto has already resolved
 * before the first check. Under a parallel `pnpm -r run test` it needs longer, the spins are
 * exhausted almost immediately, and the wait fails having barely waited.
 *
 * `vi.getRealSystemTime()` is the clock to use here: the fake timers freeze `Date.now()`,
 * `process.hrtime()` and `performance.now()` alike, so a deadline built on any of those never
 * arrives and this spins until the runner kills the test.
 */
// Under vitest's 5s default testTimeout on purpose, so a genuine hang surfaces as the labelled
// error below rather than an unlabelled "Test timed out" from the runner.
const FLUSH_TIMEOUT_MS = 3_000;

async function flushUntil(cond: () => boolean, label: string): Promise<void> {
	const deadline = vi.getRealSystemTime() + FLUSH_TIMEOUT_MS;
	while (vi.getRealSystemTime() < deadline) {
		if (cond()) return;
		await vi.advanceTimersByTimeAsync(0);
	}
	throw new Error(`flushUntil: ${label} never happened`);
}

// The inviter's password-slot fields, base64 (lengths are irrelevant to the stub).
const CHECK = { saltB64: b64(16), slotIdB64: b64(16), verifierB64: b64(32) };

const sess: Session = { sessionId: 1, remoteStatic: "joinerpub" };

const ownEntry: RosterEntry = {
	id: "joiner",
	publicKey: "joinerpub",
	label: "Joiner",
	addedAt: 0,
	hlc: { wall: 0, counter: 0, node: "joiner" },
};

// Fixed, correctly-sized crypto outputs so buildVaultBytes -> encodeVaultBlob (which
// validates field lengths via zod) succeeds on the happy paths.
/**
 * A stand-in for the core's exchange: tags match exactly when both sides used one password. Each
 * mock has its own state, so an inviter and a joiner never share one.
 */
function fakePake() {
	const state = new Map<number, { password: string; initiator: boolean; expect?: string }>();
	return {
		pairing_pake_start: vi.fn(
			(sid: number, password: string, _salt: string, _own: string, initiator: boolean) => {
				state.set(sid, { password, initiator });
				return `Y:${password}`;
			},
		),
		pairing_pake_finish: vi.fn((sid: number, _peer: string) => {
			const s = state.get(sid);
			if (!s) throw new Error("pake: not started");
			s.expect = `${s.initiator ? "I" : "J"}:${s.password}`;
			return `${s.initiator ? "J" : "I"}:${s.password}`;
		}),
		pairing_pake_verify: vi.fn((sid: number, tag: string) => {
			const s = state.get(sid);
			state.delete(sid);
			return s?.expect === tag;
		}),
		handshake_close: vi.fn(),
	};
}

function mockWasm(overrides: Partial<EnrollWasm> = {}): EnrollWasm {
	return {
		...fakePake(),
		nostr_generate_key: () => ({ secretKey: "AA==", publicKey: "AA==" }),
		nostr_sign: () => "AA==",
		nostr_verify: () => true,
		handshake_enroll_initiator: () => ({ sessionId: 1, message: "" }),
		handshake_enroll_responder: () => 1,
		handshake_encrypt: (_sid: number, pt: string) => pt, // identity transport
		handshake_decrypt: (_sid: number, ct: string) => ct,
		handshake_read: () => ({ done: true }),
		handshake_remote_static: () => "",
		export_vek: () => b64(32),
		unlock_with_vek: vi.fn(),
		generate_salt: () => b64(16),
		generate_slot_id: () => b64(16),
		wrap_vek_password: () => ({ verifier: b64(32), wrapIv: b64(12), wrappedVek: b64(48) }),
		wrap_vek_webauthn: () => ({ verifier: b64(32), wrapIv: b64(12), wrappedVek: b64(48) }),
		encrypt_with_vek: () => ({ iv: b64(12), ciphertext: b64(16) }),
		verify_password_slot: vi.fn(() => true),
		...overrides,
	} as EnrollWasm;
}

const bundleJson = (
	over: {
		primaryPasswordCheck?: typeof CHECK;
		recoverySlots?: WireRecoverySlot[];
		roster?: ReturnType<typeof emptyRoster>;
	} = {},
) =>
	encodeEnrollmentBundle({
		vek: b64(32),
		roster: emptyRoster(),
		entries: emptyEntriesPayload(),
		...over,
	});

// A joiner peer whose channel already holds the inviter's bundle to receive.
function joinerPeer(json: string, close: () => void = () => {}): PeerSession {
	const { channel, push } = makeChannel(() => {}); // joiner's ack send is ignored
	push(json);
	return { remotePubkey: "inviter", initiator: false, channel, close };
}

function joinerOpts(wasm: EnrollWasm, over: Partial<EnrollOptions> = {}): EnrollOptions {
	return {
		relayUrl: "wss://r",
		groupKeyB64: b64(32),
		psk: b64(32),
		devicePrivB64: b64(32),
		wasm,
		report: () => {},
		ownEntry,
		password: "typed-password",
		...over,
	};
}

describe("receiveBundle — the records the inviter sends", () => {
	it("keeps only records whose signature holds", async () => {
		const record = (sig: string): AdmissionRecord => ({
			kind: "admit",
			key: "K",
			devices: [{ id: "rogue", publicKey: "pk-rogue", addedAt: 1 }],
			sig,
		});
		const onJoined = vi.fn();
		const wasm = mockWasm({
			verify_password_slot: () => true,
			roster_verify: (_k: string, _m: string, sig: string) => sig === "good",
		} as Partial<EnrollWasm>);
		const roster = { ...emptyRoster(), records: [record("good"), record("junk")] };
		await receiveBundle(
			joinerOpts(wasm, { password: "correct", onJoined }),
			joinerPeer(bundleJson({ primaryPasswordCheck: CHECK, roster })),
			sess,
		);
		expect(onJoined.mock.calls[0]?.[0].roster.records).toEqual([record("good")]);
	});
});

describe("receiveBundle — provable password match", () => {
	it("aborts (no VEK adopted, no vault built) when the typed password doesn't match", async () => {
		const verify = vi.fn(() => false);
		const unlock = vi.fn();
		const onJoined = vi.fn();
		const onJoinError = vi.fn();
		const close = vi.fn();
		const wasm = mockWasm({ verify_password_slot: verify, unlock_with_vek: unlock });

		await receiveBundle(
			joinerOpts(wasm, { onJoined, onJoinError }),
			joinerPeer(bundleJson({ primaryPasswordCheck: CHECK }), close),
			sess,
		);

		expect(verify).toHaveBeenCalledTimes(1);
		expect(onJoinError).toHaveBeenCalledOnce();
		expect(String(onJoinError.mock.calls[0]?.[0])).toMatch(/match/i);
		expect(close).toHaveBeenCalledOnce();
		expect(unlock).not.toHaveBeenCalled(); // never adopted the group VEK
		expect(onJoined).not.toHaveBeenCalled(); // no vault rebuilt
	});

	it("verifies against the inviter's fields and proceeds when the password matches", async () => {
		const verify = vi.fn(() => true);
		const unlock = vi.fn();
		const onJoined = vi.fn();
		const onJoinError = vi.fn();
		const wasm = mockWasm({ verify_password_slot: verify, unlock_with_vek: unlock });

		await receiveBundle(
			joinerOpts(wasm, { password: "correct", onJoined, onJoinError }),
			joinerPeer(bundleJson({ primaryPasswordCheck: CHECK })),
			sess,
		);

		expect(verify).toHaveBeenCalledWith(
			"correct",
			CHECK.saltB64,
			CHECK.slotIdB64,
			CHECK.verifierB64,
			expect.any(Uint8Array), // the magic-version prefix
		);
		// Adopted the group VEK. wasmSlotCrypto now re-loads it before each wrap/encrypt (the
		// atomicity fix), so unlock_with_vek fires several times, not once.
		expect(unlock).toHaveBeenCalled();
		expect(onJoined).toHaveBeenCalledOnce();
		expect(onJoinError).not.toHaveBeenCalled();
	});

	it("copies the inviter's forwarded recovery slot into the rebuilt vault (shared recovery code)", async () => {
		const onJoined = vi.fn();
		const wasm = mockWasm();
		// A correctly-sized serialized recovery slot (slotId 16, salt 16, verifier 32, iv 12, vek 48).
		const recoverySlots: WireRecoverySlot[] = [
			{
				saltB64: b64(16),
				slotIdB64: b64(16),
				verifierB64: b64(32),
				wrapIvB64: b64(12),
				wrappedVekB64: b64(48),
			},
		];
		await receiveBundle(
			joinerOpts(wasm, { onJoined }),
			joinerPeer(bundleJson({ primaryPasswordCheck: CHECK, recoverySlots })),
			sess,
		);
		expect(onJoined).toHaveBeenCalledOnce();
		const blobB64 = onJoined.mock.calls[0]?.[0].vaultBlobB64 as string;
		expect(findRecoverySlots(decodeVaultBlob(base64ToBytes(blobB64)))).toHaveLength(1);
	});

	it("re-loads the group vek immediately before every wrap/encrypt (joiner atomicity)", async () => {
		const order: string[] = [];
		const wasm = mockWasm({
			unlock_with_vek: vi.fn(() => {
				order.push("unlock");
			}),
			wrap_vek_password: vi.fn(() => {
				order.push("wrap");
				return { verifier: b64(32), wrapIv: b64(12), wrappedVek: b64(48) };
			}),
			encrypt_with_vek: vi.fn(() => {
				order.push("encrypt");
				return { iv: b64(12), ciphertext: b64(16) };
			}),
		});
		await receiveBundle(
			joinerOpts(wasm),
			joinerPeer(bundleJson({ primaryPasswordCheck: CHECK })),
			sess,
		);
		// Each seal is immediately preceded by a load, so nothing can slip a different vault's vek
		// into the shared slot between load and op (the no-await critical section on the extension).
		expect(order).toContain("wrap");
		for (let i = 0; i < order.length; i++) {
			if (order[i] === "wrap" || order[i] === "encrypt") expect(order[i - 1]).toBe("unlock");
		}
	});

	it("keeps nothing from a vault that carries no password check", async () => {
		const onJoined = vi.fn();
		const onJoinError = vi.fn();
		const close = vi.fn();
		const wasm = mockWasm();

		// Every released inviter sends one: only a fake inviter leaves it out, to get this device's
		// record without the password.
		await receiveBundle(
			joinerOpts(wasm, { onJoined, onJoinError }),
			joinerPeer(bundleJson(), close),
			sess,
		);

		expect(onJoined).not.toHaveBeenCalled();
		expect(wasm.unlock_with_vek).not.toHaveBeenCalled();
		expect(close).toHaveBeenCalled();
		expect(onJoinError).toHaveBeenCalledWith("That device couldn't be checked. Nothing was saved.");
	});

	it("checks the slot with the password in both Unicode forms", async () => {
		const onJoined = vi.fn();
		const verify = vi.fn((pw: string) => pw === "caf\u00e9");
		const wasm = mockWasm({ verify_password_slot: verify });
		await receiveBundle(
			joinerOpts(wasm, { password: "cafe\u0301", onJoined }),
			joinerPeer(bundleJson({ primaryPasswordCheck: CHECK })),
			sess,
		);
		expect(onJoined).toHaveBeenCalledOnce();
		expect(verify.mock.calls.map((c) => c[0])).toContain("caf\u00e9");
	});

	it("checks the password even when none was typed, now that a keyless join is gone", async () => {
		// This used to assert the opposite: a security-key join skipped the check entirely. That
		// path is removed, so an empty password must fail rather than sail through.
		const verify = vi.fn(() => false);
		const onJoined = vi.fn();
		const wasm = mockWasm({ verify_password_slot: verify });

		await receiveBundle(
			joinerOpts(wasm, { password: undefined, onJoined }),
			joinerPeer(bundleJson({ primaryPasswordCheck: CHECK })),
			sess,
		);

		expect(verify).toHaveBeenCalledOnce();
		expect(onJoined).not.toHaveBeenCalled();
	});
});

describe("sendBundle — inviter ships its password verifier", () => {
	const inviterOpts = (over: Partial<EnrollOptions> = {}): EnrollOptions => ({
		relayUrl: "wss://r",
		groupKeyB64: b64(32),
		psk: b64(32),
		devicePrivB64: b64(32),
		wasm: mockWasm(),
		report: () => {},
		roster: emptyRoster(),
		entries: emptyEntriesPayload(),
		// Inviting requires an explicitly captured key; only the refusal test omits it.
		vekB64: b64(32),
		...over,
	});

	// Capture the first send (the bundle); recv never resolves, so the roster-entry ack wait is
	// skipped and we assert only the outgoing bundle's contents. That wait is now bounded, so the
	// parked call eventually rejects with a timeout — swallowed here, since it isn't what's under test.
	async function captureBundle(opts: EnrollOptions): Promise<string> {
		const sent: string[] = [];
		const channel: Channel = {
			send: (d) => void sent.push(d),
			recv: () => new Promise<string>(() => {}),
		};
		void sendBundle(opts, channel, sess).catch(() => {});
		await new Promise((r) => setTimeout(r, 0));
		const out = sent[0];
		if (out === undefined) throw new Error("bundle was not sent");
		return out;
	}

	it("includes primaryPasswordCheck when passwordCheck is provided", async () => {
		const out = await captureBundle(inviterOpts({ passwordCheck: CHECK }));
		expect(JSON.parse(out).primaryPasswordCheck).toEqual(CHECK);
	});

	it("omits primaryPasswordCheck when this device has no password slot", async () => {
		const out = await captureBundle(inviterOpts()); // no passwordCheck
		expect(JSON.parse(out).primaryPasswordCheck).toBeUndefined();
	});

	it("ships the injected vekB64, not export_vek (scratch slot could be the wrong vault)", async () => {
		const wasm = mockWasm({ export_vek: () => b64(1) }); // a wrong-length scratch export
		const out = await captureBundle(inviterOpts({ wasm, vekB64: b64(32) }));
		expect(JSON.parse(out).vek).toBe(b64(32));
	});

	// Issue #27: the ambient export_vek() fallback read whichever key was loaded at SEND time. An
	// invite outliving a vault switch would ship the wrong vault's key, and the joiner would rebuild
	// a vault nothing could open. Callers now capture the key when the invite starts; refusing to
	// send without one costs a retry, sending the wrong one costs the vault.
	it("refuses to send a bundle without an explicit vekB64, rather than exporting the ambient key", async () => {
		const wasm = mockWasm({ export_vek: () => b64(32) });
		const sent: string[] = [];
		const channel: Channel = {
			send: (d) => void sent.push(d),
			recv: () => new Promise<string>(() => {}),
		};

		// Asserted against sendBundle directly: captureBundle turns any failure into "bundle was
		// not sent", which would pass even if it broke for an unrelated reason.
		await expect(
			sendBundle(inviterOpts({ wasm, vekB64: undefined }), channel, sess),
		).rejects.toThrow(/without an explicit VEK/i);
		expect(sent).toEqual([]);
	});
});

// The invite lifecycle (GHSA-x4f5-4wq4-c6c8). The pairing code is a bearer credential: whoever
// completes the XXpsk3 handshake is handed the vault, so what limits the damage is that the
// invite is single-use, burns on failure, and cannot be held open. Driven through the exported
// handler factory, which is where the `consumed` closure lives.
describe("invite lifecycle — single use + bounded waits", () => {
	// A peer whose channel already holds the one inbound frame the handshake pump needs.
	function invitePeer(name: string) {
		const sent: string[] = [];
		const { channel, push } = makeChannel((d) => void sent.push(d));
		push("handshake"); // completes runResponder's pump (mock handshake_read returns done)
		const peer: PeerSession = {
			remotePubkey: name,
			initiator: false,
			channel,
			close: vi.fn(),
		};
		return { peer, sent, push };
	}

	// remoteStatic must match the acking entry's publicKey, or sendBundle rejects the entry.
	const inviteWasm = (over: Partial<EnrollWasm> = {}) =>
		mockWasm({ handshake_remote_static: () => "joinerpub", ...over });

	const hostOpts = (over: Partial<EnrollOptions> = {}): EnrollOptions => ({
		relayUrl: "wss://r",
		groupKeyB64: b64(32),
		psk: b64(32),
		devicePrivB64: b64(32),
		devicePubB64: b64(16),
		wasm: inviteWasm(),
		report: () => {},
		roster: emptyRoster(),
		entries: emptyEntriesPayload(),
		vekB64: b64(32),
		approve: async () => true,
		// The real gate: admission material, and a judge that takes only a proven record.
		admission: ADMISSION,
		judge: provenOnly,
		...over,
	});

	const recordFor = (entry: RosterEntry): AdmissionRecord => ({
		kind: "admit",
		key: "K",
		devices: [{ id: entry.id, publicKey: entry.publicKey, addedAt: entry.addedAt }],
		sig: "s",
	});
	const judge = async (entry: RosterEntry) => ({ record: recordFor(entry) });
	const provenOnly = async (_entry: RosterEntry, record: AdmissionRecord | undefined) =>
		record ? { record } : { refused: "outdated" as const };
	/** The joiner's side of the exchange, done right: its hello, then its confirmation and record. */
	const prove = (peer: { push: (frame: string) => void }, entry: RosterEntry = ownEntry) => {
		peer.push(introduce(entry, undefined, "Y:pw"));
		peer.push(
			JSON.stringify({ kind: "bramble/enroll/confirm", confirm: "J:pw", record: recordFor(entry) }),
		);
	};
	/** The inviter's options before admission existed: no judge and nothing to run the exchange on. */
	const legacy = { admission: undefined, judge: undefined, requireAdmission: false };

	it("refuses a removed device before asking, when this inviter can't re-admit it", async () => {
		const approve = vi.fn(async () => true);
		const onEnrollFailed = vi.fn();
		const onEnrolled = vi.fn();
		const roster = { ...emptyRoster(), revokedKeys: ["joinerpub"] };
		const handle = makeEnrollHandler(
			"inviter",
			hostOpts({ ...legacy, roster, approve, onEnrollFailed, onEnrolled }),
			vi.fn(),
		);
		const peer = invitePeer("aaaaaaaa");
		peer.push(JSON.stringify(ownEntry));
		peer.push(RECEIPT);
		await handle(peer.peer);
		expect(peer.sent).toEqual([ENROLL_REJECTED]);
		expect(approve).not.toHaveBeenCalled();
		expect(onEnrolled).not.toHaveBeenCalled();
		expect(String(onEnrollFailed.mock.calls[0]?.[0])).toMatch(/removed/i);
	});

	it("a password vault's inviter still re-admits a removed device", async () => {
		const onEnrolled = vi.fn();
		const roster = { ...emptyRoster(), revokedKeys: ["joinerpub"] };
		const handle = makeEnrollHandler("inviter", hostOpts({ roster, onEnrolled }), vi.fn());
		const peer = invitePeer("aaaaaaaa");
		prove(peer);
		peer.push(RECEIPT);
		await handle(peer.peer);
		expect(onEnrolled).toHaveBeenCalledOnce();
	});

	const ADMISSION = { password: "pw", saltB64: b64(16), ownKey: "K" };
	const hello = (password = "pw") => introduce(ownEntry, undefined, `Y:${password}`);
	const confirmFrame = (confirm: string, record?: AdmissionRecord) =>
		JSON.stringify({ kind: "bramble/enroll/confirm", confirm, ...(record ? { record } : {}) });
	const ANSWER = JSON.stringify({ kind: "bramble/enroll/pake", message: "Y:pw", confirm: "I:pw" });

	it("a joiner that knows the password proves it before the prompt, and its record rides the bundle", async () => {
		const approve = vi.fn(async () => true);
		const onEnrolled = vi.fn();
		const seen: Array<AdmissionRecord | undefined> = [];
		const wasm = inviteWasm();
		const handle = makeEnrollHandler(
			"inviter",
			hostOpts({
				wasm,
				admission: ADMISSION,
				judge: async (_entry, record) => {
					seen.push(record);
					return record ? { record } : { refused: "outdated" as const };
				},
				approve,
				onEnrolled,
			}),
			vi.fn(),
		);
		const peer = invitePeer("aaaaaaaa");
		peer.push(hello());
		peer.push(confirmFrame("J:pw", recordFor(ownEntry)));
		peer.push(RECEIPT);
		await handle(peer.peer);
		expect(peer.sent[0]).toBe(ANSWER);
		expect(wasm.pairing_pake_start).toHaveBeenCalledWith(
			1,
			"pw",
			ADMISSION.saltB64,
			b64(16),
			false,
		);
		expect(seen).toEqual([recordFor(ownEntry)]);
		expect(approve).toHaveBeenCalledOnce();
		expect(decodeEnrollmentBundle(String(peer.sent[1])).roster.records).toEqual([
			recordFor(ownEntry),
		]);
		expect(parseIntroduction(onEnrolled.mock.calls[0]?.[0])).toEqual({
			entry: ownEntry,
			record: recordFor(ownEntry),
		});
	});

	it("a joiner on another password is refused before the prompt and sent nothing but the answer", async () => {
		const approve = vi.fn(async () => true);
		const onEnrollFailed = vi.fn();
		const handle = makeEnrollHandler(
			"inviter",
			hostOpts({ admission: ADMISSION, judge, approve, onEnrollFailed }),
			vi.fn(),
		);
		const peer = invitePeer("aaaaaaaa");
		peer.push(hello("other"));
		peer.push(PASSWORD_MISMATCH);
		peer.push(RECEIPT);
		await handle(peer.peer);
		expect(peer.sent).toEqual([ANSWER, ENROLL_REJECTED]);
		expect(approve).not.toHaveBeenCalled();
		expect(onEnrollFailed).toHaveBeenCalledWith(
			"That device's master password doesn't match this one. Nothing was sent.",
		);
	});

	it("a joiner whose confirmation doesn't verify is refused the same way", async () => {
		const approve = vi.fn(async () => true);
		const onEnrollFailed = vi.fn();
		const handle = makeEnrollHandler(
			"inviter",
			hostOpts({ admission: ADMISSION, judge, approve, onEnrollFailed }),
			vi.fn(),
		);
		const peer = invitePeer("aaaaaaaa");
		peer.push(hello());
		peer.push(confirmFrame("J:guess", recordFor(ownEntry)));
		peer.push(RECEIPT);
		await handle(peer.peer);
		expect(peer.sent).toEqual([ANSWER, ENROLL_REJECTED]);
		expect(approve).not.toHaveBeenCalled();
		expect(String(onEnrollFailed.mock.calls[0]?.[0])).toMatch(/master password doesn't match/);
	});

	it("a joiner that goes quiet after the answer is refused with the generic copy and the code is spent", async () => {
		vi.useFakeTimers();
		try {
			const approve = vi.fn(async () => true);
			const onEnrollFailed = vi.fn();
			const stop = vi.fn();
			const handle = makeEnrollHandler(
				"inviter",
				hostOpts({ admission: ADMISSION, judge, approve, onEnrollFailed }),
				stop,
			);
			const peer = invitePeer("aaaaaaaa");
			peer.push(hello());
			const done = handle(peer.peer);
			await vi.advanceTimersByTimeAsync(31_000);
			await vi.advanceTimersByTimeAsync(6_000);
			await done;
			expect(approve).not.toHaveBeenCalled();
			expect(onEnrollFailed).toHaveBeenCalledWith("Couldn't add that device. Nothing was sent.");
			expect(stop).toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("a joiner with no exchange is told to update, and a record in its hello is ignored", async () => {
		const onEnrollFailed = vi.fn();
		const seen: Array<AdmissionRecord | undefined> = [];
		const handle = makeEnrollHandler(
			"inviter",
			hostOpts({
				admission: ADMISSION,
				judge: async (_entry, record) => {
					seen.push(record);
					return { refused: "outdated" as const };
				},
				onEnrollFailed,
			}),
			vi.fn(),
		);
		const peer = invitePeer("aaaaaaaa");
		peer.push(introduce(ownEntry, recordFor(ownEntry)));
		peer.push(RECEIPT);
		await handle(peer.peer);
		expect(seen).toEqual([undefined]);
		expect(peer.sent).toEqual([ENROLL_REJECTED]);
		expect(String(onEnrollFailed.mock.calls[0]?.[0])).toMatch(/update/i);
	});

	it("an inviter that can't check a joiner sends nothing", async () => {
		const approve = vi.fn(async () => true);
		const onEnrollFailed = vi.fn();
		const handle = makeEnrollHandler(
			"inviter",
			hostOpts({ judge, admission: undefined, approve, onEnrollFailed, requireAdmission: true }),
			vi.fn(),
		);
		const peer = invitePeer("aaaaaaaa");
		peer.push(hello());
		peer.push(RECEIPT);
		await handle(peer.peer);
		expect(peer.sent).toEqual([ENROLL_REJECTED]);
		expect(approve).not.toHaveBeenCalled();
		expect(onEnrollFailed).toHaveBeenCalledWith("Couldn't add that device. Nothing was sent.");
	});

	it("a joiner whose record the judge refuses after the exchange is sent nothing more", async () => {
		const approve = vi.fn(async () => true);
		const onEnrollFailed = vi.fn();
		const handle = makeEnrollHandler(
			"inviter",
			hostOpts({
				admission: ADMISSION,
				judge: async () => ({ refused: "password" as const }),
				approve,
				onEnrollFailed,
			}),
			vi.fn(),
		);
		const peer = invitePeer("aaaaaaaa");
		peer.push(hello());
		peer.push(confirmFrame("J:pw", recordFor(ownEntry)));
		peer.push(RECEIPT);
		await handle(peer.peer);
		expect(peer.sent).toEqual([ANSWER, ENROLL_REJECTED]);
		expect(approve).not.toHaveBeenCalled();
		expect(String(onEnrollFailed.mock.calls[0]?.[0])).toMatch(/master password/i);
	});

	it("closes the session it served, whatever happened", async () => {
		const wasm = inviteWasm();
		const handle = makeEnrollHandler(
			"inviter",
			hostOpts({ wasm, admission: ADMISSION, judge }),
			vi.fn(),
		);
		const peer = invitePeer("aaaaaaaa");
		peer.push(hello("other"));
		peer.push(PASSWORD_MISMATCH);
		peer.push(RECEIPT);
		await handle(peer.peer);
		expect(wasm.handshake_close).toHaveBeenCalledWith(1);
		const second = invitePeer("bbbbbbbb");
		await handle(second.peer);
		expect(wasm.handshake_close).toHaveBeenCalledTimes(2);
	});

	it("after the flip, a joiner without a record is refused and told to update", async () => {
		const onEnrollFailed = vi.fn();
		const handle = makeEnrollHandler(
			"inviter",
			hostOpts({ judge: async () => ({ refused: "outdated" as const }), onEnrollFailed }),
			vi.fn(),
		);
		const peer = invitePeer("aaaaaaaa");
		peer.push(JSON.stringify(ownEntry));
		peer.push(RECEIPT);
		await handle(peer.peer);
		expect(peer.sent).toEqual([ENROLL_REJECTED]);
		expect(String(onEnrollFailed.mock.calls[0]?.[0])).toMatch(/update/i);
	});

	it("an inviter without a judge, as an old one, ignores the record in the hello", async () => {
		const onEnrolled = vi.fn();
		const handle = makeEnrollHandler("inviter", hostOpts({ ...legacy, onEnrolled }), vi.fn());
		const peer = invitePeer("aaaaaaaa");
		peer.push(introduce(ownEntry, recordFor(ownEntry)));
		peer.push(RECEIPT);
		await handle(peer.peer);
		expect(onEnrolled).toHaveBeenCalledOnce();
		expect(decodeEnrollmentBundle(String(peer.sent[0])).roster.devices.map((d) => d.id)).toContain(
			ownEntry.id,
		);
	});

	it("sends nothing when the joiner can't be judged", async () => {
		const onEnrollFailed = vi.fn();
		const onEnrolled = vi.fn();
		const handle = makeEnrollHandler(
			"inviter",
			hostOpts({
				judge: async () => {
					throw new Error("no key");
				},
				onEnrollFailed,
				onEnrolled,
			}),
			vi.fn(),
		);
		const peer = invitePeer("aaaaaaaa");
		prove(peer);
		peer.push(RECEIPT);
		await handle(peer.peer);
		expect(peer.sent).toEqual([ANSWER, ENROLL_REJECTED]);
		expect(onEnrolled).not.toHaveBeenCalled();
		expect(onEnrollFailed).toHaveBeenCalledOnce();
	});

	it("serves the first peer and refuses a second one racing the same invite", async () => {
		const stop = vi.fn();
		const onEnrolled = vi.fn();
		const handle = makeEnrollHandler("inviter", hostOpts({ onEnrolled }), stop);
		const first = invitePeer("aaaaaaaa");
		const second = invitePeer("bbbbbbbb");

		// Both start before either finishes: the race the pairing code makes possible.
		const a = handle(first.peer);
		const b = handle(second.peer);
		prove(first); // the claimer proves itself
		first.push(RECEIPT); // ...and confirms receipt, releasing the transport
		prove(second); // ...and so does the loser, to no effect
		await Promise.all([a, b]);

		expect(first.sent.length).toBeGreaterThan(0); // the bundle went to the claimer
		expect(first.sent[0]).toBe(ANSWER);
		expect(JSON.parse(first.sent[1] ?? "{}").vek).toBe(b64(32));
		expect(second.sent).toEqual([]); // ...and nothing at all to the second peer
		expect(second.peer.close).toHaveBeenCalled();
		expect(onEnrolled).toHaveBeenCalledOnce();
		expect(stop).toHaveBeenCalled(); // invite over
	});

	it("claims the invite BEFORE sending, so a peer that fails mid-transfer still burns it", async () => {
		const stop = vi.fn();
		// vekB64 omitted: sendBundle refuses after the claim, i.e. the failure lands downstream
		// of the check-and-set. The invite must NOT re-arm for the next peer.
		const handle = makeEnrollHandler("inviter", hostOpts({ vekB64: undefined }), stop);
		const first = invitePeer("aaaaaaaa");
		const second = invitePeer("bbbbbbbb");
		prove(first);

		await expect(handle(first.peer)).rejects.toThrow(/without an explicit VEK/i);
		await handle(second.peer);

		expect(first.sent).toEqual([ANSWER]); // the exchange, never a vault
		expect(second.sent).toEqual([]); // burned, not re-armed
		expect(second.peer.close).toHaveBeenCalled();
		expect(stop).toHaveBeenCalled(); // and the failure path still ends the session
	});

	it("does not let a peer that goes silent hold the invite open", async () => {
		vi.useFakeTimers();
		try {
			const stop = vi.fn();
			const handle = makeEnrollHandler("inviter", hostOpts(), stop);
			const peer = invitePeer("aaaaaaaa");
			// Handshake completes, then the peer never introduces itself. This is the wait that
			// used to sit upstream of stop(), making the invite outlive the exchange.
			const done = handle(peer.peer);
			await vi.advanceTimersByTimeAsync(60_000);
			await done;
			expect(peer.sent).toEqual([]);
			expect(stop).toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("sends nothing to a joiner that never introduces itself (no legacy fallback)", async () => {
		vi.useFakeTimers();
		try {
			const approve = vi.fn(async () => true);
			const handle = makeEnrollHandler("inviter", hostOpts({ approve }), vi.fn());
			const peer = invitePeer("aaaaaaaa"); // completes the handshake, then says nothing
			const done = handle(peer.peer);
			await vi.advanceTimersByTimeAsync(60_000);
			await done;
			// An un-updated joiner lands here. Falling back to the old "send first" order would
			// hand the vault to anyone who simply stays quiet, so there is no fallback.
			expect(peer.sent).toEqual([]);
			expect(approve).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	// Regression: a silent joiner killed the invite and the UI said nothing. Every build since 0.10
	// introduces itself first, so silence now means a stalled or suspended device, not an old one.
	it("reports an invite-killing failure to the user, with something they can act on", async () => {
		vi.useFakeTimers();
		try {
			const onEnrollFailed = vi.fn();
			const handle = makeEnrollHandler("inviter", hostOpts({ onEnrollFailed }), vi.fn());
			const peer = invitePeer("aaaaaaaa"); // completes the handshake, then never introduces itself
			const done = handle(peer.peer);
			await vi.advanceTimersByTimeAsync(60_000);
			await done;

			expect(onEnrollFailed).toHaveBeenCalledOnce();
			expect(onEnrollFailed).toHaveBeenCalledWith(
				"That device stopped responding. Generate a new code and try again.",
			);
		} finally {
			vi.useRealTimers();
		}
	});

	// Issue #37: the inviter dropped a peer whose handshake stalled and said nothing, so the user
	// watched a QR that would never complete until it expired three minutes later. Staying live and
	// staying silent are separate things; only the first was intended.
	it("reports a stalled handshake without spending the invite", async () => {
		vi.useFakeTimers();
		try {
			const onEnrollAttemptFailed = vi.fn();
			const onEnrollFailed = vi.fn();
			const stop = vi.fn();
			const wasm = inviteWasm();
			const handle = makeEnrollHandler(
				"inviter",
				hostOpts({ wasm, onEnrollAttemptFailed, onEnrollFailed }),
				stop,
			);
			// Connects, then never finishes the handshake.
			const { channel } = makeChannel(() => {});
			const done = handle({ remotePubkey: "zzzzzzzz", initiator: false, channel, close: vi.fn() });
			await vi.advanceTimersByTimeAsync(60_000);
			await done;

			expect(onEnrollAttemptFailed).toHaveBeenCalledOnce();
			expect(String(onEnrollAttemptFailed.mock.calls[0]?.[0])).toMatch(/still works|try again/i);
			// Not the fatal one, and the session stays up: the real device may still be coming, and
			// a stranger in the room must not be able to kill the invite by connecting badly.
			expect(onEnrollFailed).not.toHaveBeenCalled();
			expect(stop).not.toHaveBeenCalled();
			// The half-open session holds this device's static key in the core: it is closed too.
			expect(wasm.handshake_close).toHaveBeenCalledWith(1);
		} finally {
			vi.useRealTimers();
		}
	});

	// Issue #283: every code of a vault meets in one room, so a device holding an older code reaches
	// a newer invite. The joiner's last handshake message carries the code's secret, so that one
	// failing to open means the device has a different code, not that it should simply retry.
	describe("a joiner with a different code", () => {
		function staleJoiner() {
			const sent: string[] = [];
			const { channel, push } = makeChannel((d) => void sent.push(d));
			let reads = 0;
			const wasm = inviteWasm({
				handshake_read: () => {
					reads++;
					if (reads === 2) throw new Error("handshake read: decrypt error");
					return { message: "msg2", done: false };
				},
			});
			push("msg1");
			push("msg3");
			const peer: PeerSession = {
				remotePubkey: "dddddddd",
				initiator: false,
				channel,
				close: vi.fn(),
			};
			return { wasm, peer, sent, push };
		}

		it("names the code and tells that device, holding the channel until it answers", async () => {
			vi.useFakeTimers();
			try {
				const onEnrollAttemptFailed = vi.fn();
				const stop = vi.fn();
				const j = staleJoiner();
				const handle = makeEnrollHandler(
					"inviter",
					hostOpts({ wasm: j.wasm, onEnrollAttemptFailed }),
					stop,
				);
				const done = handle(j.peer);
				await flushUntil(() => j.sent.includes(STALE_CODE), "the notice to the joiner");

				expect(onEnrollAttemptFailed).toHaveBeenCalledWith(
					"A device tried to join with a different code. Use the code shown here.",
				);
				// Closed only once it has the notice, or the notice goes down with the transport.
				expect(j.peer.close).not.toHaveBeenCalled();
				j.push(RECEIPT);
				await done;
				expect(j.peer.close).toHaveBeenCalled();
				// The code on screen is still good: the right device may be on its way.
				expect(stop).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});

		it("still hangs up on a device that never answers the notice", async () => {
			vi.useFakeTimers();
			try {
				const j = staleJoiner();
				const handle = makeEnrollHandler("inviter", hostOpts({ wasm: j.wasm }), vi.fn());
				const done = handle(j.peer);
				await vi.advanceTimersByTimeAsync(60_000);
				await done;
				expect(j.sent).toContain(STALE_CODE);
				expect(j.peer.close).toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});
	});

	it("refuses a joiner whose entry claims a key it did not prove, before sending", async () => {
		const approve = vi.fn(async () => true);
		const onEnrolled = vi.fn();
		const handle = makeEnrollHandler("inviter", hostOpts({ approve, onEnrolled }), vi.fn());
		const peer = invitePeer("aaaaaaaa");
		// A key the peer doesn't hold (a third party's, say), which the handshake disproves.
		peer.push(JSON.stringify({ ...ownEntry, publicKey: "someone-elses-key" }));

		await handle(peer.peer);

		expect(peer.sent).toEqual([]); // caught BEFORE the bundle, not after it
		expect(approve).not.toHaveBeenCalled(); // and the user is never asked about a bogus peer
		expect(onEnrolled).not.toHaveBeenCalled();
	});

	it("refuses a joiner claiming a member's id under its own key, before the SAS", async () => {
		const approve = vi.fn(async () => true);
		const onEnrolled = vi.fn();
		const laptop: RosterEntry = { ...ownEntry, id: "laptop", publicKey: "laptoppub" };
		const roster = addDevice(emptyRoster(), laptop);
		const handle = makeEnrollHandler("inviter", hostOpts({ approve, onEnrolled, roster }), vi.fn());
		const peer = invitePeer("aaaaaaaa");
		peer.push(JSON.stringify({ ...ownEntry, id: "laptop" }));

		await handle(peer.peer);

		expect(peer.sent).toEqual([]);
		expect(approve).not.toHaveBeenCalled();
		expect(onEnrolled).not.toHaveBeenCalled();
	});

	it("shows the user the SAS and the joiner's label, and sends only once approved", async () => {
		const approve = vi.fn(async () => true);
		const handle = makeEnrollHandler("inviter", hostOpts({ approve }), vi.fn());
		const peer = invitePeer("aaaaaaaa");
		prove(peer);
		peer.push(RECEIPT);

		await handle(peer.peer);

		expect(approve).toHaveBeenCalledOnce();
		const [sas, label] = approve.mock.calls[0] as unknown as [
			{ digits: string; emoji: number[] },
			string,
		];
		expect(sas.digits).toMatch(/^\d{4} \d{4} \d{4}$/);
		expect(sas.emoji).toHaveLength(7);
		expect(label).toBe(ownEntry.label);
		// Both sides must derive the same value: the inviter from (own key, proved joiner key).
		expect(sas).toEqual(await pairingSas(b64(32), b64(16), "joinerpub"));
		expect(peer.sent.length).toBeGreaterThan(0);
	});

	it("sends nothing and burns the invite when the user rejects", async () => {
		const stop = vi.fn();
		const onEnrolled = vi.fn();
		const handle = makeEnrollHandler(
			"inviter",
			hostOpts({ approve: async () => false, onEnrolled }),
			stop,
		);
		const first = invitePeer("aaaaaaaa");
		const second = invitePeer("bbbbbbbb");
		prove(first);
		first.push(RECEIPT); // acks the rejection notice, so the inviter doesn't wait it out
		prove(second);

		await handle(first.peer);
		await handle(second.peer);

		// The exchange and the rejection notice, never a bundle.
		expect(first.sent).toEqual([ANSWER, ENROLL_REJECTED]);
		expect(onEnrolled).not.toHaveBeenCalled();
		// A rejection means the code reached someone it shouldn't have, so it must not re-arm:
		// the attacker doesn't get a second attempt just because the first was refused.
		expect(second.sent).toEqual([]);
		expect(stop).toHaveBeenCalled();
	});

	it("retires the claim deadline the moment the code is claimed, before the approval gate", async () => {
		// The countdown that bounds how long a code may be CLAIMED used to keep running while a
		// user stood at the SAS prompt, and firing it settles that prompt as a refusal. The joiner
		// reports that as "the other device rejected this pairing", so a pairing nobody rejected
		// looks like one somebody did.
		//
		// Once `consumed` is set the code can never be claimed again, so the claim deadline has
		// nothing left to guard. What matters is the ORDER: it has to be retired before the gate
		// is awaited, or the race it causes is still there in a smaller window.
		let settle: (ok: boolean) => void = () => {};
		const approve = vi.fn(
			() =>
				new Promise<boolean>((resolve) => {
					settle = resolve;
				}),
		);
		const onConsumed = vi.fn();
		const handle = makeEnrollHandler("inviter", hostOpts({ approve }), vi.fn(), onConsumed);
		const peer = invitePeer("aaaaaaaa");
		prove(peer);
		peer.push(RECEIPT);

		const done = handle(peer.peer);
		await vi.waitFor(() => expect(approve).toHaveBeenCalled());

		// Retired already, with the gate still parked on a human who has not answered yet.
		expect(onConsumed).toHaveBeenCalledTimes(1);
		settle(true);
		await done;
		// And the approval still means what it meant: a confirmed pairing gets the vault.
		expect(peer.sent).not.toEqual([ENROLL_REJECTED]);
	});

	it("refuses to invite at all without an approval gate or this device's key", async () => {
		// Fail closed. An "approved by default" fallback for a host that forgot to wire the
		// callback would silently restore exactly the behaviour this whole change removes.
		const noGate = makeEnrollHandler("inviter", hostOpts({ approve: undefined }), vi.fn());
		const a = invitePeer("aaaaaaaa");
		a.push(JSON.stringify(ownEntry));
		await expect(noGate(a.peer)).rejects.toThrow(/approval gate/i);
		expect(a.sent).toEqual([]);

		const noKey = makeEnrollHandler("inviter", hostOpts({ devicePubB64: undefined }), vi.fn());
		const b = invitePeer("bbbbbbbb");
		b.push(JSON.stringify(ownEntry));
		await expect(noKey(b.peer)).rejects.toThrow(/this device's key/i);
		expect(b.sent).toEqual([]);
	});

	// Regression: sendSecure resolving means "handed to the channel", not "sent", so stop() in the
	// handler's finally dropped the tail of a multi-frame bundle. Only bites past ~30 entries.
	it("does not stop the session until the joiner confirms it has the bundle", async () => {
		const stop = vi.fn();
		const handle = makeEnrollHandler("inviter", hostOpts(), stop);
		const peer = invitePeer("aaaaaaaa");
		prove(peer);

		const done = handle(peer.peer);
		// Poll rather than tick a fixed number of times: pairingSas does real WebCrypto between the
		// introduction and the send, so "one macrotask" is not a barrier (flaked ~1 run in 5). The
		// exchange answer goes first, then the bundle.
		await expect.poll(() => peer.sent.length).toBeGreaterThan(1);

		// The bundle is handed to the channel, and the transport is STILL up: nothing has
		// acknowledged it yet, and the receipt below is the only thing that releases it.
		expect(stop).not.toHaveBeenCalled();

		peer.push(RECEIPT);
		await done;
		expect(stop).toHaveBeenCalled();
	});

	it("still stops (bounded) if the joiner never confirms, so the invite can't hang", async () => {
		vi.useFakeTimers();
		try {
			const stop = vi.fn();
			const handle = makeEnrollHandler("inviter", hostOpts(), stop);
			const peer = invitePeer("aaaaaaaa");
			prove(peer);

			const done = handle(peer.peer);
			// Settle the chain first: the ack timer doesn't exist until the bundle has been sent,
			// and advancing before then would skip past a window nothing is waiting in yet. A single
			// tick isn't enough — pairingSas does real WebCrypto on the way, which needs event-loop
			// turns, so under load one flush lands short (flaked only in the full suite, never alone).
			await flushUntil(() => peer.sent.length > 1, "bundle sent");
			await vi.advanceTimersByTimeAsync(120_000);
			await done;
			// Waiting for the flush must not reintroduce the unbounded await it replaced.
			expect(stop).toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	// Regression: expiry has to reach whoever holds the prompt. The UI countdown isn't reliable for
	// that (a popup closes on focus loss), so the inviter offered Approve/Reject for a dead session.
	it("fires onInviteExpired before stopping, so a parked prompt can be refused", async () => {
		vi.useFakeTimers();
		try {
			const order: string[] = [];
			// A fake mesh: this test is about the invite timer, not the transport.
			const meshStop = vi.fn(() => void order.push("stopped"));
			const session = await startEnroll(
				"inviter",
				hostOpts({
					onInviteExpired: () => void order.push("expired"),
					join: async () => ({ stop: meshStop }),
					fetchIce: async () => [],
				}),
			);
			expect(session).toBeTruthy();

			await vi.advanceTimersByTimeAsync(INVITE_TTL_MS + 1_000);

			// Ordering is the point: after stop() there is no transport left for an approval to
			// use, so the notice has to come first.
			expect(order).toEqual(["expired", "stopped"]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("abandons a peer that never completes the handshake, leaving the invite live", async () => {
		vi.useFakeTimers();
		try {
			const stop = vi.fn();
			const handle = makeEnrollHandler("inviter", hostOpts(), stop);
			// No inbound frame at all: the pump's recv() never resolves.
			const { channel } = makeChannel(() => {});
			const dead: PeerSession = {
				remotePubkey: "cccccccc",
				initiator: false,
				channel,
				close: vi.fn(),
			};
			const done = handle(dead);
			await vi.advanceTimersByTimeAsync(60_000);
			await expect(done).resolves.toBeUndefined();
			expect(dead.close).toHaveBeenCalled();
			// The invite was never claimed, so the real device can still arrive in the window.
			expect(stop).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});

// The joiner pins the inviter's static key from the pairing code. Anyone else in the room is a
// stranger — and dropping only that peer (not the session) is what stops a code holder from
// killing every join attempt by presenting a wrong key.
describe("joiner — inviter pin", () => {
	const joinPeer = () => {
		const { channel, push } = makeChannel(() => {});
		push("handshake");
		return { peer: { remotePubkey: "x", initiator: true, channel, close: vi.fn() }, push };
	};

	it("ignores a peer that is not the pinned inviter without stopping the session", async () => {
		const stop = vi.fn();
		const onJoined = vi.fn();
		const wasm = mockWasm({ handshake_remote_static: () => "impostorpub" });
		const handle = makeEnrollHandler(
			"joiner",
			joinerOpts(wasm, { inviterPub: "inviterpub", onJoined }),
			stop,
		);
		const { peer } = joinPeer();

		await handle(peer);

		expect(peer.close).toHaveBeenCalled();
		expect(stop).not.toHaveBeenCalled(); // the real inviter may still be out there
		expect(onJoined).not.toHaveBeenCalled();
	});

	// Advisory item 5: message 3 carries this device's static key, readable by whoever answered.
	it("sends no third message to a peer that isn't the inviter, and still joins the real one", async () => {
		const stop = vi.fn();
		const onJoined = vi.fn();
		const keyOf = ["", "impostorpub", "inviterpub"];
		let sessions = 0;
		const wasm = mockWasm({
			handshake_enroll_initiator: () => ({ sessionId: ++sessions, message: "m1" }),
			handshake_read: () => ({ message: "m3", done: true }),
			handshake_remote_static: (sid: number) => keyOf[sid] ?? "",
		});
		const handle = makeEnrollHandler(
			"joiner",
			joinerOpts(wasm, { inviterPub: "inviterpub", onJoined }),
			stop,
		);
		const answering = () => {
			const sent: string[] = [];
			const { channel, push } = makeChannel((d) => void sent.push(d));
			push("m2");
			return { sent, push, peer: { remotePubkey: "x", initiator: true, channel, close: vi.fn() } };
		};

		const impostor = answering();
		await handle(impostor.peer);
		expect(impostor.sent).toEqual(["m1"]);
		expect(impostor.peer.close).toHaveBeenCalled();
		expect(wasm.handshake_close).toHaveBeenCalledWith(1);
		expect(stop).not.toHaveBeenCalled();

		const inviter = answering();
		inviter.push(bundleJson({ primaryPasswordCheck: CHECK }));
		await handle(inviter.peer);
		expect(inviter.sent.slice(0, 2)).toEqual(["m1", "m3"]);
		expect(onJoined).toHaveBeenCalledOnce();
	});

	it("refuses to join at all when no inviter key was passed to pin against", async () => {
		const wasm = mockWasm({ handshake_remote_static: () => "whatever" });
		const handle = makeEnrollHandler(
			"joiner",
			joinerOpts(wasm, { inviterPub: undefined }),
			vi.fn(),
		);
		const { peer } = joinPeer();
		// Previously `opts.inviterPub && ...` silently skipped the MITM check for such a caller.
		await expect(handle(peer)).rejects.toThrow(/inviter key/i);
	});

	// Regression: this wait spans the inviter's prompt, so it is human time. On the 30s frame budget
	// a user who actually compared the digits timed out their own join.
	it("waits out a slow approval instead of timing out while the user compares digits", async () => {
		vi.useFakeTimers();
		try {
			const onJoined = vi.fn();
			const onJoinError = vi.fn();
			const wasm = mockWasm({ handshake_remote_static: () => "inviterpub" });
			const handle = makeEnrollHandler(
				"joiner",
				joinerOpts(wasm, { inviterPub: "inviterpub", onJoined, onJoinError }),
				vi.fn(),
			);
			const { peer, push } = joinPeer();

			const done = handle(peer);
			// Longer than a frame budget, well inside the window the inviter is honouring.
			await vi.advanceTimersByTimeAsync(90_000);
			push(bundleJson({ primaryPasswordCheck: CHECK }));
			await done;

			expect(onJoinError).not.toHaveBeenCalled();
			expect(onJoined).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it("fails fast when the inviter rejects, rather than sitting on the approval wait", async () => {
		const onJoined = vi.fn();
		const onJoinError = vi.fn();
		const sent: string[] = [];
		const { channel, push } = makeChannel((d) => void sent.push(d));
		push("handshake");
		const wasm = mockWasm({ handshake_remote_static: () => "inviterpub" });
		const handle = makeEnrollHandler(
			"joiner",
			joinerOpts(wasm, { inviterPub: "inviterpub", onJoined, onJoinError }),
			vi.fn(),
		);

		const done = handle({ remotePubkey: "x", initiator: true, channel, close: vi.fn() });
		push(ENROLL_REJECTED);
		await done;

		// The approval wait is human-scale (the whole invite window), so without an explicit notice
		// the real device would spin for minutes after being refused.
		expect(onJoined).not.toHaveBeenCalled();
		expect(onJoinError).toHaveBeenCalledOnce();
		expect(String(onJoinError.mock.calls[0]?.[0])).toMatch(/didn't confirm|used up/i);
		// Still acknowledged, so the inviter can flush the notice before tearing the transport down.
		expect(sent.filter(Boolean).at(-1)).toBe(RECEIPT);
	});

	// Issue #283: its handshake "finished" on this side, but the inviter couldn't open the last
	// message because this code is not its current one. Without the notice it sat on the symbols
	// for the whole invite window, still knocking on every new invite in the vault.
	it("is told its code is out of date, says so, and answers so the inviter can hang up", async () => {
		const onJoined = vi.fn();
		const onJoinError = vi.fn();
		const sent: string[] = [];
		const close = vi.fn();
		const { channel, push } = makeChannel((d) => void sent.push(d));
		push("handshake");
		const wasm = mockWasm({ handshake_remote_static: () => "inviterpub" });
		const handle = makeEnrollHandler(
			"joiner",
			joinerOpts(wasm, { inviterPub: "inviterpub", onJoined, onJoinError }),
			vi.fn(),
		);

		const done = handle({ remotePubkey: "x", initiator: true, channel, close });
		push(STALE_CODE);
		await done;

		expect(onJoined).not.toHaveBeenCalled();
		expect(onJoinError).toHaveBeenCalledWith(
			"That code is out of date. Copy the newest code from your other device.",
		);
		expect(sent.at(-1)).toBe(RECEIPT);
		expect(close).toHaveBeenCalled();
	});

	it("sends its introduction first and its receipt last", async () => {
		const sent: string[] = [];
		const { channel, push } = makeChannel((d) => void sent.push(d));
		push("handshake");
		const wasm = mockWasm({ handshake_remote_static: () => "inviterpub" });
		const handle = makeEnrollHandler(
			"joiner",
			joinerOpts(wasm, { inviterPub: "inviterpub" }),
			vi.fn(),
		);

		const done = handle({ remotePubkey: "x", initiator: true, channel, close: vi.fn() });
		push(bundleJson({ primaryPasswordCheck: CHECK }));
		await done;

		// Identity before the bundle, flush barrier after it. The receipt carries no identity.
		// Empty frames are the stub handshake's messages, not app data.
		const frames = sent.filter(Boolean);
		expect(frames[0]).toBe(introduce(ownEntry, undefined, "Y:typed-password"));
		expect(frames.at(-1)).toBe(RECEIPT);
	});
});

describe("joiner — pairing proves the password", () => {
	const joinerRecord: AdmissionRecord = {
		kind: "admit",
		key: "K",
		devices: [{ id: ownEntry.id, publicKey: ownEntry.publicKey, addedAt: 0 }],
		sig: "s",
	};
	const answer = (confirm: string) =>
		JSON.stringify({ kind: "bramble/enroll/pake", message: "Y:inviter", confirm });

	function joining(over: Partial<EnrollOptions> = {}, wasmOver: Partial<EnrollWasm> = {}) {
		const sent: string[] = [];
		const { channel, push } = makeChannel((d) => void sent.push(d));
		push("handshake");
		const wasm = mockWasm({ handshake_remote_static: () => "inviterpub", ...wasmOver });
		const onJoined = vi.fn();
		const onJoinError = vi.fn();
		const close = vi.fn();
		const handle = makeEnrollHandler(
			"joiner",
			joinerOpts(wasm, {
				inviterPub: "inviterpub",
				ownRecord: joinerRecord,
				onJoined,
				onJoinError,
				...over,
			}),
			vi.fn(),
		);
		const run = () => handle({ remotePubkey: "x", initiator: true, channel, close });
		// After the stub handshake's empty frames, the hello first.
		const frames = () => sent.filter(Boolean);
		return { wasm, push, run, frames, onJoined, onJoinError, close, handle };
	}

	it("the hello carries the exchange and no record", async () => {
		const j = joining();
		const done = j.run();
		j.push(ENROLL_REJECTED);
		await done;
		expect(parseIntroduction(j.frames()[0] ?? "")).toEqual({
			entry: ownEntry,
			pake: "Y:typed-password",
		});
	});

	it("a confirmation that doesn't verify ends the pairing with the joiner copy, answers the rejection, and sends no record", async () => {
		const j = joining();
		const done = j.run();
		j.push(answer("I:other"));
		j.push(ENROLL_REJECTED);
		await done;
		expect(j.frames().slice(1)).toEqual([PASSWORD_MISMATCH, RECEIPT]);
		expect(j.onJoined).not.toHaveBeenCalled();
		expect(j.onJoinError).toHaveBeenCalledWith(
			"That doesn't match your other device's master password.",
		);
		expect(j.wasm.handshake_close).toHaveBeenCalledWith(1);
	});

	it("after the exchange it sends its confirmation and record, then waits human time for the vault", async () => {
		vi.useFakeTimers();
		try {
			const j = joining();
			const done = j.run();
			j.push(answer("I:typed-password"));
			await flushUntil(() => j.frames().length >= 2, "the confirmation");
			expect(JSON.parse(j.frames()[1] ?? "")).toEqual({
				kind: "bramble/enroll/confirm",
				confirm: "J:typed-password",
				record: joinerRecord,
			});
			await vi.advanceTimersByTimeAsync(31_000);
			j.push(bundleJson({ primaryPasswordCheck: CHECK }));
			await done;
			expect(j.onJoinError).not.toHaveBeenCalled();
			expect(j.onJoined).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it("closes a second peer showing the inviter's key before saying anything", async () => {
		const j = joining();
		const first = j.run();
		const sent: string[] = [];
		const other = makeChannel((d) => void sent.push(d));
		other.push("handshake");
		const close = vi.fn();
		await j.handle({ remotePubkey: "y", initiator: true, channel: other.channel, close });
		expect(close).toHaveBeenCalled();
		expect(sent.filter(Boolean)).toEqual([]);
		expect(j.wasm.handshake_close).toHaveBeenCalledTimes(1);
		j.push(ENROLL_REJECTED);
		await first;
		expect(j.wasm.handshake_close).toHaveBeenCalledTimes(2);
	});

	it("takes an older inviter's vault as the first frame, and never sends its record", async () => {
		const j = joining();
		const done = j.run();
		j.push(bundleJson({ primaryPasswordCheck: CHECK }));
		await done;
		expect(j.onJoined).toHaveBeenCalledOnce();
		expect(j.frames().some((f) => f.includes('"record"'))).toBe(false);
		expect(j.wasm.handshake_close).toHaveBeenCalledWith(1);
	});

	// Pairing again merges this vault into the inviter's. Anyone holding an old copy of the vault can
	// replay its slot verifier, so only the exchange proves the other side knows the password.
	it("refuses an inviter that skips the exchange when pairing again", async () => {
		const j = joining({ requirePasswordExchange: true });
		const done = j.run();
		j.push(bundleJson({ primaryPasswordCheck: CHECK }));
		await done;
		expect(j.onJoined).not.toHaveBeenCalled();
		expect(j.onJoinError).toHaveBeenCalledWith(
			"That device didn't prove it has your master password. Update Bramble there, then try again.",
		);
		expect(j.close).toHaveBeenCalled();
	});

	it("still pairs again with an inviter that runs the exchange", async () => {
		const j = joining({ requirePasswordExchange: true });
		const done = j.run();
		j.push(answer("I:typed-password"));
		j.push(bundleJson({ primaryPasswordCheck: CHECK }));
		await done;
		expect(j.onJoined).toHaveBeenCalledOnce();
	});

	it("keeps nothing from an older inviter's vault with no password check", async () => {
		const j = joining();
		const done = j.run();
		j.push(bundleJson());
		await done;
		expect(j.onJoined).not.toHaveBeenCalled();
		expect(j.onJoinError).toHaveBeenCalledWith(
			"That device couldn't be checked. Nothing was saved.",
		);
	});

	it("pairs when the password was typed in another Unicode form than the inviter's", async () => {
		const verify = vi.fn((pw: string) => pw === "caf\u00e9");
		const j = joining({ password: "cafe\u0301" }, { verify_password_slot: verify });
		const done = j.run();
		j.push(answer("I:caf\u00e9"));
		j.push(bundleJson({ primaryPasswordCheck: CHECK }));
		await done;
		expect(j.wasm.pairing_pake_start).toHaveBeenCalledWith(
			1,
			"caf\u00e9",
			expect.any(String),
			"joinerpub",
			true,
		);
		expect(j.onJoined).toHaveBeenCalledOnce();
	});

	it("closes a wrong-key peer's session too", async () => {
		const j = joining({}, { handshake_remote_static: () => "impostorpub" });
		await j.run();
		expect(j.close).toHaveBeenCalled();
		expect(j.wasm.handshake_close).toHaveBeenCalledWith(1);
	});
});

describe("large vault: bundle spans multiple Noise frames", () => {
	// A vault big enough that the bundle exceeds one 64 KiB Noise frame — the case that
	// used to throw "message too large for one Noise frame". Cheap to inflate via tombstones.
	const tombstones = Array.from({ length: 400 }, (_, i) => ({
		id: `deleted-${i}-${"x".repeat(80)}`,
		hlc: { wall: i, counter: 0, node: "n" },
	}));
	const bigEntries = { entries: [], tombstones };

	it("chunks the bundle on send and the joiner reassembles + rebuilds from it", async () => {
		// Sanity: this bundle really does exceed one frame, so sendBundle must chunk it.
		expect(bundleJson().length).toBeLessThan(CHUNK_BYTES);
		const bigBundle = encodeEnrollmentBundle({
			vek: b64(32),
			roster: emptyRoster(),
			entries: bigEntries,
		});
		expect(bigBundle.length).toBeGreaterThan(CHUNK_BYTES);

		// Inviter: capture every frame sendBundle emits (the ack wait is parked).
		const frames: string[] = [];
		const inviterChannel: Channel = {
			send: (d) => void frames.push(d),
			recv: () => new Promise<string>(() => {}),
		};
		void sendBundle(
			{
				relayUrl: "wss://r",
				groupKeyB64: b64(32),
				psk: b64(32),
				devicePrivB64: b64(32),
				wasm: mockWasm(),
				report: () => {},
				roster: emptyRoster(),
				entries: bigEntries,
				vekB64: b64(32),
				passwordCheck: CHECK,
			},
			inviterChannel,
			sess,
		).catch(() => {}); // the parked ack wait is bounded now; not what this test asserts
		await new Promise((r) => setTimeout(r, 0));
		expect(frames.length).toBeGreaterThan(1); // multi-frame, not one oversized send
		expect(frames.every((f) => f.startsWith("{"))).toBe(true); // JSON continuation frames

		// Joiner: feed those frames in; receiveBundle must reassemble, decode, and rebuild.
		const onJoined = vi.fn();
		const onJoinError = vi.fn();
		const { channel, push } = makeChannel(() => {}); // ack send ignored
		for (const f of frames) push(f);
		await receiveBundle(
			joinerOpts(mockWasm(), { onJoined, onJoinError }),
			{ remotePubkey: "inviter", initiator: false, channel, close: () => {} },
			sess,
		);
		expect(onJoinError).not.toHaveBeenCalled();
		expect(onJoined).toHaveBeenCalledOnce();
	});
});
