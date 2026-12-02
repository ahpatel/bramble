import { Trans, useLingui } from "@lingui/react/macro";
import { Asterisk, ExternalLink, KeyRound, Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import type { BiometryType } from "../../../adapters/biometric";
import { usePlatform } from "../../../context/PlatformContext";
import { usePrefs } from "../../../hooks/usePrefs";
import { useSshAgentRequests } from "../../../hooks/useSshAgentRequests";
import { useVault } from "../../../hooks/useVault";
import { useVaultRegistry } from "../../../hooks/useVaultRegistry";
import { effectiveAllowPasscode } from "../../../vault/biometric-unlock";
import { vaultColorClass } from "../../../vault/vault-colors";
import { displayLabel } from "../../../vault/vault-registry";
import { BiometryIcon } from "../../components/BiometryIcon";
import { BrambleGlyph } from "../../components/BrambleGlyph";
import { CryptoErrorText } from "../../components/CryptoErrorText";
import { SshAgentRequestLine } from "../../components/SshAgentRequests";
import { Button } from "../../components/ui/button";
import { PasswordField } from "../../components/ui/password-field";
import { usePopOut } from "../../hooks/usePopOut";
import { useVaultTransfer } from "../../hooks/useVaultTransfer";
import { useWebauthnHandoff, type WebauthnHandoff } from "../../hooks/useWebauthnHandoff";
import { useWebauthnUnlock } from "../../hooks/useWebauthnUnlock";
import {
	biometricFailure,
	platformKeyAutoOffered,
	shouldAutoPromptBiometric,
} from "./auto-biometric";

interface FormValues {
	masterPassword: string;
}

// iOS refuses the gate for a beat after the app returns to the foreground, so an unasked
// prompt gets a few tries before giving up (silently - the button is still there).
const AUTO_PROMPT_ATTEMPTS = 4;
const AUTO_PROMPT_RETRY_MS = 400;

/** Vault unlock screen: master password, security key, and recovery-code paths. */

// Errors are kept raw and rendered by CryptoErrorText, which can link to the issue tracker.
const rawError = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function Auth() {
	const {
		hasVault,
		lockedByUser,
		unlock,
		hasPasswordSlot,
		hasWebauthnSlot,
		webauthnKeys,
		unlockWithWebauthnKey,
		hasRecoveryCode,
		unlockWithRecoveryCode,
		biometricEnabled,
		biometricAvailable,
		biometryType,
		biometryEnrolled,
		unlockWithBiometric,
		rearmBiometric,
		refreshBiometric,
		vaultError,
	} = useVault();
	const { shell } = usePlatform();
	const { prefs } = usePrefs();
	// Clearing the selection returns to the picker (the auth guard redirects to /select).
	const { vaults, activeId, clearSelection } = useVaultRegistry();
	const multipleVaults = vaults.length > 1;
	// The vault this screen is unlocking, named in the top-left (mirrors the unlocked header).
	// Absent on first run, when there's no vault yet.
	const activeIndex = vaults.findIndex((v) => v.id === activeId);
	const vaultLabel = activeIndex >= 0 ? displayLabel(vaults[activeIndex]!, activeIndex) : null;
	const canWebauthnUnlock = useWebauthnUnlock();
	const { popOut, canPopOut } = usePopOut();
	const { t } = useLingui();
	const appName = shell.appName;
	// A move waiting on this unlock lives in this window; a window of its own would leave it behind.
	const { pending: transfer } = useVaultTransfer();
	const onPopOut = canPopOut && transfer?.into !== activeId ? popOut : undefined;

	// OS biometry can be turned off while backgrounded; re-probe on foreground so the button
	// reflects it. The same listener publishes visibility for the auto-prompt below.
	const [visible, setVisible] = useState(() => document.visibilityState === "visible");
	// The OS's own "the app is interactive", which the webview cannot see: on iOS the gate is
	// refused for over a second after this screen starts painting. Hosts with no app lifecycle
	// (extension, desktop) have no hook and are always active.
	const [appActive, setAppActive] = useState(() => shell.onAppStateChange === undefined);
	useEffect(() => shell.onAppStateChange?.(setAppActive), [shell]);
	useEffect(() => {
		const onVisible = () => {
			const nowVisible = document.visibilityState === "visible";
			setVisible(nowVisible);
			if (nowVisible) void refreshBiometric();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => document.removeEventListener("visibilitychange", onVisible);
	}, [refreshBiometric]);

	const [busy, setBusy] = useState(false);
	const [showRecovery, setShowRecovery] = useState(false);
	const [recoveryCode, setRecoveryCode] = useState("");
	const [recoveryError, setRecoveryError] = useState<string | null>(null);
	const {
		register,
		handleSubmit,
		formState: { errors },
		setError,
	} = useForm<FormValues>({ defaultValues: { masterPassword: "" } });

	// The cached VEK's OS gate is fixed when it is written, so bring it back in line with the
	// setting on the way in. One keychain write, never prompts, and it is what converts a device
	// armed by a build that predates the passcode-fallback setting (those always allowed it).
	// Fire-and-forget: this screen unmounts the moment the vault opens, and nothing here is
	// worth blocking or reporting on.
	// Which gate the setting asks for on THIS device: a phone with nothing enrolled in Face ID /
	// Touch ID can only ever use the passcode, whatever the preference says.
	const allowPasscode = effectiveAllowPasscode(biometryEnrolled, prefs.biometricPasscodeFallback);

	const rearm = useCallback(() => {
		void rearmBiometric(allowPasscode).catch(() => {});
	}, [rearmBiometric, allowPasscode]);

	const onSubmit = async ({ masterPassword }: FormValues) => {
		setBusy(true);
		try {
			await unlock(masterPassword);
			rearm();
		} catch (e) {
			// Keep the typed value; the inline field error is the failure signal.
			// Do not resetField here: in RHF v7 it clears the error and makes failures silent.
			setError("masterPassword", { message: rawError(e) }, { shouldFocus: true });
		} finally {
			setBusy(false);
		}
	};

	const handleOpenSetup = async () => {
		setBusy(true);
		try {
			await shell.openSetup();
		} catch (e) {
			setError("masterPassword", { message: rawError(e) });
		} finally {
			setBusy(false);
		}
	};

	// `quiet` for the unasked-for attempt: dismissing a prompt nobody tapped for is not an error.
	const runWebauthnUnlock = useCallback(
		async (quiet = false) => {
			setBusy(true);
			try {
				await unlockWithWebauthnKey();
				rearm();
			} catch (e) {
				// Surface in the same field-error region as a wrong master password.
				if (!quiet) setError("masterPassword", { message: rawError(e) });
			} finally {
				setBusy(false);
			}
		},
		[unlockWithWebauthnKey, rearm, setError],
	);

	const couldNotRead = hasVault && vaultError !== null && !hasPasswordSlot && !hasWebauthnSlot;
	// Hidden where it can't work (mobile): no PRF, so offering it would be a dead end even for
	// a vault synced from a browser with a registered key. Declared up here because it doubles as
	// the handoff's readiness gate: a resume before this is true would unlock against no active
	// vault. See useWebauthnHandoff.
	const webauthnKeyAvailable = hasVault && canWebauthnUnlock && (hasWebauthnSlot || couldNotRead);

	// Resume an unlock the popup could not host (Firefox); no-op everywhere else.
	const onResume = useCallback(
		(intent: WebauthnHandoff) => {
			if (intent.webauthn === "unlock") void runWebauthnUnlock();
		},
		[runWebauthnUnlock],
	);
	const { mustHandOff, handOff } = useWebauthnHandoff(onResume, webauthnKeyAvailable);

	const handleWebauthnKey = () => {
		if (mustHandOff) {
			handOff({ webauthn: "unlock" });
			return;
		}
		void runWebauthnUnlock();
	};

	// Memoized, unlike its siblings: the auto-prompt effect below depends on it.
	// "retry" means the gate never opened and is worth asking again; see the effect.
	const handleBiometric = useCallback(
		async (auto = false): Promise<"done" | "retry"> => {
			setBusy(true);
			try {
				await unlockWithBiometric(allowPasscode);
				rearm();
			} catch (e) {
				const failure = biometricFailure(e, auto);
				// Stay busy so the retry does not flicker the label.
				if (failure === "retry") return "retry";
				const message =
					failure === "invalidated"
						? t`Your biometric enrolment changed, so this device's saved key was discarded. Unlock with your master password to set it up again.`
						: failure === "lockout"
							? t`Too many failed attempts. Unlock your device with its passcode first, or use your master password.`
							: failure === "message"
								? rawError(e)
								: null;
				if (message) setError("masterPassword", { message });
			}
			setBusy(false);
			return "done";
		},
		[unlockWithBiometric, allowPasscode, rearm, setError, t],
	);

	const handleRecovery = async (e: React.SyntheticEvent) => {
		e.preventDefault();
		setRecoveryError(null);
		setBusy(true);
		try {
			await unlockWithRecoveryCode(recoveryCode);
			rearm();
		} catch (err) {
			setRecoveryError(rawError(err));
		} finally {
			setBusy(false);
		}
	};

	const firstRun = !hasVault;
	const showDifferentVault = !firstRun && multipleVaults;
	// A vault exists but its blob couldn't be read yet (commonly an FSA file whose
	// read permission needs a user gesture). Rather than a scary error + extra step,
	// show the unlock controls optimistically: the unlock click is itself a gesture,
	// so it grants file access, reads, and unlocks in one go. We can't know which
	// methods the vault has until it's read, so offer both password and security key.
	const showPasswordForm = hasVault && (hasPasswordSlot || couldNotRead);
	const recoveryAvailable = hasVault && hasRecoveryCode;
	// Device-local biometric is the fast path when set up; the password/security-key/
	// recovery methods stay as the fallback below it.
	const showBiometric = hasVault && biometricEnabled && biometricAvailable;
	// Opt-in fast unlock: present the gate as soon as this screen is up, one attempt per mount
	// (= per lock episode, since the guard bounces here on every lock). docs/auth-and-unlock.md.
	const autoPromptedRef = useRef(false);
	// The terminal request this screen is showing, by the same test as its line. Running ssh asks
	// for the unlock, so each request gets one prompt of its own, even after the Lock button.
	const { current: sshRequest } = useSshAgentRequests();
	const requestId =
		sshRequest && (!sshRequest.vaultId || sshRequest.vaultId === activeId) ? sshRequest.id : null;
	const promptedForRef = useRef<string | null>(null);
	const keyPromptedForRef = useRef<string | null>(null);
	// The retry sequence outlives the effect that starts it: this effect re-runs on nearly every
	// render (handleBiometric is rebuilt whenever Lingui's `t` is), and hanging the loop off its
	// cleanup silently cancelled the retries after the first attempt.
	const mountedRef = useRef(true);
	useEffect(
		() => () => {
			mountedRef.current = false;
		},
		[],
	);
	useEffect(() => {
		const fire = shouldAutoPromptBiometric({
			enabled: prefs.biometricAutoPrompt,
			offered: showBiometric,
			lockedByUser,
			requested: requestId !== null,
			visible,
			appActive,
			attempted: requestId ? promptedForRef.current === requestId : autoPromptedRef.current,
		});
		if (!fire) return;
		// A hidden document is not rendered, so its rAF never runs: this holds the prompt until
		// the app is genuinely painting, even in a webview that never reports hidden. The flag is
		// set where it fires, so a re-render that cancels the frame reschedules.
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => {
				autoPromptedRef.current = true;
				promptedForRef.current = requestId;
				void (async () => {
					// Painting is not the same as being able to present system UI: on iOS the gate
					// is refused for a moment after a resume. Ask again rather than dropping the
					// user on the password form they opted out of.
					for (let i = 0; i < AUTO_PROMPT_ATTEMPTS && mountedRef.current; i++) {
						if ((await handleBiometric(true)) === "done") return;
						await new Promise((r) => setTimeout(r, AUTO_PROMPT_RETRY_MS));
					}
					if (mountedRef.current) setBusy(false); // gave up, silently: the button remains
				})();
			});
		});
		return () => cancelAnimationFrame(frame);
	}, [
		prefs.biometricAutoPrompt,
		showBiometric,
		lockedByUser,
		requestId,
		visible,
		appActive,
		handleBiometric,
	]);
	// The same opt-in, under the same rules, for the browser's Touch ID / Windows Hello passkey (#180).
	const keyAutoOffered = platformKeyAutoOffered({
		keyAvailable: webauthnKeyAvailable,
		keyKinds: webauthnKeys.map((k) => k.kind),
		mustHandOff,
		deviceGateOffered: showBiometric,
	});
	const autoPromptedKeyRef = useRef(false);
	useEffect(() => {
		const fire = shouldAutoPromptBiometric({
			enabled: prefs.biometricAutoPrompt,
			offered: keyAutoOffered,
			lockedByUser,
			requested: requestId !== null,
			visible,
			appActive,
			attempted: requestId ? keyPromptedForRef.current === requestId : autoPromptedKeyRef.current,
		});
		if (!fire) return;
		// After a paint, as above: a passkey prompt from a document that isn't up yet is refused.
		let frame = requestAnimationFrame(() => {
			frame = requestAnimationFrame(() => {
				autoPromptedKeyRef.current = true;
				keyPromptedForRef.current = requestId;
				void runWebauthnUnlock(true);
			});
		});
		return () => cancelAnimationFrame(frame);
	}, [
		prefs.biometricAutoPrompt,
		keyAutoOffered,
		lockedByUser,
		requestId,
		visible,
		appActive,
		runWebauthnUnlock,
	]);
	// The label tracks the enrolled modality, like the icon.
	const biometricLabel = (
		{
			faceId: t`Unlock with Face ID`,
			opticId: t`Unlock with Optic ID`,
			touchId: t`Unlock with Touch ID`,
			appleWatch: t`Unlock with Apple Watch`,
			touchIdOrWatch: t`Unlock with Touch ID or Apple Watch`,
			windowsHello: t`Unlock with Windows Hello`,
			passcode: t`Unlock with passcode`,
			biometric: t`Unlock with biometrics`,
		} satisfies Record<BiometryType, string>
	)[biometryType];

	return (
		<div className="relative h-screen overflow-y-auto bg-linear-to-br from-background via-background to-primary/5">
			{vaultLabel && (
				<div
					data-testid="active-vault-label"
					// In the flow at a large text size, where it would otherwise sit on the logo.
					className="absolute top-3 left-4 z-10 flex h-8 max-w-[60%] items-center text-sm text-foreground/70 text-large:relative text-large:h-auto"
				>
					<span className="truncate">{vaultLabel}</span>
				</div>
			)}
			{onPopOut && (
				<Button
					variant="ghost"
					size="icon"
					onClick={onPopOut}
					className="absolute top-3 right-3 z-10 text-muted-foreground hover:text-foreground"
					aria-label={t`Open in window`}
					title={t`Open in window`}
				>
					<ExternalLink className="w-4 h-4" />
				</Button>
			)}
			<div className="px-6 py-6">
				<div className="w-full max-w-md mx-auto">
					<div className="mb-5 text-center">
						<div className="flex justify-center mb-3">
							<BrambleGlyph
								className={`w-16 h-16 ${vaultColorClass(vaults[activeIndex]?.color).text}`}
							/>
						</div>
						<h1 className="text-xl bg-linear-to-r from-foreground to-foreground/70 bg-clip-text text-transparent">
							{firstRun
								? t`Welcome to ${appName}`
								: showPasswordForm
									? t`Enter your master password to unlock your vault`
									: t`Tap your key to unlock your vault`}
						</h1>
						{firstRun && (
							<p className="mt-2 text-sm text-muted-foreground">
								<Trans>Set up a vault to start saving your passwords, cards, and notes.</Trans>
							</p>
						)}
						<SshAgentRequestLine />
						<TransferLine />
					</div>

					{firstRun && (
						<Button
							variant="primary"
							size="lg"
							fullWidth
							onClick={handleOpenSetup}
							disabled={busy}
							className="text-sm"
						>
							<Plus className="w-4 h-4" />
							{busy ? t`Opening…` : t`Create your vault`}
						</Button>
					)}

					{!firstRun && (
						<div className="rounded-lg border border-border/50 bg-card/50 backdrop-blur-sm overflow-hidden">
							{showBiometric && (
								<div className={showPasswordForm || webauthnKeyAvailable ? "p-6 pb-0" : "p-6"}>
									<Button
										variant="primary"
										size="lg"
										fullWidth
										onClick={() => void handleBiometric()}
										disabled={busy}
										className="text-sm"
									>
										<BiometryIcon type={biometryType} className="w-4 h-4" />
										{busy ? t`Verifying…` : biometricLabel}
									</Button>
								</div>
							)}
							{showPasswordForm && (
								<form onSubmit={handleSubmit(onSubmit)} className="p-6 space-y-5">
									<PasswordField
										label={t`Master password`}
										autoFocus
										error={
											errors.masterPassword?.message ? (
												<CryptoErrorText message={errors.masterPassword.message} />
											) : undefined
										}
										{...register("masterPassword", {
											required: t`Please enter your master password`,
										})}
									/>

									<Button
										type="submit"
										variant={showBiometric ? "secondary" : "primary"}
										size="lg"
										fullWidth
										disabled={busy}
										className="text-sm"
									>
										<Asterisk className="w-4 h-4" />
										{busy
											? t`Unlocking…`
											: webauthnKeyAvailable || showBiometric
												? t`Unlock with master password`
												: t`Unlock Vault`}
									</Button>
								</form>
							)}

							{webauthnKeyAvailable && (
								<div className={showPasswordForm ? "px-6 pb-6 -mt-3" : "p-6"}>
									<Button
										variant={showPasswordForm ? "secondary" : "primary"}
										size="lg"
										fullWidth
										onClick={handleWebauthnKey}
										disabled={busy}
										className="text-sm"
									>
										<KeyRound className="w-4 h-4" />
										{busy ? t`Waiting for your key…` : t`Tap to unlock`}
									</Button>
								</div>
							)}
						</div>
					)}

					{couldNotRead && (
						<p className="mt-3 text-center text-xs text-muted-foreground">
							<Trans>Your browser may ask for access to your vault file when you unlock.</Trans>
						</p>
					)}

					{(recoveryAvailable || showDifferentVault) && (
						<div className="mt-4">
							{recoveryAvailable && showRecovery ? (
								<form
									onSubmit={handleRecovery}
									className="rounded-lg border border-border/50 bg-card/50 backdrop-blur-sm p-4 space-y-2"
								>
									<p className="text-xs text-muted-foreground">
										<Trans>
											Enter your emergency code to unlock. Older copies call it a recovery code.
											After signing in, generate a new one in Settings.
										</Trans>
									</p>
									<input
										type="text"
										autoFocus
										value={recoveryCode}
										onChange={(e) => setRecoveryCode(e.target.value)}
										placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX"
										autoCapitalize="characters"
										autoComplete="off"
										spellCheck={false}
										aria-label={t`Emergency code`}
										disabled={busy}
										className="w-full px-3 py-2 text-sm font-mono rounded-lg border border-input-border bg-transparent focus:outline-none focus:border-primary"
									/>
									{recoveryError && (
										<p className="text-xs text-destructive">
											<CryptoErrorText message={recoveryError} />
										</p>
									)}
									<div className="flex gap-2">
										<Button
											type="submit"
											variant="primary"
											size="sm"
											disabled={busy || !recoveryCode.trim()}
										>
											{busy ? t`Unlocking…` : t`Unlock`}
										</Button>
										<Button
											variant="secondary"
											size="sm"
											onClick={() => {
												setShowRecovery(false);
												setRecoveryCode("");
												setRecoveryError(null);
											}}
											disabled={busy}
										>
											<Trans>Cancel</Trans>
										</Button>
									</div>
								</form>
							) : (
								<div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
									{recoveryAvailable && (
										<Button
											variant="link"
											size="none"
											onClick={() => {
												setRecoveryError(null);
												setShowRecovery(true);
											}}
											className="text-xs transition-colors"
										>
											<Trans>Unlock with emergency code</Trans>
										</Button>
									)}
									{recoveryAvailable && showDifferentVault && (
										<span aria-hidden="true" className="text-muted-foreground/50">
											·
										</span>
									)}
									{showDifferentVault && (
										<Button
											variant="link"
											size="none"
											onClick={() => clearSelection()}
											disabled={busy}
											className="text-xs transition-colors"
										>
											<Trans>Choose a different vault</Trans>
										</Button>
									)}
								</div>
							)}
						</div>
					)}

					{/* Exactly one existing vault: a plain divider + "create another". With several
					    vaults, creating another is delegated to the vault picker, so the unlock
					    screen drops this prompt entirely. */}
					{!firstRun && !couldNotRead && !multipleVaults && (
						<div className="mt-6 text-center space-y-3">
							<div className="h-px bg-border/50"></div>

							<Button
								variant="link"
								size="none"
								onClick={handleOpenSetup}
								disabled={busy}
								className="text-sm text-foreground hover:text-primary active:scale-[0.98]"
							>
								<Trans>Create another vault</Trans>
							</Button>
						</div>
					)}

					<div className="mt-6 p-4 rounded-lg border border-border/30 bg-card/30 backdrop-blur-sm">
						<div className="flex items-start gap-3">
							<BrambleGlyph className="w-6 h-6 text-primary shrink-0" />
							<div>
								<h4 className="text-xs mb-1">
									<Trans>Encrypted on your device</Trans>
								</h4>
								<p className="text-xs text-muted-foreground leading-relaxed">
									<Trans>
										Your vault stays on this device, encrypted with AES-256-GCM. Keep your master
										password and emergency code somewhere safe.
									</Trans>
								</p>
							</div>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}

/** While a move or copy waits on this vault: what unlocking it finishes, and a way back. */
function TransferLine() {
	const { pending, cancel } = useVaultTransfer();
	const { activeId } = useVaultRegistry();
	if (!pending || pending.into !== activeId) return null;
	return (
		<p className="mt-2 text-sm text-muted-foreground">
			{pending.keep ? (
				<Trans>Unlock to finish copying.</Trans>
			) : (
				<Trans>Unlock to finish moving.</Trans>
			)}{" "}
			<Button variant="link" size="none" onClick={cancel} className="text-sm">
				<Trans>Cancel</Trans>
			</Button>
		</p>
	);
}
