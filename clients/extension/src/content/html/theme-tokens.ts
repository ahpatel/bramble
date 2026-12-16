// Bramble's popover colours (packages/core/src/styles/theme.css; theme-tokens.test.ts holds the
// values to it) as the --tp-* tokens the UI drawn over pages paints with: light on `box`, dark under
// `.tp-dark`, which paintColors sets from Settings > Appearance (or the field's scheme for the menu)
// and lays a vault's palette over (content/theme-colors.ts). The tint is the shown vault's colour,
// picked by a `.tp-tint-*` class the same way; with none it is Bramble's own (Old rose), and black
// and white (`mono`) is the text colour itself. It only marks: a link's text, the focus ring, the
// bar on the row the keys are on.
// The menu and the save card share all of it. The iframe menu (autofill-ui.ts) and the card's
// username box (corner-field.html) can't import, so they carry this block verbatim;
// template-parity.test.ts checks.
export const themeTokens = (box: string): string => `
			${box} {
				color-scheme: light;
				--tp-surface: #ffffff; /* --popover */
				--tp-foreground: oklch(21% 0.0144 255); /* --popover-foreground */
				--tp-muted: oklch(52% 0.0192 255); /* --muted-foreground */
				--tp-border: oklch(21% 0.0144 255 / 0.13); /* --border */
				--tp-primary: oklch(21% 0.0144 255); /* --primary */
				--tp-on-primary: #ffffff; /* --primary-foreground */
				--tp-fill: oklch(55% 0.024 255 / 0.13); /* --muted */
				--tp-field-border: oklch(62% 0.0192 255); /* --input-border */
				--tp-tint-h: 12;
				--tp-tint-c: 0.075;
				--tp-tint-l: 82%;
				/* --tint-ink: the pastel is too pale to be text on white. */
				--tp-ink: oklch(43% calc(var(--tp-tint-c) * 1.45) var(--tp-tint-h));
			}
			${box}.tp-dark {
				color-scheme: dark;
				--tp-surface: oklch(28.5% 0.012 255);
				--tp-foreground: oklch(97% 0.0048 255);
				--tp-muted: oklch(76% 0.0192 255);
				--tp-border: oklch(97% 0.0048 255 / 0.14);
				--tp-primary: oklch(97% 0.0048 255);
				--tp-on-primary: oklch(22.5% 0.0096 255);
				--tp-fill: oklch(70% 0.024 255 / 0.2);
				--tp-field-border: oklch(58% 0.0192 255);
				--tp-ink: oklch(var(--tp-tint-l) var(--tp-tint-c) var(--tp-tint-h));
			}
			${box}.tp-tint-berry { --tp-tint-h: 325; --tp-tint-c: 0.07; --tp-tint-l: 78%; }
			${box}.tp-tint-leaf { --tp-tint-h: 135; --tp-tint-c: 0.09; --tp-tint-l: 82%; }
			${box}.tp-tint-sky { --tp-tint-h: 235; --tp-tint-c: 0.065; --tp-tint-l: 85%; }
			${box}.tp-tint-honey { --tp-tint-h: 85; --tp-tint-c: 0.12; --tp-tint-l: 85%; }
			${box}.tp-tint-rust { --tp-tint-h: 50; --tp-tint-c: 0.12; --tp-tint-l: 83%; }
			${box}.tp-tint-teal { --tp-tint-h: 180; --tp-tint-c: 0.07; --tp-tint-l: 87%; }
			${box}.tp-tint-rose { --tp-tint-h: 350; --tp-tint-c: 0.11; --tp-tint-l: 82%; }
			${box}.tp-tint-slate { --tp-tint-h: 240; --tp-tint-c: 0.035; --tp-tint-l: 82%; }
			${box}.tp-tint-mono { --tp-ink: var(--tp-foreground); }
`;
