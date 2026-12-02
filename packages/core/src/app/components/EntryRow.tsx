import { Trans, useLingui } from "@lingui/react/macro";
import {
	AlertTriangle,
	Check,
	Copy,
	CopyPlus,
	KeyRound,
	ListFilter,
	LogIn,
	type LucideIcon,
	MoreVertical,
	Paperclip,
	Pencil,
	Trash2,
} from "lucide-react";
import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import { usePlatform, useSurface } from "../../context/PlatformContext";
import { useLongPress } from "../../hooks/useLongPress";
import type { CopyItem } from "../entry-modes/types";
import { useTextLarge } from "../hooks/useDisplay";
import { OpenWebsiteLink } from "./OpenWebsiteLink";
import { breakable } from "./ui/breakable";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { InlineConfirm } from "./ui/inline-confirm";

interface EntryRowProps {
	id: string;
	name: string;
	/** Secondary line under the name (username, masked card number, note preview). */
	secondary: string;
	/** Avatar icon, shown unless `initials` is provided. */
	icon: LucideIcon;
	initials?: string;
	/** Login-only badge: the password's worst standing (Breached, then Reused, then Weak). */
	risk?: "breached" | "reused" | "weak";
	/** List the logins that share this one's password. Set only where some do. */
	onShowReused?: (id: string) => void;
	/** Login-only: passkeys held by this entry. Marked on the row because deleting the entry
	 * deletes them with it, so a duplicate carrying one is the copy worth keeping. */
	passkeys?: number;
	/** Sync kept other versions of this entry, or a concurrent delete (docs/sync-conflicts.md). */
	conflict?: boolean;
	/** Quick-copy actions; empty hides the copy button. */
	copyItems: CopyItem[];
	/** Login-only: an http(s) URL from `launchableUrl`, shown as an open-website button. */
	launchUrl?: string;
	onSelect: (id: string) => void;
	onEdit: (id: string) => void;
	onDelete: (id: string) => Promise<void>;
	/** Open a new entry seeded from this one (#259). */
	onDuplicate?: (id: string) => void;
	/** Attach a file to this entry (#260). Absent where files can't be added. */
	onAttach?: (id: string) => void;
	/** Called after a successful quick-copy, to record the entry as recently used. */
	onUse?: (id: string) => void;
	/** Fill this login into the page behind Bramble's window; set only on rows matched to it. */
	onFill?: (id: string) => void;
	/** Tint the row when it matches the current site (surfaced at the top of the list). */
	highlighted?: boolean;
	/**
	 * Bulk selection is active: show the checkbox, and make a tap toggle it instead of
	 * opening the entry. Entered by hovering a row on the extension, by long-press on mobile.
	 */
	selectMode?: boolean;
	selected?: boolean;
	/** `range` is a shift-click: select from the last row clicked to this one. */
	onToggleSelect?: (id: string, range: boolean) => void;
	/** Touch long-press on the row. Omitted where selection isn't offered. */
	onLongPress?: (id: string) => void;
}

/** Type-agnostic vault-list row; type-specific projection is computed by the entry mode and passed in. */
export const EntryRow = memo(function EntryRow({
	id,
	name,
	secondary,
	icon: Icon,
	initials,
	risk,
	onShowReused,
	passkeys = 0,
	conflict = false,
	copyItems,
	launchUrl,
	onSelect,
	onEdit,
	onDelete,
	onDuplicate,
	onAttach,
	onUse,
	onFill,
	highlighted,
	selectMode = false,
	selected = false,
	onToggleSelect,
	onLongPress,
}: EntryRowProps) {
	const { clipboard } = usePlatform();
	const { t } = useLingui();
	// Touch has no hover, so the row's controls can't hide behind it.
	const touch = useSurface() === "touch";
	// Large text needs the right slot's width for the name, so the badge moves under it as on touch.
	const textLarge = useTextLarge();
	const badgeUnder = touch || textLarge;
	const [copyOpen, setCopyOpen] = useState(false);
	const [moreOpen, setMoreOpen] = useState(false);
	const [confirmingDelete, setConfirmingDelete] = useState(false);
	const [copied, setCopied] = useState<string | null>(null);
	const passkeyLabel = passkeys === 1 ? t`Holds a passkey` : t`Holds ${passkeys} passkeys`;
	const copyRef = useRef<HTMLDivElement>(null);
	const moreRef = useRef<HTMLDivElement>(null);
	// Whether the click now toggling the row held Shift. Read from the click, since the
	// checkbox only reports a change event, which carries no modifier keys.
	const shift = useRef(false);

	useEffect(() => {
		if (!copyOpen && !moreOpen) return;
		const handler = (e: MouseEvent) => {
			const target = e.target as Node;
			if (copyOpen && copyRef.current && !copyRef.current.contains(target)) {
				setCopyOpen(false);
			}
			if (moreOpen && moreRef.current && !moreRef.current.contains(target)) {
				setMoreOpen(false);
				setConfirmingDelete(false);
			}
		};
		document.addEventListener("mousedown", handler);
		return () => document.removeEventListener("mousedown", handler);
	}, [copyOpen, moreOpen]);

	useEffect(() => {
		if (!copied) return;
		const id = setTimeout(() => setCopied(null), 1500);
		return () => clearTimeout(id);
	}, [copied]);

	const copyToClipboard = async (label: string, value: CopyItem["value"]) => {
		try {
			// Resolved here, not at projection time, so a TOTP code is the one valid right now.
			await clipboard.copy(typeof value === "function" ? value() : value);
			setCopied(label);
			setCopyOpen(false);
			onUse?.(id);
		} catch {
			// Best-effort: clipboard write can fail if unfocused or permission revoked.
		}
	};

	const handleEdit = () => {
		setMoreOpen(false);
		onEdit(id);
	};
	const handleShowReused = () => {
		setMoreOpen(false);
		onShowReused?.(id);
	};
	const handleDuplicate = () => {
		setMoreOpen(false);
		onDuplicate?.(id);
	};
	// Called straight from the item's click: a file picker opens only on a user gesture.
	const handleAttach = () => {
		setMoreOpen(false);
		onAttach?.(id);
	};

	const handleDelete = async () => {
		try {
			await onDelete(id);
		} finally {
			setConfirmingDelete(false);
			setMoreOpen(false);
		}
	};

	// In selection mode the row is a checkbox, not a link: tapping it toggles.
	const activate = () => {
		if (selectMode && onToggleSelect) onToggleSelect(id, shift.current);
		else onSelect(id);
	};
	const press = useLongPress({
		onClick: activate,
		onLongPress: () => onLongPress?.(id),
		enabled: touch && !!onLongPress,
	});

	const badge = risk && (
		<span
			className={`inline-flex items-center gap-1 rounded-md text-2xs uppercase tracking-wide bg-destructive/10 text-destructive border border-destructive/20 pointer-events-none ${
				badgeUnder
					? "shrink-0 px-1 py-px leading-none"
					: "px-1.5 py-0.5 row-start-1 col-start-1 justify-self-end self-center opacity-100 group-hover:opacity-0 group-focus-within:opacity-0 transition-opacity"
			}`}
			title={
				risk === "breached"
					? t`Password found in a known data breach`
					: risk === "reused"
						? t`Another item uses this password`
						: t`Easy to guess`
			}
		>
			<AlertTriangle className="w-3 h-3" />
			{risk === "breached" ? (
				<Trans>Breached</Trans>
			) : risk === "reused" ? (
				<Trans>Reused</Trans>
			) : (
				<Trans>Weak</Trans>
			)}
		</span>
	);

	return (
		// The container its narrow layout is judged against: when the text is large enough that a
		// name has no room beside the avatar and the actions, the row stacks (the @max-[15rem]
		// classes below).
		<div className="@container">
			<div
				// Marks the row while a dropdown is open. The list virtualizer positions each row with a
				// transform, which creates a stacking context the menu's own z-index can't escape, so the
				// NEXT rows paint over it (and swallow its clicks). The list lifts the marked row above
				// its siblings; see VaultHome's row wrapper.
				data-menu-open={copyOpen || moreOpen ? "" : undefined}
				// Targeted by the mobile stylesheet to kill the iOS long-press callout, which
				// inherits down to the pressable button inside.
				data-entry-row=""
				onClickCapture={(e) => {
					shift.current = e.shiftKey;
				}}
				// select-none: a long press must enter selection mode, not start an OS text selection.
				className={`group flex items-center gap-x-3 gap-y-1.5 px-3 py-2.5 rounded-lg border select-none ${selectMode ? "" : "@max-[15rem]:flex-wrap"} transition-all duration-200 has-[[data-row-open]:focus-visible]:outline-2 has-[[data-row-open]:focus-visible]:outline-ring ${
					selected
						? "border-primary/60 bg-primary/10"
						: highlighted
							? "border-primary/40 bg-primary/5"
							: "border-border/50 hover:border-primary/30 hover:bg-gradient-to-r hover:from-primary/5 hover:to-transparent"
				}`}
			>
				{/* Selection mode only: at rest the list stays clean, and the mode is entered
				deliberately (header button, or long-press on touch). */}
				{onToggleSelect && selectMode && (
					<Checkbox
						checked={selected}
						onChange={() => onToggleSelect(id, shift.current)}
						ariaLabel={t`Select ${name}`}
						// Negative margin + matching padding: a full-height hit target that
						// doesn't make the row taller.
						className="shrink-0 -my-2.5 py-2.5"
					/>
				)}

				{/* The press target: long-press here enters selection mode on touch. The
				row's own action buttons sit outside it, so pressing one is never
				ambiguous. */}
				<button
					type="button"
					{...press}
					data-row-open=""
					className="flex-1 min-w-0 flex items-center gap-3 text-left rounded-md focus:outline-none cursor-pointer @max-[15rem]:basis-full"
					// In selection mode this duplicates the checkbox beside it (tapping anywhere
					// on the row toggles, which pointers and thumbs both expect). Hidden from the
					// a11y tree so screen readers get one control per row, not two identical ones.
					aria-label={selectMode ? undefined : t`Open ${name}`}
					aria-hidden={selectMode || undefined}
					tabIndex={selectMode ? -1 : undefined}
				>
					<div className="icon-sized flex items-center justify-center w-9 h-9 rounded-lg bg-gradient-to-br from-primary/20 to-primary/10 shadow-sm shrink-0 @max-[15rem]:hidden">
						{initials ? (
							<span className="text-xs text-primary">{initials}</span>
						) : (
							<Icon className="w-4 h-4 text-primary" />
						)}
					</div>

					<div className="flex-1 min-w-0">
						<div className="flex items-baseline gap-2">
							<h4 className="text-sm truncate min-w-0">{name}</h4>
							{passkeys > 0 && (
								<KeyRound
									className="w-3 h-3 text-primary shrink-0 self-center"
									aria-label={passkeyLabel}
									role="img"
								/>
							)}
							{conflict && (
								<span
									className="shrink-0 self-center text-2xs uppercase tracking-wide text-warning border border-amber-500/40 rounded px-1 py-px"
									title={t`Changed on two devices before they synced`}
								>
									<Trans>Conflict</Trans>
								</span>
							)}
						</div>
						{badgeUnder && badge ? (
							// Touch keeps the badge off the right slot, where its actions already sit and a
							// long translation squeezed the name to a letter (#266). It fits the line's 16px
							// at the default text size, so rows there stay 60px.
							<div className="flex items-center gap-1.5 mt-0.5 h-4 min-w-0 text-large:h-auto text-large:flex-wrap">
								{badge}
								<p className="text-xs text-muted-foreground truncate min-w-0">
									{breakable(secondary)}
								</p>
							</div>
						) : (
							<p className="text-xs text-muted-foreground truncate mt-0.5">
								{breakable(secondary)}
							</p>
						)}
					</div>
				</button>

				{/* Right slot. On a pointer surface the "Breached" badge and the action
				controls share one grid cell, swapping on hover, so the row's right edge
				never shifts. Touch has no hover to swap on, so the badge moves under the
				name and the actions are always reachable. */}
				<div
					className={`${badgeUnder ? "shrink-0 flex items-center gap-1.5" : "relative shrink-0 grid"} @max-[15rem]:ml-auto`}
				>
					{!badgeUnder && badge}
					{/* Dropped in selection mode: the row's job is then the checkbox, and a
					single-entry copy or delete would be an ambiguous tap. Unmounted rather
					than `hidden`, which a display utility on the same element would override. */}
					{!selectMode && (
						<div
							className={`flex items-center gap-1 ${
								touch
									? ""
									: // On a line of their own (stacked), hidden actions would be an empty line.
										"row-start-1 col-start-1 justify-self-end self-center opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity @max-[15rem]:opacity-100"
							}`}
						>
							{onFill && (
								<Button
									variant="ghost"
									size="none"
									onClick={() => onFill(id)}
									className="p-1.5 rounded-md"
									aria-label={t`Fill`}
									title={t`Fill`}
								>
									<LogIn className="w-3.5 h-3.5" />
								</Button>
							)}
							{launchUrl && (
								<OpenWebsiteLink href={launchUrl} entryId={id} onOpen={() => onUse?.(id)} />
							)}
							{copyItems.length > 0 && (
								<div className="relative" ref={copyRef}>
									<Button
										variant="ghost"
										size="none"
										onClick={() => setCopyOpen((o) => !o)}
										className="p-1.5 rounded-md"
										aria-label={copied ? t`Copied ${copied}` : t`Copy`}
										title={copied ? t`Copied ${copied}` : t`Copy`}
									>
										{copied ? (
											<Check className="w-3.5 h-3.5 text-primary" />
										) : (
											<Copy className="w-3.5 h-3.5" />
										)}
									</Button>
									{copyOpen && (
										<div className="absolute right-0 mt-2 min-w-44 rounded-lg border border-border/50 bg-card shadow-xl shadow-black/10 overflow-hidden z-50">
											{copyItems.map((item) => (
												<MenuItem
													key={item.label}
													icon={<Copy className="w-3 h-3 text-muted-foreground" />}
													onClick={() => copyToClipboard(item.label, item.value)}
												>
													<Trans>Copy {item.label}</Trans>
												</MenuItem>
											))}
										</div>
									)}
								</div>
							)}

							<div className="relative" ref={moreRef}>
								<Button
									variant="ghost"
									size="none"
									onClick={() => {
										setMoreOpen((o) => !o);
										setConfirmingDelete(false);
									}}
									className="p-1.5 rounded-md"
									aria-label={t`More options`}
									aria-expanded={moreOpen}
								>
									<MoreVertical className="w-3.5 h-3.5" />
								</Button>
								{moreOpen && (
									<div className="absolute right-0 mt-2 min-w-44 rounded-lg border border-border/50 bg-card shadow-xl shadow-black/10 overflow-hidden z-50">
										<InlineConfirm
											layout="stacked"
											className="p-3"
											armed={confirmingDelete}
											onArmedChange={setConfirmingDelete}
											prompt={<Trans>Delete this entry?</Trans>}
											confirmLabel={<Trans>Delete</Trans>}
											busyLabel={<Trans>Deleting…</Trans>}
											onConfirm={handleDelete}
											trigger={(arm) => (
												<>
													<MenuItem
														icon={<Pencil className="w-3 h-3 text-muted-foreground" />}
														onClick={handleEdit}
													>
														<Trans>Edit</Trans>
													</MenuItem>
													{onShowReused && (
														<MenuItem
															icon={<ListFilter className="w-3 h-3 text-muted-foreground" />}
															onClick={handleShowReused}
														>
															<Trans>Show same password</Trans>
														</MenuItem>
													)}
													{onDuplicate && (
														<MenuItem
															icon={<CopyPlus className="w-3 h-3 text-muted-foreground" />}
															onClick={handleDuplicate}
														>
															<Trans>Duplicate</Trans>
														</MenuItem>
													)}
													{onAttach && (
														<MenuItem
															icon={<Paperclip className="w-3 h-3 text-muted-foreground" />}
															onClick={handleAttach}
														>
															<Trans>Attach a file</Trans>
														</MenuItem>
													)}
													<MenuItem
														icon={<Trash2 className="w-3 h-3 text-destructive" />}
														destructive
														onClick={arm}
													>
														<Trans>Delete</Trans>
													</MenuItem>
												</>
											)}
										/>
									</div>
								)}
							</div>
						</div>
					)}
				</div>
			</div>
		</div>
	);
});

function MenuItem({
	icon,
	onClick,
	destructive,
	children,
}: {
	icon: ReactNode;
	onClick: () => void;
	destructive?: boolean;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			className={`w-full flex items-center gap-2 px-3 py-2 text-xs text-left transition-colors border-b border-border/30 last:border-b-0 focus-visible:-outline-offset-2 ${
				destructive ? "text-destructive hover:bg-destructive/5" : "hover:bg-primary/5"
			}`}
		>
			{icon}
			{children}
		</button>
	);
}
