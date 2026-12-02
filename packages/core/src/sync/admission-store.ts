// Where a device keeps its group admission state and the devices it could not check yet, per
// vault beside `sync.group`. Shared by every host, so each stores them the same way. See
// docs/p2p-sync-revocation-hardening.md, "Group admission key".

import { z } from "zod";
import type { StorageAdapter } from "../adapters/storage";
import {
	ADMISSION_STATE_KEY,
	type AdmissionRecord,
	AdmissionRecordSchema,
	type AdmissionState,
	AdmissionStateSchema,
	admits,
	admittedDevice,
	HEARINGS_KEY,
	INTRODUCED_KEY,
	keepRecords,
	named,
	trustedKeys,
	unionRecords,
	WAITING_KEY,
} from "./admission";
import { SIG_KEY_RE } from "./mailbox/protocol";
import {
	activeDevices,
	carriesRevokedKey,
	mayEnroll,
	mergeRemoteRoster,
	type RosterEntry,
	RosterEntrySchema,
	type RosterPayload,
	sharesKey,
} from "./roster";
import { eachValid, RosterKeySchema } from "./roster-limits";

const GROUP_KEY = "sync.group";
/** How many devices may wait at once: any member can name new ones, and each costs a prompt. */
const MAX_WAITING = 8;
/** How many records naming it a waiting device keeps. */
const WAITING_RECORDS = 4;
/** How long a device waits before it is forgotten; a roster that still names it brings it back. */
const WAITING_MS = 30 * 86_400_000;
/** How many devices that can't show they were added are shown, the ones heard last, and for how
 * long after: anyone holding the group key can be one, so they take little room and none of
 * another's. */
const MAX_UNVOUCHED = 2;
const UNVOUCHED_MS = 86_400_000;
/** The longest waiting device name shown. */
const NAME_CHARS = 32;

export const WaitingDeviceSchema = z.object({
	entry: RosterEntrySchema,
	/** Records naming it, kept to check once this device has a key. */
	records: z.array(AdmissionRecordSchema).max(WAITING_RECORDS),
	at: z.number(),
	/** It introduced itself, and no member's roster has named it: only the user lets it in. */
	introduced: z.literal(true).optional(),
});
export type WaitingDevice = z.infer<typeof WaitingDeviceSchema>;
/** One that doesn't parse is dropped on its own, keeping the rest of the list. */
export const WaitingListSchema = eachValid(WaitingDeviceSchema);

/** It introduced itself with no record: shown by its key alone, never let in from there. */
const bare = (w: WaitingDevice) => w.introduced === true && w.records.length === 0;

/** How long a waiting device is kept after `w.at`. */
const lasts = (w: WaitingDevice) => (bare(w) ? UNVOUCHED_MS : WAITING_MS);

/** Why a device still waits: it introduced itself with no record this device could let it in by,
 * this device has no key yet, its records are under a password this device doesn't trust, or a
 * member's roster named it with none. */
export function waitingReason(
	w: WaitingDevice,
	own: string | null,
	records: AdmissionRecord[],
): "unvouched" | "no_key" | "other_password" | "no_record" | "ready" {
	if (bare(w)) return "unvouched";
	if (own === null) return "no_key";
	if (w.records.length === 0) return "no_record";
	// Admissible already: it comes in with the next roster that carries it.
	if (admits(w.entry, w.records, trustedKeys(own, [...records, ...w.records]))) return "ready";
	return w.introduced ? "unvouched" : "other_password";
}

/** What devices that introduced themselves keep once this device has a key: only records under a key
 * it trusts. Before it, every record naming one is kept, to check once the password is typed, and
 * anyone holding the group key can sign one under a key it made up: kept, that would hold one of the
 * eight places for thirty days. Left with none, it waits as one with no record, two places for a day. */
export function withTrustedRecords(
	list: WaitingDevice[],
	roster: RosterPayload,
	state: AdmissionState | null,
): WaitingDevice[] {
	if (state === null) return list;
	return list.map((w) => {
		if (!w.introduced) return w;
		const trusted = trustedKeys(state.key, [...(roster.records ?? []), ...w.records]);
		const records = w.records.filter((r) => admits(w.entry, [r], trusted));
		return records.length === w.records.length ? w : { ...w, records };
	});
}

/** The waiting devices the roster doesn't hold yet and hasn't removed: one admitted elsewhere, or
 * removed elsewhere, waits no longer. */
export function liveWaiting(
	list: WaitingDevice[],
	roster: RosterPayload,
	now = Date.now(),
): WaitingDevice[] {
	const gone = new Set([...roster.devices.map((d) => d.id), ...roster.revoked.map((t) => t.id)]);
	const keys = new Set(roster.devices.map((d) => d.publicKey));
	return list.filter(
		(w) =>
			!gone.has(w.entry.id) &&
			!keys.has(w.entry.publicKey) &&
			!shutOut(w, roster) &&
			now - w.at < lasts(w),
	);
}

/** A device that introduced itself and can't be let in by a tap any more: the group removed its key,
 * or a member holds that key already. Only a member's roster brings a removed key back. */
function shutOut(w: WaitingDevice, roster: RosterPayload): boolean {
	return (
		w.introduced === true &&
		(carriesRevokedKey(roster, w.entry) || activeDevices(roster).some((d) => sharesKey(d, w.entry)))
	);
}

/** A waiting device's name as shown: whoever added it chose it, so without control or direction
 * characters, spaces collapsed, and cut to a short length. Empty when nothing is left. */
export function waitingName(raw: string): string {
	const clean = raw
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	return clean.length > NAME_CHARS ? `${clean.slice(0, NAME_CHARS - 1).trimEnd()}…` : clean;
}

/** A waiting device's name as shown: what a member's roster called it, and nothing for a device that
 * only introduced itself, whose word about itself is no proof. */
export function shownName(w: WaitingDevice): string {
	return w.introduced ? "" : waitingName(w.entry.label);
}

/** The waiting devices' signing keys a mailbox may list: canonical ones only, as the roster's, and
 * only devices a member's roster named with a record. Released builds let in a sender the mailbox
 * lists on its own post, with its own record: listing one that only introduced itself, or one a
 * member named with none (desktop 0.23.0 strips them), would let it in there unasked. */
export function waitingSigKeys(list: WaitingDevice[]): string[] {
	return [
		...new Set(
			list.flatMap((w) =>
				!w.introduced && w.records.length > 0 && w.entry.sigKey && SIG_KEY_RE.test(w.entry.sigKey)
					? [w.entry.sigKey]
					: [],
			),
		),
	];
}

/** The device the vault list's card names, the newest that applies: while this device has no key,
 * any still waiting, since the master password is what lets it in; with a key, one that introduced
 * itself and a record this device trusts names, which the user lets in. */
export function cardDevice(
	list: WaitingDevice[],
	roster: RosterPayload,
	state: AdmissionState | null,
): WaitingDevice | null {
	const live = liveWaiting(list, roster).filter((w) => {
		const reason = waitingReason(w, state?.key ?? null, roster.records ?? []);
		return state === null ? reason !== "unvouched" : reason === "ready";
	});
	return live.reduce<WaitingDevice | null>(
		(newest, w) => (newest && newest.at > w.at ? newest : w),
		null,
	);
}

/** Whether this device, with no key yet, is one no record names: a device that doesn't hold it can't
 * tell it was added until its master password is typed here, which signs one. */
export function unproven(
	roster: RosterPayload,
	state: AdmissionState | null,
	ownPub: string,
): boolean {
	const own = activeDevices(roster).find((d) => d.publicKey === ownPub);
	return state === null && own !== undefined && !named(own, roster.records ?? []);
}

/** Whether two entries are one device: the id and keys a record names. */
export const sameDevice = (a: RosterEntry, b: RosterEntry) =>
	JSON.stringify(admittedDevice(a)) === JSON.stringify(admittedDevice(b));

/**
 * What one waiting device becomes when it is heard of again, or null to keep what was held. A
 * member's word with records stands over the device's own; the device's own word stands over a
 * member's only with records of its own, which only the user's tap lets in. Records never pass from
 * one claim to another: only between two of the same device's own word, id and keys alike. A
 * device's own word never replaces a member's about another device under that id, nor another
 * device's own word.
 */
function merged(had: WaitingDevice, w: WaitingDevice): WaitingDevice | null {
	const same = sameDevice(had.entry, w.entry);
	const at = Math.min(had.at, w.at);
	if (!w.introduced) {
		if (had.introduced && same && w.records.length === 0 && had.records.length > 0)
			return { ...had, at };
		return {
			entry: w.entry,
			records: w.records.length > 0 || !same || had.introduced ? w.records : had.records,
			at: same ? at : w.at,
		};
	}
	if (!same) return null;
	if (!had.introduced)
		return had.records.length > 0 || w.records.length === 0 ? null : { ...w, at };
	const next = { ...w, records: w.records.length > 0 ? w.records : had.records, at };
	// One with no record is shown from when it was last heard.
	return bare(next) ? { ...next, at: Math.max(had.at, w.at) } : next;
}

/**
 * One entry per device: kept from when it was first seen, with the entry and records it sent last.
 * The eight seen first are kept, so later ones can't push a waiting device out, and one that has
 * waited thirty days is forgotten. Of those that introduced themselves with no record, only the two
 * heard last are kept, in what room the others leave, for a day after they were heard. A device's word about itself never replaces what a member's
 * roster said of that id, nor another claim to it, and devices a member named are kept ahead of
 * ones that only introduced themselves, which anyone holding the group key can be.
 */
export function mergeWaiting(
	held: WaitingDevice[],
	added: WaitingDevice[],
	now = Date.now(),
): WaitingDevice[] {
	const byId = new Map<string, WaitingDevice>();
	for (const w of [...held, ...added]) {
		if (now - w.at >= lasts(w)) continue;
		const had = byId.get(w.entry.id);
		const next = had ? merged(had, w) : w;
		if (next) byId.set(w.entry.id, next);
	}
	const all = [...byId.values()];
	const own = (w: WaitingDevice) => (w.introduced ? 1 : 0);
	const kept = all
		.filter((w) => !bare(w))
		.sort((a, b) => own(a) - own(b) || a.at - b.at)
		.slice(0, MAX_WAITING);
	const room = Math.max(0, Math.min(MAX_UNVOUCHED, MAX_WAITING - kept.length));
	const latest = all
		.filter(bare)
		.sort((a, b) => b.at - a.at)
		.slice(0, room);
	return [...kept, ...latest].sort((a, b) => a.at - b.at);
}

/**
 * Let in the waiting devices a record under a key `state` trusts names: every one a member's
 * roster brought, and of those that introduced themselves only the ones in `chosen`, which the user
 * let in. Returns the roster with them, the list without them, and who came in.
 */
export function admitWaiting(
	roster: RosterPayload,
	waiting: WaitingDevice[],
	state: AdmissionState,
	chosen: ReadonlySet<string> = new Set(),
): { roster: RosterPayload; waiting: WaitingDevice[]; letIn: WaitingDevice[] } {
	const all = unionRecords(
		roster.records ?? [],
		waiting.flatMap((w) => w.records),
	);
	const trusted = trustedKeys(state.key, all);
	const candidates = waiting.filter(
		(w) =>
			(!w.introduced || chosen.has(w.entry.id)) &&
			admits(w.entry, w.records, trusted) &&
			mayEnroll(roster, w.entry) &&
			!shutOut(w, roster),
	);
	if (candidates.length === 0) return { roster, waiting, letIn: [] };
	const records = candidates.flatMap((w) => w.records);
	// The guarded merge: a waiting entry came from another device, so a future stamp is dropped.
	const merged = mergeRemoteRoster(roster, {
		devices: candidates.map((w) => w.entry),
		revoked: [],
		records,
	});
	const kept = keepRecords(roster.records ?? [], records, merged, state);
	const { records: _all, ...rest } = merged;
	const next = kept.length > 0 ? { ...rest, records: kept } : rest;
	// Only what the merged roster holds came in: a dropped stamp keeps its device waiting.
	const held = new Set(activeDevices(next).map((d) => `${d.id} ${d.publicKey}`));
	const letIn = candidates.filter((w) => held.has(`${w.entry.id} ${w.entry.publicKey}`));
	if (letIn.length === 0) return { roster, waiting, letIn };
	return { roster: next, waiting: waiting.filter((w) => !letIn.includes(w)), letIn };
}

/** Devices that introduced themselves, and the ones the user declined, by key. Apart from
 * `sync.waiting` because older versions read that list and would let them in at the next master
 * password and list them with the mailbox. Local: nothing here is passed on. */
const IntroducedSchema = z.object({
	devices: WaitingListSchema,
	declined: eachValid(z.object({ key: RosterKeySchema, at: z.number() })),
});
type Introduced = z.infer<typeof IntroducedSchema>;
/** How many declined devices are remembered; past it the oldest is forgotten. */
const MAX_DECLINED = 64;

/** What keeping new waiting devices came to: the ids kept or let in, and those the full list left
 * out. Anything else was turned away for good: declined, removed, or held by the roster already. */
export interface WaitingResult {
	kept: string[];
	full: string[];
}

/**
 * A vault's admission state and waiting list; `key` scopes a flat key to that vault. The list is one
 * list to its callers, kept in two places: devices a member's roster named in `sync.waiting`, as
 * released builds keep it, and devices that only introduced themselves in `sync.introduced`. None of
 * this locks: callers hold the group lock around a read and the write that follows it.
 */
export function admissionStore(
	storage: Pick<StorageAdapter, "getMeta" | "setMeta">,
	key: (flatKey: string) => string,
) {
	const named = async (): Promise<WaitingDevice[]> => {
		const parsed = WaitingListSchema.safeParse(await storage.getMeta<unknown>(key(WAITING_KEY)));
		return parsed.success ? parsed.data : [];
	};
	const introduced = async (): Promise<Introduced> => {
		const raw = await storage.getMeta<unknown>(key(INTRODUCED_KEY));
		const parsed = IntroducedSchema.safeParse(raw);
		return parsed.success ? parsed.data : { devices: [], declined: [] };
	};
	const waiting = async (): Promise<WaitingDevice[]> =>
		mergeWaiting(await named(), (await introduced()).devices);
	const setWaiting = async (list: WaitingDevice[], declined?: Introduced["declined"]) => {
		await storage.setMeta(
			key(WAITING_KEY),
			list.filter((w) => !w.introduced),
		);
		await storage.setMeta(key(INTRODUCED_KEY), {
			devices: list.filter((w) => w.introduced),
			declined: declined ?? (await introduced()).declined,
		} satisfies Introduced);
	};
	const state = async (): Promise<AdmissionState | null> => {
		const raw = await storage.getMeta<unknown>(key(ADMISSION_STATE_KEY));
		const parsed = AdmissionStateSchema.safeParse(raw);
		return parsed.success ? parsed.data : null;
	};
	const declinedKeys = async () => new Set((await introduced()).declined.map((d) => d.key));
	const readGroup = () =>
		storage.getMeta<{ groupKey: string; roster: RosterPayload }>(key(GROUP_KEY));
	return {
		state,
		async setState(next: AdmissionState): Promise<void> {
			await storage.setMeta(key(ADMISSION_STATE_KEY), next);
		},
		waiting,
		setWaiting: (list: WaitingDevice[]) => setWaiting(list),
		/**
		 * Keep new waiting devices, as one read and one write. It first forgets the ones the roster now
		 * holds or removed, so they take no room, and a device a member named comes in at once when a
		 * record this device trusts names it. With a key, records it doesn't trust are dropped from
		 * devices that introduced themselves, held and new alike. Nothing is kept for a vault that has
		 * left its group.
		 */
		async addWaiting(added: WaitingDevice[]): Promise<WaitingResult> {
			const group = await readGroup();
			if (!group?.groupKey || added.length === 0) return { kept: [], full: [] };
			const declined = await declinedKeys();
			const held = await state();
			const trusted = (list: WaitingDevice[]) => withTrustedRecords(list, group.roster, held);
			const fresh = liveWaiting(
				trusted(added.filter((w) => !(w.introduced && declined.has(w.entry.publicKey)))),
				group.roster,
			);
			let list = mergeWaiting(trusted(liveWaiting(await waiting(), group.roster)), fresh);
			const letIn = new Set<string>();
			if (held) {
				const out = admitWaiting(group.roster, list, held);
				if (out.letIn.length > 0) {
					await storage.setMeta(key(GROUP_KEY), { ...group, roster: out.roster });
					for (const w of out.letIn) letIn.add(`${w.entry.id} ${w.entry.publicKey}`);
					list = out.waiting;
				}
			}
			await setWaiting(list);
			// Kept means this very device, its id and key, is on the list or came in.
			const one = (w: WaitingDevice) => `${w.entry.id} ${w.entry.publicKey}`;
			const listed = new Set(list.map(one));
			const ids = new Set(list.map((w) => w.entry.id));
			const kept = (w: WaitingDevice) => listed.has(one(w)) || letIn.has(one(w));
			return {
				kept: fresh.filter(kept).map((w) => w.entry.id),
				full: fresh.filter((w) => !kept(w) && !ids.has(w.entry.id)).map((w) => w.entry.id),
			};
		},
		/** Drop the records devices that introduced themselves kept under keys this device doesn't
		 * trust, as `addWaiting` does, the moment it has a key: what it kept before then is let go
		 * without waiting for another device to come. */
		async forgetUntrusted(): Promise<void> {
			const group = await readGroup();
			const held = await state();
			if (!group?.groupKey || !held) return;
			const list = await waiting();
			const next = mergeWaiting(withTrustedRecords(list, group.roster, held), []);
			if (JSON.stringify(next) !== JSON.stringify(list)) await setWaiting(next);
		},
		/** Forget a device that introduced itself, on this device alone, and keep it from waiting again.
		 * Nothing goes into the roster: a removal there would evict it from every device. */
		async decline(id: string): Promise<void> {
			const list = await waiting();
			const gone = list.find((w) => w.entry.id === id && w.introduced);
			if (!gone) return;
			const { declined } = await introduced();
			const next = [
				...declined.filter((d) => d.key !== gone.entry.publicKey),
				{ key: gone.entry.publicKey, at: Date.now() },
			].slice(-MAX_DECLINED);
			await setWaiting(
				list.filter((w) => w !== gone),
				next,
			);
		},
		/** Whether the user declined the device with this key. */
		async isDeclined(publicKey: string): Promise<boolean> {
			return (await declinedKeys()).has(publicKey);
		},
		/** When each device this vault heard out may be heard again, kept across sessions. */
		hearingLog: {
			load: () => storage.getMeta<unknown>(key(HEARINGS_KEY)),
			save: (log: unknown) => storage.setMeta(key(HEARINGS_KEY), log),
		},
	};
}
export type AdmissionStore = ReturnType<typeof admissionStore>;
