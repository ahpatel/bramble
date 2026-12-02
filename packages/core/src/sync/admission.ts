// Group admission (docs/p2p-sync-revocation-hardening.md, "Group admission key"). One Ed25519 key
// per group, derived from the master password, signs records saying which devices may join. Each
// device trusts only the key of its own current password, plus links forward from it, so no device
// takes another's word for which key counts. Everything here is pure: callers verify signatures
// first, in the crypto host.

import { z } from "zod";
import { bytesToBase64 } from "../util/bytes";
import { MAX_MEMBERS } from "./mailbox/protocol";
import type { RosterEntry } from "./roster";
import {
	RosterDateSchema,
	RosterIdSchema,
	RosterKeySchema,
	RosterSigSchema,
} from "./roster-limits";

/** This device's admission state for the open vault's group (per vault, like `sync.group`). */
export const ADMISSION_STATE_KEY = "sync.admission";
/** Devices this one could not check yet, kept to let in later. */
export const WAITING_KEY = "sync.waiting";
/** Devices that only introduced themselves, and the ones declined here: local, never passed on. */
export const INTRODUCED_KEY = "sync.introduced";
/** When each device a vault heard out may be heard again (see transport/hearing.ts). Local. */
export const HEARINGS_KEY = "sync.hearings";

/** How many records a device with no key keeps per device, and links in all: any member can mint
 * records under keys it made up, and a device that can't check them must not keep them all. */
const UNKEYED_KEEP = 4;

const KeySchema = RosterKeySchema;

export const AdmittedDeviceSchema = z.object({
	id: RosterIdSchema,
	publicKey: RosterKeySchema,
	sigKey: RosterKeySchema.optional(),
	addedAt: RosterDateSchema,
});
export type AdmittedDevice = z.infer<typeof AdmittedDeviceSchema>;

export const AdmissionRecordSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("admit"),
		key: KeySchema,
		devices: z.array(AdmittedDeviceSchema).min(1).max(MAX_MEMBERS),
		sig: RosterSigSchema,
	}),
	z.object({ kind: z.literal("link"), from: KeySchema, to: KeySchema, sig: RosterSigSchema }),
]);
export type AdmissionRecord = z.infer<typeof AdmissionRecordSchema>;

export const AdmissionStateSchema = z.object({
	/** The password slot the key was derived under: a different slot means the password changed. */
	slotId: z.string().min(1),
	key: KeySchema,
	/** This device's earlier keys, oldest first. */
	previous: z.array(KeySchema),
	/** Records a password change made, waiting to go out once its slot is saved. */
	pending: z.array(AdmissionRecordSchema).optional(),
});
export type AdmissionState = z.infer<typeof AdmissionStateSchema>;

const DOMAIN = "bramble/group-admission/v1";

/** The salt the group's admission key is derived with: from the group key alone, so a joiner can
 * derive it from the pairing code before the vault is sent. Base64, 16 bytes. */
export async function groupAdmissionSalt(groupKeyB64: string): Promise<string> {
	const bytes = new TextEncoder().encode(`bramble/admission-salt/v1\n${groupKeyB64}`);
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
	return bytesToBase64(digest.slice(0, 16));
}

/** One password typed in two Unicode forms derives one key. */
export function normalizePassword(password: string): string {
	return password.normalize("NFC");
}

export function admittedDevice(entry: RosterEntry): AdmittedDevice {
	return {
		id: entry.id,
		publicKey: entry.publicKey,
		...(entry.sigKey ? { sigKey: entry.sigKey } : {}),
		addedAt: entry.addedAt,
	};
}

const deviceTuple = (d: AdmittedDevice) => [d.id, d.publicKey, d.sigKey ?? "", d.addedAt] as const;

/** What an `admit` record's key signs: the devices in id order, so one set has one form. */
export function canonicalAdmit(devices: AdmittedDevice[]): string {
	const sorted = [...devices].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
	return JSON.stringify([DOMAIN, "admit", sorted.map(deviceTuple)]);
}

/** What the old key signs when the password changes. */
export function canonicalLink(from: string, to: string): string {
	return JSON.stringify([DOMAIN, "link", from, to]);
}

/** The key a record's signature is checked under, and the message it signs. */
export function recordMessage(record: AdmissionRecord): { key: string; message: string } {
	return record.kind === "admit"
		? { key: record.key, message: canonicalAdmit(record.devices) }
		: { key: record.from, message: canonicalLink(record.from, record.to) };
}

/** A record's identity: two records with one id say the same thing. */
export function recordId(record: AdmissionRecord): string {
	const { key, message } = recordMessage(record);
	return JSON.stringify([key, message]);
}

const byId = (a: AdmissionRecord, b: AdmissionRecord) => {
	const [x, y] = [recordId(a), recordId(b)];
	return x < y ? -1 : x > y ? 1 : 0;
};

/** `own` and every key reachable from it through links. Nothing, without a key of its own. */
export function trustedKeys(own: string | null, records: AdmissionRecord[]): Set<string> {
	const trusted = new Set<string>();
	if (own === null) return trusted;
	const next = new Map<string, string[]>();
	for (const r of records) {
		if (r.kind === "link") next.set(r.from, [...(next.get(r.from) ?? []), r.to]);
	}
	const queue = [own];
	while (queue.length > 0) {
		const key = queue.shift() as string;
		if (trusted.has(key)) continue;
		trusted.add(key);
		queue.push(...(next.get(key) ?? []));
	}
	return trusted;
}

const sameDevice = (a: AdmittedDevice, b: AdmittedDevice) =>
	JSON.stringify(deviceTuple(a)) === JSON.stringify(deviceTuple(b));

/** Whether any record names this entry's id and keys, whatever its key. */
export function named(entry: RosterEntry, records: AdmissionRecord[]): boolean {
	const wanted = admittedDevice(entry);
	return records.some((r) => r.kind === "admit" && r.devices.some((d) => sameDevice(d, wanted)));
}

/** Union of two record lists: one copy of each, in one order everywhere. */
export function unionRecords(a: AdmissionRecord[], b: AdmissionRecord[]): AdmissionRecord[] {
	return [...new Map([...a, ...b].map((r) => [recordId(r), r])).values()].sort(byId);
}

/** Whether a record under a trusted key names this entry's id and keys. */
export function admits(
	entry: RosterEntry,
	records: AdmissionRecord[],
	trusted: ReadonlySet<string>,
): boolean {
	const wanted = admittedDevice(entry);
	return records.some(
		(r) => r.kind === "admit" && trusted.has(r.key) && r.devices.some((d) => sameDevice(d, wanted)),
	);
}

/** Whether the group's password moved past this device's: links lead from its key to one that never
 * leads back. A change undone elsewhere (A to B to A) leads back, and this device's own earlier keys
 * are its own history. */
export function isBehind(
	own: string,
	records: AdmissionRecord[],
	previous: string[] = [],
): boolean {
	const mine = new Set(previous);
	for (const key of trustedKeys(own, records)) {
		if (key === own || mine.has(key)) continue;
		if (!trustedKeys(key, records).has(own)) return true;
	}
	return false;
}

/**
 * The records worth storing and passing on, in one order everywhere. `held` is what this device
 * already stores and counts first, so records arriving later can't push a held one out or grow the
 * set past its caps. With a key: those under a trusted key that name a device in the roster, links
 * from a trusted key or this device's own earlier ones, up to four links into a trusted key, and a
 * held record a member on a revoked key stands on. Without one: records that name only devices in
 * the roster, at most four per device, and four links.
 */
export function keepRecords(
	held: AdmissionRecord[],
	incoming: AdmissionRecord[],
	roster: { devices: RosterEntry[]; revokedKeys?: string[] },
	state: AdmissionState | null,
): AdmissionRecord[] {
	const once = (records: AdmissionRecord[]) =>
		[...new Map(records.map((r) => [recordId(r), r])).values()].sort(byId);
	const heldOnes = once(held);
	const heldIds = new Set(heldOnes.map(recordId));
	const ordered = [...heldOnes, ...once(incoming).filter((r) => !heldIds.has(recordId(r)))];
	const inRoster = new Set(roster.devices.map((d) => d.id));
	if (state !== null) {
		const trusted = trustedKeys(state.key, ordered);
		const own = new Set([state.key, ...state.previous]);
		// A link into a trusted key, from one this device never had, is kept for the devices still on
		// that older password, a few at most: holding it grants this device nothing, since trust only
		// walks forward from its own key.
		let inbound = 0;
		const kept = ordered.filter((r) => {
			if (r.kind === "admit") {
				return trusted.has(r.key) && r.devices.some((d) => inRoster.has(d.id));
			}
			if (trusted.has(r.from) || own.has(r.from)) return true;
			return trusted.has(r.to) && ++inbound <= UNKEYED_KEEP;
		});
		// A member on a revoked key stands only while a record names it, so a record this device holds
		// for one stays whatever its key: typing a password here must never drop a member.
		const revoked = new Set(roster.revokedKeys ?? []);
		const standing = roster.devices.filter(
			(d) =>
				(revoked.has(d.publicKey) || (d.sigKey !== undefined && revoked.has(d.sigKey))) &&
				!named(d, kept),
		);
		const keptIds = new Set(kept.map(recordId));
		const stood = heldOnes.filter(
			(r) => !keptIds.has(recordId(r)) && standing.some((d) => named(d, [r])),
		);
		return [...kept, ...stood].sort(byId);
	}
	const perDevice = new Map<string, number>();
	let links = 0;
	return ordered
		.filter((r) => {
			if (r.kind === "link") return ++links <= UNKEYED_KEEP;
			if (!r.devices.every((d) => inRoster.has(d.id))) return false;
			const room = r.devices.filter((d) => (perDevice.get(d.id) ?? 0) < UNKEYED_KEEP);
			for (const d of room) perDevice.set(d.id, (perDevice.get(d.id) ?? 0) + 1);
			return room.length > 0;
		})
		.sort(byId);
}
