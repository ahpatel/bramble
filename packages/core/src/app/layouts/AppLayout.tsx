import { useLingui } from "@lingui/react/macro";
import { Outlet, useNavigate } from "@tanstack/react-router";
import { Dices, ExternalLink, Lock, Settings as SettingsIcon } from "lucide-react";
import { usePlatform } from "../../context/PlatformContext";
import { useVault } from "../../hooks/useVault";
import { useVaultRegistry } from "../../hooks/useVaultRegistry";
import { parseVaultColor, vaultColorClass } from "../../vault/vault-colors";
import { BrambleGlyph } from "../components/BrambleGlyph";
import { PasskeySavedToast } from "../components/PasskeySavedToast";
import { BackButton } from "../components/ui/back-button";
import { Button } from "../components/ui/button";
import { VaultSwitcher } from "../components/VaultSwitcher";
import { CardSlotProvider } from "../hooks/useCardSlot";
import { usePopOut } from "../hooks/usePopOut";
import { useRouteBack } from "../hooks/useRouteBack";
import { useVaultIdentitySync } from "../hooks/useVaultName";

/** App chrome (header with back/lock/theme/settings) wrapping the routed Outlet. */
export function AppLayout() {
	const navigate = useNavigate();
	const { lock } = useVault();
	const { popOut, canPopOut } = usePopOut();
	const { shell } = usePlatform();
	const { t } = useLingui();

	// The open vault's colour on the ring; its name, beside it, is the vault switcher.
	const { activeId, vaults } = useVaultRegistry();
	useVaultIdentitySync();
	const active = vaults.find((v) => v.id === activeId);
	const hasVault = active !== undefined;
	const vaultColor = parseVaultColor(active?.color);

	const onBack = useRouteBack();

	return (
		<div className="h-screen flex flex-col bg-gradient-to-br from-background via-background to-primary/5">
			<header className="shrink-0 backdrop-blur-xl bg-background/80 border-b border-border/50 z-40">
				<div className="max-w-5xl mx-auto px-4 py-3">
					{/* The vault's name keeps 9rem, which grows with the text: with less, the buttons
					    take a row of their own. */}
					<div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
						<div className="flex flex-1 items-center gap-3 min-w-[min(100%,9rem)]">
							{onBack && <BackButton onClick={onBack} />}
							<Button
								variant="link"
								size="none"
								onClick={() => navigate({ to: "/vault" })}
								className="flex items-center gap-2.5 min-w-0 rounded-lg active:scale-[0.98]"
								aria-label={t`Go to vault`}
								data-vault-color={vaultColor}
							>
								<BrambleGlyph className={`w-9 h-9 shrink-0 ${vaultColorClass(vaultColor).text}`} />
								<h1
									className={`text-lg whitespace-nowrap bg-gradient-to-r from-foreground to-foreground/70 bg-clip-text text-transparent ${
										hasVault ? "max-[420px]:sr-only" : ""
									}`}
								>
									{shell.appName}
								</h1>
							</Button>
							{hasVault && (
								<div className="flex items-center gap-1 min-w-0 -ml-1">
									<span aria-hidden="true" className="text-muted-foreground/40 max-[420px]:hidden">
										·
									</span>
									<VaultSwitcher />
								</div>
							)}
						</div>
						<div className="ml-auto flex items-center gap-1.5 shrink-0">
							{canPopOut && (
								<Button
									variant="ghost"
									size="icon"
									onClick={popOut}
									aria-label={t`Open in window`}
									title={t`Open in window`}
								>
									<ExternalLink className="w-4 h-4" />
								</Button>
							)}
							<Button
								variant="ghost"
								size="icon"
								onClick={() => navigate({ to: "/generator" })}
								aria-label={t`Generator`}
								title={t`Generator`}
							>
								<Dices className="w-4 h-4" />
							</Button>
							<Button
								variant="ghost"
								size="icon"
								onClick={() => {
									void lock();
								}}
								aria-label={t`Lock vault`}
								title={t`Lock vault`}
							>
								<Lock className="w-4 h-4" />
							</Button>
							<Button
								variant="ghost"
								size="icon"
								onClick={() => navigate({ to: "/settings" })}
								aria-label={t`Settings`}
							>
								<SettingsIcon className="w-4 h-4" />
							</Button>
						</div>
					</div>
				</div>
			</header>
			<CardSlotProvider>
				<Outlet />
			</CardSlotProvider>
			<PasskeySavedToast />
		</div>
	);
}
