import { Trans, useLingui } from "@lingui/react/macro";
import { BellRing, Bitcoin, Check, Coins, Copy, Heart, type LucideIcon } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useState } from "react";
import { usePlatform } from "../../../../context/PlatformContext";
import { usePrefs } from "../../../../hooks/usePrefs";
import { Button, buttonClasses } from "../../../components/ui/button";
import { Toggle } from "../../../components/ui/toggle";
import { cn } from "../../../components/ui/utils";
import { KOFI_URL, SUPPORT_URL } from "../../../support-ask";
import { Row, Section } from "./primitives";

interface Method {
	label: string; // e.g. "Lightning" / "On-chain"; technical, not localized (like the coin names)
	/** Shown + copied: the human-readable value a donor pastes into their wallet. */
	address: string;
	/** QR payload (a payment URI). May differ from `address`: Lightning encodes the
	 * `lightning:LNURL…` (most universally scannable) while the copyable address stays the
	 * human `you@domain`; Monero/on-chain BTC use the `monero:`/`bitcoin:` URIs. */
	qr: string;
}

interface Wallet {
	name: string; // brand name, not localized
	ticker?: string;
	/** One payment method, or several with a toggle (e.g. BTC: Lightning + on-chain). */
	methods: Method[];
	Icon: LucideIcon;
	accent: string;
}

// Donation wallets. Addresses are the app owner's. A method with an unconfigured address is
// dropped, a wallet with no configured method is hidden, and the whole Support section
// disappears if none remain, so a placeholder is never shown or donated to. The Lightning QR
// encodes the LNURL for flythenimbus@cake.cash (verified live); regenerate it if it changes. The
// same wallets are on bramble.sh/donate (WALLETS in website/src/consts.ts): change both together.
const WALLETS: Wallet[] = [
	{
		name: "Monero",
		ticker: "XMR",
		Icon: Coins,
		accent: "text-orange-600",
		methods: [
			{
				label: "Monero",
				address:
					"4AC3txuTwFm4fkamoYeK47c9EpnPwbreHNxJeKDYHiDNN6weD5vVA4BCH1azQhSxa6JjereuVpt21Pu2MyRDFDNNH6KGnWq",
				qr: "monero:4AC3txuTwFm4fkamoYeK47c9EpnPwbreHNxJeKDYHiDNN6weD5vVA4BCH1azQhSxa6JjereuVpt21Pu2MyRDFDNNH6KGnWq",
			},
		],
	},
	{
		name: "Bitcoin",
		ticker: "BTC",
		Icon: Bitcoin,
		accent: "text-orange-500",
		methods: [
			{
				label: "Lightning",
				address: "flythenimbus@cake.cash",
				qr: "lightning:LNURL1DP68GURN8GHJ7CMPDDJJUCMPWD5Z7TNHV4KXCTTTDEHHWM30D3H82UNVWQHKVMREW35X2MNFD4382UCG2WCEJ",
			},
			{
				label: "On-chain",
				address: "bc1q78sd5rnuufqdtv9plp0p56hrq72c9unj8tec8t",
				qr: "bitcoin:bc1q78sd5rnuufqdtv9plp0p56hrq72c9unj8tec8t",
			},
		],
	},
];

const isConfigured = (address: string) => !address.startsWith("REPLACE_WITH_");

// text-2xs must sit on the button: the base `button { font-size }` (theme.css) beats an inherited size.
const toggleBtn = (active: boolean) =>
	cn(
		"rounded px-2 py-0.5 text-2xs leading-none transition-colors",
		active ? "bg-primary/10 text-foreground" : "text-muted-foreground hover:text-foreground",
	);

/** One coin: an optional method toggle, a QR (scan to pay), the address, and a non-clearing copy. */
function WalletCard({ wallet }: { wallet: Wallet }) {
	const { clipboard } = usePlatform();
	const [copied, setCopied] = useState(false);
	const [selected, setSelected] = useState(0);
	const Icon = wallet.Icon;
	const method = wallet.methods[selected] ?? wallet.methods[0];
	if (!method) return null;

	const copy = async () => {
		await (clipboard.copyPlain ?? clipboard.copy)(method.address);
		setCopied(true);
		setTimeout(() => setCopied(false), 1500);
	};

	return (
		<div className="flex flex-col items-center gap-3 rounded-lg border border-border p-3">
			<div className="flex items-center gap-2 self-start">
				<Icon className={cn("w-4 h-4", wallet.accent)} />
				<span className="text-sm font-medium">{wallet.name}</span>
				{wallet.ticker && <span className="text-xs text-muted-foreground">{wallet.ticker}</span>}
			</div>

			{/* White quiet-zone so the QR scans against the dark theme; scales to the column. */}
			<div className="w-full max-w-[150px] rounded-lg bg-white p-2">
				<QRCodeSVG value={method.qr} size={132} marginSize={0} className="h-auto w-full" />
			</div>

			{wallet.methods.length > 1 && (
				<div className="flex flex-wrap justify-center max-w-full rounded-md border border-border p-0.5">
					{wallet.methods.map((m, i) => (
						<Button
							key={m.label}
							variant="link"
							size="none"
							onClick={() => {
								setSelected(i);
								setCopied(false);
							}}
							className={toggleBtn(i === selected)}
						>
							{m.label}
						</Button>
					))}
				</div>
			)}
			<p className="break-all text-center font-mono text-[0.6875rem] text-muted-foreground">
				{method.address}
			</p>
			<Button
				variant="secondary"
				size="sm"
				fullWidth
				onClick={() => void copy()}
				className="mt-auto gap-1.5"
			>
				{copied ? (
					<>
						<Check className="w-3.5 h-3.5 text-success" />
						<Trans>Copied</Trans>
					</>
				) : (
					<>
						<Copy className="w-3.5 h-3.5" />
						<Trans>Copy address</Trans>
					</>
				)}
			</Button>
		</div>
	);
}

/**
 * About tab: optional donations panel. Hidden entirely until a wallet address is configured. Ko-fi
 * and the every-two-weeks ask's switch appear only where the ask does: not on iOS
 * (docs/support-ask.md).
 */
export function SupportSection() {
	const { t } = useLingui();
	const { target } = usePlatform();
	const { prefs, update } = usePrefs();
	const asks = SUPPORT_URL[target] !== undefined;
	const wallets = WALLETS.map((w) => ({
		...w,
		methods: w.methods.filter((m) => isConfigured(m.address)),
	})).filter((w) => w.methods.length > 0);
	if (wallets.length === 0) return null;

	return (
		<Section icon={<Heart className="w-4 h-4 text-primary" />} title={t`Support`}>
			<p className="text-sm text-muted-foreground">
				<Trans>
					Bramble is free and open source. If it's useful to you, a tip helps keep it going. Scan a
					code with your wallet, or copy the address. Thank you.
				</Trans>
			</p>
			{asks && (
				<a
					href={KOFI_URL}
					target="_blank"
					rel="noreferrer noopener"
					className={buttonClasses({ variant: "primary", size: "sm", fullWidth: true })}
				>
					<Heart className="w-3.5 h-3.5" />
					<Trans>Donate on Ko-fi</Trans>
				</a>
			)}
			{/* One card per line once large text leaves two too narrow. */}
			<div className="@container">
				<div
					className={cn(
						"grid gap-3",
						wallets.length > 1 ? "grid-cols-2 @max-[18rem]:grid-cols-1" : "mx-auto max-w-xs",
					)}
				>
					{wallets.map((w) => (
						<WalletCard key={w.name} wallet={w} />
					))}
				</div>
			</div>
			{asks && (
				<Row
					icon={<BellRing className="w-4 h-4 text-primary" />}
					title={t`Remind me every two weeks`}
					subtitle={t`Asks once on the vault list.`}
				>
					<Toggle
						checked={prefs.supportAskEnabled}
						label={t`Remind me every two weeks`}
						onChange={(on) => void update("supportAskEnabled", on)}
					/>
				</Row>
			)}
		</Section>
	);
}
