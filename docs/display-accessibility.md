# Display accessibility

Bramble should be readable for someone with low vision on every device it runs on, with no
setup. In practice that means following the operating system's text size and contrast settings,
and offering the same settings inside Bramble where the OS has none.

The request that started this (r/BramblePass, 2026-12-01) came from someone with low vision who
imported their vault on iOS and found the entries too small to read. They asked whether Bramble
could follow iOS's text size and contrast settings. Until then it followed neither, anywhere.

**Status (2026-12-01):** steps 1 to 4 of "Order of work" are built: the Text size and Increase
contrast settings, every OS signal below, contrast themes, Bold Text, Reduce Motion and
Transparency, and the native and in-page screens. The help article is `make-text-larger.mdx`.
Android was checked on a Pixel 8 the same day, and iOS in the simulator (below). Still owed: an
iPhone and the AutoFill sheet presented from Safari, macOS, Windows and Linux (built and tested in
Chromium only, with their native code typechecked against each SDK), the App Store accessibility
labels, and the screen reader round.

## Where things stood

Every Bramble screen except the native AutoFill sheets is one React UI in `packages/core`,
rendered by four shells: the extension popup and options page, the iOS and Android apps
(WKWebView and Android WebView), the desktop app (Tauri), and the desktop Spotlight window. That
is good news, because one change reaches all of them:

- App text uses Tailwind's rem sizes (about 550 uses of `text-xs` to `text-4xl`). The root is
  pinned: `--font-size: 16px` in `packages/theme/theme.css`, applied as
  `html { font-size: var(--font-size) }` in `packages/core/src/styles/theme.css`. One variable
  sets nearly all app text.
- Exceptions that a scale would miss: 18 `text-[10px]` and `text-[11px]` in 13 core files (the
  "Reused" badge and the created and updated dates among them), 32 px font sizes in the
  extension's in-page UI (`autofill-ui.ts`, `content/html/corner-styles.ts`,
  `content/html/dropdown-styles.ts`, `corner-field.html`), 29 fixed-size fonts in the iOS
  AutoFill sheet, 17 in the macOS one, and 1 in the iOS QR scanner. Android's native
  screens use `sp` and already follow the system.
- No OS display setting is read anywhere. The only accessibility media query in the app is one
  `prefers-reduced-motion` check in `scroll-edges.tsx`.
- Zoom is unavailable too: the mobile viewport sets `user-scalable=no`, and the desktop app has
  no zoom keys (`zoomHotkeysEnabled` is unset).

## What the spike found

Run on 2026-12-01 against the mobile web build in Chromium, at a 390×844 phone size and the
extension popup's 500×550, on the vault list, an entry, the edit form, the generator, Settings
and the unlock screen. Four sizes: 100%, 135% (iOS's largest standard size), 200% (Android's
maximum) and 312% (iOS's largest accessibility size, AX5). Each size was tried three ways:

| Strategy | What grows | Result |
|---|---|---|
| Zoom-like: scale the root font size | text, spacing, rem widths | Breaks first. At 200% the vault name runs into the header icons and the vault list shrinks to a sliver under the search bar and overview cards. At 312% the page scrolls sideways, and the Settings button and the entry's Edit button sit off-screen. |
| Text only: scale the root, pin spacing to px | text | Holds best. No sideways scrolling on any screen up to 312%. Every remaining problem is local to one component (below). |
| Spacing at half the text rate | text, then spacing and icons at half speed | Icons and avatars keep their proportion, but the header collides at 200% and rows have even less room for names. |

What still goes wrong with text-only scaling, all fixable component by component:

- **Names get cut off.** Entry names and usernames shrink to a few letters in the list
  ("Royal Bank on…", "octoc…") and in the entry header. For a password manager this is the
  main harm, because entries can no longer be told apart.
- **Settings rows** keep a fixed-width control beside the label, so the label wraps one word per
  line ("Lock / the / vault / and / require…").
- **Fixed-height controls clip their text.** At 312% the search placeholder spills out of its
  field, and on the unlock screen the "Master password" label collides with the value.
- **Icons stay 16 px** beside 50 px text, and avatar initials overflow their tile.
- **Headings grow as fast as body text.** At 312% the unlock heading takes two thirds of the
  screen. iOS itself grows its large titles about half as fast as body text.
- **Button strips run off the edge:** generator modes, the Markdown toolbar. Settings tabs
  already scroll.
- **Pixel-sized text doesn't grow at all:** the "Reused" badge and the dates.
- The three **overview cards** stay side by side and wrap "Total Items" into a column.

The spike also rendered the app with Windows contrast themes (`forced-colors: active`):
**switches lose their fill and knob, so on and off look identical** ("Offer to save logins",
which is on, looks the same as the two switches beside it that are off), the vault colour swatches
disappear, and the logo disappears. Everything else stays legible.

Last, a check that container queries written in rem follow the root font size: they do, in
Chromium and Firefox. So "is there room for this layout" can be written in text units and
re-evaluates by itself when the text size changes. WebKit should behave the same (the spec says
so) but wasn't run, because this machine had no simulator.

## Goals

- Every Bramble surface follows the OS text size where the OS has one, with no setup, and
  updates when the person changes it.
- One Text size setting in Bramble on every platform, for systems without their own (macOS,
  browsers) and for people who want Bramble larger than the rest of their phone.
- Readable and usable up to iOS AX5 (312%) on phones, 225% on Windows and 200% in the
  extension popup: no clipped text, no control out of reach, and entry names shown in full.
- Increase contrast, Bold Text, Reduce Motion, Reduce Transparency and Windows contrast
  themes honoured.
- Applied before the vault is unlocked. The unlock screen is the first thing anyone reads.

## Non-goals

- Screen reader support (VoiceOver, TalkBack, Narrator). That is its own track, and is next once
  this lands (see "Order of work").
- Custom fonts, such as fonts for dyslexia. Possible later, on top of the same tokens.
- A visual redesign.

## Anti-goals

- **A separate accessibility mode** with its own screens. One UI that reflows, or the large-text
  version falls behind the moment a feature ships.
- **Zoom-like scaling** that makes everything bigger and leaves room for two rows.
- **The setting leaving the device.** It is never synced and never sent anywhere.
- **Capping the size** below what the OS offers. People at AX5 are the ones who need this most.

## Approaches considered

1. **Scale text through the root font size, with spacing pinned to px (chosen).** One variable,
   set early, reaches every app screen. rem-based container queries and widths still follow the
   text, so a component can ask whether there is room for its normal layout. The spike shows the
   remaining work is local to components.
2. **Zoom** (webview zoom, browser zoom, or scaling spacing along with text). The cheapest to
   switch on, and it breaks first: the spike's worst results. It also gives each surface its own
   zoom keys and state.
3. **Scale each text token and leave the root at 16 px.** The same text sizes as 1, but rem
   widths and container queries no longer follow the text, so every "is there room" decision
   would need JavaScript measuring.
4. **Native screens per platform** (SwiftUI, Compose). They get Dynamic Type for free, but
   it means rewriting the app four times.

For the OS signal on mobile, an in-repo Capacitor plugin was chosen over the `-apple-system-body`
CSS font, which is iOS-only and carries none of the other settings, and over the
`@capacitor/text-zoom` package, which is a new dependency that reports text size only.

## Design

### The scale

- `--text-scale` (unitless, default 1) on `<html>`, and
  `html { font-size: calc(var(--font-size) * var(--text-scale)) }`.
- Tailwind's `--spacing` pinned to `4px` in core's `@theme`, so padding, gaps and fixed widths
  stay put. It equals today's `0.25rem` at 100%, so nothing moves for anyone at the default.
  This lives in core, not `packages/theme`: the website keeps rem spacing and browser zoom.
- **Headings grow more slowly.** `--text-xl` and up are multiplied by
  `(1 + (s - 1) × 0.6) / s`, so a heading grows at 60% of the body rate (about 2.3× at AX5,
  close to what iOS does with its titles).
- **Icons grow at half the text rate** (1.5× at 200%), from an `--icon-scale` derived from the
  same variable. About 200 icon size classes in core need to move onto it. Whether through a
  codemod onto an icon size utility, or something else, is the builder's call.
- **No pixel font sizes in the app.** The 18 literals become rem tokens (a `text-2xs` for 10 px),
  with a test that fails on new ones.

### Layout rules

These come straight from the spike. Each is a container query in rem, so it switches on when the
text no longer fits, not at a fixed size:

- **Names wrap instead of truncating.** In entry rows, the entry header, the vault switcher and
  the AutoFill pickers, an entry's name and username are never cut off at large sizes. The row
  stacks: name, then username on its own line, then badges. Actions stay at the edge. Long URLs
  may still truncate, since the entry shows them in full.
- **Settings rows** put the control under the label, at full width, when they get narrow.
- **Controls size to their text:** minimum heights instead of fixed heights, and floating
  labels positioned in `em`.
- **Strips** (generator modes, Markdown toolbar) wrap, or scroll with the same edge chevron as
  the Settings tabs.
- **Overview cards** stack into one column.
- **Dialog buttons** stack vertically.
- **The header** truncates the vault name first; the switcher shows names in full.
- **The vault list** today assumes every row is 60 px (`VaultHome.tsx`: the virtualizer's
  `estimateSize`, which scroll restore also reads). Rows that grow and wrap break that
  assumption. The row height has to come from the scale, or rows have to be measured, without
  breaking scroll restore. This is the riskiest part of the work.

### Where the scale comes from

**Text size** is a device setting, like Theme: it must apply before unlock, so per
[synced-settings.md](synced-settings.md) it can never be synced. It is read before first paint
the way the theme is, so the screen never jumps. In the extension, it also has to reach the
content scripts.

Choices: **System** (the default), then fixed steps: 85%, 100%, 115%, 130%, 150%, 175%,
200%, 250%, 310%. Fixed steps rather than a free slider keep the choice coarse, which matters for
the in-page UI below. An explicit step overrides the OS value.

What **System** means on each platform:

| Platform | Source | Updates live |
|---|---|---|
| iOS | Dynamic Type: `UIFontMetrics(forTextStyle: .body).scaledValue(for: 17) / 17`, from an in-repo plugin | Yes, on `UIContentSizeCategory.didChangeNotification` |
| Android | The effective `sp` scale, `applyDimension(SP, 16) / applyDimension(DIP, 16)`, which includes Android 14's nonlinear curve | Yes, with `onConfigurationChanged` |
| Windows | `UISettings.TextScaleFactor` (100% to 225%), through the `windows` crate the app already uses | Yes, `TextScaleFactorChanged` |
| Linux | `text-scaling-factor` from the XDG settings portal | Yes, `SettingChanged` |
| macOS | No system text size reaches third-party apps, so 100% | n/a |
| Browser extension | The browser's default font size (Chrome: Settings, Appearance, Font size), as the computed `medium` size divided by 16 | When the popup opens |

Two Android details matter. The WebView sets its own text zoom from the system font scale
when it is created, so Bramble sets `textZoom` to 100 and applies the scale itself; otherwise
text would be scaled twice, and unevenly. And `fontScale|fontWeightAdjustment` join
`MainActivity`'s `configChanges`, because otherwise changing the text size restarts the
activity. That reloads the WebView, which locks the vault and loses an unsaved edit.

On the desktop, Ctrl or Cmd with plus, minus and 0 step the same Text size setting, so the size
persists and reflows like everywhere else. This also closes the desktop zoom gap. Browser zoom
in the extension popup is left alone.

### Contrast and other OS settings

| OS setting | How Bramble learns it | What changes |
|---|---|---|
| Increase contrast (iOS, macOS, Windows), Android's contrast level and high-contrast text | `prefers-contrast: more`, plus the native plugin where a WebView doesn't map it, plus an in-app **Increase contrast** setting (System or On) | A higher-contrast token set in `packages/theme`: muted text closer to the foreground, stronger borders, solid surfaces instead of gradients and blur, a thicker focus ring, underlined links |
| Windows contrast themes | `forced-colors: active` | Switches get a border and a knob drawn in system colours; colour swatches keep their colour (`forced-color-adjust: none`, since the colour is the choice); the logo draws in `currentColor` |
| Bold Text (iOS), font weight (Android 12+) | Native plugin | `--font-weight-*` tokens go up one step, and body text reads its weight from a token too |
| Reduce Motion | `prefers-reduced-motion`, which every WebView already maps | One global rule in core shortens animations and transitions to near zero |
| Reduce Transparency | `prefers-reduced-transparency` in Chromium, the native plugin on iOS | Solid surfaces where there is blur or translucency (Spotlight, gradient shells) |

### Native screens

- **iOS AutoFill sheet:** its 29 fixed fonts become text styles, and icon and row sizes use
  `@ScaledMetric`, so it follows Dynamic Type. Long names wrap. An explicit Text size step from
  the app reaches it through the App Group the app already shares with it, applied with
  `.dynamicTypeSize(_:)`.
- **macOS AutoFill sheet:** its 17 fixed fonts take the desktop app's Text size, shared the same
  way. macOS has no system text size to follow.
- **Android autofill and unlock screens:** already in `sp`, so they follow the system. An
  explicit step applies through a configuration context with that font scale.
- **Extension in-page UI** (the picker, save card and corner field): its 32 px sizes become
  `calc(<n>px * var(--bramble-text-scale))`, set on the shadow host from the same setting.
  Trade-off: a page can measure the picker's frame, so it can tell which step someone chose. With
  System, the step only repeats what the browser already tells every page about its font size,
  so nothing new is revealed; an explicit step is one more coarse value. That is acceptable for
  something a person chose so they can read, and it is why the steps are few.

### Settings UI

Settings, General, Appearance gets two rows beside Theme and Language:

- **Text size:** System, or a step. With System chosen, the row shows the size the system is
  giving, for example "System (135%)".
- **Increase contrast:** System or On.

### Tests

- A Playwright spec in the mobile web build that walks the core screens at 100%, 200% and 312%
  and fails on sideways scrolling, controls outside the viewport (except designated scroll
  strips), and truncated entry names. It grows from the spike's probe.
- A forced-colours pass (Chromium's `emulateMedia({ forcedColors: "active" })`) checking that a
  switch's on and off states render differently.
- A unit test that fails on pixel font sizes in core.
- Device checks, below.

## Order of work

1. **Core scale, the Text size setting and the layout rules.** This alone solves the request:
   someone on iOS can set Bramble to 200%. It reaches every shell at once, and gives the desktop
   app and extension their only text size control.
2. **Following the OS:** the iOS and Android plugin, Windows, Linux, and the browser's font
   size.
3. **Contrast:** Increase contrast, forced colours (the switch bug first), Bold Text, Reduce
   Motion, Reduce Transparency.
4. **Native screens:** iOS and macOS AutoFill sheets, the extension's in-page UI.
5. **Telling people:** a help article, and the App Store's accessibility labels (Larger Text,
   Sufficient Contrast, Dark Interface, Reduced Motion) once each is true.

Then the screen reader round: dialog focus, field errors, the picker's semantics, and a real
VoiceOver and TalkBack pass.

## Device checks owed

The spike ran in Chromium only. Before calling each phase done:

- **iOS (WKWebView): done in the simulator** (iPhone 17, iOS 26.4). Every Dynamic Type size
  reaches the open app with the vault unlocked and the page not reloaded. The plugin had read
  `UIFontMetrics.scaledValue`, a gentler curve than the type itself (48pt at AX5, where body text
  is 53pt), so the app ran small at every large size; it now reads the body font's size, 312% at
  AX5. WebKit follows Increase Contrast (`prefers-contrast: more`) and Reduce Motion live, and the
  plugin brings Bold Text and Reduce Transparency, also live. The walk of every screen at 100%,
  200% and 310% is clean in WebKit. Still owed: an iPhone.
- **Android WebView: done** on a Pixel 8 (Android 17, WebView 158), and repeatable with
  `e2e/android/text-size.spec.ts`. At Android's largest font size, 16sp body text is 175%, as
  Android grows large text less than small. Bramble follows a change while it is open, with the
  vault still unlocked and the page not reloaded, and Bold Text the same. Started at that size,
  the WebView's own text zoom would double the text again (56px rather than 28px); the plugin's
  `textZoom = 100` stops that, and the spec fails without it. A contrast change arrives as new
  theme overlays, which relaunched the activity and reloaded the page: the vault stayed unlocked,
  but whatever was open was lost. `assetsPaths` in `configChanges` (Android 16 and later) keeps
  the page. The WebView never matches `prefers-contrast: more`, so the plugin is the only source
  of contrast there. It reads Remove animations into `prefers-reduced-motion` only as it starts,
  so the plugin reports that too and the page follows a change at once.
- **Windows:** `TextScaleFactor` and forced colours in WebView2.
- **Linux:** the portal value under GNOME and KDE.
- **The AutoFill sheets** at the largest sizes on macOS, and iOS's presented from Safari (the
  simulator can't be tapped from a script). iOS's views were drawn at AX5 by a throwaway app that
  compiles the extension's sources: the title rows broke "Bram- / ble" and "Can- / cel", emails
  hyphenated mid-word and the password placeholder was cut. The title rows now stop growing at
  the first accessibility size, addresses break at "@" and dots, buttons stack the icon over the
  label, and the field gets a label over it. Android's is done: its unlock
  screen and login picker follow Text size, and above the default size names wrap rather than
  being cut, the initials grow at the icon rate, headings at 60% of the text rate, and the
  password field gets a label over it, as a hint would be cut short at 310%.

## Left to the builder, and what was chosen

- **What large text gives up first:** the header's buttons take a row of their own before the
  vault's name is cut (it keeps 9rem); a detail row's buttons go under the value (it keeps
  12rem); a full-width button's icon goes over its label; the Overview starts folded until the
  user opens or folds it themselves; addresses break at "@", "//" and dots (`breakable`).

- **Icon sizes:** no codemod. `svg.lucide` sets `--spacing` to the icon rate, so every size
  utility on an icon grows with it, and `icon-sized` does the same for the tiles that hold them.
- **Truncation:** above the default size (`data-text-large` on `<html>`) one rule in
  `styles/theme.css` turns every `truncate` into wrapping text. Text that must stay on one line
  opts out with `whitespace-nowrap`, which floating field labels and the header's vault name do.
- **The vault list:** rows are measured as they render, and the measurements outlive a remount,
  keyed by entry and text scale, so a restored offset lands on the same row whatever the rows'
  heights. Above the default size the whole screen scrolls as one, with the list's header pinned,
  because the search, filters and overview left the list no room in a popup.
- **Contrast values:** muted text at oklch 38% (light) and 86% (dark), borders and field edges
  at 3:1 or better against the page. Not yet measured with the visual round's pixel method.
- **Breakpoints:** container queries at 15rem (entry rows, filter pills), 17rem (the entry
  header), 18rem (overview cards, donation cards) and 19rem (Settings rows), none of which
  triggers at the default size on a 390px phone or in the popup.
- **Tests:** `e2e/extension/display.spec.ts` (the popup at 500×550) and
  `e2e/sync/text-size-phone.spec.ts` (390×844) walk every screen at 100%, 200% and 310%;
  `list-scroll-restore.spec.ts` restores at 200% with rows of different heights.
