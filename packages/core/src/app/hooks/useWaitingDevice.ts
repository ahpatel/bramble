import { useEffect, useState } from "react";
import { usePlatform } from "../../context/PlatformContext";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import {
	admissionStore,
	cardDevice,
	unproven,
	type WaitingDevice,
} from "../../sync/admission-store";
import type { RosterPayload } from "../../sync/roster";

/** The waiting device the card names, and whether this device has its key, so the card offers a
 * review rather than the master password; or this device, which the others can't tell was added. */
export type CardWaiting = { device: WaitingDevice; keyed: boolean } | { self: true };

/**
 * The device the vault list's card names (see cardDevice), else this one when it is unproven. Read
 * again whenever the roster, the key or the waiting list changes. See
 * docs/p2p-sync-revocation-hardening.md, "Group admission key".
 */
export function useWaitingDevice(): CardWaiting | null {
	const { storage, shell } = usePlatform();
	const { syncKey } = useVaultRegistry();
	const [newest, setNewest] = useState<CardWaiting | null>(null);
	useEffect(() => {
		let live = true;
		const read = () => {
			const store = admissionStore(storage, syncKey);
			void Promise.all([
				store.waiting(),
				store.state(),
				storage.getMeta<{ roster: RosterPayload }>(syncKey("sync.group")),
			])
				.then(async ([list, state, group]) => {
					const device = group ? cardDevice(list, group.roster, state) : null;
					if (!group || device) {
						if (live) setNewest(device && { device, keyed: state !== null });
						return;
					}
					// Asked only in a group: it makes a key on a device that has none.
					const pub = state === null ? await shell.syncDevicePublicKey().catch(() => null) : null;
					if (live) setNewest(pub && unproven(group.roster, state, pub) ? { self: true } : null);
				})
				.catch(() => {});
		};
		read();
		const offEvent = shell.onSyncEvent?.((e) => {
			if (e.kind === "roster" || e.kind === "joined" || e.kind === "enrolled") read();
		});
		const offMeta = ["sync.waiting", "sync.introduced", "sync.admission", "sync.group"].map((k) =>
			storage.subscribeMeta?.(syncKey(k), read),
		);
		return () => {
			live = false;
			offEvent?.();
			for (const off of offMeta) off?.();
		};
	}, [storage, shell, syncKey]);
	return newest;
}
