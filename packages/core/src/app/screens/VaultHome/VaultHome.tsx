import { Trans, useLingui } from "@lingui/react/macro";
import { useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import {
	ChevronDown,
	ListChecks,
	type LucideIcon,
	TrendingDown,
	TrendingUp,
	X,
} from "lucide-react";
import {
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import type { Entry, EntryType } from "../../../hooks/useVault";
import { AddDropdown } from "../../components/AddDropdown";
import { EntryRow } from "../../components/EntryRow";
import { Button } from "../../components/ui/button";
import { cn } from "../../components/ui/utils";
import type { CopyItem } from "../../entry-modes/types";
import { useTextLarge, useTextScale } from "../../hooks/useDisplay";
import { SelectionBar } from "./SelectionBar";
import {
	allSelected,
	EMPTY_SELECTION,
	hiddenSelectedCount,
	pruneSelection,
	type Selection,
	selectAll,
	selectRange,
	toggleSelected,
} from "./selection";
import { VaultSearchBar } from "./VaultSearchBar";
import {
	filterAndSortEntries,
	type HealthFilter,
	isAtRisk,
	type LoginHealth,
	type VaultSearch,
} from "./vault-search";

/** Ties the list's scroller to the router's saved position for it. */
export const VAULT_LIST_SCROLL_ID = "vault-list";

/**
 * Row heights the list measured before it last unmounted, by row key. A restored scroll offset is
 * in pixels, so it only lands on the same row if every row above it is as tall as it was: with
 * names that wrap at a large text size, no single estimate is. The key carries the text scale, so
 * heights measured at one size are never reused at another.
 */
let measuredRows: VirtualItem[] = [];

/** A row with one line of name and one of detail, plus the 4px gap under it, at a text scale: 64
 * at the default size. Rows that wrap are measured as they render. */
function estimateRowHeight(scale: number): number {
	const tile = 36 * (1 + (scale - 1) * 0.5);
	return Math.round(Math.max(tile, 36 * scale + 2) + 26);
}

/** List-ready projection of an entry: shared id/name plus mode-contributed display fields. */
export interface VaultListItem {
	id: string;
	type: EntryType;
	name: string;
	icon: LucideIcon;
	initials?: string;
	secondary: string;
	/** Logins only: the password's standing, for the badge and the Overview. */
	health?: LoginHealth;
	/** Shared by the live logins with the same password, for the same-password filter. */
	reuseGroup?: number;
	passkeys?: number;
	/** Sync kept other versions of it, or a concurrent delete, awaiting a choice. */
	conflict?: boolean;
	copyItems: CopyItem[];
	launchUrl?: string;
	// Lowercased text the search box matches against.
	searchText: string;
	// The same text by rank: name, then username and the like, then notes and custom fields.
	searchTiers?: readonly string[];
	createdAt?: number;
	updatedAt?: number;
	lastUsedAt?: number;
	/** Archived entries are listed only in the archive view; see VaultSearch.archived. */
	archived: boolean;
	/** Lowercased tag keys, for the `#tag` filter. Rows themselves don't show tags. */
	tagKeys?: string[];
	/** Has at least one attachment, for the attachments filter. */
	hasFiles?: boolean;
}

interface VaultHomeProps {
	items: VaultListItem[];
	search: VaultSearch;
	onSearchChange: (patch: Partial<VaultSearch>) => void;
	/** Ids matching the current site; floated to the top and tinted. */
	matchedIds?: ReadonlySet<string>;
	onCreate: (type: EntryType) => void;
	onSelectEntry: (id: string) => void;
	onEditEntry: (id: string) => void;
	onDeleteEntry: (id: string) => Promise<void>;
	onDuplicateEntry?: (id: string) => void;
	/** Absent where files can't be added. */
	onAttachEntry?: (id: string) => void;
	/**
	 * The decrypted entries behind `items`. Bulk actions run on real entries (an export
	 * needs the secrets, a delete needs the passkey count), which a list projection drops.
	 */
	entries: Entry[];
	onUseEntry: (id: string) => void;
	/** Fill a login into the page behind the window; offered on the logins matched to it. */
	onFillEntry?: (id: string) => void;
	/** The vault's tag vocabulary, for the search bar's `#` suggestions. */
	tags: string[];
	/** Home stats row: collapsed state + toggle, both persisted in prefs. */
	statsCollapsed: boolean;
	onToggleStats: () => void;
	/** A card under the list: the store-review ask or the default-password-manager offer. A slot
	 * rather than a component so the list screen keeps knowing nothing about either. */
	nudge?: ReactNode;
	/** Where to open the list: the offset it had when this history entry was left (#200). */
	initialScrollOffset?: number;
	/** The list's offset as it unmounts. */
	onLeave?: (offset: number) => void;
}

/** Vault list screen with search, password-health stats, and the entry rows. */
export function VaultHome({
	items,
	search,
	onSearchChange,
	matchedIds,
	onCreate,
	onSelectEntry,
	onEditEntry,
	onDeleteEntry,
	onDuplicateEntry,
	onAttachEntry,
	entries,
	onUseEntry,
	onFillEntry,
	tags,
	statsCollapsed,
	onToggleStats,
	nudge,
	initialScrollOffset,
	onLeave,
}: VaultHomeProps) {
	const { t } = useLingui();
	// A collapsed Overview hides the cards, so it lifts their filter too: the list is never
	// narrowed by a control that isn't on screen.
	const health: HealthFilter = statsCollapsed ? "all" : search.health;
	const filtered = useMemo(
		() => filterAndSortEntries(items, { ...search, health }, matchedIds),
		[items, search, health, matchedIds],
	);

	// Bulk selection. An explicit mode, not one derived from `selected.size`: emptying
	// the selection is a normal thing to do mid-edit and must not throw the user out.
	// Entered from the header button, or by long-press on touch.
	const [selected, setSelected] = useState<Selection>(EMPTY_SELECTION);
	const [selectMode, setSelectMode] = useState(false);

	// An entry can leave under the selection: deleted here, or dropped by a sync
	// merge while the list is open. Identity-stable, so a no-op doesn't re-render.
	useEffect(() => {
		setSelected((prev) => pruneSelection(prev, items));
	}, [items]);

	// The row a shift-click selects from: the last one toggled. Refs, so the row callbacks
	// stay stable and the memoized rows don't all re-render on each filter change.
	const anchor = useRef<string | null>(null);
	const shown = useRef(filtered);
	useEffect(() => {
		shown.current = filtered;
	}, [filtered]);

	const exitSelection = () => {
		setSelected(EMPTY_SELECTION);
		setSelectMode(false);
		anchor.current = null;
	};

	const toggleRowSelect = useCallback((id: string, range: boolean) => {
		const from = anchor.current;
		setSelected((prev) =>
			range && from ? selectRange(prev, shown.current, from, id) : toggleSelected(prev, id),
		);
		anchor.current = id;
	}, []);
	const longPressRowSelect = useCallback((id: string) => {
		setSelectMode(true);
		setSelected((prev) => toggleSelected(prev, id));
		anchor.current = id;
	}, []);

	// Actions run on real entries, not the list projection. Filtering `entries` (not
	// mapping `selected`) keeps them in vault order and drops ids a sync merge removed.
	const selectedEntries = useMemo(
		() => entries.filter((e) => selected.has(e.id)),
		[entries, selected],
	);

	// Every stat describes the LIVE vault. An archived entry is one the user has put out
	// of use, so counting it would inflate "Total Items" and, worse, keep a breached
	// password in "At Risk" long after they dealt with it by archiving the account.
	const live = useMemo(() => items.filter((item) => !item.archived), [items]);
	const archivedCount = items.length - live.length;
	// On the side being listed, so the toggle's count is what it would show.
	const attachedCount = useMemo(
		() => items.filter((i) => i.hasFiles && i.archived === search.archived).length,
		[items, search.archived],
	);
	// "At Risk" / "Strong" are password-health stats, so they count logins only.
	const { atRisk, strong } = useMemo(() => {
		let atRisk = 0;
		let strong = 0;
		for (const item of live) {
			if (isAtRisk(item)) atRisk += 1;
			else if (item.health === "strong") strong += 1;
		}
		return { atRisk, strong };
	}, [live]);
	// The whole group, so every other filter is lifted: a narrower list would hide the very login
	// this is for finding.
	const onShowReused = useCallback(
		(id: string) =>
			onSearchChange({
				samePassword: id,
				q: "",
				type: "all",
				health: "all",
				attachments: false,
				archived: false,
			}),
		[onSearchChange],
	);
	// A card is a different question than "which logins share this password".
	const selectHealth = (next: HealthFilter) =>
		onSearchChange({ health: next, samePassword: undefined });

	// Virtualize the row list so a large vault (1000+ entries) mounts only the
	// visible rows, not every EntryRow at once (the main open-time render cost).
	const scrollRef = useRef<HTMLDivElement>(null);
	const scale = useTextScale();
	// Above the default text size the search, the overview and the list header would leave the
	// list no room, so the whole screen scrolls as one instead and the list reads that scroll,
	// starting `scrollMargin` below its top.
	const large = useTextLarge();
	const mainRef = useRef<HTMLElement>(null);
	const rowsRef = useRef<HTMLDivElement>(null);
	const [scrollMargin, setScrollMargin] = useState(0);
	const hasRows = filtered.length > 0;
	useLayoutEffect(() => {
		const main = mainRef.current;
		// The rows' box exists only while there are rows to show.
		const rows = hasRows ? rowsRef.current : null;
		if (!large || !main || !rows) {
			setScrollMargin(0);
			return;
		}
		const measure = () =>
			setScrollMargin(
				Math.round(
					rows.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop,
				),
			);
		measure();
		// Anything above the rows that changes height moves them (the overview folding, a card).
		const observer = new ResizeObserver(measure);
		for (const child of main.children) observer.observe(child);
		return () => observer.disconnect();
	}, [large, hasRows]);
	const rowVirtualizer = useVirtualizer({
		count: filtered.length,
		getScrollElement: () => (large ? mainRef.current : scrollRef.current),
		scrollMargin,
		estimateSize: () => estimateRowHeight(scale),
		overscan: 8,
		initialOffset: initialScrollOffset,
		initialMeasurementsCache: measuredRows,
		getItemKey: (index) => `${filtered[index]?.id ?? index}@${scale}`,
	});
	const leave = useRef(onLeave);
	useEffect(() => {
		leave.current = onLeave;
	});
	// A layout cleanup runs before React detaches the list, so scrollTop is still on screen. The
	// virtualizer's own offset can lag it (a scroll whose event hasn't been handled yet).
	useLayoutEffect(
		() => () => {
			measuredRows = [...rowVirtualizer.itemSizeCache].map(([key, size]) => ({
				key,
				size,
				index: 0,
				start: 0,
				end: size,
				lane: 0,
			}));
			leave.current?.(rowVirtualizer.scrollElement?.scrollTop ?? 0);
		},
		[rowVirtualizer],
	);

	return (
		<main
			ref={mainRef}
			data-scroll-restoration-id={large ? VAULT_LIST_SCROLL_ID : undefined}
			className="flex-1 min-h-0 flex flex-col w-full max-w-5xl mx-auto px-4 py-5 text-large:overflow-y-auto text-large:pt-0"
		>
			{/* The top padding, as a block that scrolls away: padding on the scroller would also
			    hold the sticky list header that far below its top edge. */}
			<div aria-hidden className="hidden text-large:block shrink-0 h-5" />
			<VaultSearchBar
				search={search}
				onChange={onSearchChange}
				archivedCount={archivedCount}
				attachedCount={attachedCount}
				tags={tags}
				trailing={<AddDropdown onCreate={onCreate} />}
			/>

			<button
				type="button"
				onClick={onToggleStats}
				aria-expanded={!statsCollapsed}
				className="mb-3 flex w-full items-center justify-between px-1 py-1 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
			>
				<Trans>Overview</Trans>
				<ChevronDown
					className={`w-4 h-4 transition-transform duration-200 ${statsCollapsed ? "" : "rotate-180"}`}
				/>
			</button>

			{!statsCollapsed && (
				// Three across until large text leaves a card too narrow for its label, then one per line.
				<div className="@container mb-5">
					<div className="grid grid-cols-3 gap-3 @max-[18rem]:grid-cols-1 @max-[18rem]:gap-2">
						<StatCard
							label={t`Total Items`}
							count={live.length}
							selected={health === "all"}
							onSelect={() => selectHealth("all")}
						/>
						<StatCard
							label={t`At Risk`}
							icon={<TrendingDown className="w-3 h-3 text-destructive" />}
							count={atRisk}
							tone="destructive"
							selected={health === "atRisk"}
							onSelect={() => selectHealth("atRisk")}
						/>
						<StatCard
							label={t`Strong`}
							icon={<TrendingUp className="w-3 h-3 text-primary" />}
							count={strong}
							tone="primary"
							selected={health === "strong"}
							onSelect={() => selectHealth("strong")}
						/>
					</div>
				</div>
			)}

			<div className="flex-1 min-h-0 flex flex-col rounded-lg border border-border/50 bg-card/50 backdrop-blur-sm overflow-hidden text-large:flex-none text-large:overflow-clip">
				{/* Stays in view while the screen scrolls as one (large text), with the selection
				    actions in it. */}
				<div className="shrink-0 text-large:sticky text-large:top-0 text-large:z-20 text-large:bg-background">
					{selectMode ? (
						<SelectionBar
							selectedEntries={selectedEntries}
							hiddenCount={hiddenSelectedCount(selected, filtered)}
							allVisibleSelected={allSelected(selected, filtered)}
							onSelectAll={() => setSelected((prev) => selectAll(prev, filtered))}
							onDeselectAll={() => setSelected(EMPTY_SELECTION)}
							onExit={exitSelection}
							// Clears the selection but stays in selection mode: finishing one action
							// is usually the middle of a cleanup pass, not the end of it.
							onActionDone={() => setSelected(EMPTY_SELECTION)}
						/>
					) : (
						// No vertical padding on touch: the icon button already carries 14px of its own to
						// reach a 44px tap target, and the row's height is that button. Stacking the
						// container's 8px on top made a header that says "Items (12)" 60px tall.
						<div className="shrink-0 px-4 py-2 pointer-coarse:py-0 border-b border-border/50 flex items-center justify-between gap-3">
							{search.samePassword === undefined ? (
								<h3 className="text-sm">
									<Trans>Items ({filtered.length})</Trans>
								</h3>
							) : (
								<div className="flex items-center gap-1 min-w-0">
									<h3 className="text-sm truncate">
										<Trans>Same password ({filtered.length})</Trans>
									</h3>
									<Button
										variant="ghost"
										size="none"
										onClick={() => onSearchChange({ samePassword: undefined })}
										className="p-1.5 rounded-md shrink-0"
										aria-label={t`Show all items`}
										title={t`Show all items`}
									>
										<X className="w-3.5 h-3.5" />
									</Button>
								</div>
							)}
							{/* The only way into selection mode on a pointer surface; touch also has
							long-press. Nothing to select in an empty list. */}
							<Button
								variant="ghost"
								size="icon"
								onClick={() => setSelectMode(true)}
								disabled={filtered.length === 0}
								aria-label={t`Select items`}
								title={t`Select items`}
								// Matches the exit button in SelectionBar, so the header keeps one
								// height across both modes.
								className="pointer-coarse:p-3.5"
							>
								<ListChecks className="w-4 h-4" />
							</Button>
						</div>
					)}
				</div>
				<div
					ref={scrollRef}
					data-scroll-restoration-id={large ? undefined : VAULT_LIST_SCROLL_ID}
					className="flex-1 min-h-0 overflow-y-auto p-2 text-large:flex-none text-large:overflow-visible"
				>
					{filtered.length > 0 ? (
						<div
							ref={rowsRef}
							className="relative w-full"
							style={{ height: rowVirtualizer.getTotalSize() }}
						>
							{rowVirtualizer.getVirtualItems().map((row) => {
								const item = filtered[row.index];
								if (!item) return null;
								return (
									<div
										key={row.key}
										data-index={row.index}
										ref={rowVirtualizer.measureElement}
										// has-[[data-menu-open]]:z-10 lifts the row whose dropdown is open above the
										// rows below it. Each row is transform-positioned (its own stacking
										// context), so a z-index inside the row can't clear its neighbours.
										className="absolute top-0 left-0 w-full pb-1 has-[[data-menu-open]]:z-10"
										style={{ transform: `translateY(${row.start - scrollMargin}px)` }}
									>
										<EntryRow
											id={item.id}
											name={item.name}
											secondary={item.secondary}
											icon={item.icon}
											initials={item.initials}
											risk={riskOf(item.health)}
											onShowReused={item.reuseGroup !== undefined ? onShowReused : undefined}
											passkeys={item.passkeys}
											conflict={item.conflict}
											copyItems={item.copyItems}
											launchUrl={item.launchUrl}
											onSelect={onSelectEntry}
											onEdit={onEditEntry}
											onDelete={onDeleteEntry}
											onDuplicate={onDuplicateEntry}
											onAttach={onAttachEntry}
											onUse={onUseEntry}
											onFill={
												item.type === "login" && matchedIds?.has(item.id) ? onFillEntry : undefined
											}
											highlighted={matchedIds?.has(item.id)}
											selectMode={selectMode}
											selected={selected.has(item.id)}
											onToggleSelect={toggleRowSelect}
											onLongPress={longPressRowSelect}
										/>
									</div>
								);
							})}
						</div>
					) : (
						<div className="text-center py-12 text-muted-foreground text-sm">
							{search.archived ? (
								archivedCount === 0 ? (
									<Trans>Nothing is archived. Archived items are kept here, out of autofill.</Trans>
								) : (
									<Trans>No archived items found matching your search.</Trans>
								)
							) : items.length === 0 ? (
								<Trans>Your vault is empty. Add your first item.</Trans>
							) : health === "atRisk" ? (
								<Trans>No logins at risk.</Trans>
							) : (
								<Trans>No items found matching your search.</Trans>
							)}
						</div>
					)}
				</div>
			</div>

			{/* Below the list, and never during a bulk selection: mid-cleanup is not the moment, and
			    the card would push the selection bar's targets around under the cursor. */}
			{!selectMode && nudge}
		</main>
	);
}

function riskOf(health: LoginHealth | undefined) {
	return health === "strong" ? undefined : health;
}

interface StatCardProps {
	label: string;
	icon?: ReactNode;
	count: number;
	tone?: "primary" | "destructive";
	selected: boolean;
	onSelect: () => void;
}

/**
 * One Overview number, and the filter for the items it counts. The selected card wears a border
 * in its own colour; one always is, since Total Items is "no filter". A card with nothing to show
 * is disabled unless it is the one selected, so it can't empty the list by surprise.
 */
function StatCard({ label, icon, count, tone, selected, onSelect }: StatCardProps) {
	return (
		<Button
			variant="link"
			size="none"
			onClick={onSelect}
			aria-pressed={selected}
			disabled={count === 0 && !selected && tone !== undefined}
			className={cn(
				"relative block w-full overflow-hidden px-4 py-3 @max-[18rem]:py-2 rounded-lg border text-left text-foreground bg-linear-to-br from-card to-background backdrop-blur-sm",
				selected
					? tone === "destructive"
						? "border-destructive/60"
						: "border-primary/60"
					: "border-border/50 hover:border-border",
			)}
		>
			<div
				className={cn(
					"absolute inset-0 bg-linear-to-br to-transparent opacity-50",
					tone === "destructive" ? "from-destructive/5" : "from-primary/5",
				)}
			/>
			<div className="relative @max-[18rem]:flex @max-[18rem]:items-center @max-[18rem]:justify-between @max-[18rem]:gap-3">
				<div className="flex items-center gap-1.5 mb-0.5 min-w-0">
					<p className="text-xs text-muted-foreground">{label}</p>
					{icon}
				</div>
				<p
					className={cn(
						"text-2xl @max-[18rem]:text-base",
						tone === "destructive" && "text-destructive",
						tone === "primary" && "text-primary",
					)}
				>
					{count}
				</p>
			</div>
		</Button>
	);
}
