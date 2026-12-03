import { Trans } from "@lingui/react/macro";
import { Link2 } from "lucide-react";
import { useEffect, useState } from "react";
import { usePlatform } from "../../../../context/PlatformContext";
import { useFlag } from "../../../../hooks/useFlag";
import { useVault } from "../../../../hooks/useVault";
import { SasDisplay } from "../../../components/SasDisplay";
import { Button } from "../../../components/ui/button";
import { Modal } from "../../../components/ui/modal";
import { JoinCard } from "../../VaultSetup/components/JoinCard";

/** Opens Pair again. Only a rotation makes a code it takes, and rotating is behind the same flag. */
export function PairAgainButton({ onOpen }: { onOpen: () => void }) {
	if (!useFlag("rotateVaultSecret")) return null;
	return (
		<Button variant="secondary" size="sm" onClick={onOpen} className="gap-1.5">
			<Link2 className="w-3.5 h-3.5" /> <Trans>Pair again</Trans>
		</Button>
	);
}

/**
 * Pair this vault again after another device changed its key. See useVault.pairAgain. Rendered
 * whatever the group state: pairing again holds the group out of storage, and a dialog that went
 * with the group would take the symbols to compare and any error with it.
 */
export function PairAgainDialog({
	open,
	onClose,
	onPaired,
}: {
	open: boolean;
	onClose: () => void;
	onPaired: () => void;
}) {
	const { shell } = usePlatform();
	const { pairAgain } = useVault();
	const [busy, setBusy] = useState(false);
	const [sas, setSas] = useState<{ digits: string; emoji?: number[] } | null>(null);

	useEffect(
		() =>
			shell.onSyncEvent((e) => {
				if (e.kind === "sas" && e.sas) setSas({ digits: e.sas, emoji: e.sasEmoji });
				else if (e.kind === "joined" || e.kind === "join-error") setSas(null);
			}),
		[shell],
	);

	return (
		<Modal open={open || busy} onClose={onClose} dismissable={!busy} className="max-w-md">
			<div className="space-y-3">
				{sas && (
					<div className="p-5 pb-0 space-y-3 text-center">
						<h2 className="text-base font-medium">
							<Trans>Check this matches</Trans>
						</h2>
						<p className="text-xs text-muted-foreground">
							<Trans>
								Your other device is showing the same symbols. Confirm it there only if they match
								these.
							</Trans>
						</p>
						<SasDisplay digits={sas.digits} emoji={sas.emoji} />
					</div>
				)}
				<JoinCard
					again
					busy={busy}
					error={null}
					onJoin={async (code, unlock) => {
						setBusy(true);
						try {
							await pairAgain(code, unlock.password);
							onPaired();
						} finally {
							setBusy(false);
							setSas(null);
						}
					}}
				/>
			</div>
		</Modal>
	);
}
