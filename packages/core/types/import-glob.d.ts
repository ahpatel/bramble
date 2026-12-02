// Vite's glob, in the shapes core uses (app/whats-new.ts lazily, styles/no-pixel-text.test.ts
// eagerly), for core's own typecheck. The clients' typechecks include core's sources with
// vite/client, which declares the real one, so this sits outside src/ where they don't look.
interface ImportMeta {
	glob<T>(
		pattern: string,
		options: { query: "?raw"; import: "default" },
	): Record<string, () => Promise<T>>;
	glob<T>(
		pattern: string | string[],
		options: { query: "?raw"; import: "default"; eager: true },
	): Record<string, T>;
}
