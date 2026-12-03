// The seam a transport calls when a peer's entries arrive: merge them into the
// local vault and persist, skipping the write when nothing changed. The host
// supplies decrypt/encrypt/persist via VaultSyncPort, so this stays free of
// platform APIs and crypto. See docs/p2p-sync.md.

import type { CryptoAdapter } from "../adapters/crypto";
import type { EntriesBlobStore } from "../vault/entries-blob";
import { withVaultWriteLock } from "../vault/write-lock";
import type { EncryptedEntry } from "../vault-format";
import { causalKey, type Versioned } from "./causal";
import { COMBINE_CONCURRENT_EDITS, combinePayload } from "./combine";
import { type EntriesPayload, sanitizeRemoteEntriesPayload } from "./entries-payload";
import { entryVersionKey } from "./entry-version";
import { compareHlc, type Hlc } from "./hlc";
import { heldVersions, mergeEntriesPayload } from "./vault-merge";

/** Host hooks for reading and writing the local entries payload. */
export interface VaultSyncPort {
	/** The local payload (empty for a fresh vault). Always called before writeMerged. */
	readLocal(): Promise<EntriesPayload>;
	/** Advance the local clock past these remote stamps, so future local writes sort
	 * after everything the peer has already seen. Called before writeMerged. */
	witnessRemote(stamps: Hlc[]): Promise<void>;
	/** Persist the merged payload: re-encrypt the outer blob and write it. The
	 * sealed per-entry envelopes are carried verbatim, never re-encrypted. */
	writeMerged(merged: EntriesPayload): Promise<void>;
	/** Whether each entry decrypts under this vault's key; only the verdict leaves the crypto host. */
	openable(entries: EncryptedEntry[]): Promise<boolean[]>;
	/** Combine the siblings of `ids` in the crypto host (docs/sync-conflicts.md, Phase B); absent = never. */
	combineSiblings?(
		payload: EntriesPayload,
		ids: ReadonlySet<string>,
	): Promise<{ payload: EntriesPayload; stamps: Hlc[] }>;
}

/** Every stamp the remote carries (winners, losers, siblings and histories), for clock witnessing. */
function remoteStamps(remote: EntriesPayload): Hlc[] {
	return [
		...[...remote.entries, ...(remote.conflicts ?? []), ...remote.tombstones].flatMap((v) => [
			v.hlc,
			...(v.floor ? [v.floor] : []),
			...Object.values(v.vv ?? {}),
		]),
		...(remote.files ?? []).map((f) => f.hlc),
		...(remote.fileTombstones ?? []).map((t) => t.hlc),
		...(remote.fileCascades ?? []).map((t) => t.hlc),
	];
}

export interface ApplyResult {
	payload: EntriesPayload;
	/** Whether the merge actually changed local state (false = remote was redundant). */
	changed: boolean;
	/** sanitizeRemoteEntriesPayload dropped something as future-dated. */
	setAside: boolean;
	/** Versions this call refused; not ones `rejected` already held. */
	refused: EncryptedEntry[];
}

/** How many records a payload holds, for telling whether sanitizing dropped any. */
function recordCount(p: EntriesPayload): number {
	return (
		p.entries.length +
		p.tombstones.length +
		(p.conflicts?.length ?? 0) +
		(p.files?.length ?? 0) +
		(p.fileTombstones?.length ?? 0) +
		(p.fileCascades?.length ?? 0) +
		Object.keys(p.settings ?? {}).length
	);
}

function stampMap(items: { id: string; hlc: Hlc }[]): Map<string, Hlc> {
	return new Map(items.map((i) => [i.id, i.hlc]));
}

function stampMapsEqual(a: Map<string, Hlc>, b: Map<string, Hlc>): boolean {
	if (a.size !== b.size) return false;
	for (const [id, hlc] of a) {
		const other = b.get(id);
		if (!other || compareHlc(hlc, other) !== 0) return false;
	}
	return true;
}

/** Settings as an id->stamp map, so the same comparison covers them. */
function settingsStamps(settings: EntriesPayload["settings"]): Map<string, Hlc> {
	return new Map(Object.entries(settings ?? {}).map(([key, rec]) => [key, rec.hlc]));
}

/** Each version as id + stamp + causal history, so a stripped copy differs from its source. */
function versionKeys(items: readonly ({ id: string } & Versioned)[] | undefined): Set<string> {
	return new Set((items ?? []).map((v) => `${v.id}|${causalKey(v)}`));
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
	return a.size === b.size && [...a].every((k) => b.has(k));
}

/**
 * True if both payloads hold the same entries, conflicts and tombstones (by id, stamp and causal
 * history), the same settings and the same files.
 *
 * Settings are part of this or they never propagate: the caller writes and re-broadcasts only
 * when a merge changed something, so a settings-only change judged equivalent would be dropped
 * on the floor and appear to sync only when it rode along with an entry edit. The same goes for
 * conflicts, for history gained under an unchanged stamp, and for the file manifest: attaching a
 * file touches no entry, so leaving it out would make an attachment propagate only when the user
 * happened to edit an entry afterwards.
 */
export function payloadsEquivalent(a: EntriesPayload, b: EntriesPayload): boolean {
	return (
		setsEqual(versionKeys(a.entries), versionKeys(b.entries)) &&
		setsEqual(versionKeys(a.conflicts), versionKeys(b.conflicts)) &&
		setsEqual(versionKeys(a.tombstones), versionKeys(b.tombstones)) &&
		stampMapsEqual(settingsStamps(a.settings), settingsStamps(b.settings)) &&
		stampMapsEqual(stampMap(a.files ?? []), stampMap(b.files ?? [])) &&
		stampMapsEqual(stampMap(a.fileTombstones ?? []), stampMap(b.fileTombstones ?? [])) &&
		stampMapsEqual(stampMap(a.fileCascades ?? []), stampMap(b.fileCascades ?? []))
	);
}

/** Remote versions with one refused version key dropped. */
function withoutRejected(remote: EntriesPayload, rejected: Set<string>): EntriesPayload {
	const keep = (e: EncryptedEntry) => !rejected.has(entryVersionKey(e));
	const out: EntriesPayload = { ...remote, entries: remote.entries.filter(keep) };
	if (remote.conflicts) out.conflicts = remote.conflicts.filter(keep);
	return out;
}

/**
 * Merge, checking every version that would newly land here decrypts under this vault's key, so a
 * peer can't plant another vault's entries. Checks what lands rather than what arrives: a stale
 * version the merge prunes costs nothing. A refusal can change what survives, so it re-merges.
 */
async function admitAndMerge(
	port: VaultSyncPort,
	local: EntriesPayload,
	remote: EntriesPayload,
	rejected: Set<string>,
): Promise<{ admitted: EntriesPayload; merged: EntriesPayload; refused: EncryptedEntry[] }> {
	const held = new Set([...local.entries, ...(local.conflicts ?? [])].map(entryVersionKey));
	const opened = new Set<string>();
	const refusedAll: EncryptedEntry[] = [];
	let admitted = withoutRejected(remote, rejected);
	for (;;) {
		const merged = mergeEntriesPayload(local, admitted);
		const fresh = [...merged.entries, ...(merged.conflicts ?? [])].filter((e) => {
			const key = entryVersionKey(e);
			return !held.has(key) && !opened.has(key);
		});
		if (fresh.length === 0) return { admitted, merged, refused: refusedAll };
		const verdicts = await port.openable(fresh);
		const refused = fresh.filter((_, i) => !verdicts[i]);
		for (const e of fresh.filter((_, i) => verdicts[i])) opened.add(entryVersionKey(e));
		if (refused.length === 0) return { admitted, merged, refused: refusedAll };
		console.warn(`[sync] refused ${refused.length} entries that don't decrypt in this vault`);
		for (const e of refused) rejected.add(entryVersionKey(e));
		refusedAll.push(...refused);
		admitted = withoutRejected(admitted, rejected);
	}
}

/**
 * Ids holding siblings whose versions this merge changed. Combining is a pure function of the
 * versions, so siblings this device already held (and didn't combine) are left unopened.
 */
function newSiblingIds(local: EntriesPayload, merged: EntriesPayload): Set<string> {
	const held = (p: EntriesPayload, id: string) =>
		heldVersions(p, id).map(causalKey).sort().join("\n");
	return new Set(
		(merged.conflicts ?? []).map((e) => e.id).filter((id) => held(local, id) !== held(merged, id)),
	);
}

/**
 * Merge an incoming remote payload into the local vault. Writes (and so triggers
 * a re-broadcast in a mesh) only when the merge changed local state, which keeps
 * gossip from looping forever once peers converge. `rejected` remembers refused entry
 * versions across calls, so a peer's rebroadcast isn't re-checked every few seconds.
 */
export async function applyRemotePayload(
	port: VaultSyncPort,
	remote: EntriesPayload,
	{
		rejected = new Set<string>(),
		combine = COMBINE_CONCURRENT_EDITS,
	}: { rejected?: Set<string>; combine?: boolean } = {},
): Promise<ApplyResult> {
	// A peer's payload is untrusted: drop any future-dated (poisoned) stamps before merge or
	// witness, so a member can't pin an un-deletable entry by stamping it years ahead.
	const safe = sanitizeRemoteEntriesPayload(remote);
	const setAside = recordCount(safe) < recordCount(remote);
	const local = await port.readLocal();
	const { admitted, merged, refused } = await admitAndMerge(port, local, safe, rejected);
	const unchanged = { payload: merged, stamps: [] as Hlc[] };
	const ids = combine && port.combineSiblings ? newSiblingIds(local, merged) : new Set<string>();
	// Combining only tidies siblings the merge already kept, so a failure leaves them as they are.
	const combined =
		port.combineSiblings && ids.size > 0
			? await port.combineSiblings(merged, ids).catch((e: unknown) => {
					console.warn("[sync] combining siblings failed; keeping them as they are:", e);
					return unchanged;
				})
			: unchanged;
	const changed = !payloadsEquivalent(local, combined.payload);
	if (changed) {
		// Only admitted stamps: a refused entry must not advance this device's clock.
		await port.witnessRemote([...remoteStamps(admitted), ...combined.stamps]);
		await port.writeMerged(combined.payload);
	}
	return { payload: combined.payload, changed, setAside, refused };
}

/**
 * `merged` without the versions `current` lacks that don't open under the key loaded now. A merge
 * read before the vault's key changed (Rotate secret, Pair again) can write after it, and what it
 * brings under the old key would be unreadable here. Call it under the vault write lock.
 */
export async function keepOpenable(
	merged: EntriesPayload,
	current: EntriesPayload,
	openable: VaultSyncPort["openable"],
): Promise<EntriesPayload> {
	const held = new Set([...current.entries, ...(current.conflicts ?? [])].map(entryVersionKey));
	const fresh = [...merged.entries, ...(merged.conflicts ?? [])].filter(
		(e) => !held.has(entryVersionKey(e)),
	);
	if (fresh.length === 0) return merged;
	const verdicts = await openable(fresh);
	const refused = new Set(fresh.filter((_, i) => !verdicts[i]).map(entryVersionKey));
	if (refused.size === 0) return merged;
	console.warn(`[sync] dropped ${refused.size} versions this vault's key doesn't open`);
	return withoutRejected(merged, refused);
}

/**
 * Build a VaultSyncPort over the shared EntriesBlobStore, so the on-disk entries
 * format has one writer across local mutations and sync merges. The host supplies
 * clock witnessing and an optional post-write notification (e.g. refresh the UI).
 */
export function createVaultSyncPort(deps: {
	store: EntriesBlobStore;
	crypto: Pick<CryptoAdapter, "decryptEntries" | "encryptEntry">;
	witnessRemote: (stamps: Hlc[]) => Promise<void>;
	onChanged?: () => void | Promise<void>;
}): VaultSyncPort {
	const openable: VaultSyncPort["openable"] = async (entries) =>
		(
			await deps.crypto.decryptEntries(
				entries.map(({ ciphertext, iv, wrappedDek, dekIv }) => ({
					ciphertext,
					iv,
					wrappedDek,
					dekIv,
				})),
			)
		).map((p) => p != null);
	return {
		readLocal: () => deps.store.readEntriesPayload(),
		witnessRemote: deps.witnessRemote,
		async writeMerged(merged) {
			// Into what's on disk now, under the vault write lock: a save can't land between this read
			// and the write, and a merge loses nothing by being applied again.
			await withVaultWriteLock(async () => {
				const current = await deps.store.readEntriesPayload();
				const kept = await keepOpenable(merged, current, openable);
				await deps.store.writeEntriesBlob(mergeEntriesPayload(current, kept));
			});
			await deps.onChanged?.();
		},
		combineSiblings: (payload, ids) => combinePayload(payload, deps.crypto, ids),
		openable,
	};
}
