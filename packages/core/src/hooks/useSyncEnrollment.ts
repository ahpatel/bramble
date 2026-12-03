import { useCallback, useRef } from "react";
import type { ShellAdapter } from "../adapters/shell";
import type { StorageAdapter } from "../adapters/storage";
import { usePlatform } from "../context/PlatformContext";
import {
	activeDevices,
	addDevice,
	canonicalRosterEntry,
	decodePairingCode,
	type EntriesPayload,
	emptyRoster,
	encodePairingCode,
	type HybridClock,
	INVITE_TTL_MS,
	mayEnroll,
	mergeRosters,
	type PairingCode,
	pairingCodeExpired,
	type RosterEntry,
	type RosterPayload,
	randomKeyB64,
	revokeDevice,
	signRosterEntry,
} from "../sync";
import {
	ADMISSION_STATE_KEY,
	type AdmissionRecord,
	type AdmissionState,
	admits,
	admittedDevice,
	canonicalAdmit,
	canonicalLink,
	groupAdmissionSalt,
	isBehind,
	keepRecords,
	normalizePassword,
	trustedKeys,
} from "../sync/admission";
import {
	admissionStore,
	admitWaiting,
	sameDevice as sameWaitingDevice,
} from "../sync/admission-store";
import { formerGroups } from "../sync/former-groups";
import { RosterIdSchema } from "../sync/roster-limits";
import { leaveGroup } from "../sync/sync-keys";
import { type InviteAdmission, joinerRoster } from "../sync/transport/enroll-judge";
import { base64ToBytes, bytesToBase64 } from "../util/bytes";
import { defaultDeviceLabel } from "../util/device-label";
import { withTimeout } from "../util/with-timeout";
import {
	findPasswordSlot,
	findRecoverySlots,
	type PasswordSlot,
	type VaultBlob,
} from "../vault-format";
import type { JoinUnlock, UseVault } from "./useVault";

/** How long the host may take to hear the roster changed: the change stands either way, and the host
 * looks again when sync next starts. */
const TELL_HOST_MS = 10_000;

/** Sign this device's own roster entry when the host is signing-capable (Item A); otherwise return
 * it unsigned (verify-if-present tolerates that during the phase-1 rollout). A legacy per-device
 * `admission` is dropped on the way: nothing checks it, and released builds drop a re-stamped entry
 * that still carries one. */
async function signOwnEntry(shell: ShellAdapter, entry: RosterEntry): Promise<RosterEntry> {
	const { admission: _legacy, ...own } = entry;
	if (!shell.syncSigningPublicKey || !shell.signRoster) return own;
	const sigKey = await shell.syncSigningPublicKey();
	return signRosterEntry(own, sigKey, shell.signRoster);
}

/** The group no longer knows this device by its current key (its own entry is gone or carries an
 * old one), so it can't sync, and can't invite either: a joiner would copy the stale entry. */
export class UnrecognizedDeviceError extends Error {
	constructor() {
		super("this device's own roster entry is missing or carries an old key");
		this.name = "UnrecognizedDeviceError";
	}
}

/** Pairing needs the master password: re-entering it is what admission-signs the joiner, so a vault
 * unlocked by keys alone has nothing to sign with and may not pair. */
export class MasterPasswordRequiredError extends Error {
	constructor() {
		super("adding a device needs this vault's master password");
		this.name = "MasterPasswordRequiredError";
	}
}

/** The group's master password changed on another device: this one still uses the old one, and a
 * device it added would be refused by the others. */
export class OldPasswordError extends Error {
	constructor() {
		super("this device still uses the group's old master password");
		this.name = "OldPasswordError";
	}
}

/** This device can't check a joining device's master password, so it may not invite one. */
export class AdmissionUnavailableError extends Error {
	constructor() {
		super("This device can't check a new device's master password yet.");
		this.name = "AdmissionUnavailableError";
	}
}

/** A password change's admission, stored and ready to publish once the new slot is saved. */
export interface GroupPasswordChange {
	/** The others still use the old password (a recovery-code reset). */
	othersOnOldPassword: boolean;
	/** Send the change's records, once the new slot is saved. */
	publish: () => Promise<void>;
	/** Put this device's admission back, when the new slot couldn't be saved. */
	revert: () => Promise<void>;
}

/** Past a code's expiry, and past the host's own approval wait, for the transfer to finish. */
const JOIN_SLACK_MS = 2 * 60_000;
const JOIN_UNANSWERED = "Your other device didn't answer. Generate a new code there and try again.";

/** A join's handshake done, nothing written yet: what the inviter sent and this device's place. */
export interface JoinedGroup {
	code: PairingCode;
	/** The inviter's vault, rebuilt around the group's key with this device's password slot. */
	vaultBlobB64: string;
	roster: RosterPayload;
	ownEntry: RosterEntry;
	ownRecord?: AdmissionRecord;
}

/** Shared vault internals the enrollment ops need from VaultProvider. */
export interface SyncEnrollmentDeps {
	/** Storage bound to the active vault: its blob methods address the active vault, and its
	 * metadata passes through. Combined with `syncKey`, that scopes enrollment to the active vault. */
	storage: StorageAdapter;
	/** Namespace a flat sync key (e.g. `syncKey("sync.group")`) to the active vault. See useVaultRegistry. */
	syncKey: (flatKey: string) => string;
	ensureClock: () => Promise<HybridClock>;
	/** Mint a fresh device id (clears the persisted id + cached clock). Called before a join so a
	 * re-added device never reuses an id that may be tombstoned in the group (B1). */
	rotateDeviceId: () => Promise<void>;
	readDecodedBlob: () => Promise<{ blob: VaultBlob }>;
	unlock: (password: string) => Promise<void>;
	/** Finish a security-key unlock with an in-hand PRF secret (no extra tap). */
	/** Decrypt the on-disk entries payload (the inviter ships it in the bundle). */
	readEntriesPayload: () => Promise<EntriesPayload>;
	/** Run a write to the stored group after any other in flight (useVault's lock). Nothing native is
	 * awaited inside it: the sync host waits on it. */
	oneGroupWriteAtATime: <T>(run: () => Promise<T>) => Promise<T>;
}

type SyncEnrollment = Pick<
	UseVault,
	"inviteDevice" | "joinGroup" | "removeDevice" | "removeWaitingDevice" | "letInWaitingDevice"
> & {
	/** Phase-1 migration backfill; internal, not part of the public vault API. */
	ensureOwnEntrySigned: () => Promise<void>;
	/** Derive this device's group admission key from a typed master password. Internal. */
	ensureGroupAdmission: (password: string) => Promise<GroupAdmission>;
	/** A join's handshake, nothing written. Internal: pairing again writes its own vault. */
	joinHandshake: (
		pairingCode: string,
		method: JoinUnlock,
		opts?: { viaLink?: boolean; requirePasswordExchange?: boolean },
	) => Promise<JoinedGroup>;
	/** Take this device's place in the group a handshake joined. Internal. */
	adoptGroup: (joined: JoinedGroup, slot: PasswordSlot | null) => Promise<void>;
	/** Carry the group admission to a new master password; publish once the slot is saved. Internal. */
	changeGroupPassword: (
		current: string | null,
		next: string,
		nextSlotId: string,
	) => Promise<GroupPasswordChange | null>;
};

/** This device's keys before `key`, oldest first, once each: what a change back or a change that
 * never landed leaves behind is still its own. */
function earlierKeys(held: AdmissionState | null, key: string): string[] {
	if (!held) return [];
	return [...new Set([...held.previous, held.key])].filter((k) => k !== key);
}

/** Where a device stands with its group's admission key: it has one, the group's password changed
 * past it, or it can't have one (no group, no password slot, or a host without admission). */
export type GroupAdmission = "ready" | "behind" | "unsupported";

/**
 * Device enrollment (create group / invite / join), lifted out of VaultProvider.
 * Owns its enrollment-listener ref; the shared clock, blob read, unlock, and
 * entries-payload read are passed in. See docs/p2p-sync.md.
 */
export function useSyncEnrollment(deps: SyncEnrollmentDeps): SyncEnrollment {
	const {
		storage,
		syncKey,
		ensureClock,
		rotateDeviceId,
		readDecodedBlob,
		unlock,
		readEntriesPayload,
		oneGroupWriteAtATime,
	} = deps;
	const { shell } = usePlatform();
	// Unsubscribe for the inviter's enrolled-device listener (adds the joiner to the roster).
	const enrollUnsubRef = useRef<(() => void) | null>(null);
	/** Tell the host the roster changed, once the group lock is let go: on the desktop it is an IPC per
	 * browser link. The change stands either way, and the host looks again when sync next starts. */
	const tellHost = useCallback(
		() =>
			withTimeout(
				Promise.resolve(shell.syncRosterChanged?.()),
				TELL_HOST_MS,
				"roster changed",
			).catch(() => {}),
		[shell],
	);

	// The group key is stable (the room + the group identity); generated once with a
	// roster seeded by this device, then reused. This vault's VEK is the group VEK.
	const ensureGroup = useCallback(
		(): Promise<string> =>
			oneGroupWriteAtATime(async () => {
				const existing = await storage.getMeta<{ groupKey: string }>(syncKey("sync.group"));
				if (existing?.groupKey) return existing.groupKey;
				const inviterPub = await shell.syncDevicePublicKey();
				const clock = await ensureClock();
				const hlc = clock.send();
				const groupKey = randomKeyB64();
				const entry = await signOwnEntry(shell, {
					id: hlc.node,
					publicKey: inviterPub,
					label: (await shell.deviceLabel?.()) ?? defaultDeviceLabel(),
					addedAt: Date.now(),
					hlc,
				});
				const roster = addDevice(emptyRoster(), entry);
				await storage.setMeta(syncKey("sync.group"), { groupKey, roster });
				return groupKey;
			}),
		[storage, syncKey, shell, ensureClock, oneGroupWriteAtATime],
	);

	/**
	 * Backfill this device's roster signature (Item A phase-1 migration). A device enrolled before
	 * signing shipped (2026-07-09) carries an unsigned entry, and nothing else ever re-signs it:
	 * entries are only signed at create/join/invite, so a group that has not paired since stays
	 * unsigned forever and the phase-2 flip would drop its updates. Re-stamp + re-sign once, and let
	 * the ordinary broadcast carry it. Idempotent: a no-op the moment the entry has a `sigKey`.
	 * See docs/p2p-sync-revocation-hardening.md.
	 */
	const ensureOwnEntrySigned = useCallback(async (): Promise<void> => {
		if (!shell.syncSigningPublicKey || !shell.signRoster) return; // host can't sign
		const readGroup = () =>
			storage.getMeta<{ groupKey: string; roster: RosterPayload }>(syncKey("sync.group"));
		// Resolved lazily, AFTER the group check: syncDevicePublicKey generates and persists a Noise
		// keypair when the device has none, so asking eagerly would write sync identity onto every
		// vault that never syncs, on every unlock.
		let pub: string | null = null;
		// Twice, because signing is a round trip to the host and the entry can change under us in
		// that window (an invite publishing an `admissionKey` on this same entry). A signature covers
		// the entry BODY, so a stale body cannot be written back with the new signature grafted on,
		// and the merge is per-entry last-writer-wins, so a fresher read does not save it either:
		// the only correct answer is to sign what is actually there. One retry, then leave it for the
		// next unlock.
		for (let attempt = 0; attempt < 2; attempt++) {
			const group = await readGroup();
			if (!group) return; // not enrolled in a group: nothing to sign
			pub ??= await shell.syncDevicePublicKey();
			const own = group.roster.devices.find((d) => d.publicKey === pub);
			if (!own || own.sigKey) return;
			// Witness before stamping: the clock only ever sees ENTRY stamps (useVault loadEntries),
			// never roster ones, so on a device whose wall clock ran ahead when it enrolled a fresh
			// send() can land BEHIND its own entry. The merge is last-writer-wins, so the unsigned
			// entry would win and the backfill would retry-and-lose on every unlock, invisibly.
			const clock = await ensureClock();
			clock.witness(own.hlc);
			// Signed outside the group lock: the host's signer is slow, and the sync host waits on it.
			const signed = await signOwnEntry(shell, { ...own, hlc: clock.send() });
			if (!signed.sigKey) return; // host declined to sign; leave the entry as it was
			const settled = await oneGroupWriteAtATime(async () => {
				const fresh = await readGroup();
				const current = fresh?.roster.devices.find((d) => d.publicKey === pub);
				if (!fresh || !current) return true;
				if (canonicalRosterEntry(current) !== canonicalRosterEntry(own)) return false;
				await storage.setMeta(syncKey("sync.group"), {
					groupKey: fresh.groupKey,
					roster: addDevice(fresh.roster, signed),
				});
				return true;
			});
			if (settled) return;
		}
	}, [shell, storage, syncKey, ensureClock, oneGroupWriteAtATime]);

	/** Let in each waiting device a record under a key this device trusts names, now that it has one:
	 * those a member's roster brought, and the one the user chose, only while it is still the device
	 * they saw, id and keys alike. The ids let in. Under the group lock: the caller tells the host. */
	const letInWaiting = useCallback(
		async (state: AdmissionState, seen?: RosterEntry): Promise<string[]> => {
			const store = admissionStore(storage, syncKey);
			const waiting = await store.waiting();
			if (waiting.length === 0) return [];
			const chosen = new Set<string>();
			if (seen) {
				const now = waiting.find((w) => w.entry.id === seen.id);
				if (!now || !sameWaitingDevice(now.entry, seen)) return [];
				chosen.add(seen.id);
			}
			const group = await storage.getMeta<{ groupKey: string; roster: RosterPayload }>(
				syncKey("sync.group"),
			);
			if (!group?.groupKey) return [];
			const out = admitWaiting(group.roster, waiting, state, chosen);
			if (out.letIn.length === 0) return [];
			await storage.setMeta(syncKey("sync.group"), {
				groupKey: group.groupKey,
				roster: out.roster,
			});
			await store.setWaiting(out.waiting);
			return out.letIn.map((w) => w.entry.id);
		},
		[storage, syncKey],
	);

	/** Let in the waiting device the user saw, as they asked: only once this device has a key and a
	 * record under it names that device, and only while that id still waits with those keys. Whether
	 * it came in. */
	const letInWaitingDevice = useCallback(
		async (seen: RosterEntry): Promise<boolean> => {
			const letIn = await oneGroupWriteAtATime(async (): Promise<string[]> => {
				const state = await admissionStore(storage, syncKey).state();
				return state ? letInWaiting(state, seen) : [];
			});
			if (letIn.length > 0) await tellHost();
			return letIn.includes(seen.id);
		},
		[storage, syncKey, letInWaiting, oneGroupWriteAtATime, tellHost],
	);

	/** Add `records` to the stored roster, keeping only what `state` trusts. The records the roster
	 * keeps, or null outside a group. Under the group lock: the caller tells the host. */
	const publishRecords = useCallback(
		async (
			records: AdmissionRecord[],
			state: AdmissionState,
		): Promise<AdmissionRecord[] | null> => {
			const fresh = await storage.getMeta<{ groupKey: string; roster: RosterPayload }>(
				syncKey("sync.group"),
			);
			if (!fresh) return null;
			const kept = keepRecords(fresh.roster.records ?? [], records, fresh.roster, state);
			const { records: _old, ...roster } = fresh.roster;
			await storage.setMeta(syncKey("sync.group"), {
				groupKey: fresh.groupKey,
				roster: kept.length > 0 ? { ...roster, records: kept } : roster,
			});
			return kept;
		},
		[storage, syncKey],
	);

	/**
	 * Derive this device's group admission key from a typed master password, store it, publish an
	 * `admit` record for this device, and keep only the records it now trusts, in the roster and on
	 * devices that introduced themselves. Does nothing outside a group, and nothing more once the
	 * stored key matches the current password slot and a kept record already names this device. The
	 * key is derived and the record signed outside the group lock, which the sync host waits on: only
	 * what they are stored with takes it. See docs/p2p-sync-revocation-hardening.md, "Group
	 * admission key".
	 */
	const ensureGroupAdmission = useCallback(
		async (password: string): Promise<GroupAdmission> => {
			const derive = shell.syncAdmissionPublicKey;
			const sign = shell.syncAdmissionSign;
			if (!derive || !sign) return "unsupported";
			// The record names this device's signing key: sign the entry first if it never was, or the
			// record would name the unsigned entry and the others would show it not confirmed.
			await ensureOwnEntrySigned();
			const store = admissionStore(storage, syncKey);
			const readGroup = () =>
				storage.getMeta<{ groupKey: string; roster: RosterPayload }>(syncKey("sync.group"));
			if (!(await readGroup())?.groupKey) return "unsupported";
			// Read once, before the group lock: on the desktop it is a credential-store read. After the
			// group check, since asking makes a sync identity on a device that has none.
			const ownPub = await shell.syncDevicePublicKey();
			/** The group, slot and entry the key belongs to, or null when there's none to have. */
			const where = async () => {
				const group = await readGroup();
				if (!group?.groupKey) return null;
				const slot = findPasswordSlot((await readDecodedBlob()).blob);
				if (!slot) return null;
				const own = activeDevices(group.roster).find((d) => d.publicKey === ownPub);
				return own ? { group, slotId: bytesToBase64(slot.slotId), own } : null;
			};
			/** Whether `held` is this slot's key, and a record under it already names this device. */
			const settled = (
				held: AdmissionState | null,
				at: { group: { roster: RosterPayload }; slotId: string; own: RosterEntry },
			) => {
				const records = at.group.roster.records ?? [];
				return (
					held?.slotId === at.slotId && admits(at.own, records, trustedKeys(held.key, records))
				);
			};
			for (let attempt = 0; attempt < 2; attempt++) {
				const before = await where();
				if (!before) return "unsupported";
				let derived: { key: string; record: AdmissionRecord } | null = null;
				if (!settled(await store.state(), before)) {
					const pw = normalizePassword(password);
					const salt = await groupAdmissionSalt(before.group.groupKey);
					const key = await derive(pw, salt);
					const devices = [admittedDevice(before.own)];
					const sig = await sign(pw, salt, canonicalAdmit(devices));
					derived = { key, record: { kind: "admit", key, devices, sig } };
				}
				// Whether the roster changed, to tell the host once the lock is let go.
				let changed = false;
				const done = await oneGroupWriteAtATime(async (): Promise<GroupAdmission | null> => {
					let at = await where();
					if (!at) return "unsupported";
					let held = await store.state();
					if (held?.pending) {
						// A password change saved its slot but couldn't send these: send them now. Under
						// another slot its save failed, and they are dropped.
						const { pending, ...rest } = held;
						if (held.slotId === at.slotId && (await publishRecords(pending, rest)) !== null)
							changed = true;
						await store.setState(rest);
						held = rest;
						at = await where();
						if (!at) return "unsupported";
					}
					if (held && settled(held, at)) {
						await store.forgetUntrusted();
						if ((await letInWaiting(held)).length > 0) changed = true;
						const records = at.group.roster.records ?? [];
						return isBehind(held.key, records, held.previous) ? "behind" : "ready";
					}
					// What was derived fits only the group, slot and entry it was derived for.
					if (
						!derived ||
						at.group.groupKey !== before.group.groupKey ||
						at.slotId !== before.slotId ||
						!sameWaitingDevice(at.own, before.own)
					)
						return null;
					const state: AdmissionState = {
						slotId: at.slotId,
						key: derived.key,
						previous: earlierKeys(held, derived.key),
					};
					// Stored before the record goes out, so a run cut short repeats cleanly.
					await store.setState(state);
					const kept = await publishRecords([derived.record], state);
					if (kept === null) return "unsupported";
					changed = true;
					await store.forgetUntrusted();
					await letInWaiting(state);
					return isBehind(derived.key, kept, state.previous) ? "behind" : "ready";
				});
				if (changed) await tellHost();
				if (done !== null) return done;
			}
			throw new Error("The sync group changed while this device checked it. Try again.");
		},
		[
			shell,
			storage,
			syncKey,
			readDecodedBlob,
			letInWaiting,
			publishRecords,
			ensureOwnEntrySigned,
			oneGroupWriteAtATime,
			tellHost,
		],
	);

	/**
	 * Carry this device's place in the group's admission to a new master password. With the current
	 * password: a link from the old key to the new, and one record under the new key for this device
	 * and every live device a kept record admitted under the old key. Without it (a recovery-code
	 * reset): only this device's record, so the others don't trust the new key until they share the
	 * password. The new state is stored first; the records go out through `publish`, which the caller
	 * runs only once the new slot is saved, so a failed save strands no other device. Null outside a
	 * group.
	 */
	const changeGroupPassword = useCallback(
		async (
			current: string | null,
			next: string,
			nextSlotId: string,
		): Promise<GroupPasswordChange | null> => {
			const derive = shell.syncAdmissionPublicKey;
			const sign = shell.syncAdmissionSign;
			if (!derive || !sign) return null;
			const readGroup = () =>
				storage.getMeta<{ groupKey: string; roster: RosterPayload }>(syncKey("sync.group"));
			const group = await readGroup();
			if (!group?.groupKey) return null;
			const ownPub = await shell.syncDevicePublicKey();
			const live = activeDevices(group.roster);
			const own = live.find((d) => d.publicKey === ownPub);
			if (!own) return null;
			const salt = await groupAdmissionSalt(group.groupKey);
			const nextPw = normalizePassword(next);
			const key = await derive(nextPw, salt);
			const records = group.roster.records ?? [];
			const published: AdmissionRecord[] = [];
			const devices = [admittedDevice(own)];
			if (current !== null) {
				const currentPw = normalizePassword(current);
				const old = await derive(currentPw, salt);
				if (old !== key) {
					const sig = await sign(currentPw, salt, canonicalLink(old, key));
					published.push({ kind: "link", from: old, to: key, sig });
					const trustedOld = trustedKeys(old, records);
					for (const d of live) {
						if (d.id !== own.id && admits(d, records, trustedOld)) devices.push(admittedDevice(d));
					}
				}
			}
			const sig = await sign(nextPw, salt, canonicalAdmit(devices));
			published.push({ kind: "admit", key, devices, sig });
			// Derived and signed outside the group lock, which the sync host waits on; stored under it.
			return oneGroupWriteAtATime(async () => {
				const store = admissionStore(storage, syncKey);
				const before = await store.state();
				const settled: AdmissionState = {
					slotId: nextSlotId,
					key,
					previous: earlierKeys(before, key),
				};
				// The records wait in the state until the slot is saved: if sending them fails then, the
				// next unlock sends them.
				await store.setState({ ...settled, pending: published });
				const publish = async () => {
					await oneGroupWriteAtATime(async () => {
						await publishRecords(published, settled);
						await store.setState(settled);
					});
					await tellHost();
				};
				const revert = () =>
					oneGroupWriteAtATime(async () => {
						if (before) await store.setState(before);
						else await storage.removeMeta(syncKey(ADMISSION_STATE_KEY));
					});
				return { othersOnOldPassword: current === null, publish, revert };
			});
		},
		[shell, storage, syncKey, publishRecords, oneGroupWriteAtATime, tellHost],
	);

	// Generate a fresh one-time pairing code and start listening for a device to join.
	// The code carries no vault secrets directly, but its PSK is what authenticates a
	// joiner, so anyone holding it while this invite is live can be handed the vault.
	// The invite is short-lived, single-use, and gated on the user confirming the SAS.
	const inviteDevice = useCallback(
		async (
			relayUrl: string,
			iceUrl: string | undefined,
			password: string,
			opts?: { viaLink?: boolean },
		): Promise<string> => {
			// Before any sync state is touched: a vault without a master password may not pair.
			const { blob } = await readDecodedBlob();
			const pwSlot = findPasswordSlot(blob);
			if (!pwSlot || !password) throw new MasterPasswordRequiredError();
			// Persist + propagate (via the pairing code) both relays so a joiner adopts them.
			await storage.setMeta("sync.relay", relayUrl);
			await storage.setMeta("sync.iceUrl", iceUrl ?? "");
			const groupKey = await ensureGroup();
			const inviterPub = await shell.syncDevicePublicKey();
			// A joiner copies our roster. If our own entry is gone or carries an old key, every device
			// paired from here turns us away too: the pairing works and sync never does.
			const ours = await storage.getMeta<{ roster: RosterPayload }>(syncKey("sync.group"));
			if (!ours || !activeDevices(ours.roster).some((d) => d.publicKey === inviterPub)) {
				throw new UnrecognizedDeviceError();
			}
			const psk = randomKeyB64();
			const entries = await readEntriesPayload();
			// Ship our password-slot verifier so the joiner can PROVE its typed password
			// matches this device's.
			const passwordCheck = {
				saltB64: bytesToBase64(pwSlot.salt),
				slotIdB64: bytesToBase64(pwSlot.slotId),
				verifierB64: bytesToBase64(pwSlot.verifier),
			};
			// Forward our recovery slot(s) so the joiner shares this group's recovery code (they wrap
			// the same VEK). Empty when this device has no recovery code.
			const recoverySlots = findRecoverySlots(blob).map((s) => ({
				saltB64: bytesToBase64(s.salt),
				slotIdB64: bytesToBase64(s.slotId),
				verifierB64: bytesToBase64(s.verifier),
				wrapIvB64: bytesToBase64(s.wrapIv),
				wrappedVekB64: bytesToBase64(s.wrappedVek),
			}));
			// The group's admission key, from the typed password: the host judges the joiner with it, and
			// this device's own record is in the roster read below. A device on an old password stops.
			const standing = await ensureGroupAdmission(password);
			if (standing === "behind") throw new OldPasswordError();
			if (standing === "unsupported") throw new AdmissionUnavailableError();
			const held = standing === "ready" ? await admissionStore(storage, syncKey).state() : null;
			const admission: InviteAdmission | undefined = held
				? {
						password: normalizePassword(password),
						saltB64: await groupAdmissionSalt(groupKey),
						ownKey: held.key,
					}
				: undefined;
			const group = await storage.getMeta<{ roster: RosterPayload }>(syncKey("sync.group"));
			const roster = group?.roster ?? emptyRoster();
			// When the device finishes joining, add its entry and the record it was let in on to ours.
			enrollUnsubRef.current?.();
			enrollUnsubRef.current = shell.onSyncEvent((ev) => {
				if (ev.kind !== "enrolled" || !ev.entryJson) return;
				const added = joinerRoster(ev.entryJson);
				if (!added) return; // ignore a malformed enrolled-event payload
				void oneGroupWriteAtATime(async () => {
					const cur = await storage.getMeta<{ groupKey: string; roster: RosterPayload }>(
						syncKey("sync.group"),
					);
					if (!cur || !added.devices.every((d) => mayEnroll(cur.roster, d))) return;
					await storage.setMeta(syncKey("sync.group"), {
						groupKey: cur.groupKey,
						roster: mergeRosters(cur.roster, added),
					});
					enrollUnsubRef.current?.();
					enrollUnsubRef.current = null;
				});
			});
			// Stamped BEFORE the host arms its own timer, so the deadline the joiner and the UI
			// count down to always falls at or before the inviter's local one. Never after: the
			// window shown must not outlive the window enforced.
			const exp = Date.now() + INVITE_TTL_MS;
			await shell.startEnrollInvite({
				relayUrl,
				iceUrl,
				groupKeyB64: groupKey,
				psk,
				roster,
				entries,
				passwordCheck,
				recoverySlots,
				// Let the sync HOST judge + roster the joiner itself; the enrolled-event handler
				// above does the same, but the host is reliable when the popup has closed (Firefox).
				admission,
				viaLink: opts?.viaLink,
			});
			// Lets a device still in a group this vault left pair again in place.
			const was = formerGroups(entries.settings);
			// Omit iceUrl from the code when empty (the joiner then derives it from the relay).
			return encodePairingCode({
				v: 1,
				groupKey,
				inviterPub,
				psk,
				relay: relayUrl,
				iceUrl: iceUrl || undefined,
				exp,
				...(was.length > 0 ? { was } : {}),
			});
		},
		[
			ensureGroup,
			shell,
			storage,
			syncKey,
			readEntriesPayload,
			readDecodedBlob,
			ensureGroupAdmission,
			oneGroupWriteAtATime,
		],
	);

	// A join's handshake: only the new device id is stored. Once the vault has arrived the host may
	// hold the group's key, whatever vault this view has open.
	const joinHandshake = useCallback(
		async (
			pairingCode: string,
			method: JoinUnlock,
			opts?: { viaLink?: boolean; requirePasswordExchange?: boolean },
		): Promise<JoinedGroup> => {
			const code = decodePairingCode(pairingCode.trim()); // validate before any prompt
			// Refuse a stale code up front, before a security-key tap or a device-id rotation. The
			// inviter has already torn its side down by now, so proceeding would just hang.
			if (pairingCodeExpired(code)) {
				throw new Error("That pairing code has expired. Generate a new one and try again.");
			}
			// Enter the group as a fresh device: mint a new id first, so a device re-added after being
			// revoked doesn't reuse its old (now-tombstoned) id, which would be dropped everywhere.
			await rotateDeviceId();
			// Build our roster entry up front so we can hand it to the inviter in the ack.
			const ownPub = await shell.syncDevicePublicKey();
			const clock = await ensureClock();
			const hlc = clock.send();
			const ownEntry = await signOwnEntry(shell, {
				id: hlc.node,
				publicKey: ownPub,
				label: (await shell.deviceLabel?.()) ?? defaultDeviceLabel(),
				addedAt: Date.now(),
				hlc,
			});

			// Proof of the master password for the inviter to check before it sends anything: a record
			// for this device under the group's admission key, which the typed password derives.
			const derive = shell.syncAdmissionPublicKey;
			const sign = shell.syncAdmissionSign;
			let ownRecord: AdmissionRecord | undefined;
			if (derive && sign) {
				const pw = normalizePassword(method.password);
				const salt = await groupAdmissionSalt(code.groupKey);
				const devices = [admittedDevice(ownEntry)];
				const key = await derive(pw, salt);
				ownRecord = {
					kind: "admit",
					key,
					devices,
					sig: await sign(pw, salt, canonicalAdmit(devices)),
				};
			}

			// The host says nothing when the other device never answers (a stale code, an unreachable
			// relay), and a caller holding a lock for the join would wait forever. So: until the code
			// expires to be reached, then the host's own approval wait once the symbols are up.
			let timer: ReturnType<typeof setTimeout> | undefined;
			const joined = new Promise<{ vaultBlobB64: string; roster: RosterPayload }>(
				(resolve, reject) => {
					const fail = (message: string) => {
						off();
						clearTimeout(timer);
						reject(new Error(message));
					};
					const deadline = (ms: number) => {
						clearTimeout(timer);
						timer = setTimeout(() => fail(JOIN_UNANSWERED), ms);
					};
					const off = shell.onSyncEvent((ev) => {
						if (ev.kind === "joined" && ev.vaultBlobB64 && ev.roster) {
							off();
							clearTimeout(timer);
							resolve({ vaultBlobB64: ev.vaultBlobB64, roster: ev.roster });
						} else if (ev.kind === "join-error") {
							fail(ev.message || "Join failed.");
						} else if (ev.kind === "sas") {
							deadline(INVITE_TTL_MS + JOIN_SLACK_MS);
						}
					});
					const expires = code.exp ?? Date.now() + INVITE_TTL_MS;
					deadline(Math.max(0, expires - Date.now()) + JOIN_SLACK_MS);
				},
			);
			await shell.startEnrollJoin({
				relayUrl: code.relay,
				iceUrl: code.iceUrl,
				groupKeyB64: code.groupKey,
				psk: code.psk,
				inviterPub: code.inviterPub,
				ownEntry,
				ownRecord,
				password: method.password,
				viaLink: opts?.viaLink,
				requirePasswordExchange: opts?.requirePasswordExchange,
			});
			try {
				return { code, ownEntry, ownRecord, ...(await joined) };
			} catch (e) {
				// A recoverable failure (e.g. password mismatch): halt the enrollment host so a
				// retry starts clean, then surface the reason to the caller.
				await shell.stopSyncSpike().catch(() => {});
				throw e;
			}
		},
		[shell, ensureClock, rotateDeviceId],
	);

	// Take this device's place in the group joined, replacing any the vault was in, once the vault
	// the handshake brought is written. `slot` is its password slot.
	const adoptGroup = useCallback(
		async (joined: JoinedGroup, slot: PasswordSlot | null): Promise<void> => {
			const { code, roster, ownEntry, ownRecord } = joined;
			await leaveGroup(storage, syncKey);
			await oneGroupWriteAtATime(async () => {
				await storage.setMeta(syncKey("sync.group"), {
					groupKey: code.groupKey,
					roster: mergeRosters(roster, {
						devices: [ownEntry],
						revoked: [],
						...(ownRecord ? { records: [ownRecord] } : {}),
					}),
				});
				if (ownRecord?.kind === "admit" && slot) {
					await admissionStore(storage, syncKey).setState({
						slotId: bytesToBase64(slot.slotId),
						key: ownRecord.key,
						previous: [],
					});
				}
			});
			await storage.setMeta("sync.relay", code.relay); // background uses this for ongoing sync
			await storage.setMeta("sync.iceUrl", code.iceUrl ?? ""); // adopt the inviter's TURN endpoint
			await shell.stopSyncSpike();
		},
		[shell, storage, syncKey, oneGroupWriteAtATime],
	);

	// Join into the fresh vault the setup flow made, then unlock it.
	const joinGroup = useCallback(
		async (pairingCode: string, method: JoinUnlock, opts?: { viaLink?: boolean }) => {
			const joined = await joinHandshake(pairingCode, method, opts);
			await storage.writeVaultBlob(base64ToBytes(joined.vaultBlobB64));
			await adoptGroup(joined, findPasswordSlot((await readDecodedBlob()).blob));
			await unlock(method.password);
		},
		[joinHandshake, adoptGroup, storage, readDecodedBlob, unlock],
	);

	// Revoke a device: a roster tombstone that ongoing sync gossips to peers (so it
	// drops everywhere), then propagates back. Not a remote wipe — see docs/p2p-sync.md.
	const removeDevice = useCallback(
		async (deviceId: string): Promise<void> => {
			const removed = await oneGroupWriteAtATime(async () => {
				const group = await storage.getMeta<{ groupKey: string; roster: RosterPayload }>(
					syncKey("sync.group"),
				);
				if (!group) return false;
				const hlc = (await ensureClock()).send();
				await storage.setMeta(syncKey("sync.group"), {
					groupKey: group.groupKey,
					roster: revokeDevice(group.roster, deviceId, hlc),
				});
				return true;
			});
			if (removed) await tellHost();
		},
		[storage, syncKey, ensureClock, oneGroupWriteAtATime, tellHost],
	);

	/** `removeWaitingDevice` under the group lock: "declined" when it was declined here alone. */
	const removeWaiting = useCallback(
		async (seen: {
			entry: RosterEntry;
			introduced: boolean;
		}): Promise<"refused" | "declined" | "removed"> => {
			const deviceId = seen.entry.id;
			const store = admissionStore(storage, syncKey);
			const list = await store.waiting();
			const waiting = list.find((w) => w.entry.id === deviceId);
			if (
				!waiting ||
				!sameWaitingDevice(waiting.entry, seen.entry) ||
				(waiting.introduced === true) !== seen.introduced
			)
				return "refused";
			// One that only introduced itself is declined here alone. The devices a hearing turns up are
			// mostly the user's own, and a removal in the roster would evict that device everywhere.
			if (waiting.introduced) {
				await store.decline(deviceId);
				return "declined";
			}
			const group = await storage.getMeta<{ groupKey: string; roster: RosterPayload }>(
				syncKey("sync.group"),
			);
			if (group && RosterIdSchema.safeParse(deviceId).success) {
				// Tombstone the id and revoke its keys, so no roster brings it back under either. Never a
				// key a member holds: a waiting entry could name one.
				const held = new Set(
					activeDevices(group.roster).flatMap((d) => [
						d.publicKey,
						...(d.sigKey ? [d.sigKey] : []),
					]),
				);
				const keys = [
					waiting.entry.publicKey,
					...(waiting.entry.sigKey ? [waiting.entry.sigKey] : []),
				];
				const revokedKeys = keys.filter((k) => !held.has(k));
				const hlc = (await ensureClock()).send();
				await storage.setMeta(syncKey("sync.group"), {
					groupKey: group.groupKey,
					roster: mergeRosters(group.roster, {
						devices: [],
						revoked: [{ id: deviceId, hlc }],
						...(revokedKeys.length > 0 ? { revokedKeys } : {}),
					}),
				});
			}
			await store.setWaiting(list.filter((w) => w !== waiting));
			return "removed";
		},
		[storage, syncKey, ensureClock],
	);

	/** Turn away the waiting device the user saw: refused (false) unless that id still waits with the
	 * same keys, and as the same kind, so a device that changed since is never what is removed. */
	const removeWaitingDevice = useCallback(
		async (seen: { entry: RosterEntry; introduced: boolean }): Promise<boolean> => {
			const out = await oneGroupWriteAtATime(() => removeWaiting(seen));
			if (out === "removed") await tellHost();
			return out !== "refused";
		},
		[oneGroupWriteAtATime, removeWaiting, tellHost],
	);

	return {
		inviteDevice,
		joinGroup,
		joinHandshake,
		adoptGroup,
		removeDevice,
		removeWaitingDevice,
		letInWaitingDevice,
		ensureOwnEntrySigned,
		ensureGroupAdmission,
		changeGroupPassword,
	};
}
