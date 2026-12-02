import type { StorageAdapter } from "../adapters/storage";
import { parseRegistry, VAULT_REGISTRY_KEY } from "../vault/vault-registry";
import { withSyncGroupLock } from "./group-lock";
import type { RosterPayload } from "./roster";

// Per-vault sync metadata keys. Nine of the eleven `sync.*` keys belong to one vault's sync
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
