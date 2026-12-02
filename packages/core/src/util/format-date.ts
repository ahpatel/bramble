import { i18n } from "@lingui/core";

// Format dates with the active app locale (Lingui's i18n instance), not the browser
// default, so they match the rest of the UI. Accept an epoch-ms timestamp or a Date. A value no
// Date can hold formats as "": dates come from other devices, and one must not throw mid-render.

function format(value: number | Date, options: Intl.DateTimeFormatOptions): string {
	const date =
		value instanceof Date ? value : new Date(typeof value === "number" ? value : Number.NaN);
	return Number.isNaN(date.getTime()) ? "" : i18n.date(date, options);
}

/** Localized medium date, e.g. "Jan 13, 2026". */
export function formatDate(value: number | Date): string {
	return format(value, { dateStyle: "medium" });
}

/** Localized medium date + short time, e.g. "Jan 13, 2026, 4:05 PM". */
export function formatDateTime(value: number | Date): string {
	return format(value, { dateStyle: "medium", timeStyle: "short" });
}

/**
 * Localized "in 12 minutes" / "in 2 hours" / "in 3 days", rounded to the largest unit that fits.
 *
 * `Intl.RelativeTimeFormat` rather than a hand-rolled plural, because it gets the plural rules of
 * every locale right for free, which a `<Plural>` per unit would only get right for English.
 * `numeric: "always"` on purpose: "auto" produces "next hour", which reads oddly for a countdown.
 */
export function formatIn(ms: number): string {
	if (!Number.isFinite(ms)) return "";
	const rtf = new Intl.RelativeTimeFormat(i18n.locale, { numeric: "always" });
	const minutes = Math.round(ms / 60_000);
	// Never "in 0 minutes": under a minute is still a wait, and rounding it away reads as a bug.
	if (minutes < 60) return rtf.format(Math.max(1, minutes), "minute");
	const hours = Math.round(minutes / 60);
	if (hours < 24) return rtf.format(hours, "hour");
	return rtf.format(Math.round(hours / 24), "day");
}

/**
 * Localized "now" / "5 minutes ago" / "yesterday" / "3 days ago" for a past epoch-ms, rounded to
 * the largest unit that fits. Under a minute is "now", so a value that updates every few seconds
 * doesn't flicker.
 */
export function formatAgo(at: number, now = Date.now()): string {
	if (!Number.isFinite(at)) return "";
	const rtf = new Intl.RelativeTimeFormat(i18n.locale || "en", { numeric: "auto" });
	const sec = Math.round((at - now) / 1000);
	const abs = Math.abs(sec);
	if (abs < 60) return rtf.format(0, "second");
	if (abs < 3600) return rtf.format(Math.round(sec / 60), "minute");
	if (abs < 86_400) return rtf.format(Math.round(sec / 3600), "hour");
	return rtf.format(Math.round(sec / 86_400), "day");
}

/** Localized medium date + time to the second, e.g. "Jan 13, 2026, 4:05:22 PM".
 * For the password changelog, where two rotations can land seconds apart. */
export function formatDateTimeExact(value: number | Date): string {
	return format(value, { dateStyle: "medium", timeStyle: "medium" });
}
