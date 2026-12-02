// Ongoing device sync: keeping this vault in step with its group after enrollment.
//
// Enrollment (../sync/transport) gets a second device in once. This is what runs afterwards:
// a roster-authenticated mesh session that exchanges entry payloads and merges them into the
// local blob. Runs while unlocked and enrolled, stops on lock, because the VEK lives in the
// Rust process and a merge cannot decrypt anything without it.
//
// Almost everything here is pinning of one kind or another, and all of it descends from issue
// #27: one process-global VEK plus several vaults means a merge that reads one vault and
// writes another produces a file whose slots wrap a key that cannot open it. Neither the master
// password nor the recovery code recovers from that. So a session is bound to a single vault
// id for its whole life, merges are serialised, and a merge that outlives its session is
// dropped rather than written.

import {
	applyRemotePayload,
	createEntriesBlobStore,
	createVaultSyncPort,
	decodeEntriesPayload,
	decodeRoster,
	decodeVaultBlob,
	type EntriesPayload,
	encodeEntriesPayload,
	encodeRoster,
	ensureDeviceId,
	type HybridClock,
	makeClock,
	mergeRemoteRoster,
	type RosterPayload,
	type StorageAdapter,
	SYNC_LAST_SYNCED_KEY,
} from "@core/index";
import {
	admissionStore,
	liveWaiting,
	WaitingListSchema,
	waitingSigKeys,
} from "@core/sync/admission-store";
import type { VaultSyncPort } from "@core/sync/apply-remote";
import { blobArrived } from "@core/sync/blob-arrivals";
import { answerBlobStatus } from "@core/sync/blob-status";
import { withSyncGroupLock } from "@core/sync/group-lock";
import { activeDevices, mayEnroll, mergeRosters } from "@core/sync/roster";
import { syncKeyFor } from "@core/sync/sync-keys";
import {
	type BlobSyncSession,
	startBlobSync,
	wantedFromPayload,
} from "@core/sync/transport/blob-sync";
import type { MeshSession } from "@core/sync/transport/peer-session";
import { relayOrDefault } from "@core/sync/transport/relay-url";
import { judgeRosterEnvelope, startRosterSync } from "@core/sync/transport/roster-sync";
import { parseRegistry, VAULT_REGISTRY_KEY } from "@core/vault/vault-registry";
import { desktopCrypto } from "../adapters/crypto";
import { desktopFiles } from "../adapters/files";
import { desktopStorage } from "../adapters/storage";
import { notifyExternalChange, onVaultStateChange } from "../adapters/vault-session";
import { desktopSyncCrypto } from "../sync-crypto";
import { emit, report } from "./bus";
import { deviceKeypair, publishSyncIdentity } from "./keys";
import { linkBlobSource } from "./link-blob";
import {
	endLink,
	linkDevicePubs,
	linkPeerSource,
	loadLinkDevices,
	pinLink,
	recordLinkDevice,
} from "./link-peers";

const onTheLink = (pub: string): boolean => linkDevicePubs().has(pub);

const GROUP_KEY = "sync.group";
const RELAY_KEY = "sync.relay";
const ICE_KEY = "sync.iceUrl";
export const ACTIVE_VAULT_KEY = "active-vault";

interface GroupConfig {
	groupKey: string;
	roster: RosterPayload;
}

/**
 * The vault sync targets: the active one the app recorded, else the only one there is.
 *
 * With several vaults registered and no recorded active id there is no safe answer, so this
 * returns undefined rather than guessing the first: guessing points sync at a vault the user is
 * not in, which is how a merge sealed under one vault's key landed in another's file.
 */
export async function activeVaultId(): Promise<string | undefined> {
	const active = await desktopStorage.getMeta<string>(ACTIVE_VAULT_KEY);
	if (active) return active;
	const registry = parseRegistry(await desktopStorage.getMeta(VAULT_REGISTRY_KEY));
	return registry.vaults.length === 1 ? registry.vaults[0]?.id : undefined;
}

/** The vault's sync group, if it is in one. */
export function storedGroup(vaultId: string): Promise<GroupConfig | undefined> {
	return desktopStorage.getMeta<GroupConfig>(syncKeyFor(GROUP_KEY, vaultId));
}

/** Ed25519 verify with a roster key, in the shell. */
export async function rosterVerify(
	sigKey: string,
	message: string,
	sigB64: string,
): Promise<boolean> {
	return (await desktopSyncCrypto.roster_verify(sigKey, message, sigB64)) === true;
}

/** The vault an enrollment should read and write, resolved once at invite time. */
export const syncTargetVaultId = activeVaultId;

/**
 * Merge a device into a vault's stored roster. Used by the enroll host to add a joiner it has
 * just admitted, so the write does not depend on the vault window still being open.
 *
 * A CRDT union, so it never revokes an existing device, and idempotent with the same write from
 * the UI: the entry is identical and the merge is order-independent.
 */
export async function addToLocalRoster(vaultId: string, added: RosterPayload): Promise<void> {
	const key = syncKeyFor(GROUP_KEY, vaultId);
	const wrote = await withSyncGroupLock(async () => {
		const group = await desktopStorage.getMeta<GroupConfig>(key);
		if (!group) return false; // no group to add to; the invite was for a vault that has since gone
		if (!added.devices.every((device) => mayEnroll(group.roster, device))) return false;
		await desktopStorage.setMeta(key, { ...group, roster: mergeRosters(group.roster, added) });
		return true;
	});
	if (wrote) emit({ kind: "roster" });
}

/** Each browser's link, by the device key it syncs as, learned when it passes sync's check over the
 * link. A browser can be removed while it's offline, so this has to outlast the connection. */
const LINK_KEYS = "link.keys";
type LinkKeys = Record<string, { linkKey: string; deviceId: string }>;

async function recordLinkKey(vaultId: string, devicePub: string, linkKey: string): Promise<void> {
	const group = await desktopStorage.getMeta<GroupConfig>(syncKeyFor(GROUP_KEY, vaultId));
	const device = group?.roster.devices.find((d) => d.publicKey === devicePub);
	if (!device) return;
	const key = syncKeyFor(LINK_KEYS, vaultId);
	const held = (await desktopStorage.getMeta<LinkKeys>(key)) ?? {};
	const known = held[devicePub];
	if (known?.linkKey === linkKey && known.deviceId === device.id) return;
	await desktopStorage.setMeta(key, { ...held, [devicePub]: { linkKey, deviceId: device.id } });
	// Settings lists a browser that syncs with the other devices, not with the linked browsers.
	emit({ kind: "roster" });
}

/** The link keys of browsers that are sync devices of the open vault. */
export async function syncingLinkKeys(): Promise<string[]> {
	const vaultId = await activeVaultId();
	if (!vaultId) return [];
	const held = await desktopStorage.getMeta<LinkKeys>(syncKeyFor(LINK_KEYS, vaultId));
	const group = await desktopStorage.getMeta<GroupConfig>(syncKeyFor(GROUP_KEY, vaultId));
	if (!held || !group) return [];
	const active = new Set(activeDevices(group.roster).map((d) => `${d.id} ${d.publicKey}`));
	return Object.entries(held)
		.filter(([devicePub, { deviceId }]) => active.has(`${deviceId} ${devicePub}`))
		.map(([, { linkKey }]) => linkKey);
}

/**
 * End the link of every browser this vault's group has removed, so it can't keep filling from a
 * vault it no longer syncs with. Only a tombstone counts: a device merely missing from the roster
 * may be from a group this vault has left. A link that couldn't be ended stays recorded for next
 * time. See docs/desktop-link-onboarding.md.
 */
export async function endRemovedLinks(vaultId: string): Promise<void> {
	const key = syncKeyFor(LINK_KEYS, vaultId);
	const held = await desktopStorage.getMeta<LinkKeys>(key);
	if (!held) return;
	const group = await desktopStorage.getMeta<GroupConfig>(syncKeyFor(GROUP_KEY, vaultId));
	if (!group) return;
	const removed = new Set(group.roster.revoked.map((t) => t.id));
	const active = new Set(activeDevices(group.roster).map((d) => d.publicKey));
	const left = { ...held };
	for (const [devicePub, { linkKey, deviceId }] of Object.entries(held)) {
		if (!removed.has(deviceId) || active.has(devicePub)) continue;
		try {
			await endLink(linkKey, vaultId);
			delete left[devicePub];
		} catch (e) {
			report(`sync: could not end a removed browser's link (${(e as Error).message})`);
		}
	}
	if (Object.keys(left).length === Object.keys(held).length) return;
	await desktopStorage.setMeta(key, left);
	emit({ kind: "roster" });
}

/** The open vault's roster changed here, in Settings rather than through a peer. */
export async function rosterChangedHere(): Promise<void> {
	const vaultId = await syncTargetVaultId();
	if (vaultId) await endRemovedLinks(vaultId);
}

let clockCache: { vaultId: string; clock: Promise<HybridClock> } | null = null;

function getClock(vaultId: string): Promise<HybridClock> {
	if (clockCache?.vaultId !== vaultId) {
		clockCache = {
			vaultId,
			clock: (async () => {
				const ns = (k: string) => syncKeyFor(k, vaultId);
				const id = await ensureDeviceId(
					(k) => desktopStorage.getMeta<string>(ns(k)),
					(k, v) => desktopStorage.setMeta<string>(ns(k), v),
				);
				return makeClock(id);
			})(),
		};
	}
	return clockCache.clock;
}

/**
 * The reader/writer of the on-disk entries format for ONE vault, so a remote merge writes
 * exactly what a local edit does, into the file it read from.
 *
 * Pinned to `vaultId` rather than re-resolving the active vault per call, so a vault switch
 * between a merge's read and its write cannot move the target mid-flight.
 */
function makeBlobStore(vaultId: string) {
	const pinned: StorageAdapter = {
		...desktopStorage,
		// Ignore any id the caller omits AND any it passes: this store serves one vault.
		writeVaultBlob: async (blob) => desktopStorage.writeVaultBlob(blob, vaultId),
	};
	return createEntriesBlobStore({
		crypto: desktopCrypto,
		storage: pinned,
		readDecodedBlob: async () => ({
			blob: decodeVaultBlob(await desktopStorage.readVaultBlob(vaultId)),
		}),
		// The backstop behind the pinning above: merges are the one writer that can be holding a
		// key belonging to a different vault, because the VEK is process-global.
		verifyVekBeforeWrite: true,
	});
}

/**
 * The live sessions: one over the relay, reaching phones and browsers anywhere, and one over the
 * native link, reaching browsers on this machine.
 *
 * Two sessions rather than one combined source, because they are genuinely different transports
 * with different failure modes, and a relay outage should not take the local pipe down with it.
 * They need no coordination beyond what is already here: both merge through the same serialised
 * chain below, so a browser's payload and a phone's cannot interleave their read-modify-write of
 * one blob.
 */
let rosterSessions: MeshSession[] = [];
/** Attachment bytes, beside entry sync: WebRTC (direct or TURN) and the browser link only, never
 * the signalling relay (see @core/sync/transport/blob-sync). Bound to the same vault as the sessions. */
let blobSession: BlobSyncSession | null = null;
/** The vault the live sessions sync. Null when nothing is running. */
let sessionVaultId: string | null = null;

// The attachment rows ask why a file hasn't arrived; only this vault's session can say.
answerBlobStatus(async (vaultId, hashes) =>
	blobSession && sessionVaultId === vaultId ? blobSession.status(hashes) : {},
);
/** Bumped on every teardown or retarget. A merge captures it on entry and refuses to write if
 * it has moved, so an apply that began before a vault switch cannot land after it. */
let sessionGen = 0;
/** Serialises merges, so two applies cannot interleave their read-modify-write of one blob. */
let applyInFlight: Promise<unknown> = Promise.resolve();
/** Entry versions refused at merge, per vault, shared by P2P and the mailbox. Cleared whenever
 * sync stops, so a refusal that came of a transient state can't outlive the unlock it happened in. */
const refusedByVault = new Map<string, Set<string>>();
/** Peers rebroadcast every few seconds; stamp "last synced" at most every 30s. */
let lastSyncStampAt = 0;

async function startRoster(): Promise<void> {
	const vaultId = await activeVaultId();
	if (!vaultId) return;
	const groupMetaKey = syncKeyFor(GROUP_KEY, vaultId);
	const group = await desktopStorage.getMeta<GroupConfig>(groupMetaKey);
	if (!group?.groupKey) return; // not enrolled in a group yet
	const admission = admissionStore(desktopStorage, (k) => syncKeyFor(k, vaultId));

	const { privateKey, publicKey } = await deviceKeypair();
	const relay = relayOrDefault(await desktopStorage.getMeta<string>(RELAY_KEY));
	const iceUrl = (await desktopStorage.getMeta<string>(ICE_KEY)) ?? "";

	for (const session of rosterSessions) session.stop();
	rosterSessions = [];
	blobSession?.stop();
	blobSession = null;
	// Everything below is pinned to THIS vaultId for the life of the session. A retarget stops
	// the session and bumps the gen rather than letting a running one follow the active vault.
	const blobStore = makeBlobStore(vaultId);
	const gen = sessionGen;
	const rejected = refusedFor(vaultId);
	sessionVaultId = vaultId;

	const common = {
		relayUrl: relay,
		iceUrl,
		groupKeyB64: group.groupKey,
		devicePrivB64: privateKey,
		devicePubB64: publicKey,
		roster: group.roster,
		wasm: desktopSyncCrypto,
		report,
		fetchLocalRoster: async () => {
			const g = await desktopStorage.getMeta<GroupConfig>(groupMetaKey);
			return g ? encodeRoster(g.roster) : "";
		},
		pushRemoteRoster: async (rosterJson) => {
			const wrote = await withSyncGroupLock(async () => {
				const g = await desktopStorage.getMeta<GroupConfig>(groupMetaKey);
				if (!g) return false;
				await desktopStorage.setMeta(groupMetaKey, {
					...g,
					roster: mergeRemoteRoster(g.roster, decodeRoster(rosterJson)),
				});
				return true;
			});
			if (!wrote) return;
			emit({ kind: "roster" });
			await endRemovedLinks(vaultId).catch(() => {});
		},
		fetchAdmission: () => admission.state(),
		pushWaiting: async (json) => {
			// Heard by a session since torn down or retargeted: keep nothing it heard.
			if (gen !== sessionGen) return { kept: [], full: [] };
			const added = WaitingListSchema.parse(JSON.parse(json));
			const kept = await withSyncGroupLock(() => admission.addWaiting(added));
			emit({ kind: "roster" });
			return kept;
		},
		isDeclined: (publicKey) => admission.isDeclined(publicKey),
		hearingLog: admission.hearingLog,
		fetchLocalPayload: async () => encodeEntriesPayload(await blobStore.readEntriesPayload()),
		pushRemotePayload: async (json) => {
			// Queue behind any merge already running: applyRemotePayload is a read-modify-write
			// of the whole blob, so two in parallel would race and the loser's edits vanish.
			await queueApply(async () => {
				// This merge's session was torn down or retargeted while it waited. Its blobStore
				// still points at the old vault and the global VEK may now be another vault's, so
				// writing here is precisely the corruption described at the top of this file. Drop
				// it: the peer rebroadcasts, and the new session merges it against the right vault.
				if (gen !== sessionGen) {
					report("sync: dropped a merge for a vault we've since left");
					return;
				}
				const port = createVaultSyncPort({
					store: blobStore,
					crypto: desktopCrypto,
					witnessRemote: async (stamps) => {
						const clock = await getClock(vaultId);
						for (const hlc of stamps) clock.witness(hlc);
					},
					// Refresh the open list with the peer's edits, rather than leaving the window
					// showing entries the file no longer matches.
					onChanged: notifyExternalChange,
				});
				await applyRemotePayload(port, decodeEntriesPayload(json), { rejected });
				// The merge may name attachments this device lacks.
				blobSession?.poke();

				// Every reconcile, changed or not, means "up to date with a peer".
				const at = Date.now();
				if (at - lastSyncStampAt >= 30_000) {
					lastSyncStampAt = at;
					await desktopStorage.setMeta(syncKeyFor(SYNC_LAST_SYNCED_KEY, vaultId), at);
					emit({ kind: "synced", at });
				}
			});
		},
	} satisfies Parameters<typeof startRosterSync>[0];

	await loadLinkDevices();
	void endRemovedLinks(vaultId).catch(() => {});
	rosterSessions = [
		// A browser on this machine syncs over the link only, never the relay.
		await startRosterSync({ ...common, skipPeer: onTheLink }),
		// Browsers paired to this app, over the pipe they already have. Started second so a relay
		// failure does not cost the local peers, which are the ones that work offline.
		await startRosterSync({
			...common,
			peerSource: linkPeerSource,
			onAuthenticated: (pub, linkKey) => {
				recordLinkDevice(pub);
				pinLink(linkKey, vaultId);
				void recordLinkKey(vaultId, pub, linkKey).catch(() => {});
			},
		}),
	];
	if (gen !== sessionGen) return; // torn down while the sessions started
	// Its own failure, reported: entry sync carries on without it.
	try {
		blobSession = await startBlobSync({
			...common,
			blobs: desktopFiles.forVault(vaultId).blobs,
			wanted: async () => wantedFromPayload(await blobStore.readEntriesPayload()),
			localSources: [linkBlobSource],
			skipPeer: onTheLink,
			onReceived: blobArrived,
		});
	} catch (e) {
		report(`file sync error: ${(e as Error).message}`);
	}
}

/** A start in progress. `rosterSessions` is only filled at the end of one, so without this two
 * callers in quick succession each started a full set, and the first set ran on unowned. */
let starting: Promise<void> | null = null;

/** Start ongoing sync if it is not running and this vault is in a group. */
export function maybeStartRosterSync(): Promise<void> {
	if (rosterSessions.length > 0) return Promise.resolve();
	starting ??= startRoster()
		.catch((e) => report(`sync error: ${(e as Error).message}`))
		.finally(() => {
			starting = null;
		});
	return starting;
}

/**
 * "Sync now": what an unlock does, without the lock. Every peer is dropped and found again. A start
 * still under way is let finish first, so its sessions are the ones replaced rather than kept.
 */
export async function restartRosterSync(): Promise<void> {
	if (await desktopCrypto.isLocked()) throw new Error("the vault is locked");
	await starting;
	stopRosterSync();
	await maybeStartRosterSync();
}

export function stopRosterSync(): void {
	for (const session of rosterSessions) session.stop();
	rosterSessions = [];
	blobSession?.stop();
	blobSession = null;
	sessionVaultId = null;
	refusedByVault.clear();
	// Invalidate any merge still queued: it captured the old gen and must not write.
	sessionGen++;
}

/** Run `apply` after the earlier merges, P2P's and the mailbox's alike. A failed merge still
 * reaches its caller, and the ones queued after it still run. */
export function queueApply<T>(apply: () => Promise<T>): Promise<T> {
	const run = applyInFlight.then(apply);
	applyInFlight = run.catch(() => {});
	return run;
}

/** The vault's refused entry versions, shared by P2P and the mailbox. */
export function refusedFor(vaultId: string): Set<string> {
	let refused = refusedByVault.get(vaultId);
	if (!refused) {
		refused = new Set<string>();
		refusedByVault.set(vaultId, refused);
	}
	return refused;
}

/** The pieces the mailbox's vault port needs, over the same stores P2P merges into, pinned to
 * `vaultId` as a P2P session is. */
export function mailboxVaultDeps(vaultId: string): {
	sync: VaultSyncPort;
	readEntries(): Promise<EntriesPayload>;
	readRoster(): Promise<RosterPayload>;
	readWaiting(): Promise<string[]>;
	writeRoster(roster: RosterPayload): Promise<void>;
	verifyRoster(rosterJson: string, keepWaiting: boolean): Promise<string | null>;
} {
	const admission = admissionStore(desktopStorage, (k) => syncKeyFor(k, vaultId));
	const store = makeBlobStore(vaultId);
	const groupMetaKey = syncKeyFor(GROUP_KEY, vaultId);
	// Never an empty roster: reconciling against one would remove every other member.
	const readRoster = async () => {
		const group = await desktopStorage.getMeta<GroupConfig>(groupMetaKey);
		if (!group?.groupKey) throw new Error("no sync group for this vault");
		return group.roster;
	};
	return {
		sync: createVaultSyncPort({
			store,
			crypto: desktopCrypto,
			witnessRemote: async (stamps) => {
				const clock = await getClock(vaultId);
				for (const hlc of stamps) clock.witness(hlc);
			},
			onChanged: notifyExternalChange,
		}),
		readEntries: () => store.readEntriesPayload(),
		readRoster,
		readWaiting: async () =>
			waitingSigKeys(liveWaiting(await admission.waiting(), await readRoster())),
		// Merged again into what is stored now, as P2P's roster push does.
		async writeRoster(roster) {
			const wrote = await withSyncGroupLock(async () => {
				const group = await desktopStorage.getMeta<GroupConfig>(groupMetaKey);
				if (!group) return false;
				await desktopStorage.setMeta(groupMetaKey, {
					...group,
					roster: mergeRemoteRoster(group.roster, roster),
				});
				return true;
			});
			if (wrote) emit({ kind: "roster" });
		},
		async verifyRoster(rosterJson, keepWaiting) {
			const local = await readRoster();
			const judged = await judgeRosterEnvelope(
				{ roster: local, wasm: desktopSyncCrypto, fetchAdmission: () => admission.state() },
				rosterJson,
				local,
			);
			if (keepWaiting && judged && judged.waiting.length > 0) {
				const waiting = judged.waiting;
				await withSyncGroupLock(() => admission.addWaiting(waiting));
				emit({ kind: "roster" });
			}
			return judged?.roster ?? null;
		},
	};
}

/**
 * Point sync at a different vault, or none. Stops the live session, invalidates queued merges,
 * and waits for any in-flight one to settle, so the caller can record the new active vault
 * knowing nothing is still writing against the old one.
 *
 * Called BEFORE the new active id is persisted. Ordering matters: a merge that resolves the
 * active vault after the id moved but while the old session still runs is exactly how a write
 * lands in the wrong vault's file.
 */
export async function retargetActiveVault(next: string | null): Promise<void> {
	if (sessionVaultId === next) return;
	stopRosterSync();
	// Drain. The write side is gen-gated, but let it settle so we do not return while a merge is
	// still touching the vault we are leaving.
	await applyInFlight.catch(() => {});
	// The next getClock re-seeds from the new vault's own device id rather than carrying the old.
	clockCache = null;
}

/**
 * Tie ongoing sync to the lock state: run while unlocked and enrolled, stop on lock. Call once
 * at boot; returns an unsubscribe.
 */
export function initRosterSync(): () => void {
	const unlocked = () => {
		void publishSyncIdentity();
		void maybeStartRosterSync();
	};
	const off = onVaultStateChange((locked) => {
		if (locked) stopRosterSync();
		else unlocked();
	});
	// A window that opens onto a vault already unlocked sees no unlock event: the key lives in the
	// Rust process, which outlives the window. On Wayland every reopen is this case, because
	// closing destroys the window (lifetime.rs).
	void desktopCrypto
		.isLocked()
		.then((locked) => {
			if (!locked) unlocked();
		})
		.catch(() => {});
	return off;
}

/**
 * Drop this device's group membership, for a vault being replaced. The identity keys go with it,
 * in ../sync/transport's resetSyncState, which is the only caller.
 *
 * The relay and ICE endpoints are device-global rather than per-vault, so they are cleared flat.
 * `sync.group` and `sync.deviceId` are namespaced per vault and belong to vaults that still
 * exist, so they are left where they are; a newly created vault has none of its own yet.
 */
export async function clearGroupState(): Promise<void> {
	clockCache = null;
	await Promise.all([desktopStorage.removeMeta(RELAY_KEY), desktopStorage.removeMeta(ICE_KEY)]);
}
