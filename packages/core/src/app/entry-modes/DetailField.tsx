import { useLingui } from "@lingui/react/macro";
import { Check, Copy } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "../components/ui/button";
import { Markdown } from "../components/ui/markdown";
import { cn } from "../components/ui/utils";

interface DetailValueProps {
	children: ReactNode;
	mono?: boolean;
	// Revealed secrets wrap instead of truncating: they are revealed to be read.
	wrap?: boolean;
}

/** Value text for a detail row. Block-level because `truncate` on an inline span spills past the border. */
export function DetailValue({ children, mono, wrap }: DetailValueProps) {
	return (
		<span
			className={cn(
				"block text-sm",
				mono && "font-mono",
				wrap ? "break-all max-h-40 overflow-y-auto" : "truncate",
			)}
		>
			{children}
		</span>
	);
}

/**
 * A revealed secret numbered by character. The numbers are CSS content and the cells are inline,
 * so copy, innerText and screen readers get the secret in one piece.
 */
export function NumberedChars({ value }: { value: string }) {
	return (
		<span className="block">
			{Array.from(value, (char, i) => (
				<span
					// biome-ignore lint/suspicious/noArrayIndexKey: the position is the identity
					key={i}
					data-pos={i + 1}
					className="mr-0.5 mb-1.5 inline-block min-w-3.5 text-center align-top whitespace-pre after:block after:font-sans after:text-2xs after:leading-none after:text-muted-foreground after:tabular-nums after:content-[attr(data-pos)_/_'']"
				>
					{char}
				</span>
			))}
		</span>
	);
}

interface DetailFieldProps {
	// Shown above a standalone field; inside a Group it only names the copy button.
	label: string;
	children: ReactNode;
	// Label of the most recently copied field; when it equals `copyName` the
	// copy button shows its ✓ confirmation state.
	copied: string | null;
	copyName?: string;
	onCopy: () => void;
	// An extra control rendered before the copy button (e.g. a show/hide toggle).
	extraAction?: ReactNode;
	// One line at every text size, cut short, with the buttons beside it (a website).
	singleLine?: boolean;
}

/** One copyable read-only row. Unbordered: its DetailField.Group draws the frame. */
function DetailFieldItem({
	label,
	children,
	copied,
	copyName,
	onCopy,
	extraAction,
	singleLine,
}: DetailFieldProps) {
	const { t } = useLingui();
	const matched = copyName ? copied === copyName : false;
	return (
		// The value keeps 12rem, which grows with the text: with less beside them, the buttons go
		// under it rather than leave it a few letters a line. Basis 0, so a long value alone never
		// sends them under it.
		<div className={cn("flex items-center gap-2 px-3 py-2.5", !singleLine && "flex-wrap")}>
			<div className={cn("flex-1 basis-0", singleLine ? "min-w-0" : "min-w-[min(100%,12rem)]")}>
				{children}
			</div>
			<div className="ml-auto flex items-center gap-2">
				{extraAction}
				<Button
					variant="ghost"
					size="none"
					onClick={onCopy}
					className="p-1.5 rounded-md"
					aria-label={t`Copy ${label.toLowerCase()}`}
				>
					{matched ? (
						<Check className="w-3.5 h-3.5 text-primary" />
					) : (
						<Copy className="w-3.5 h-3.5" />
					)}
				</Button>
			</div>
		</div>
	);
}

/** One label over DetailField.Items, stacked flush in a single bordered block. */
function DetailFieldGroup({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="space-y-1.5">
			<p className="text-xs text-muted-foreground">{label}</p>
			<div className="rounded-md border border-border/50 divide-y divide-border/50">{children}</div>
		</div>
	);
}

/** One labelled, copyable read-only field shared by every mode's detail view: a Group of one Item. */
export const DetailField = Object.assign(
	function DetailField(props: DetailFieldProps) {
		return (
			<DetailFieldGroup label={props.label}>
				<DetailFieldItem {...props} />
			</DetailFieldGroup>
		);
	},
	{ Group: DetailFieldGroup, Item: DetailFieldItem },
);

interface DetailNotesProps {
	label: string;
	value: string;
	copied: string | null;
	copy: (label: string, value: string) => void;
}

/** Notes for a detail view, as markdown. Copy takes the saved text, markers and all. */
export function DetailNotes({ label, value, copied, copy }: DetailNotesProps) {
	const { t } = useLingui();
	return (
		<div className="space-y-1.5">
			<div className="flex items-center justify-between">
				<p className="text-xs text-muted-foreground">{label}</p>
				<Button
					variant="ghost"
					size="none"
					onClick={() => copy("notes", value)}
					className="p-1.5 rounded-md"
					aria-label={t`Copy ${label.toLowerCase()}`}
				>
					{copied === "notes" ? (
						<Check className="w-3.5 h-3.5 text-primary" />
					) : (
						<Copy className="w-3.5 h-3.5" />
					)}
				</Button>
			</div>
			<Markdown source={value || "-"} />
		</div>
	);
}
