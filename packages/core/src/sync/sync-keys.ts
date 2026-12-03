import type { StorageAdapter } from "../adapters/storage";
import { parseRegistry, VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { withSyncGroupLock } from "./group-lock";
import type { RosterPayload } from "./roster";

// Per-vault sync metadata keys. Ten of the twelve `sync.*` keys belong to one vault's sync
// identity (its group + this device's roster membership); `sync.relay` / `sync.iceUrl` are
// device-global endpoints and are NOT namespaced. Every vault's sync value is stored under a
// key namespaced by its id (`<base>:<vaultId>`). See docs/multiple-vaults.md.

/** The base sync keys that are per-vault; each is stored at `<base>:<vaultId>`. */
export const PER_VAULT_SYNC_KEYS = [
	"sync.group",
	"sync.lastSyncedAt",
	"sync.deviceId",
	"sync.deviceKeypair",
	"sync.signingKey",
	"sync.admission",
	"sync.waiting",
	"sync.introduced",
	"sync.hearings",
	"sync.held",
] as const;

/** What a vault keeps of the group it is in: the group, this device's place in its admission, the
 * devices it has waiting, and when it would hear each again. The device's own keys stay. */
const GROUP_SYNC_KEYS = [
	"sync.group",
	"sync.admission",
	"sync.waiting",
	"sync.introduced",
	"sync.hearings",
] as const;

/** Leave a vault's group: remove all of it, under the group lock, so no write lands half way. */
export function leaveGroup(
	storage: Pick<StorageAdapter, "removeMeta">,
	key: (flatKey: string) => string,
): Promise<void> {
	return withSyncGroupLock(async () => {
		for (const k of GROUP_SYNC_KEYS) await storage.removeMeta(key(k));
	});
}

/** What `holdGroup` took out of storage, to put back. */
export type HeldGroup = [flatKey: string, value: unknown][];

/** Where a held group is kept until it is returned or let go, so a window closed mid-way can't
 * take it with it. */
const HELD_KEY = "sync.held";

interface HeldRecord {
	items: HeldGroup;
	/** The vault's password slot when held: a different one later means the key change landed. */
	slotId?: string;
}

/** Leave the group for now, keeping what it was: while a vault's key changes, no host may start
 * syncing it with the group it is in. `returnGroup` undoes it; `letGoOfGroup` makes it final. */
export function holdGroup(
	storage: Pick<StorageAdapter, "getMeta" | "setMeta" | "removeMeta">,
	key: (flatKey: string) => string,
	slotId?: string,
): Promise<HeldGroup> {
	return withSyncGroupLock(async () => {
		const held: HeldGroup = [];
		for (const k of GROUP_SYNC_KEYS) {
			const value = await storage.getMeta(key(k));
			if (value !== undefined && value !== null) held.push([k, value]);
		}
		// Kept before anything is removed: a crash between leaves both, never neither.
		const record: HeldRecord = { items: held, ...(slotId ? { slotId } : {}) };
		await storage.setMeta(key(HELD_KEY), record);
		for (const k of GROUP_SYNC_KEYS) await storage.removeMeta(key(k));
		return held;
	});
}

export function returnGroup(
	storage: Pick<StorageAdapter, "setMeta" | "removeMeta">,
	key: (flatKey: string) => string,
	held: HeldGroup,
): Promise<void> {
	return withSyncGroupLock(async () => {
		for (const [k, value] of held) await storage.setMeta(key(k), value);
		await storage.removeMeta(key(HELD_KEY));
	});
}

/** The key change landed: the group held for it is gone for good. */
export function letGoOfGroup(
	storage: Pick<StorageAdapter, "removeMeta">,
	key: (flatKey: string) => string,
): Promise<void> {
	return withSyncGroupLock(() => storage.removeMeta(key(HELD_KEY)));
}

/**
 * A group still held from a key change that never finished (the window closed, the app was killed)
 * goes back, if the vault's password slot is the one it was held with: the key never changed. Any
 * other slot means it did, and the old group must not hear from it. True when the group went back.
 */
export function recoverHeldGroup(
	storage: Pick<StorageAdapter, "getMeta" | "setMeta" | "removeMeta">,
	key: (flatKey: string) => string,
	slotId: string | undefined,
): Promise<boolean> {
	return withSyncGroupLock(async () => {
		const record = await storage.getMeta<HeldRecord>(key(HELD_KEY));
		if (!record) return false;
		const unchanged = !!record.slotId && record.slotId === slotId;
		const inGroup = (await storage.getMeta(key("sync.group"))) != null;
		const back = unchanged && !inGroup && Array.isArray(record.items);
		if (back) for (const [k, value] of record.items) await storage.setMeta(key(k), value);
		await storage.removeMeta(key(HELD_KEY));
		return back;
	});
}

/**
 * The storage key for a per-vault sync value: `<flatKey>:<vaultId>`. `flatKey` is one of the base
 * constants (e.g. `"sync.group"`), so call sites keep their current key names.
 */
export function syncKeyFor(flatKey: string, vaultId: string): string {
	return `${flatKey}:${vaultId}`;
}

interface SyncGroup {
	groupKey: string;
	roster: RosterPayload;
}

/** Every registered vault's sync group. A device-wide sync key belongs to all of them. */
export async function vaultSyncGroups(
	getMeta: (key: string) => Promise<unknown>,
): Promise<SyncGroup[]> {
	const reg = parseRegistry(await getMeta(VAULT_REGISTRY_KEY));
	const groups = await Promise.all(reg.vaults.map((v) => getMeta(syncKeyFor("sync.group", v.id))));
	return groups.filter((g): g is SyncGroup => !!(g as SyncGroup | undefined)?.groupKey);
}
