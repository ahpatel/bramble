import { Trans, useLingui } from "@lingui/react/macro";
import { ShieldCheck, X } from "lucide-react";
import { Button } from "./ui/button";

export interface WaitingDeviceNotice {
	/** No device waits: this one has no key, and no record names it, so the others can't tell it was
	 * added until its master password is typed. */
	self?: boolean;
	/** The waiting device's name, as a member's roster gave it, or "A device". */
	label: string;
	/** This device has its group admission key: the waiting device is ready for the user to review in
	 * Settings. Without one, the master password lets in what it can. */
	keyed: boolean;
	/** Open Settings > Sync, where the device is let in or removed. */
	onOpen(): void;
	onClose(): void;
}

/** A device this one can't check until its master password is typed, one ready to be reviewed and
 * let in from Settings, or this device, which the others can't tell was added until its master
 * password is typed. Never lets a device in by itself. Styled like UpdateCard. */
export function WaitingDeviceCard({ notice }: { notice: WaitingDeviceNotice }) {
	const { t } = useLingui();
	const label = notice.label;
	return (
		<div className="relative shrink-0 mt-3 rounded-lg border border-border bg-muted/40 p-3 space-y-2">
			<Button
				variant="ghost"
				size="none"
				onClick={notice.onClose}
				aria-label={t`Dismiss`}
				className="absolute top-1.5 right-1.5 p-1.5 text-muted-foreground"
			>
				<X className="w-3.5 h-3.5" />
			</Button>
			<p className="flex items-center gap-1.5 pr-6 text-sm">
				<ShieldCheck className="w-4 h-4 shrink-0 text-primary" />
				{notice.self
					? t`Enter your master password so your other devices can sync with this one.`
					: t`${label} is waiting to sync with this device`}
			</p>
			<Button variant="primary" size="sm" onClick={notice.onOpen}>
				{notice.keyed && !notice.self ? (
					<Trans>Review</Trans>
				) : (
					<Trans>Enter master password</Trans>
				)}
			</Button>
		</div>
	);
}
