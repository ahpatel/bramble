# Themes

Discussion #48 asked for a themable UI, with themes as JSON or YAML that people can share. This
is the first step: a palette format, Catppuccin and Legacy as the built-in palettes, and a Colors choice
for each vault under Settings > Appearance > Theme, beside the light/dark Mode. A palette per vault
also says which vault is open, which the discussion asked for too.

**Status (2026-12-02):** preliminary. Built-in palettes only; nothing reads a palette from a file
or a paste yet.

## The format

A palette is a JSON file in `packages/theme/palettes/`:

```json
{
  "family": "Catppuccin",
  "name": "Mocha",
  "light": { "background": "#eff1f5", "foreground": "#4c4f69", "...": "..." },
  "dark": { "background": "#1e1e2e", "foreground": "#cdd6f4", "...": "..." }
}
```

- `family` is optional. Palettes that share one are listed together under it, each by its
  `name`, the way theme families like Catppuccin come in flavors.
- `light` and `dark` are each optional. A token a palette leaves out keeps Bramble's color for
  that mode, so a palette can change only the accent, or only dark mode.
- Their keys are theme.css tokens, without the `--`. Only the 17 the UI draws with are accepted
  (`PALETTE_TOKENS` in `packages/core/src/app/palettes.ts`); an unknown key is an error, so a typo
  is caught rather than ignored.
- Values are `#rgb` or `#rrggbb`. Nothing else: no `url()`, `var()` or other CSS, so a palette
  someone shares can't make the app fetch anything or reach past the color it names.
- `paletteSchema` (zod) is the format's definition.

## How it applies

A palette belongs to a vault, and is stored like its name and color (multiple-vaults.md "Vault
colours"): a synced setting, `vault.palette`, holding the palette's id, so the vault looks the
same on every device, and a copy on its registry record (`palette`) for the screens that show it
locked. `useVaultIdentitySync` keeps the copy in step while the vault is open. An id this build
doesn't have, such as one a newer build synced, reads as Bramble's and is left alone in sync.
The Mode stays a device setting.

The app draws with the chosen vault's palette, on its unlock screen and while it is open
(`useShowVaultPalette`, mounted once at the app's root). With no vault chosen, on the picker and
the first-run screen, it is Bramble's. So is the setup view (creating, joining or restoring a
vault, and importing), which is its own root with no vault.

At launch the vault list loads from storage, so the app's root starts with the palette it last
drew with (`vault-palette-last` in localStorage, written by `ThemeProvider remember`) and keeps it
until the list is in. The app reopens on the vault it last showed, so that is nearly always the
right one, and the first frame React draws is already in it. Any change after that (a palette
picked in Settings, another vault chosen, light or dark) cross-fades over 250 ms through
`document.startViewTransition`, where the webview has it, and is instant under Reduce Motion.

`ThemeProvider` calls `applyPalette`, which sets the current mode's colors as inline custom
properties on `<html>` and removes the rest, so they beat `:root` and `.dark` in theme.css. A
palette's accent is also its tint, and its card is also what menus are drawn on.

Increase contrast wins over a palette: its token overrides in `packages/core/src/styles/theme.css`
are `!important`, which beats an inline value.

## Legacy

Legacy is Bramble as it was before its December 2026 look, for anyone who prefers it. Its colors are
a palette file like the others (`legacy.json`). It is the only palette that changes more than color,
so the rest of it is a stylesheet, `packages/core/src/styles/legacy.css`, keyed on the `data-palette`
attribute `applyPalette` sets on `<html>`:

- the system's font instead of Inter and Nunito, at 16px instead of 18.24px;
- the 4px spacing step and the smaller corners, with square-ended buttons (`--radius-control`);
- grey square list icons instead of the 64 colors, and upright group headings;
- no tint: links, switches and the focus ring are black on light and white on dark. The extension's
  autofill menu gets the same through the "Black and white" tint.

The layout is today's: the old screens, their cards and the old Sync tab don't come back. A palette
file still holds colors only, so a shared one can't do any of this.

New UI needs nothing extra for Legacy as long as it uses the theme's tokens: `rounded-control` for a
button-like shape (not `rounded-full`, which stays round), `font-heading` for titles, and the spacing
and radius scales.

## Accessibility

Every built-in palette must define every token in both modes and pass WCAG AA: 4.5:1 for text on
the surfaces it sits on, 3:1 for field edges and the focus ring (`palettes.test.ts`, which lists
the pairs). A field's label is muted text on the field's fill, which a palette can't set: Bramble's
translucent fill over the palette's card, as in a dialog (`styles/contrast.test.ts`).

## Catppuccin

Catppuccin has one light flavor, Latte, and three dark ones. Bramble offers a palette per dark
flavor (Frappé, Macchiato and Mocha, under Catppuccin), each with Latte for light mode, so the
choice named is the one that differs. Each is a whole palette file, Latte included, so it can be shared
on its own.

The contrast rules held it to a few choices:

| Token | Latte | Frappé | Macchiato, Mocha | Why |
|-------|-------|--------|------------------|-----|
| background, card | Base, Base | Mantle, Base | Base, Surface 0 | Mauve and Red on Latte's Mantle are 4.45 and 4.46:1; Frappé's Red on Surface 0 is 3.57:1 |
| muted, muted-foreground | Mantle, Subtext 1 | Base, Subtext 1 | Surface 0, Subtext 1 | Latte's Subtext 0 is 4.06:1 on Mantle; the dark flavors' Subtext 0 is 3.69 to 4.06:1 on a field |
| border | Surface 0 | Surface 0 | Surface 1 | |
| primary, accent | Mauve | Mauve | Mauve | |
| ring | Blue | Lavender | Lavender | Latte's Lavender is 2.81:1 |
| input-border | Overlay 2 | Overlay 1 | Overlay 1 | |
| warning | Yellow, darkened to `#9f5200` | Yellow | Yellow | Latte's Yellow is 2.31:1 |
| success | Green, darkened to `#0c7900` | Green | Green | Latte's Green is 2.96:1 |

The darkened colors keep the original's OKLCH hue and lower its lightness until both Base and
Mantle clear 4.6:1.

## Not yet

- Importing a palette (a file or a paste), so community palettes don't need a release.
- Surfaces outside the React UI: the native AutoFill sheets and the desktop's Quick Access window.
  Neither follows the Mode either. The extension's save card does both; the autofill menu uses the
  palette and tint but takes light/dark from the field (docs/autofill.md, "The menu's look").
- About 90 hard-coded Tailwind colors in `packages/core` (vault colors, password strength, badges)
  stay as they are.
- Before any script runs, the page is blank in theme.css's pre-mount color, which follows the OS
  scheme and Bramble's colors (about 40 ms in a dev build), then switches without a fade.
- An older build drops `palette` from the registry when it rewrites it, as it does `color`; the
  next open on a current build puts it back from sync.

The Catppuccin colors are from [catppuccin/palette](https://github.com/catppuccin/palette) (MIT).
