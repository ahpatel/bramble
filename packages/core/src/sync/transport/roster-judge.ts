// Judging what a peer says about the group before anything of it is kept: a member's roster, and
// the introduction of a device the roster doesn't hold. Signatures are checked in the crypto host;
// everything else here is pure. See docs/p2p-sync-revocation-hardening.md.

import { flags } from "../../flags";
import {
	canonicalRosterEntry,
	decodeRoster,
	encodeRoster,
	type RosterEntry,
	type RosterPayload,
	splitRemoteRoster,
} from "..";
import {
	type AdmissionRecord,
	type AdmissionState,
	admits,
	keepRecords,
	named,
	recordId,
	recordMessage,
	trustedKeys,
} from "../admission";
import type { WaitingDevice } from "../admission-store";
import { isFutureStamp } from "../hlc";
import { activeDevices, carriesRevokedKey, mayEnroll, sharesKey } from "../roster";
import { ROSTER_DEVICES, ROSTER_RECORDS, ROSTER_REMOVALS } from "../roster-limits";
import type { Awaitable } from "./handshake";
import { currentRoster } from "./peer-auth";

/** Ed25519 roster-entry verification (Item A). Optional: absent on hosts not yet wired for roster
 * signing (e.g. an older mobile native-crypto shim), where verification degrades to
 * verify-if-present (pass-through). See docs/p2p-sync-revocation-hardening.md. */
export interface RosterVerifyWasm {
	roster_verify?(publicB64: string, message: string, sigB64: string): Awaitable<boolean>;
}
type RosterVerify = NonNullable<RosterVerifyWasm["roster_verify"]>;

/** What judging needs of a session: this device's roster, its crypto host and its admission state. */
export interface JudgeOptions {
	roster: RosterPayload;
	/** Read this device's roster (JSON), fresh. */
	fetchLocalRoster?: () => Promise<string>;
	wasm: RosterVerifyWasm;
	/** This device's group admission state, null when it has no key yet. */
	fetchAdmission?: () => Promise<AdmissionState | null>;
}

/** What judging a peer's roster yields: what to merge, and new devices to keep for later. */
export interface RosterJudgement {
	roster: string;
	waiting: WaitingDevice[];
}

/** How many records naming it a waiting device keeps. */
const WAITING_RECORDS = 4;

/** How many record signature results each crypto host remembers. */
const VERDICTS_KEPT = 4096;

/** How many new record signatures one roster may cost; the rest wait for a later roster. */
const CHECKS_PER_ROSTER = 256;

/** Signature results per crypto host, so a record that keeps arriving (one this device doesn't
 * keep, or a forged one) is checked once rather than on every roster. */
const verdicts = new WeakMap<object, Map<string, boolean>>();

function verdictsFor(wasm: object): Map<string, boolean> {
	let known = verdicts.get(wasm);
	if (!known) {
		known = new Map();
		verdicts.set(wasm, known);
	}
	return known;
}

/** A signature check where a verification error is a failed signature: fail closed. */
async function checks(verify: RosterVerify, key: string, message: string, sig: string) {
	try {
		return Boolean(await verify(key, message, sig));
	} catch {
		return false;
	}
}

/** The records in `incoming` this device doesn't hold whose signatures check out. Records already
 * stored were judged when they arrived, and each signature is checked once; a check that throws is
 * a failure this time and isn't remembered. */
async function validRecords(
	wasm: object,
	verify: RosterVerify,
	incoming: AdmissionRecord[],
	held: AdmissionRecord[],
): Promise<AdmissionRecord[]> {
	const heldIds = new Set(held.map(recordId));
	const known = verdictsFor(wasm);
	const valid: AdmissionRecord[] = [];
	let checked = 0;
	for (const record of incoming) {
		if (heldIds.has(recordId(record))) continue;
		const { key, message } = recordMessage(record);
		const id = JSON.stringify([key, message, record.sig]);
		let ok = known.get(id);
		if (ok === undefined) {
			if (++checked > CHECKS_PER_ROSTER) continue;
			try {
				ok = Boolean(await verify(key, message, record.sig));
				if (known.size >= VERDICTS_KEPT) known.delete(known.keys().next().value as string);
				known.set(id, ok);
			} catch {
				ok = false;
			}
		}
		if (ok) valid.push(record);
	}
	return valid;
}

/** The records a waiting `entry` keeps: those naming it, under keys this device trusts first, then
 * keys its own records already use, so junk under keys made up for the purpose can't crowd the real
 * one out. */
function recordsFor(
	entry: RosterEntry,
	records: AdmissionRecord[],
	held: AdmissionRecord[],
	trusted: ReadonlySet<string>,
): AdmissionRecord[] {
	const heldKeys = new Set(held.flatMap((r) => (r.kind === "admit" ? [r.key] : [r.from, r.to])));
	const keyOf = (r: AdmissionRecord) => (r.kind === "admit" ? r.key : r.from);
	const rank = (r: AdmissionRecord) =>
		(trusted.has(keyOf(r)) ? 2 : 0) + (heldKeys.has(keyOf(r)) ? 1 : 0);
	const size = (r: AdmissionRecord) => (r.kind === "admit" ? r.devices.length : 0);
	return records
		.filter((r) => named(entry, [r]))
		.sort((a, b) => rank(b) - rank(a) || size(a) - size(b))
		.slice(0, WAITING_RECORDS);
}

/** Whether merging `remote` into `local` keeps every count within its cap, or at least no further
 * past it than `local` already is. */
function withinCaps(local: RosterPayload, remote: RosterPayload): boolean {
	const grows = (cap: number, held: string[], arriving: string[]) => {
		const all = new Set(held).size;
		const merged = new Set([...held, ...arriving]).size;
		return merged > cap && merged > all;
	};
	return !(
		grows(
			ROSTER_DEVICES,
			local.devices.map((d) => d.id),
			remote.devices.map((d) => d.id),
		) ||
		grows(
			ROSTER_REMOVALS,
			local.revoked.map((t) => t.id),
			remote.revoked.map((t) => t.id),
		) ||
		grows(ROSTER_REMOVALS, local.revokedKeys ?? [], remote.revokedKeys ?? []) ||
		grows(ROSTER_RECORDS, (local.records ?? []).map(recordId), (remote.records ?? []).map(recordId))
	);
}

/**
 * Judge a gossiped roster before it is merged. Drops entries that fail Ed25519 verification or
 * violate the TOFU id->key binding (Item A), drops records whose signature fails, and gates brand-new
 * devices on a record under a key this device trusts (docs/p2p-sync-revocation-hardening.md, "Group
 * admission key"). A new device that isn't admitted is let in until admission is required, and then
 * waits. Without `roster_verify` the roster passes unchecked until either flag is on, then it is
 * refused. Null when the roster can't be parsed or is refused.
 */
export async function judgeRosterEnvelope(
	opts: JudgeOptions,
	rosterJson: string,
	local?: RosterPayload,
	require: { signatures?: boolean; admission?: boolean } = {
		signatures: flags.rosterRequireSignatures,
		admission: flags.rosterRequireAdmission,
	},
): Promise<RosterJudgement | null> {
	let remote: RosterPayload;
	try {
		remote = decodeRoster(rosterJson);
	} catch {
		return null;
	}
	const current = local ?? (await currentRoster(opts));
	// Past the caps it is refused whole: ours stays as it was, and nothing in it is checked.
	if (!withinCaps(current, remote)) return null;
	const rosterVerify = opts.wasm.roster_verify;
	if (!rosterVerify) {
		return require.signatures || require.admission ? null : { roster: rosterJson, waiting: [] };
	}
	const valid = new Set<RosterEntry>(); // valid self-signature (keyed by object identity)
	for (const entry of remote.devices) {
		if (
			entry.sigKey &&
			entry.sig &&
			(await checks(rosterVerify, entry.sigKey, canonicalRosterEntry(entry), entry.sig))
		)
			valid.add(entry);
	}
	const held = current.records ?? [];
	const arriving = await validRecords(opts.wasm, rosterVerify, remote.records ?? [], held);
	const records = [...held, ...arriving];
	const state = (await opts.fetchAdmission?.()) ?? null;
	const trusted = trustedKeys(state?.key ?? null, records);
	const { roster, waiting } = splitRemoteRoster(
		current,
		{ ...remote, records: [] },
		(entry) => valid.has(entry),
		(entry) => admits(entry, records, trusted),
		require,
	);
	const devices = [...current.devices, ...roster.devices];
	const revokedKeys = [...(current.revokedKeys ?? []), ...(remote.revokedKeys ?? [])];
	const kept = keepRecords(held, arriving, { devices, revokedKeys }, state);
	// A device on a revoked key lives only while a kept record names it. One this device keeps no
	// record for (a re-added device, admitted under a key this device doesn't trust or by an older
	// version) waits where it can be seen, let in or removed, instead of vanishing at the merge.
	const revoked: RosterPayload = { ...current, revokedKeys };
	const tombstoned = new Set([...current.revoked, ...remote.revoked].map((t) => t.id));
	const waitingIds = new Set(waiting.map((e) => e.id));
	const stranded = [...new Map(devices.map((d) => [d.id, d])).values()].filter(
		(d) =>
			!tombstoned.has(d.id) &&
			!waitingIds.has(d.id) &&
			carriesRevokedKey(revoked, d) &&
			!named(d, kept),
	);
	const { records: _unjudged, ...rest } = roster;
	const at = Date.now();
	return {
		roster: encodeRoster(kept.length > 0 ? { ...rest, records: kept } : rest),
		waiting: [...waiting, ...stranded].map((entry) => ({
			entry,
			records: recordsFor(entry, records, held, trusted),
			at,
		})),
	};
}

/** What an introduction may carry, far tighter than a member's roster since anyone holding the group
 * key can introduce itself: ids and stamps as every build mints them, keys shaped like keys, the name
 * a device gives itself, and a few small records naming it. */
const INTRO_ID = /^[A-Za-z0-9_-]{1,64}$/;
const INTRO_KEY = /^[A-Za-z0-9+/=_-]{1,64}$/;
const INTRO_LABEL_CHARS = 64;
const INTRO_SIG_CHARS = 512;
const INTRO_RECORD_DEVICES = 16;
const INTRO_RECORD_CHARS = 4 * 1024;

/** The entry an introduction may be kept with, or null. The legacy admission goes: nothing signed it. */
function introducible(entry: RosterEntry): RosterEntry | null {
	const { admission: _unsigned, ...own } = entry;
	const keys = [own.publicKey, own.sigKey, own.admissionKey].filter((k) => k !== undefined);
	const ok =
		INTRO_ID.test(own.id) &&
		INTRO_ID.test(own.hlc.node) &&
		own.label.length <= INTRO_LABEL_CHARS &&
		own.sigKey !== undefined &&
		own.sig !== undefined &&
		own.sig.length <= INTRO_SIG_CHARS &&
		keys.every((k) => INTRO_KEY.test(k));
	return ok ? own : null;
}

/** A record small enough to keep with an introduction. */
function smallRecord(record: AdmissionRecord): boolean {
	return (
		record.kind === "admit" &&
		INTRO_KEY.test(record.key) &&
		record.sig.length <= INTRO_SIG_CHARS &&
		record.devices.length <= INTRO_RECORD_DEVICES &&
		record.devices.every(
			(d) =>
				INTRO_ID.test(d.id) &&
				INTRO_KEY.test(d.publicKey) &&
				(d.sigKey === undefined || INTRO_KEY.test(d.sigKey)),
		) &&
		JSON.stringify(record).length <= INTRO_RECORD_CHARS
	);
}

/**
 * Judge a peer this device's roster doesn't hold by the roster it sent: its own entry, signed by it,
 * and the records naming that entry. Nothing else there counts, so it can't remove a device or vouch
 * for another, and nothing is merged: it waits until the user lets it in. With a key, only records
 * under a key this device trusts are kept, since anyone holding the group key can sign one under a
 * key it made up; without, every record naming it, to check once the password is typed, when the
 * waiting list drops those it doesn't trust (withTrustedRecords). One left with none is kept too, to
 * be shown by its key alone and never let in. Null when its entry doesn't check out or is one this
 * device removed. See docs/p2p-sync-revocation-hardening.md, "A device the roster doesn't hold".
 */
export async function judgeIntroduction(
	opts: JudgeOptions,
	rosterJson: string,
	peerPub: string,
	now = Date.now(),
): Promise<WaitingDevice | null> {
	const rosterVerify = opts.wasm.roster_verify;
	if (!rosterVerify) return null;
	let remote: RosterPayload;
	try {
		remote = decodeRoster(rosterJson);
	} catch {
		return null;
	}
	const own = remote.devices.filter((d) => d.publicKey === peerPub);
	const entry = own.length === 1 && own[0] ? introducible(own[0]) : null;
	if (!entry?.sigKey || !entry.sig || isFutureStamp(entry.hlc, now)) return null;
	const local = await currentRoster(opts);
	if (
		!mayEnroll(local, entry) ||
		carriesRevokedKey(local, entry) ||
		activeDevices(local).some((d) => sharesKey(d, entry)) ||
		!(await checks(rosterVerify, entry.sigKey, canonicalRosterEntry(entry), entry.sig))
	)
		return null;
	const held = local.records ?? [];
	const naming = (remote.records ?? []).filter((r) => named(entry, [r]) && smallRecord(r));
	const records = [...held, ...(await validRecords(opts.wasm, rosterVerify, naming, held))];
	const state = (await opts.fetchAdmission?.()) ?? null;
	const trusted = trustedKeys(state?.key ?? null, records);
	const small = records.filter(smallRecord);
	const kept = recordsFor(
		entry,
		state === null ? small : small.filter((r) => admits(entry, [r], trusted)),
		held,
		trusted,
	);
	return { entry, records: kept, at: now, introduced: true };
}

/** `judgeRosterEnvelope`, just the roster to merge: what a host checks a roster with. */
export async function verifyRosterEnvelope(
	opts: JudgeOptions,
	rosterJson: string,
	local?: RosterPayload,
): Promise<string | null> {
	return (await judgeRosterEnvelope(opts, rosterJson, local))?.roster ?? null;
}
