import { useLingui } from "@lingui/react/macro";
import { Plus } from "lucide-react";
import { usePlatform } from "../../context/PlatformContext";
import { useVaultActions } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { vaultColorClass } from "../../vault/vault-colors";
import { displayLabel } from "../../vault/vault-registry";
import { BrambleGlyph } from "./BrambleGlyph";
import { DropdownMenu, DropdownMenuItem } from "./ui/dropdown-menu";
import { useToast } from "./ui/toast";

/** The open vault's name in the header, as a menu of every vault. See docs/multiple-vaults.md. */
export function VaultSwitcher({ className }: { className?: string }) {
	const { activeId, vaults } = useVaultRegistry();
	const { switchVault } = useVaultActions();
	const { shell } = usePlatform();
	const toast = useToast();
	const { t } = useLingui();
	const activeIndex = vaults.findIndex((v) => v.id === activeId);
	if (activeIndex < 0) return null;
	const label = displayLabel(vaults[activeIndex]!, activeIndex);

	return (
		<DropdownMenu
			variant="ghost"
			size="none"
			align="left"
			ariaLabel={t`${label}, switch vault`}
			className={`min-w-0 max-w-full gap-1 px-1.5 py-1 rounded-md text-sm text-foreground/70 hover:text-foreground ${className ?? ""}`}
			// At the default size the header gives up the vault's name before its buttons, and the menu
			// shows it in full. Above it the name wraps, with a row to itself if need be (AppLayout).
			rootClassName="min-w-0"
			panelClassName="min-w-52"
			label={
				<span
					data-testid="active-vault-label"
					className="min-w-0 max-w-[11rem] truncate text-large:max-w-none"
				>
					{label}
				</span>
			}
		>
			{vaults.map((v, i) => (
				<DropdownMenuItem
					key={v.id}
					current={v.id === activeId}
					icon={<BrambleGlyph className={`w-4 h-4 shrink-0 ${vaultColorClass(v.color).text}`} />}
					onSelect={() => {
						if (v.id === activeId) return;
						switchVault(v.id).catch(() =>
							toast.show({ message: t`Couldn't switch vaults.`, variant: "error" }),
						);
					}}
				>
					<span className="min-w-0 truncate">{displayLabel(v, i)}</span>
				</DropdownMenuItem>
			))}
			<DropdownMenuItem
				icon={<Plus className="w-4 h-4 shrink-0 text-muted-foreground" />}
				onSelect={() => void shell.openSetup()}
			>
				{t`Add a vault`}
			</DropdownMenuItem>
		</DropdownMenu>
	);
}
