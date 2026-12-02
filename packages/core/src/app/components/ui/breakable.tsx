import { Fragment, type ReactNode } from "react";

const BEFORE = ".?&#";

/**
 * An address (a username, an email, a URL) with soft breaks where it reads naturally split: after
 * "@" and "//", before ".", "/", "?", "&" and "#". Text that wraps (above the default text size)
 * then breaks "octocat@ / example.com" rather than mid-word; text kept to one line is unchanged.
 * Anything with a space is prose and is left alone.
 */
export function breakable(text: string): ReactNode {
	if (/\s/.test(text)) return text;
	const parts: string[] = [];
	let start = 0;
	for (let i = 1; i < text.length; i++) {
		const prev = text[i - 1] as string;
		const cur = text[i] as string;
		const afterAt = prev === "@";
		const afterSlashes = prev === "/" && text[i - 2] === "/" && cur !== "/";
		const beforeMark = BEFORE.includes(cur) && !BEFORE.includes(prev);
		const beforeSlash = cur === "/" && prev !== "/" && prev !== ":";
		if (afterAt || afterSlashes || beforeMark || beforeSlash) {
			parts.push(text.slice(start, i));
			start = i;
		}
	}
	if (start === 0) return text;
	parts.push(text.slice(start));
	return parts.map((part, i) => (
		<Fragment key={i}>
			{i > 0 && <wbr />}
			{part}
		</Fragment>
	));
}
