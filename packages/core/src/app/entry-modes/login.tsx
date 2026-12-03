import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import {
	AtSign,
	Camera,
	Check,
	ChevronDown,
	ChevronRight,
	Copy,
	Dices,
	Eye,
	EyeOff,
	Globe,
	History,
	KeyRound,
	ListFilter,
	Loader2,
	Plus,
	RefreshCw,
	X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useFieldArray, useFormContext } from "react-hook-form";
import type { SubdomainMatchMode } from "../../adapters/autofill";
import { aliasErrorMessage, aliasSiteOf } from "../../aliases";
import { usePlatform } from "../../context/PlatformContext";
import { useAliasProvider } from "../../hooks/useAliasProvider";
import { usePasswordStrength } from "../../hooks/usePasswordStrength";
import { usePrefs } from "../../hooks/usePrefs";
import type {
	BreachStatus,
	LoginEntry,
	LoginEntryData,
	PasskeyCredential,
	PasswordChange,
} from "../../hooks/useVault";
import { formatAgo, formatDate, formatDateTimeExact } from "../../util/format-date";
import { generate } from "../../util/password-gen";
import { isWeakScore } from "../../util/password-strength";
import { classifyScannedQr, parseTotp, type QrScanFailure, totpAt } from "../../util/totp";
import { launchableUrl } from "../../util/url";
import { isReservedRpId } from "../../vault/reserved-rp";
import { OpenWebsiteLink } from "../components/OpenWebsiteLink";
import { PasswordGeneratorModal } from "../components/PasswordGeneratorModal";
import { TotpCode } from "../components/TotpCode";
import { AdvancedDisclosure } from "../components/ui/advanced-disclosure";
import { breakable } from "../components/ui/breakable";
import { Button } from "../components/ui/button";
import { NotesField } from "../components/ui/notes-field";
import { PasswordStrengthMeter } from "../components/ui/password-strength-meter";
import { SelectField } from "../components/ui/select-field";
import { TextField } from "../components/ui/text-field";
import { useRevealState } from "../hooks/useRevealState";
import { DetailField, DetailNotes, DetailValue, NumberedChars } from "./DetailField";
import { ToggleRow } from "./toggle-row";
import type { EntryDetailBodyProps, EntryFieldsProps, EntryMode, PasswordReport } from "./types";

/** The login form's value shape. (Custom fields are host-owned and shared across modes, so not listed here.) */
interface LoginFormValues {
	name: string;
	/** Wrapped as `{ value }[]` so useFieldArray has stable per-row identity; `toEntry` collapses back to `string[]`. */
	urls: { value: string }[];
	username: string;
	password: string;
	/** Authenticator key: an `otpauth://` URI or bare base32 setup key, stored verbatim. Empty string means no 2FA. */
	totp: string;
	notes: string;
	autofillEnabled: boolean;
	autoSubmit: boolean;
	subdomainMatch: SubdomainMatchMode;
	/** Hosted passkeys; carried through the form (not edited here, only removed) so a
	 * save never drops them. Minted by the provider, not added from this form. */
	passkeys: PasskeyCredential[];
}

/** Alias-generation state. Unlike the password generator this can fail, and the reason is the
 * only thing that tells a user whether to fix a key, a plan or an allowance. */
type AliasFieldState = { kind: "idle" } | { kind: "busy" } | { kind: "error"; message: string };

/** QR-scan state. `failed` carries why, so the hint can say what actually happened. */
type TotpScanState =
	| { kind: "idle" }
	| { kind: "scanning" }
	| { kind: "failed"; failure: QrScanFailure; vendor?: string };

function LoginFields({ initialBreach }: EntryFieldsProps) {
	const { register, control, watch, setValue, getValues, setFocus } =
		useFormContext<LoginFormValues>();
	const { shell } = usePlatform();
	const { prefs } = usePrefs();
	const { t } = useLingui();
	const [showPassword, setShowPassword] = useRevealState(false);
	const {
		fields: urlFields,
		append: appendUrl,
		remove: removeUrl,
	} = useFieldArray({ control, name: "urls" });
	const urlValues = watch("urls");
	// Same origin a new login is seeded with; null off the extension and on non-web tabs.
	const [currentSite, setCurrentSite] = useState<string | null>(null);
	useEffect(() => {
		let cancelled = false;
		shell
			.getCurrentTabOrigin()
			.then((origin) => {
				if (!cancelled) setCurrentSite(origin);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [shell]);
	const fillCurrentSite = (index: number, site: string) => {
		setValue(`urls.${index}.value`, site, { shouldDirty: true });
		// The button unmounts once the row has a value, so hand focus to the field.
		setFocus(`urls.${index}.value`);
	};
	const [generatorOpen, setGeneratorOpen] = useState(false);
	const aliases = useAliasProvider();
	const [aliasState, setAliasState] = useState<AliasFieldState>({ kind: "idle" });
	const [totpScan, setTotpScan] = useState<TotpScanState>({ kind: "idle" });
	const [showTotp, setShowTotp] = useRevealState(false);
	// Password at mount, so the cached breach flag only applies while the user hasn't edited it.
	const [initialPassword] = useState(() => getValues("password"));

	const passkeys = watch("passkeys") ?? [];
	const removePasskey = (credentialId: string) =>
		setValue(
			"passkeys",
			passkeys.filter((p) => p.credentialId !== credentialId),
			{ shouldDirty: true },
		);

	const passwordValue = watch("password");
	const isBreached = initialBreach?.leaked === true && passwordValue === initialPassword;

	const applyPassword = (password: string) =>
		setValue("password", password, { shouldDirty: true, shouldValidate: true });

	// The icon skips the panel and generates from the settings it last saved, which is the
	// common case: the user has already decided what a password of theirs looks like.
	const regeneratePassword = async () => applyPassword(await generate(prefs.generator));

	// Generating an alias is not like generating a password: it creates a real record on the
	// user's provider account and spends their allowance, so it is click-only, it reports its
	// own failures, and there is no idle regenerate. See docs/email-aliases.md.
	const generateAlias = async () => {
		setAliasState({ kind: "busy" });
		try {
			// The site the alias is for, so it is identifiable in the provider's dashboard later and,
			// on SimpleLogin, legible in the address itself. The first URL is the entry's own idea of
			// where it is used; a name that is not a URL tells us nothing a provider can use.
			setValue("username", await aliases.generate(aliasSiteOf(getValues("urls")?.[0]?.value)), {
				shouldDirty: true,
				shouldValidate: true,
			});
			setAliasState({ kind: "idle" });
		} catch (e) {
			setAliasState({ kind: "error", message: aliasErrorMessage(e) });
		}
	};

	// Accept a scanned QR only if it parses as a usable TOTP, so a stray QR can't land a junk key.
	const scanTotp = async () => {
		setTotpScan({ kind: "scanning" });
		try {
			const { uri, failure, vendor } = classifyScannedQr(await shell.scanQrFromActiveTab());
			if (uri) {
				setValue("totp", uri, { shouldDirty: true });
				setTotpScan({ kind: "idle" });
			} else {
				setTotpScan({ kind: "failed", failure: failure ?? "not-totp", vendor });
			}
		} catch {
			setTotpScan({ kind: "failed", failure: "not-found" });
		}
	};

	const scanHint = () => {
		if (totpScan.kind !== "failed") {
			return t`Scan the QR on a site's 2FA page, or paste an otpauth:// URI or setup key.`;
		}
		switch (totpScan.failure) {
			case "vendor-app":
				// The whole point of naming the app: the way out is a link the site
				// hides behind "Can't scan?" or similar, and nobody finds it by guessing.
				return t`That QR sets up ${totpScan.vendor ?? "another authenticator app"}, so it holds no key to save. On the site, choose to use a different authenticator app, then scan the code it offers.`;
			case "migration":
				return t`That QR is an authenticator export holding several accounts, not a setup code. Add each account from its own site instead.`;
			case "not-totp":
				return t`A QR code was found, but it isn't an authenticator setup code. Open the site's 2FA page, or paste the setup key.`;
			default:
				return t`No QR code found on the page. Make sure it's visible, then retry, or paste the setup key.`;
		}
	};

	return (
		<>
			<TextField label={t`Name`} type="text" {...register("name")} />

			<div>
				<div className="flex flex-wrap items-center justify-between gap-2 mb-2">
					<span className="block text-sm">
						<Trans>Websites</Trans>
					</span>
					<Button
						variant="secondary"
						size="none"
						onClick={() => appendUrl({ value: "" })}
						className="flex items-center gap-1.5 px-2.5 py-1 text-xs rounded-md whitespace-nowrap"
					>
						<Plus className="w-3 h-3" />
						<Trans>Add URL</Trans>
					</Button>
				</div>

				{urlFields.length > 0 ? (
					<div className="space-y-2">
						{urlFields.map((field, index) => (
							<div key={field.id} className="flex gap-2 items-start">
								<div className="flex-1">
									<TextField
										label={t`Website URL`}
										type="url"
										autoComplete="off"
										endAdornment={
											// Empty rows only, so it never replaces a URL the user typed.
											currentSite && !urlValues?.[index]?.value?.trim() ? (
												<Button
													variant="ghost"
													size="none"
													onClick={() => fillCurrentSite(index, currentSite)}
													className="p-1.5 rounded-md"
													aria-label={t`Use current site`}
													title={t`Use ${currentSite}`}
												>
													<Plus className="w-3.5 h-3.5" />
												</Button>
											) : undefined
										}
										{...register(`urls.${index}.value`)}
									/>
								</div>
								<Button
									variant="ghost"
									size="icon"
									onClick={() => removeUrl(index)}
									className="mt-2 shrink-0 hover:bg-destructive/10 hover:text-destructive hover:border-destructive/30"
									aria-label={t`Remove URL`}
								>
									<X className="w-4 h-4" />
								</Button>
							</div>
						))}
					</div>
				) : (
					<p className="text-xs text-muted-foreground">
						<Trans>
							Add the websites this login covers. Leave empty for a credential not tied to a site.
						</Trans>
					</p>
				)}
			</div>

			{/* The credential itself. Without a heading of their own these read as
			    children of the Websites group above: a headed group visually claims
			    everything under it until the next heading. */}
			<div>
				<span className="block text-sm mb-2">
					<Trans>Details</Trans>
				</span>
				<div className="space-y-3">
					<div>
						<TextField
							label={t`Username or email`}
							type="text"
							autoComplete="off"
							endAdornment={
								aliases.enabled ? (
									<Button
										variant="ghost"
										size="none"
										onClick={generateAlias}
										disabled={aliasState.kind === "busy"}
										className="p-1.5 rounded-md"
										aria-label={t`Generate email alias`}
									>
										{aliasState.kind === "busy" ? (
											<Loader2 className="w-3.5 h-3.5 animate-spin" />
										) : (
											<AtSign className="w-3.5 h-3.5" />
										)}
									</Button>
								) : undefined
							}
							{...register("username")}
						/>
						{aliasState.kind === "error" && (
							// Plain text: part of this can be the provider's own message.
							<p className="mt-1.5 text-xs text-destructive">{aliasState.message}</p>
						)}
					</div>

					<div>
						<TextField
							label={t`Password`}
							type={showPassword ? "text" : "password"}
							autoComplete="off"
							endAdornment={
								<>
									<Button
										variant="ghost"
										size="none"
										onClick={regeneratePassword}
										className="p-1.5 rounded-md"
										aria-label={t`Generate password`}
									>
										<RefreshCw className="w-3.5 h-3.5" />
									</Button>
									<Button
										variant="ghost"
										size="none"
										onClick={() => setShowPassword(!showPassword)}
										className="p-1.5 rounded-md"
										aria-label={showPassword ? t`Hide password` : t`Show password`}
									>
										{showPassword ? (
											<EyeOff className="w-3.5 h-3.5" />
										) : (
											<Eye className="w-3.5 h-3.5" />
										)}
									</Button>
								</>
							}
							{...register("password")}
						/>

						<PasswordStrengthMeter
							value={passwordValue}
							label={t`Password strength`}
							breached={isBreached}
							className="mt-2.5"
						/>

						<Button
							variant="secondary"
							size="none"
							onClick={() => setGeneratorOpen(true)}
							className="mt-3 flex items-center gap-2 px-3 py-1.5 text-xs border-primary/50 bg-primary/5 text-primary hover:bg-primary/10"
						>
							<Dices className="w-3.5 h-3.5" />
							<Trans>Generate strong password</Trans>
						</Button>

						<PasswordGeneratorModal
							open={generatorOpen}
							onClose={() => setGeneratorOpen(false)}
							onUse={applyPassword}
						/>
					</div>

					<div>
						<TextField
							label={t`Authenticator key (TOTP)`}
							type={showTotp ? "text" : "password"}
							autoComplete="off"
							endAdornment={
								<>
									<Button
										variant="ghost"
										size="none"
										onClick={scanTotp}
										disabled={totpScan.kind === "scanning"}
										className="p-1.5 rounded-md"
										aria-label={t`Scan QR code from current webpage`}
										title={t`Scan authenticator QR code from current webpage`}
									>
										{totpScan.kind === "scanning" ? (
											<Loader2 className="w-3.5 h-3.5 animate-spin" />
										) : (
											<Camera className="w-3.5 h-3.5" />
										)}
									</Button>
									<Button
										variant="ghost"
										size="none"
										onClick={() => setShowTotp((v) => !v)}
										className="p-1.5 rounded-md"
										aria-label={showTotp ? t`Hide authenticator key` : t`Show authenticator key`}
									>
										{showTotp ? (
											<EyeOff className="w-3.5 h-3.5" />
										) : (
											<Eye className="w-3.5 h-3.5" />
										)}
									</Button>
								</>
							}
							{...register("totp")}
						/>
						<p
							className={`text-xs mt-1.5 ${
								totpScan.kind === "failed" ? "text-destructive" : "text-muted-foreground"
							}`}
						>
							{scanHint()}
						</p>
					</div>
				</div>
			</div>

			{passkeys.length > 0 && (
				<div>
					<span className="block text-sm mb-2">
						<Trans>Passkeys</Trans>
					</span>
					<div className="space-y-2">
						{passkeys.map((pk) => (
							<div
								key={pk.credentialId}
								className="flex items-center gap-2.5 px-3 py-2 rounded-lg border border-border bg-muted/30"
							>
								<KeyRound className="w-4 h-4 text-primary shrink-0" />
								<div className="min-w-0 flex-1">
									<div className="text-sm truncate">
										{pk.userName || pk.userDisplayName || pk.rpId}
									</div>
									<div className="text-xs text-muted-foreground truncate">
										{pk.rpId}
										{pk.createdAt ? ` · ${formatDate(pk.createdAt)}` : ""}
									</div>
								</div>
								<Button
									variant="ghost"
									size="icon"
									onClick={() => removePasskey(pk.credentialId)}
									className="shrink-0 hover:bg-destructive/10 hover:text-destructive hover:border-destructive/30"
									aria-label={t`Remove passkey`}
								>
									<X className="w-4 h-4" />
								</Button>
							</div>
						))}
					</div>
					<p className="text-xs text-muted-foreground mt-1.5">
						<Trans>Added when you create a passkey on a site with Bramble. Remove to delete.</Trans>
					</p>
				</div>
			)}

			<NotesField label={t`Notes (optional)`} rows={3} autoGrow {...register("notes")} />

			<AdvancedDisclosure>
				<ToggleRow
					title={t`Enable autofill`}
					subtitle={t`Show this entry in the autofill dropdown. When off, it's never auto-filled but stays in your vault.`}
					checked={watch("autofillEnabled")}
					onChange={(v) => setValue("autofillEnabled", v, { shouldDirty: true })}
				/>
				<ToggleRow
					title={t`Auto-submit after fill`}
					subtitle={t`Press Enter / submit the form right after the credentials are filled in.`}
					checked={watch("autoSubmit")}
					onChange={(v) => setValue("autoSubmit", v, { shouldDirty: true })}
				/>
				<div>
					<SelectField label={t`Subdomain match`} {...register("subdomainMatch")}>
						<option value="etld1">{t`eTLD+1 (default, matches all subdomains)`}</option>
						<option value="exact">{t`Exact hostname (and port, if the URL has one)`}</option>
						<option value="subdomain">{t`This domain and its subdomains`}</option>
					</SelectField>
					<p className="text-xs text-muted-foreground mt-1.5">
						<Trans>Controls which URLs this entry will offer credentials for.</Trans>
					</p>
				</div>
			</AdvancedDisclosure>
		</>
	);
}

/** Live two-factor code for an entry's authenticator key. */
function TotpField({
	value,
	copied,
	copy,
}: {
	value: string;
	copied: string | null;
	copy: (label: string, value: string) => void;
}) {
	const parsed = useMemo(() => parseTotp(value), [value]);

	if (!parsed) {
		return (
			<div className="border-t border-border/40 pt-3 space-y-1.5">
				<p className="text-sm text-muted-foreground">
					<Trans>Verification code (TOTP)</Trans>
				</p>
				<p className="text-sm text-destructive">
					<Trans>This authenticator key is invalid and can't generate codes.</Trans>
				</p>
			</div>
		);
	}

	return (
		<div className="border-t border-border/40 pt-3 space-y-2">
			<p className="text-sm text-muted-foreground">
				<Trans>Verification code (TOTP)</Trans>
			</p>
			<TotpCode
				totp={parsed.totp}
				copied={copied === "totp"}
				onCopy={(code) => copy("totp", code)}
			/>
		</div>
	);
}

/**
 * Superseded passwords, newest first. Collapsed it is a one-line footnote saying when
 * the password last changed; expanded each row reveals and copies the old value, which
 * is what gets you back in while a slow IdP still expects it.
 */
function PasswordChangelogField({
	changelog,
	copied,
	copy,
}: {
	changelog: PasswordChange[];
	copied: string | null;
	copy: (label: string, value: string) => void;
}) {
	const { t } = useLingui();
	const [open, setOpen] = useState(false);
	const [revealed, setRevealed] = useRevealState<ReadonlySet<number>>(new Set());

	const toggleReveal = (i: number) => {
		setRevealed((prev) => {
			const next = new Set(prev);
			if (!next.delete(i)) next.add(i);
			return next;
		});
	};

	// Non-empty by construction: the caller renders this only when there is a row.
	const lastChangedAt = changelog[0]!.changedAt;

	return (
		<div className="space-y-1.5">
			{/* `link` keeps the cva base's inline-flex, so the row hugs its text instead of
			    stretching and centring the way a block-level flex button would. */}
			<Button
				variant="link"
				size="none"
				onClick={() => setOpen((v) => !v)}
				className="gap-1.5 text-xs"
				aria-expanded={open}
			>
				{open ? (
					<ChevronDown className="w-3 h-3 shrink-0" />
				) : (
					<ChevronRight className="w-3 h-3 shrink-0" />
				)}
				<History className="w-3 h-3 shrink-0" />
				<span className="truncate">
					{t`Password changed ${formatDateTimeExact(lastChangedAt)}`}
				</span>
			</Button>

			{open && (
				<div className="space-y-1.5">
					{changelog.map((change, i) => {
						const copyName = `password-changelog-${i}`;
						const isRevealed = revealed.has(i);
						return (
							<div
								// biome-ignore lint/suspicious/noArrayIndexKey: two rotations can share a timestamp; position disambiguates
								key={`${change.changedAt}-${i}`}
								className="flex items-center gap-2 px-3 py-2 rounded-md border border-border/50 bg-muted/20"
							>
								<div className="flex-1 min-w-0">
									<DetailValue mono wrap={isRevealed}>
										{isRevealed ? change.value : "•".repeat(Math.min(change.value.length, 16))}
									</DetailValue>
									<span className="block text-2xs text-muted-foreground tabular-nums">
										{t`Replaced ${formatDateTimeExact(change.changedAt)}`}
									</span>
								</div>
								<Button
									variant="ghost"
									size="none"
									onClick={() => toggleReveal(i)}
									className="p-1.5 rounded-md"
									aria-label={isRevealed ? t`Hide previous password` : t`Show previous password`}
								>
									{isRevealed ? (
										<EyeOff className="w-3.5 h-3.5" />
									) : (
										<Eye className="w-3.5 h-3.5" />
									)}
								</Button>
								<Button
									variant="ghost"
									size="none"
									onClick={() => copy(copyName, change.value)}
									className="p-1.5 rounded-md"
									aria-label={t`Copy previous password`}
								>
									{copied === copyName ? (
										<Check className="w-3.5 h-3.5 text-primary" />
									) : (
										<Copy className="w-3.5 h-3.5" />
									)}
								</Button>
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}

/** When the password was last checked, so "no breach found" can be told apart from "not checked". */
function BreachChecked({
	breach,
	check,
	onRetry,
}: {
	breach: BreachStatus | undefined;
	check: PasswordReport["breachCheck"];
	onRetry?: () => void;
}) {
	const { t } = useLingui();
	if (check === "failed") {
		return (
			<p className="flex items-center gap-1.5 text-xs text-muted-foreground">
				{t`Couldn't check for breaches`}
				{onRetry && (
					<Button variant="link" size="none" onClick={onRetry} className="text-xs underline">
						{t`Try again`}
					</Button>
				)}
			</p>
		);
	}
	let text: string;
	if (check === "checking") {
		text = t`Checking for breaches…`;
	} else if (!breach) {
		text = t`Not checked for breaches yet`;
	} else if (Date.now() - breach.checkedAt < 60_000) {
		text = t`Checked for breaches just now`;
	} else {
		const when = formatAgo(breach.checkedAt);
		text = t`Checked for breaches ${when}`;
	}
	return <p className="text-xs text-muted-foreground">{text}</p>;
}

/** Other logins with the same password; the line itself lists them. */
function ReusedBy({ count, onShow }: { count: number; onShow?: () => void }) {
	const { t } = useLingui();
	const text =
		count === 1 ? t`Another login uses this password` : t`${count} other logins use this password`;
	if (!onShow) return <p className="text-xs text-destructive">{text}</p>;
	return (
		<Button
			variant="link"
			size="none"
			onClick={onShow}
			className="gap-1.5 text-xs text-destructive hover:text-destructive/80"
		>
			<ListFilter className="w-3 h-3 shrink-0" />
			<span className="underline">{text}</span>
		</Button>
	);
}

function LoginDetail({ entry, copied, copy, passwordReport: report }: EntryDetailBodyProps) {
	const login = entry as LoginEntry;
	const { t } = useLingui();
	const [showPassword, setShowPassword] = useRevealState(false);
	// Scored only where the report is shown; a conflict's versions say nothing about strength.
	const score = usePasswordStrength(report ? login.password : "");

	return (
		<>
			{login.urls.length > 0 && (
				<DetailField.Group label={login.urls.length > 1 ? t`Websites` : t`Website`}>
					{login.urls.map((url, i) => {
						// Key combines URL with position so intentional duplicates (e.g. http vs https) don't collide.
						const copyName = login.urls.length === 1 ? "website" : `website-${i}`;
						const href = launchableUrl(url);
						return (
							<DetailField.Item
								// biome-ignore lint/suspicious/noArrayIndexKey: index needed to disambiguate accidentally-duplicate URLs
								key={`${url}-${i}`}
								label={t`Website`}
								copied={copied}
								copyName={copyName}
								onCopy={() => copy(copyName, url)}
								extraAction={href && <OpenWebsiteLink href={href} entryId={entry.id} />}
								singleLine
							>
								<div className="flex items-center gap-2 text-sm">
									<Globe className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
									<span className="truncate whitespace-nowrap" title={url}>
										{url}
									</span>
								</div>
							</DetailField.Item>
						);
					})}
				</DetailField.Group>
			)}

			<DetailField
				label={t`Username`}
				copied={copied}
				copyName="username"
				onCopy={() => copy("username", login.username)}
			>
				<DetailValue>{login.username ? breakable(login.username) : "-"}</DetailValue>
			</DetailField>

			<div className="space-y-1.5">
				<DetailField
					label={t`Password`}
					copied={copied}
					copyName="password"
					onCopy={() => copy("password", login.password)}
					extraAction={
						<Button
							variant="ghost"
							size="none"
							onClick={() => setShowPassword((v) => !v)}
							className="p-1.5 rounded-md"
							aria-label={showPassword ? t`Hide password` : t`Show password`}
						>
							{showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
						</Button>
					}
				>
					<DetailValue mono wrap={showPassword}>
						{showPassword ? (
							<NumberedChars value={login.password} />
						) : (
							"•".repeat(Math.min(login.password.length, 16))
						)}
					</DetailValue>
				</DetailField>
				{report && login.password && (
					<>
						{score !== null && isWeakScore(score) && (
							<p className="text-xs text-destructive">{t`Weak password`}</p>
						)}
						{report.reusedBy > 0 && (
							<ReusedBy count={report.reusedBy} onShow={report.onShowReused} />
						)}
						{report.breachChecks && (
							<BreachChecked
								breach={login.breach}
								check={report.breachCheck}
								onRetry={report.onRetryBreachCheck}
							/>
						)}
					</>
				)}
			</div>

			{login.passwordChangelog && login.passwordChangelog.length > 0 && (
				<PasswordChangelogField changelog={login.passwordChangelog} copied={copied} copy={copy} />
			)}

			{login.totp && <TotpField value={login.totp} copied={copied} copy={copy} />}

			{login.passkeys && login.passkeys.length > 0 && (
				<div className="space-y-1.5">
					<p className="text-xs text-muted-foreground">
						<Trans>Passkeys</Trans>
					</p>
					<div className="flex flex-wrap gap-1.5">
						{login.passkeys.map((pk) => (
							<span
								key={pk.credentialId}
								className="inline-flex items-center gap-1.5 px-2 py-1 text-xs rounded-md bg-primary/10 text-primary border border-primary/20"
								title={t`This login has a passkey`}
							>
								<KeyRound className="w-3 h-3" />
								{pk.userName || pk.userDisplayName || pk.rpId}
							</span>
						))}
					</div>
					{login.passkeys.some((pk) => isReservedRpId(pk.rpId)) && (
						<p className="text-xs text-muted-foreground">
							<Trans>Unlocks Bramble, so it isn't used to sign in</Trans>
						</p>
					)}
				</div>
			)}

			{login.notes && (
				<DetailNotes label={t`Notes`} value={login.notes} copied={copied} copy={copy} />
			)}
		</>
	);
}

/** A page's host without "www.", or "" when there is no usable URL. */
function siteName(url: string | undefined): string {
	if (!url) return "";
	try {
		return new URL(url).hostname.replace(/^www\./, "");
	} catch {
		return "";
	}
}

export const loginMode: EntryMode = {
	type: "login",
	get label() {
		return i18n._(msg`Login`);
	},
	get description() {
		return i18n._(msg`Add a new login`);
	},
	icon: Globe,

	emptyForm: ({ defaultUrl }) => ({
		// Seeded from the active tab when launched from a page: its URL, and its host as the name.
		name: siteName(defaultUrl),
		urls: defaultUrl ? [{ value: defaultUrl }] : [],
		username: "",
		password: "",
		totp: "",
		notes: "",
		customFields: [],
		autofillEnabled: true,
		autoSubmit: false,
		subdomainMatch: "etld1",
		passkeys: [],
	}),

	toForm: (entry) => {
		const login = entry as LoginEntryData;
		return {
			name: login.name,
			urls: login.urls.map((value) => ({ value })),
			username: login.username,
			password: login.password,
			totp: login.totp ?? "",
			notes: login.notes ?? "",
			autofillEnabled: login.autofillEnabled !== false,
			autoSubmit: login.autoSubmit === true,
			subdomainMatch: login.subdomainMatch ?? "etld1",
			passkeys: login.passkeys ?? [],
		};
	},

	toEntry: (values) => {
		const v = values as LoginFormValues;
		// Drop blank rows so an empty input doesn't pollute the persisted list or knownHostnames.
		const urls = v.urls.map((u) => u.value.trim()).filter((u) => u.length > 0);
		return {
			type: "login",
			name: v.name,
			urls,
			username: v.username,
			password: v.password,
			totp: v.totp.trim() || undefined,
			notes: v.notes || undefined,
			// Persist only overrides that differ from defaults, keeping the encrypted payload minimal.
			autofillEnabled: v.autofillEnabled ? undefined : false,
			autoSubmit: v.autoSubmit ? true : undefined,
			subdomainMatch: v.subdomainMatch === "etld1" ? undefined : v.subdomainMatch,
			// Carried through untouched (the form only removes); omit when empty.
			passkeys: v.passkeys?.length ? v.passkeys : undefined,
		};
	},

	Fields: LoginFields,
	Detail: LoginDetail,

	detailSubtitle: (entry) => (entry as LoginEntry).urls[0] || undefined,

	detailAlert: (entry) =>
		(entry as LoginEntry).breach?.leaked === true
			? {
					title: i18n._(msg`This password appeared in a known data breach.`),
					body: i18n._(msg`Change it on the site to keep your account safe.`),
				}
			: null,

	row: (entry) => {
		const login = entry as LoginEntry;
		// Offered only when the stored key actually parses: an unparseable one can't generate a
		// code, and the detail view already says so. A thunk, so the code is generated on click
		// rather than baked into a row projection that outlives its 30-second step.
		const parsedTotp = parseTotp(login.totp);
		return {
			icon: Globe,
			initials: login.name.substring(0, 2).toUpperCase(),
			secondary: login.username,
			copyItems: [
				{ label: i18n._(msg`username`), value: login.username },
				{ label: i18n._(msg`password`), value: login.password },
				...(parsedTotp
					? [
							{
								label: i18n._(msg`verification code`),
								value: () => totpAt(parsedTotp.totp).code,
							},
						]
					: []),
			],
			leaked: login.breach?.leaked === true,
			passkeys: login.passkeys?.length ?? 0,
			launchUrl: login.urls.map(launchableUrl).find((u) => u !== null) ?? undefined,
		};
	},

	searchText: (entry) => {
		const login = entry as LoginEntry;
		// Include every URL so search hits on any covered site, not just the first.
		return `${login.username} ${login.urls.join(" ")}`.toLowerCase();
	},
};
