// The sync groups a vault left by rotating its key, so a device still in one can tell a code from
// the same vault. See docs/vault-key-rotation.md.

import { sha256Hex } from "../util/hash";
import type { SyncedSettings } from "./entries-payload";
import type { Hlc } from "./hlc";

export const FORMER_GROUPS_KEY = "vault.formerGroups";

const KEEP = 16;

export async function groupFingerprint(groupKeyB64: string): Promise<string> {
	return (await sha256Hex(`bramble/former-group/v1\n${groupKeyB64}`)).slice(0, 32);
}

/** Oldest first; none for anything malformed. */
export function formerGroups(settings: SyncedSettings | undefined): string[] {
	const value = settings?.[FORMER_GROUPS_KEY]?.value;
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export function withFormerGroup(
	settings: SyncedSettings | undefined,
	fingerprint: string,
	hlc: Hlc,
): SyncedSettings {
	const kept = formerGroups(settings).filter((f) => f !== fingerprint);
	return {
		...settings,
		[FORMER_GROUPS_KEY]: { hlc, value: [...kept, fingerprint].slice(-KEEP) },
	};
}

export function sameVault(was: readonly string[] | undefined, ours: Iterable<string>): boolean {
	const held = new Set(ours);
	return (was ?? []).some((f) => held.has(f));
}
