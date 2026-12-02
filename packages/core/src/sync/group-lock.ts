import { namedLock } from "../vault/write-lock";

/** One writer at a time of a vault's sync group, its admission state and its waiting devices: the
 * UI, the sync host and the mailbox each read one of them and write it back, and a write made on a
 * stale read would undo another, a removal the host just merged, say. Hold it around the read and
 * the write that follows; nothing inside may take it again. */
export const withSyncGroupLock = namedLock("bramble:sync-group");
