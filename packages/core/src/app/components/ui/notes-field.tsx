import { useLingui } from "@lingui/react/macro";
import {
	Bold,
	Code,
	Eye,
	Heading,
	Italic,
	Link,
	List,
	ListChecks,
	ListOrdered,
	type LucideIcon,
} from "lucide-react";
import { forwardRef, type KeyboardEvent, useImperativeHandle, useRef, useState } from "react";
import { type Edit, enterEdit, type Format, formatEdit } from "../../../util/markdown-edit";
import { Button } from "./button";
import { Markdown } from "./markdown";
import { TextArea, type TextAreaProps } from "./text-area";
import { cn } from "./utils";

function apply(el: HTMLTextAreaElement, edit: Edit) {
	el.focus();
	el.setSelectionRange(edit.start, edit.end);
	// execCommand keeps the edit on the native undo stack; it also fires the input event forms read.
	const done =
		edit.start === edit.end && !edit.text
			? true
			: document.execCommand?.(edit.text ? "insertText" : "delete", false, edit.text);
	if (!done) {
		// The prototype setter, so React's value tracker sees a change and the form hears the input.
		const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
		set?.call(el, el.value.slice(0, edit.start) + edit.text + el.value.slice(edit.end));
		el.dispatchEvent(new Event("input", { bubbles: true }));
	}
	el.setSelectionRange(edit.selStart, edit.selEnd);
}

/** A notes TextArea with a markdown toolbar and a preview. See docs/notes-markdown.md. */
export const NotesField = forwardRef<HTMLTextAreaElement, TextAreaProps>(function NotesField(
	{ onKeyDown, className, ...props },
	ref,
) {
	const { t } = useLingui();
	const inner = useRef<HTMLTextAreaElement>(null);
	useImperativeHandle(ref, () => inner.current as HTMLTextAreaElement, []);
	const [preview, setPreview] = useState<string | null>(null);
	const [active, setActive] = useState(0);

	const format = (f: Format) => {
		const el = inner.current;
		if (el) apply(el, formatEdit(el.value, el.selectionStart, el.selectionEnd, f));
	};

	const keyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
		onKeyDown?.(e);
		const el = e.currentTarget;
		// WebKit ends composition before the Enter that confirms it, which then reports keyCode 229.
		if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey) return;
		const mod = e.metaKey || e.ctrlKey;
		const key = e.key.toLowerCase();
		if (mod && !e.shiftKey && (key === "b" || key === "i")) {
			e.preventDefault();
			format(key === "b" ? "bold" : "italic");
		} else if (key === "enter" && !mod && !e.shiftKey && el.selectionStart === el.selectionEnd) {
			const edit = enterEdit(el.value, el.selectionStart);
			if (edit) {
				e.preventDefault();
				apply(el, edit);
			}
		}
	};

	const tools: [Format, LucideIcon, string][] = [
		["heading", Heading, t`Heading`],
		["bold", Bold, t`Bold`],
		["italic", Italic, t`Italic`],
		["bullet", List, t`Bulleted list`],
		["number", ListOrdered, t`Numbered list`],
		["task", ListChecks, t`Checklist`],
		["code", Code, t`Code`],
		["link", Link, t`Link`],
	];
	const tool = "p-1.5 rounded-md text-muted-foreground";
	// One tab stop for the toolbar; arrow keys, Home and End move between its buttons.
	const stop = preview !== null ? tools.length : active;
	const toolbarKey = (e: KeyboardEvent<HTMLDivElement>) => {
		const buttons = [
			...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not([disabled])"),
		];
		const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
		const to: Record<string, number> = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: -1 };
		if (at === -1 || !(e.key in to)) return;
		e.preventDefault();
		buttons.at((to[e.key] as number) % buttons.length)?.focus();
	};

	const footer = (
		<>
			{preview !== null && (
				<Markdown
					source={preview}
					className="max-h-[60vh] min-h-16 overflow-y-auto px-3 pt-3 pb-2"
				/>
			)}
			{/* Buttons keep focus (and the mobile keyboard) in the text. */}
			<div
				role="toolbar"
				aria-label={t`Formatting`}
				className="flex flex-wrap items-center gap-0.5 border-t border-input-border px-1.5 py-1"
				onMouseDown={(e) => e.preventDefault()}
				onKeyDown={toolbarKey}
			>
				{tools.map(([f, Icon, label], i) => (
					<Button
						key={f}
						variant="ghost"
						size="none"
						className={tool}
						aria-label={label}
						title={label}
						disabled={preview !== null}
						tabIndex={i === stop ? 0 : -1}
						onFocus={() => setActive(i)}
						onClick={() => format(f)}
					>
						<Icon className="size-4" />
					</Button>
				))}
				<Button
					variant="ghost"
					size="none"
					className={cn(tool, "ml-auto", preview !== null && "bg-accent text-foreground")}
					aria-label={t`Preview`}
					title={t`Preview`}
					aria-pressed={preview !== null}
					tabIndex={stop === tools.length ? 0 : -1}
					onFocus={() => setActive(tools.length)}
					onClick={() => setPreview((p) => (p === null ? (inner.current?.value ?? "") : null))}
				>
					<Eye className="size-4" />
				</Button>
			</div>
		</>
	);

	return (
		<TextArea
			ref={inner}
			{...props}
			className={cn(preview !== null && "hidden", className)}
			onKeyDown={keyDown}
			footer={footer}
		/>
	);
});
