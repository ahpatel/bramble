/// <reference types="chrome" />

// Vault IO for the passkey provider: read every decrypted entry (to find passkeys
// for a get), and persist a freshly minted passkey (placement decided by the core
// planPasskeyPlacement). Mirrors corner-prompt's commit path: per-entry encrypt, hlc
// stamp, re-encrypt the outer payload, write or queue. See docs/passkey-provider.md.

import type {
	PasskeyAssertion,
	PasskeyPrfOutput,
	PasskeyRegistration,
} from "@core/adapters/crypto";
import type { Entry, EntryData, LoginEntryData } from "@core/hooks/useVault";
import { decodeEntriesPayload, heldVersions, nextCausal, nextVersion } from "@core/sync";
import { normalizeEntryData } from "@core/vault/entry-normalize";
import { stampedPlaintext } from "@core/vault/parts";
import { type PasskeyPlacement, withPasskey } from "@core/vault/passkey";
import type { EncryptedEntry } from "@core/vault-format";
import { addLoginEntry } from "./autofill-index";
import { sendToOffscreen } from "./offscreen-client";
import { requireActiveVaultId } from "./session";
import { nextStamp } from "./sync-clock";
import {
	broadcastVaultChanged,
	bytesToBase64,
	changeVaultEntries,
	readAndDecodeVault,
} from "./vault-io";

// Passkey crypto runs in the offscreen (the WASM core). The background reaches it via
// sendToOffscreen, NOT the UI-side extensionCrypto adapter (whose chrome.runtime
// messages don't loop back to the background's own listener). Both ops are pure (no VEK).
export async function passkeyMakeCredential(
	rpId: string,
	userVerified: boolean,
): Promise<PasskeyRegistration> {
	const res = await sendToOffscreen({
		type: "CRYPTO_PASSKEY_MAKE",
		payload: { rpId, userVerified },
	});
	if (!res.ok || !res.data) throw new Error(res.error ?? "passkey mint failed");
	return res.data as PasskeyRegistration;
}

export async function passkeyGetAssertion(
	rpId: string,
	privateKeyB64: string,
	alg: number,
	clientDataHashB64: string,
	userVerified: boolean,
): Promise<PasskeyAssertion> {
	const res = await sendToOffscreen({
		type: "CRYPTO_PASSKEY_GET",
		payload: { rpId, privateKeyB64, alg, clientDataHashB64, userVerified },
	});
	if (!res.ok || !res.data) throw new Error(res.error ?? "passkey assertion failed");
	return res.data as PasskeyAssertion;
}

export async function passkeyPrfEval(
	secretB64: string,
	firstB64: string,
	secondB64?: string,
): Promise<PasskeyPrfOutput> {
	const res = await sendToOffscreen({
		type: "CRYPTO_PASSKEY_PRF",
		payload: { secretB64, firstB64, secondB64 },
	});
	if (!res.ok || !res.data) throw new Error(res.error ?? "passkey PRF failed");
	return res.data as PasskeyPrfOutput;
}

/** Decrypt every vault entry, including login `passkeys[]`. Requires the vault unlocked. */
export async function loadDecryptedEntries(): Promise<Entry[]> {
	// The active vault: read ITS blob and tag every crypto op with it, so a passkey lookup or save
	// while the active vault isn't the primary can't cross the active VEK with the primary's blob.
	const vaultId = requireActiveVaultId();
	const blob = await readAndDecodeVault(vaultId);
	if (blob.entriesCiphertext.length === 0) return [];
	const outer = await sendToOffscreen({
		type: "CRYPTO_DECRYPT_OUTER",
		vaultId,
		payload: {
			iv: bytesToBase64(blob.entriesIv),
			ciphertext: bytesToBase64(blob.entriesCiphertext),
		},
	});
	if (!outer.ok || typeof outer.data !== "string") {
		throw new Error(`outer decrypt failed: ${outer.error ?? "no data"}`);
	}
	const entries: Entry[] = [];
	for (const enc of decodeEntriesPayload(outer.data).entries) {
		const dec = await sendToOffscreen({
			type: "CRYPTO_DECRYPT",
			vaultId,
			payload: {
				ciphertext: enc.ciphertext,
				iv: enc.iv,
				wrappedDek: enc.wrappedDek,
				dekIv: enc.dekIv,
			},
		});
		if (!dec.ok || typeof dec.data !== "string") continue;
		entries.push({ ...normalizeEntryData(JSON.parse(dec.data)), id: enc.id });
	}
	return entries;
}

async function encryptEntry(
	vaultId: string,
	plaintextJson: string,
): Promise<Omit<EncryptedEntry, "id" | "hlc">> {
	const resp = await sendToOffscreen({
		type: "CRYPTO_ENCRYPT",
		vaultId,
		payload: { plaintextJson },
	});
	if (!resp.ok || !resp.data) throw new Error(`encrypt entry failed: ${resp.error ?? "no data"}`);
	return resp.data as Omit<EncryptedEntry, "id" | "hlc">;
}

function hostname(u: string): string {
	try {
		return new URL(u).hostname;
	} catch {
		return u;
	}
}

/** Persist a passkey placement: append a new login, or rewrite an existing one's passkeys[]. */
export async function savePlacement(plan: PasskeyPlacement): Promise<void> {
	const vaultId = requireActiveVaultId();
	if (plan.kind === "create") {
		// The browser's provider refuses bramble.sh before placement, so a create here is a login.
		if (plan.data.type !== "login") throw new Error("only a login can be placed here");
		const id = globalThis.crypto.randomUUID();
		const hlc = await nextStamp();
		const data: LoginEntryData = plan.data;
		// Sealed inside the write lock: see corner-prompt's new login.
		await changeVaultEntries(vaultId, async (entries) => {
			const enc = await encryptEntry(vaultId, stampedPlaintext(id, data, undefined, hlc));
			return [...entries, { id, ...enc, hlc, ...nextCausal({ hlc, bases: [], held: [] }) }];
		});
		// Best-effort: surface the new login for autofill before the next rehydrate.
		await addLoginEntry({
			type: "login",
			id,
			hostnames: plan.data.urls.map(hostname).filter(Boolean),
			name: plan.data.name,
			username: plan.data.username,
			password: plan.data.password,
		});
	} else {
		await changeVaultEntries(vaultId, async (entries, payload) => {
			const next: EncryptedEntry[] = [];
			for (const e of entries) {
				if (e.id !== plan.entryId) {
					next.push(e);
					continue;
				}
				const dec = await sendToOffscreen({
					type: "CRYPTO_DECRYPT",
					vaultId,
					payload: {
						ciphertext: e.ciphertext,
						iv: e.iv,
						wrappedDek: e.wrappedDek,
						dekIv: e.dekIv,
					},
				});
				if (!dec.ok || typeof dec.data !== "string") {
					throw new Error(`decrypt entry failed: ${dec.error ?? "no data"}`);
				}
				const prev = JSON.parse(dec.data) as EntryData;
				const hlc = await nextStamp();
				const held = heldVersions(payload, e.id);
				const v = nextVersion({ hlc, bases: [e], held });
				// Added to the list as it is now: one that synced in since the plan stays.
				const passkeys = withPasskey((prev as LoginEntryData).passkeys, plan.passkey);
				const data = { ...prev, passkeys } as EntryData;
				const reenc = await encryptEntry(
					vaultId,
					stampedPlaintext(e.id, data, { data: prev, version: e }, v.hlc),
				);
				next.push({ id: e.id, ...reenc, hlc: v.hlc, ...v.causal });
			}
			return next;
		});
	}
	await broadcastVaultChanged();
}
