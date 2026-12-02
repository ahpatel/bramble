// How long a roster's strings may be. Generous: ids and a stamp's node are UUIDs (36 characters),
// keys are 32 bytes in base64 (44), signatures 64 bytes (88), and a device names itself after its
// platform. Anything far past these is junk, kept out so that no device, removal or record can fill
// a device's storage or every roster it reaches. See docs/p2p-sync-revocation-hardening.md.

import { z } from "zod";

export const ID_CHARS = 128;
export const KEY_CHARS = 256;
export const LABEL_CHARS = 256;
export const SIG_CHARS = 16 * 1024;

/** The last moment a Date can hold: a roster's dates are shown, and one past it can't be. */
export const MAX_DATE_MS = 8.64e15;

export const RosterIdSchema = z.string().min(1).max(ID_CHARS);
export const RosterKeySchema = z.string().min(1).max(KEY_CHARS);
export const RosterSigSchema = z.string().min(1).max(SIG_CHARS);
export const RosterDateSchema = z.number().int().nonnegative().max(MAX_DATE_MS);

/** How many devices, removals (by id and by key) and records a roster may carry: far past any
 * group's, so that no member can grow every roster it reaches without end. */
export const ROSTER_DEVICES = 256;
export const ROSTER_REMOVALS = 4096;
export const ROSTER_RECORDS = 1024;

/** An array that keeps the items that parse and drops the rest, so one bad item can't make the whole
 * roster unreadable. */
export function eachValid<T extends z.ZodType>(item: T) {
	return z.array(z.unknown()).transform((items) =>
		items.flatMap((raw): z.output<T>[] => {
			const parsed = item.safeParse(raw);
			return parsed.success ? [parsed.data] : [];
		}),
	);
}
