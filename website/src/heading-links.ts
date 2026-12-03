// Every h2 and h3 in a page's body gets an id and a link to itself, at build time, so a reply can
// point at the exact section. MDX headings arrive with ids; hand-written ones get one from their
// text, the way MDX makes them.

const HEADING = /<(h[23])((?:\s[^>]*)?)>([\s\S]*?)<\/\1>/g;
const ID = /\sid="([^"]*)"/;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function plainText(html: string): string {
	return html
		.replace(/<[^>]*>/g, "")
		.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
			if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? entity;
			const hex = name[1] === "x" || name[1] === "X";
			return String.fromCodePoint(Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10));
		})
		.trim();
}

function escapeAttr(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

export function slugify(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.replace(/\s/g, "-");
}

export function withHeadingLinks(html: string): string {
	const used = new Set([...html.matchAll(/\sid="([^"]*)"/g)].map((m) => m[1]));
	return html.replace(HEADING, (whole, tag: string, attrs: string, inner: string) => {
		const text = plainText(inner);
		let id = ID.exec(attrs)?.[1];
		if (!id) {
			const base = slugify(text);
			if (!base) return whole;
			id = base;
			for (let n = 1; used.has(id); n++) id = `${base}-${n}`;
			used.add(id);
			attrs = ` id="${id}"${attrs}`;
		}
		// The heading is named by its text alone, or the link would be read as part of it.
		const title = `${id}-title`;
		return (
			`<${tag}${attrs} aria-labelledby="${title}"><span id="${title}">${inner}</span>` +
			`<a href="#${id}" class="heading-anchor" aria-label="Link to “${escapeAttr(text)}”">#</a></${tag}>`
		);
	});
}
