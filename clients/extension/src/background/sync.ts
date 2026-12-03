/// <reference types="chrome" />

// Sync wiring in the background. Enrollment forwards to the offscreen (which owns
// the channel + wasm) with the device key injected. Ongoing sync is background-
// driven: started on unlock, it runs the offscreen roster-sync host continuously
// and serves it the local payload + applies peers' payloads here (the background
// has storage; the offscreen does not). See docs/p2p-sync.md.

import {
	applyRemotePayload,
	type CombineCrypto,
	combinePayload,
	decodeEntriesPayload,
	decodeRoster,
	type EntriesPayload,
	emptyEntriesPayload,
	encodeEntriesPayload,
	encodeRoster,
	hasSignedEntry,
	keepOpenable,
	mergeEntriesPayload,
	mergeRemoteRoster,
	SYNC_LAST_SYNCED_KEY,
	type VaultSyncPort,
} from "@core/sync";
import { admissionStore, WaitingListSchema, type WaitingResult } from "@core/sync/admission-store";
import { blobArrived } from "@core/sync/blob-arrivals";
import { withSyncGroupLock } from "@core/sync/group-lock";
import { syncKeyFor } from "@core/sync/sync-keys";
import { withVaultWriteLock } from "@core/vault/write-lock";
import { encodeVaultBlob, type VaultBlob } from "@core/vault-format";
import { api } from "../platform-api";
import { OPENED_VAULT_KEY } from "../session-keys";
import { extensionStorage } from "../storage";
import {
	AdmissionPubkeyMsgSchema,
	AdmissionSignEntryMsgSchema,
	ApplyRemoteMsgSchema,
	ApplyRosterMsgSchema,
	BlobStatusMsgSchema,
	IsDeclinedMsgSchema,
	PushWaitingMsgSchema,
	RosterSignEntryMsgSchema,
	type RosterSyncMsg,
	SaveHearingsMsgSchema,
	type SyncEventMsg,
	SyncVaultMsgSchema,
} from "../sync/messages";
import {
	type DeviceKeypair,
	getStoredGroup,
	getStoredIceUrl,
	getStoredKeypair,
	getStoredRelay,
	getStoredSigningKey,
	resolveSyncVault,
	type SigningKeypair,
	type SyncVaultCtx,
	storeGroup,
	storeKeypair,
	storeSigningKey,
} from "../sync/sync-config";
import {
	blobLinkUp,
	closeBlobLink,
	closeSyncLink,
	desktopLinkProven,
	desktopSyncKey,
	openBlobLink,
	openSyncLink,
	sendBlobFrame,
	sendSyncFrame,
	setEnrollFrameSink,
} from "./desktop-link";
import { keepEventPageAlive, releaseEventPage } from "./event-page-keepalive";
import { sendToOffscreen, setInProcessSyncBridge, useOffscreenDoc } from "./offscreen-client";
import { extensionOnly, type MessageEnvelope, on } from "./router";
import { witnessStamps } from "./sync-clock";
import {
	base64ToBytes,
	broadcastVaultChanged,
	bytesToBase64,
	readAndDecodeVault,
	writeVault,
} from "./vault-io";
import * as vekStore from "./vek-store";

// Mirror sync status into the background console too, so it's visible in the easy-to-reach
// service-worker console (Chrome) - the offscreen broadcasts SYNC_STATUS here. On Firefox the host
// runs in this same event page, so reportSyncStatus already logs there. Diagnostic only; doesn't
// consume the message (the popup panel still receives it).
api.runtime.onMessage.addListener((msg: { type?: string; payload?: { status?: string } }) => {
	if (msg?.type === "SYNC_STATUS") console.log("[bramble:sync]", msg.payload?.status ?? "");
	return false;
});

// --- enrollment (forwarded to the offscreen) ---

on(
	"SYNC_DISCONNECT",
	extensionOnly(async () => {
		// Enroll/sync is ending; let the Firefox event page suspend again.
		releaseEventPage();
		// Through stopSync, so a group the vault joins next can start sync again.
		await stopSync();
		return { ok: true };
	}),
);

on(
	"SYNC_ENROLL_STOP",
	extensionOnly((message) => {
		// Only the invite is ending. The keepalive was taken for the enroll, so give it back;
		// ongoing sync takes its own (via the alarm) and is unaffected.
		releaseEventPage();
		return sendToOffscreen(message);
	}),
);

// Per-vault sync identity: which vault this device is enrolling/syncing (the active one).
async function requireSyncVault(): Promise<SyncVaultCtx> {
	const ctx = await resolveSyncVault();
	if (!ctx) throw new Error("no active vault");
	return ctx;
}

// Device identity lives here (chrome.storage); the offscreen only generates the keypair. Keyed
// to the active vault so each vault gets its own device identity in its own group.
on(
	"SYNC_DEVICE_PUBKEY",
	extensionOnly(async () => {
		const ctx = await requireSyncVault();
		let kp = await getStoredKeypair(ctx);
		if (!kp) {
			// In a group, the key existed: a new one would be a stranger to every peer.
			if (await getStoredGroup(ctx))
				return { ok: false, error: "this device's sync key can't be read" };
			const res = await sendToOffscreen({ type: "SYNC_GENERATE_KEYPAIR" });
			if (!res.ok || !res.data)
				return { ok: false, error: res.error ?? "keypair generation failed" };
			kp = res.data as DeviceKeypair;
			await storeKeypair(kp, ctx);
		}
		return { ok: true, data: kp.publicKey };
	}),
);

const withDeviceKey = async (message: {
	type: string;
	payload?: Record<string, unknown>;
}): Promise<MessageEnvelope> => {
	const ctx = await requireSyncVault();
	const kp = await getStoredKeypair(ctx);
	if (!kp) return { ok: false, error: "no device key — create a group first" };
	// The inviter ships ITS vault's VEK in the bundle; take it from the per-vault map (the scratch
	// slot can't be trusted to export the right one) and refuse if the vault is locked. The joiner
	// doesn't need it (it adopts bundle.vek). See docs/multiple-vaults.md "Enrollment".
	let vekB64: string | undefined;
	if (message.type === "SYNC_ENROLL_INVITE") {
		vekB64 = vekStore.getVek(ctx.vaultId) ?? undefined;
		if (vekB64 === undefined) return { ok: false, error: "unlock this vault first" };
	}
	// Starting an enroll (invite or join): keep Firefox's event page awake so the inviter doesn't
	// suspend while waiting for the joiner's ack (and drop it). No-op on Chrome (persistent offscreen).
	keepEventPageAlive(syncHostSuspends);
	return sendToOffscreen({
		...message,
		payload: {
			...message.payload,
			devicePrivB64: kp.privateKey,
			// The public half too: the inviter needs its own static key to derive the pairing SAS,
			// and it can't recover it from the private key. Harmless on the join path.
			devicePubB64: kp.publicKey,
			...(vekB64 ? { vekB64 } : {}),
			// The inviting vault, so the host adds the joiner to this vault's roster and no other.
			...(message.type === "SYNC_ENROLL_INVITE" ? { vaultId: ctx.vaultId } : {}),
		},
	});
};
on("SYNC_ENROLL_INVITE", extensionOnly(withDeviceKey));
on("SYNC_ENROLL_JOIN", extensionOnly(withDeviceKey));

// The user's answer to the pairing prompt, and a read-back for a popup that was closed and
// reopened while the host was still holding a joiner. Pure forwarding: the pending approval
// lives with the enrollment session in the offscreen.
on(
	"SYNC_ENROLL_APPROVE",
	extensionOnly((message) => sendToOffscreen(message)),
);
on(
	"SYNC_ENROLL_PENDING",
	extensionOnly((message) => sendToOffscreen(message)),
);

// Ed25519 roster-signing identity (Item A). The key is generated in the offscreen (has the wasm)
// and persisted here (has chrome.storage), mirroring the Noise keypair. See docs/p2p-sync-revocation-hardening.md.
on(
	"SYNC_SIGNING_PUBKEY",
	extensionOnly(async () => {
		const ctx = await requireSyncVault();
		let kp = await getStoredSigningKey(ctx);
		if (!kp) {
			// A signed entry of ours means a key existed. Unsigned ones predate signing, and minting
			// here is how ensureOwnEntrySigned backfills them.
			const group = await getStoredGroup(ctx);
			if (group) {
				const pub = (await getStoredKeypair(ctx))?.publicKey;
				if (!pub || hasSignedEntry([group.roster], pub))
					return { ok: false, error: "this device's signing key can't be read" };
			}
			const res = await sendToOffscreen({ type: "SYNC_GENERATE_SIGNING_KEY" });
			if (!res.ok || !res.data)
				return { ok: false, error: res.error ?? "signing key generation failed" };
			kp = res.data as SigningKeypair;
			await storeSigningKey(kp, ctx);
		}
		return { ok: true, data: kp.publicKey };
	}),
);
on(
	"SYNC_SIGN_ENTRY",
	extensionOnly(async (message) => {
		const kp = await getStoredSigningKey(await requireSyncVault());
		if (!kp) return { ok: false, error: "no signing key — create or join a group first" };
		const { canonical } = RosterSignEntryMsgSchema.parse(message.payload);
		return sendToOffscreen({
			type: "SYNC_ROSTER_SIGN",
			payload: { secretB64: kp.secretKey, message: canonical },
		});
	}),
);

// Password-authority admission (Item A rogue-injection close): the admission key is derived in the
// offscreen (has the wasm) from the re-entered master password + the device's password-slot salt,
// and is NEVER persisted — unlike the Ed25519 signing key above. The background only forwards.
on(
	"SYNC_ADMISSION_PUBKEY",
	extensionOnly(async (message) => {
		const { password, saltB64 } = AdmissionPubkeyMsgSchema.parse(message.payload);
		return sendToOffscreen({
			type: "SYNC_ROSTER_ADMISSION_PUBKEY",
			payload: { password, saltB64 },
		});
	}),
);
on(
	"SYNC_ADMISSION_SIGN",
	extensionOnly(async (message) => {
		const { password, saltB64, canonical } = AdmissionSignEntryMsgSchema.parse(message.payload);
		return sendToOffscreen({
			type: "SYNC_ROSTER_ADMISSION_SIGN",
			payload: { password, saltB64, message: canonical },
		});
	}),
);

// --- ongoing sync (background-driven) ---

// Firefox has no persistent offscreen document; its background event page suspends when
// idle, which kills the relay-forward receive loop (the relay stores nothing, so a peer's
// broadcasts are lost while we're suspended). A repeating alarm wakes the event page so the
// background re-runs and reconnects, catching up on peers' changes. Chrome runs sync in the
// offscreen document (persistent), so it doesn't need this. See docs/firefox-port.md.
export const SYNC_KEEPALIVE_ALARM = "sync-keepalive";
const syncHostSuspends = !useOffscreenDoc;
// Guards against re-starting an already-running session within one event-page/SW lifetime
// (top-level resume, unlock, and the keepalive alarm can all fire in one lifetime). A fresh
// lifetime (after a suspend) resets it, so a woken event page reconnects.
let syncRunning = false;
/** The vault the running session serves; null when none. */
let syncVaultId: string | null = null;
let syncEpoch = 0;
let stopInFlight: Promise<void> = Promise.resolve();

/**
 * Why a start was abandoned, when the reason is that the vault session moved underneath it.
 *
 * These gates are correct but silent, and sync self-heals from a later blob write or keepalive
 * tick, so a genuine regression here would look like "sync is occasionally late" and be very hard
 * to place. Say so in the log instead. Deliberately NOT logged for the ordinary no-op cases (no
 * sync group, already running): those are the common path for anyone not using sync.
 */
function abandonStart(stage: string, startEpoch: number, vekEpoch: number): void {
	console.warn(
		`[bramble:bg] sync start abandoned at ${stage}: the vault session moved`,
		// Process-local counters only; no key material, vault id or roster data.
		{
			stopSuperseded: startEpoch !== syncEpoch,
			vekEpochStale: !vekStore.vekMutationIsCurrent(vekEpoch),
			activeVaultLocked: vekStore.activeVaultLocked(),
		},
	);
}

/** Start the roster-sync host if the active vault is enrolled. Caller ensures unlocked. */
export async function maybeStartSync(expectedVekEpoch?: number): Promise<void> {
	const requireActiveVek = expectedVekEpoch !== undefined;
	const vekEpoch = expectedVekEpoch ?? vekStore.vekMutationSnapshot();
	const startEpoch = syncEpoch;
	const sessionMoved = () =>
		startEpoch !== syncEpoch ||
		!vekStore.vekMutationIsCurrent(vekEpoch) ||
		(requireActiveVek && vekStore.activeVaultLocked());
	// A later unlock must not race an older asynchronous disconnect. Wait for the stop to reach
	// the host before a new roster session can be started.
	await stopInFlight;
	if (sessionMoved()) {
		abandonStart("the disconnect barrier", startEpoch, vekEpoch);
		return;
	}
	const ctx = await resolveSyncVault();
	if (!ctx) return; // this vault simply isn't enrolled; not a failure
	const opened = (await api.storage.session.get(OPENED_VAULT_KEY))[OPENED_VAULT_KEY];
	if (opened !== ctx.vaultId) return; // not loaded since unlock: never sync a vault that may not open
	if (sessionMoved()) {
		abandonStart("resolving the vault", startEpoch, vekEpoch);
		return;
	}
	const group = await getStoredGroup(ctx);
	const kp = await getStoredKeypair(ctx);
	if (!group || !kp) return; // no group or keypair yet; not a failure
	if (sessionMoved()) {
		abandonStart("reading the group", startEpoch, vekEpoch);
		return;
	}
	if (syncRunning && syncVaultId === ctx.vaultId) return;
	if (syncRunning) {
		// Still serving a vault the user left: stop it, then start over for this one.
		await stopSync({ keepVaultId: ctx.vaultId });
		return maybeStartSync(expectedVekEpoch);
	}
	syncRunning = true;
	syncVaultId = ctx.vaultId;
	if (syncHostSuspends) api.alarms.create(SYNC_KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
	const payload: RosterSyncMsg = {
		vaultId: ctx.vaultId,
		relayUrl: await getStoredRelay(),
		iceUrl: await getStoredIceUrl(),
		groupKeyB64: group.groupKey,
		roster: group.roster,
		devicePrivB64: kp.privateKey,
		devicePubB64: kp.publicKey,
	};
	if (sessionMoved()) {
		abandonStart("the final check before handing the roster to the host", startEpoch, vekEpoch);
		syncRunning = false;
		syncVaultId = null;
		return;
	}
	await sendToOffscreen({ type: "SYNC_ROSTER_SYNC", payload });
	// Hold the desktop link open for as long as sync runs, so the app's pushed frames have
	// somewhere to arrive. Failure is silent and expected: most browsers have no desktop app
	// paired, and the ones that do may not have it running.
	openBlobLink(
		(stream, frame) => {
			void sendToOffscreen({ type: "LINK_BLOB_FRAME", payload: { stream, frame } }).catch(() => {});
		},
		() => {
			void sendToOffscreen({ type: "LINK_BLOB_POKE" }).catch(() => {});
		},
	);
	void openSyncLink((frame) => {
		void sendToOffscreen({ type: "LINK_SYNC_FRAME", payload: { frame } }).catch(() => {});
	}).catch(() => {});
}

/** Stop sync. With `keepVaultId`, only roster sync for other vaults stops and a pairing is untouched. */
export async function stopSync({
	keepVaultId,
}: {
	keepVaultId?: string | null;
} = {}): Promise<void> {
	const stopEpoch = ++syncEpoch;
	syncRunning = false;
	syncVaultId = null;
	closeBlobLink();
	// The pipe must not outlive sync: it exists to carry sync, and holding it open would keep a
	// native host process alive for nothing.
	void closeSyncLink().catch(() => {});
	stopInFlight = (async () => {
		if (syncHostSuspends) await api.alarms.clear(SYNC_KEEPALIVE_ALARM);
		// If a newer stop superseded this one, it will deliver the disconnect instead.
		if (stopEpoch !== syncEpoch) return;
		const message =
			keepVaultId === undefined
				? { type: "SYNC_DISCONNECT" }
				: { type: "SYNC_ROSTER_STOP", payload: { keepVaultId } };
		await sendToOffscreen(message).catch(() => {});
	})();
	await stopInFlight;
}

/**
 * "Sync now": what an unlock does, without the lock. Every peer is dropped and found again; a
 * pairing in progress is left alone (a roster stop, not a disconnect).
 */
export async function restartSync(): Promise<void> {
	const vekEpoch = vekStore.vekMutationSnapshot();
	if (vekStore.activeVaultLocked()) throw new Error("the vault is locked");
	await stopSync({ keepVaultId: null });
	await maybeStartSync(vekEpoch);
}

on(
	"SYNC_RESTART",
	extensionOnly(async () => {
		await restartSync();
		return { ok: true };
	}),
);

/** The active vault moved: stop any roster session serving another vault, even one this worker didn't start. */
export function retargetSync(activeVaultId: string | null): void {
	if (syncRunning && syncVaultId === activeVaultId) return;
	void stopSync({ keepVaultId: activeVaultId });
}

// Read + decrypt the active vault's outer blob. Returns the blob (for its slots, carried
// forward on write) alongside the decrypted payload (empty for a fresh vault).
export async function readLocalState(
	ctx: SyncVaultCtx,
): Promise<{ blob: VaultBlob; payload: EntriesPayload }> {
	const blob = await readAndDecodeVault(ctx.vaultId);
	if (blob.entriesCiphertext.length === 0) return { blob, payload: emptyEntriesPayload() };
	const dec = await sendToOffscreen({
		type: "CRYPTO_DECRYPT_OUTER",
		vaultId: ctx.vaultId,
		payload: {
			iv: bytesToBase64(blob.entriesIv),
			ciphertext: bytesToBase64(blob.entriesCiphertext),
		},
	});
	if (!dec.ok || typeof dec.data !== "string") throw new Error(dec.error ?? "outer decrypt failed");
	return { blob, payload: decodeEntriesPayload(dec.data) };
}

/** Opening and sealing single entries in the offscreen host, under one vault's key. */
function offscreenEntryCrypto(vaultId: string): CombineCrypto {
	return {
		async decryptEntries(entries) {
			const res = await sendToOffscreen({
				type: "CRYPTO_DECRYPT_BATCH",
				vaultId,
				payload: { entries },
			});
			if (!res.ok || !Array.isArray(res.data)) throw new Error(res.error ?? "decrypt failed");
			return res.data as (string | null)[];
		},
		async encryptEntry(plaintextJson) {
			const res = await sendToOffscreen({
				type: "CRYPTO_ENCRYPT",
				vaultId,
				payload: { plaintextJson },
			});
			if (!res.ok || !res.data) throw new Error(res.error ?? "encrypt failed");
			return res.data as Awaited<ReturnType<CombineCrypto["encryptEntry"]>>;
		},
	};
}

// The host side of the merge seam: read/witness/re-seal happen here (storage + the
// offscreen's VEK); applyRemotePayload owns the order. readLocal runs before
// writeMerged, so the slots captured there are current.
export function makeVaultSyncPort(ctx: SyncVaultCtx): VaultSyncPort {
	let slots: VaultBlob["slots"] = [];
	const openable: VaultSyncPort["openable"] = async (entries) => {
		const res = await sendToOffscreen({
			type: "CRYPTO_CHECK_ENTRIES",
			vaultId: ctx.vaultId,
			payload: {
				entries: entries.map(({ ciphertext, iv, wrappedDek, dekIv }) => ({
					ciphertext,
					iv,
					wrappedDek,
					dekIv,
				})),
			},
		});
		if (!res.ok || !Array.isArray(res.data)) throw new Error(res.error ?? "entry check failed");
		return res.data as boolean[];
	};
	return {
		async readLocal() {
			const { blob, payload } = await readLocalState(ctx);
			slots = blob.slots;
			return payload;
		},
		witnessRemote: (stamps) => witnessStamps(stamps),
		async writeMerged(merged) {
			// Into what's on disk now, under the vault write lock: a view's or a corner-prompt save
			// can't land between this read and the write, and a merge loses nothing by being applied
			// again.
			await withVaultWriteLock(async () => {
				const current = await readLocalState(ctx);
				slots = current.blob.slots;
				const kept = await keepOpenable(merged, current.payload, openable);
				const enc = await sendToOffscreen({
					type: "CRYPTO_ENCRYPT_OUTER",
					vaultId: ctx.vaultId,
					payload: {
						plaintext: encodeEntriesPayload(mergeEntriesPayload(current.payload, kept)),
					},
				});
				if (!enc.ok || !enc.data) throw new Error(enc.error ?? "outer encrypt failed");
				const { iv, ciphertext } = enc.data as { iv: string; ciphertext: string };
				const newBlob = encodeVaultBlob({
					slots,
					entriesIv: base64ToBytes(iv),
					entriesCiphertext: base64ToBytes(ciphertext),
				});
				await writeVault(newBlob, ctx.vaultId);
			});
			await broadcastVaultChanged();
		},
		openable,
		combineSiblings: (payload, ids) =>
			combinePayload(payload, offscreenEntryCrypto(ctx.vaultId), ids),
	};
}

// The four storage round-trips the roster-sync host needs. Defined as plain
// functions so they can be both registered on the router (Chrome: the offscreen
// document messages the background) and handed to the in-process bridge (Firefox:
// the host runs in this event page). See offscreen-core SyncBridge.

/** The pinned vault, only while it is still the active one; null makes a stale session inert. */
async function pinnedCtx(vaultId: string): Promise<SyncVaultCtx | null> {
	const active = await resolveSyncVault();
	return active?.vaultId === vaultId ? active : null;
}

const EMPTY_ROSTER = encodeRoster({ devices: [], revoked: [] });

/** The pinned vault's current payload, to send to peers. */
async function syncLocalPayload(vaultId: string): Promise<string> {
	const ctx = await pinnedCtx(vaultId);
	if (!ctx) return encodeEntriesPayload(emptyEntriesPayload());
	const { payload } = await readLocalState(ctx);
	return encodeEntriesPayload(payload);
}

let lastSyncStampAt = 0;

/** One merge at a time per vault: the relay and desktop-link sessions both feed this. */
const applyChains = new Map<string, Promise<unknown>>();
/** Entry versions a vault refused at merge, so a peer's rebroadcast isn't re-checked every tick. */
const refusedByVault = new Map<string, Set<string>>();

/** The vault's refused versions, shared by P2P and the mailbox so neither re-checks the other's. */
export function refusedFor(vaultId: string): Set<string> {
	let refused = refusedByVault.get(vaultId);
	if (!refused) {
		refused = new Set<string>();
		refusedByVault.set(vaultId, refused);
	}
	return refused;
}

/** Run `apply` after the vault's earlier merges: P2P's and the mailbox's share one queue, so
 * neither's write can land between the other's read and write. */
export function queueApply<T>(vaultId: string, apply: () => Promise<T>): Promise<T> {
	const run = (applyChains.get(vaultId) ?? Promise.resolve()).then(apply);
	applyChains.set(
		vaultId,
		run.catch(() => {}),
	);
	return run;
}

/** A peer's payload arrived: merge into the pinned vault. Returns whether it changed. */
export async function syncApplyRemote(vaultId: string, payloadJson: string): Promise<boolean> {
	return queueApply(vaultId, () => applyRemoteNow(vaultId, payloadJson));
}

async function applyRemoteNow(vaultId: string, payloadJson: string): Promise<boolean> {
	const ctx = await pinnedCtx(vaultId);
	if (!ctx) return false;
	const remote = decodeEntriesPayload(payloadJson);
	const rejected = refusedFor(ctx.vaultId);
	const { changed } = await applyRemotePayload(makeVaultSyncPort(ctx), remote, { rejected });
	// Every reconcile (changed or no-op) means "we're up to date with a peer". Peers rebroadcast
	// every few seconds, so throttle the stamp to ~30s to avoid churn (each write wakes the Sync
	// UI via storage.onChanged). The UI live-reads this via subscribeMeta. Per-vault so each vault's
	// "last synced" is its own.
	const now = Date.now();
	if (now - lastSyncStampAt >= 30_000) {
		lastSyncStampAt = now;
		await extensionStorage.setMeta(syncKeyFor(SYNC_LAST_SYNCED_KEY, ctx.vaultId), now);
	}
	return changed;
}

/** The pinned vault's roster, to gossip alongside entries. */
export async function syncLocalRoster(vaultId: string): Promise<string> {
	const ctx = await pinnedCtx(vaultId);
	// Empty, not "": "" makes the host fall back to the device list it started with.
	if (!ctx) return EMPTY_ROSTER;
	const group = await getStoredGroup(ctx);
	return group ? encodeRoster(group.roster) : EMPTY_ROSTER;
}

/** A vault's group admission state and waiting list, where its sync group is kept. */
export const vaultAdmission = (vaultId: string) =>
	admissionStore(extensionStorage, (k) => syncKeyFor(k, vaultId));

/** New devices a vault's session could not let in yet: keep them, nudge the popup, and say which
 * were kept. */
export async function syncPushWaiting(
	vaultId: string,
	waitingJson: string,
): Promise<WaitingResult> {
	const added = WaitingListSchema.parse(JSON.parse(waitingJson));
	const kept = await withSyncGroupLock(() => vaultAdmission(vaultId).addWaiting(added));
	api.runtime
		.sendMessage({ type: "SYNC_EVENT", payload: { kind: "roster" } satisfies SyncEventMsg })
		.catch(() => {});
	return kept;
}

/** What a sync session heard, kept only while its vault is still the one syncing: after a lock, a
 * vault switch or Disconnect it keeps nothing. */
export async function sessionPushWaiting(
	vaultId: string,
	waitingJson: string,
): Promise<WaitingResult> {
	if (!(await pinnedCtx(vaultId))) return { kept: [], full: [] };
	return syncPushWaiting(vaultId, waitingJson);
}

/** Whether the user declined, in this vault, the device with this key. */
export const syncIsDeclined = (vaultId: string, publicKey: string): Promise<boolean> =>
	vaultAdmission(vaultId).isDeclined(publicKey);

/** When each device this vault heard out may be heard again, and keeping that. */
export const syncLoadHearings = (vaultId: string): Promise<unknown> =>
	vaultAdmission(vaultId).hearingLog.load();
export const syncSaveHearings = (vaultId: string, log: unknown): Promise<void> =>
	vaultAdmission(vaultId).hearingLog.save(log);

/** A peer's roster arrived: merge revocations/additions, persist, and nudge the popup. */
export async function syncApplyRoster(vaultId: string, rosterJson: string): Promise<void> {
	const ctx = await pinnedCtx(vaultId);
	if (!ctx) return;
	const wrote = await withSyncGroupLock(async () => {
		const group = await getStoredGroup(ctx);
		if (!group) return false;
		await storeGroup(
			{
				groupKey: group.groupKey,
				roster: mergeRemoteRoster(group.roster, decodeRoster(rosterJson)),
			},
			ctx,
		);
		return true;
	});
	if (!wrote) return;
	api.runtime
		.sendMessage({ type: "SYNC_EVENT", payload: { kind: "roster" } satisfies SyncEventMsg })
		.catch(() => {});
}

on(
	"SYNC_LOCAL_PAYLOAD",
	extensionOnly(async (message) => ({
		ok: true,
		data: await syncLocalPayload(SyncVaultMsgSchema.parse(message.payload).vaultId),
	})),
);
on(
	"SYNC_APPLY_REMOTE",
	extensionOnly(async (message) => {
		const { vaultId, payloadJson } = ApplyRemoteMsgSchema.parse(message.payload);
		return { ok: true, data: await syncApplyRemote(vaultId, payloadJson) };
	}),
);
on(
	"SYNC_LOCAL_ROSTER",
	extensionOnly(async (message) => ({
		ok: true,
		data: await syncLocalRoster(SyncVaultMsgSchema.parse(message.payload).vaultId),
	})),
);
on(
	"SYNC_APPLY_ROSTER",
	extensionOnly(async (message) => {
		const { vaultId, rosterJson } = ApplyRosterMsgSchema.parse(message.payload);
		await syncApplyRoster(vaultId, rosterJson);
		return { ok: true };
	}),
);
on(
	"SYNC_ADMISSION_STATE",
	extensionOnly(async (message) => ({
		ok: true,
		data: await vaultAdmission(SyncVaultMsgSchema.parse(message.payload).vaultId).state(),
	})),
);
on(
	"SYNC_PUSH_WAITING",
	extensionOnly(async (message) => {
		const { vaultId, waitingJson } = PushWaitingMsgSchema.parse(message.payload);
		return { ok: true, data: await sessionPushWaiting(vaultId, waitingJson) };
	}),
);
on(
	"SYNC_IS_DECLINED",
	extensionOnly(async (message) => {
		const { vaultId, publicKey } = IsDeclinedMsgSchema.parse(message.payload);
		return { ok: true, data: await syncIsDeclined(vaultId, publicKey) };
	}),
);
on(
	"SYNC_LOAD_HEARINGS",
	extensionOnly(async (message) => ({
		ok: true,
		data: await syncLoadHearings(SyncVaultMsgSchema.parse(message.payload).vaultId),
	})),
);
on(
	"SYNC_SAVE_HEARINGS",
	extensionOnly(async (message) => {
		const { vaultId, log } = SaveHearingsMsgSchema.parse(message.payload);
		await syncSaveHearings(vaultId, log);
		return { ok: true };
	}),
);

// The vault copy from the desktop app, which can arrive before any sync session exists.
setEnrollFrameSink((frame) => {
	void sendToOffscreen({ type: "LINK_SYNC_FRAME", payload: { frame, room: "enroll" } }).catch(
		() => {},
	);
});

// Firefox: no offscreen document, so the roster-sync host runs in this event page
// and calls these directly instead of round-tripping through runtime messaging.
setInProcessSyncBridge({
	fetchLocalPayload: syncLocalPayload,
	pushRemotePayload: (vaultId, payloadJson) => syncApplyRemote(vaultId, payloadJson).then(() => {}),
	fetchLocalRoster: syncLocalRoster,
	pushRemoteRoster: syncApplyRoster,
	fetchAdmission: (vaultId) => vaultAdmission(vaultId).state(),
	pushWaiting: sessionPushWaiting,
	isDeclined: syncIsDeclined,
	loadHearings: syncLoadHearings,
	saveHearings: syncSaveHearings,
	blobArrived,
	linkSend: sendSyncFrame,
	linkBlobSend: sendBlobFrame,
	linkBlobUp: async () => blobLinkUp(),
	linkDesktopSyncKey: () => desktopSyncKey(),
	linkAuthenticated: (vaultId) => void desktopLinkProven(vaultId).catch(() => {}),
});

// The attachment rows ask why a file hasn't arrived; the file session in the host knows.
on(
	"BLOB_STATUS",
	extensionOnly(async (message) =>
		sendToOffscreen({
			type: "BLOB_STATUS",
			payload: BlobStatusMsgSchema.parse({ ...message.payload, vaultId: message.vaultId }),
		}),
	),
);

// Chrome: the offscreen host reports a received attachment here.
on(
	"BLOB_ARRIVED",
	extensionOnly(async () => {
		blobArrived();
		return { ok: true };
	}),
);
