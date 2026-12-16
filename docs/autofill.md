# Autofill

How stored credentials reach a web page: the index, hostname matching, the fill
model, and the corner prompt for capturing new logins. Types and the adapter
contract are in `packages/core/src/adapters/autofill.ts`; the page-side logic is
in `content-script.ts`; matching and the dedupe decision live in `background.ts`.
Field detection (which page inputs are what) is its own doc:
[field-detection.md](field-detection.md).

## The index

When the vault unlocks, the popup pushes a searchable **index** of logins,
cards and identities to the background service worker (`setIndex`), so autofill works while the
popup is closed. The index is cleared on lock. It is decrypted plaintext and is
held in background memory only, never persisted (see [storage.md](storage.md)).

- **Logins** are matched to a page by hostname. Each login carries the list of
  hostnames it is registered against, derived from its URLs at index-build time
  with empty or unparseable URLs dropped. One login can cover many sites.
- **Identities** are not tied to a hostname either. Every identity is offered on a form section
  that asks about a person, and a pick returns only the details that section asks for. The index
  holds what a form may ask for and never an identity's notes or custom fields. See
  [identities.md](identities.md).
- **Cards** are not tied to a hostname. Every stored card is offered on any
  detected payment form.
- **Notes and SSH keys** never participate in autofill.
- **Tags** are not in the index at all. They organise a vault; they say nothing about
  which credential belongs to a page, so indexing them would only copy organisational
  metadata into background memory for no matching benefit.
- **Archived entries** are excluded, passkeys included. Archiving is how a user
  retires a credential without deleting it, so an archived entry must not be
  offered, matched, or counted anywhere in the fill path.

The archived rule has to be written three times, because three places build an
index and only one of them consumes the others' work:

1. `core/vault/autofill-index.ts` (`toAutofillIndex`), the projection every view
   pushes. It also feeds the iOS credential provider through `setIndex`, so
   filtering here removes archived entries from the OS QuickType and passkey
   identity stores as well.
2. `clients/extension/background/autofill-index.ts` (`hydrateIndexForOwner`),
   which rebuilds from the vault file when no view has pushed an index.
3. `clients/mobile/android/.../VaultReader.kt` (`readLogins`, `readPasskeys`),
   which reads the vault file directly through uniffi and never sees the
   TypeScript index at all.

Passkey lookup and placement are filtered once, in `core/vault/passkey.ts`
(`findPasskeys`, `loginsCoveringRpId`), which covers the extension's WebAuthn
provider on both deliveries.

A content-script `query` says which field kinds the page exposes (`hasLogin`,
`hasCard`, `hasOtp`), so the background only returns the relevant lists. Query
summaries and selected fill payloads return only on that initiating runtime
request's one-shot response channel. They are never later addressed to a tab or
frame: a frame can navigate and retain its frame id while its document changes.
The content script keeps each selection as a one-shot intent bound to the exact
field it was picked from. Lock-state changes, pagehide (including bfcache), a
hidden or unfocused page, trusted user interaction, replacement fields, and
extension teardown cancel that intent. The optional 50 ms auto-submit continuation
is similarly bound to the same live password field and rechecks for CAPTCHAs.

## Hostname matching and subdomain policy

`hostnameMatches` (background) returns true when the page hostname matches any of
a login's registered hostnames under that entry's **subdomain match** policy:

- `etld1` (default): the registrable domain and all its subdomains. The boundary
  is the full Public Suffix List **including its private section**, so tenants of
  shared hosts (`alice.github.io`, `x.vercel.app`, `y.pages.dev`) are separate
  sites. tldts leaves the private section out by default, which collapsed every
  tenant to `github.io` and offered one tenant's login to all the others
  (GHSA-rf5w-r5j3-6wmf).
- `exact`: that exact hostname only, and, for a saved URL that names a port, only
  that port (issue #131).
- `subdomain`: this domain plus its subdomains.

The query hostname is derived from the **verified message sender**
(`sender.origin` / `sender.url` / `sender.tab.url`), not from the message body, so
a content script cannot request matches for a different domain.

### Ports under `exact`

Several services on one local host (`nas.local:5000` and `nas.local:9000`, or
`192.168.1.10:8080` and `:9000`) each want their own login. Under `exact`, a saved
URL with an explicit port matches only a page served on that port; one without a
port matches the host on any port, as before. Default ports are no port:
`https://nas.local:443` reads the same as `https://nas.local`, and a page with no
port is compared on its scheme's default (80 or 443). `etld1` and `subdomain`
ignore ports.
This is Bitwarden's "Host" match detection per login, and a Bitwarden import that
used Host (or any non-default mode) already lands on `exact` with its URLs intact.

Every import also lands a login on `exact` when its one website names a port and
the source file left the mode unset (issue #145), whichever format it came from:
the file importers, KeePass `.kdbx` and credential exchange all return through
`summarize` in `import/shared.ts`. Bitwarden's global "Default URI match detection"
is not in its export, so a vault set to Host there arrives unset. A login with
several websites stays on the default, since `exact` would narrow the others too;
an app link doesn't count as one. A mode the file did choose is kept, and
Bramble's own `.bramble` restore is left alone. Entries imported before this keep
`etld1`; re-importing doesn't fix them, since dedup holds the same login back.

There is no separate mode for it on purpose: `subdomainMatch` is persisted and
synced, so a new enum value would be a format change that released clients reject.
The port rides the index instead (`LoginIndexEntry.ports`, lined up with
`hostnames` by `loginHosts`), which the extension holds in memory only. A URL
saved without a scheme (`nas.local:5000`) is read as https (`withScheme` in
`util/url.ts`), so it gets its host and port like any other; `URL` alone takes
`nas.local` for the scheme and finds no host at all.

Every page-side caller passes the page's port: the content-script query and fill
authorization, the corner prompt's dedupe and update check (the port is stashed
with the capture), and the popup's matches for the current tab. `AUTOFILL_FIND`
takes a hostname only, so it never offers a port-pinned login. Not port-aware:
the desktop app's link query and
panel fill check (`index_store.rs` `query`, `socket.rs` `spotlight_request_fill`,
which compare bare hostnames), and both mobile providers. Android's
`AutofillService` gets `webDomain` with no port, and the iOS provider normalizes
the service identifier to a bare host; both also ignore `subdomainMatch`, so on
mobile two logins on one host are still offered together.

### App URIs are not web hosts

An entry's URL list can contain identifiers for a mobile app rather than a
website. Bramble never writes these, but importers carry them through verbatim:
`androidapp://com.example` is Bitwarden's convention, `android://<cert-hash>@com.example`
is Google Password Manager's. `isAppUri` recognises them and `extractHostname`
returns empty for them, so they stay out of the match index.

Before that, the package name was indexed as if it were a hostname:
`androidapp://se.skanetrafiken.washington` became the "host"
`se.skanetrafiken.washington`, which `registrableDomain` reduced to
`skanetrafiken.washington`. That could never match a page, but it was stored,
persisted and counted toward the locked-state "you probably have a login here"
hint (issue #46).

The browser match index still ignores them; what changed is the Android **native**
matcher: the entry's `androidapp://` / `android://` app ids are projected and a
native-app caller matches by **exact package equality** (the "fill and save" flow
records such a URI on a confirmed pick; see docs/mobile-port.md). An
`android://<hash>@<package>` URL additionally pins the signing cert, and browsers
off the trusted list get no package matching at all. Unchanged: a package is never
reversed into a domain, other platforms' schemes are not Android identities, and the
extension and iOS provider never see app URIs.

### Why a package name is never turned into a domain

Reversing a package name looks like it would fix cross-platform matching:
`se.skanetrafiken.washington` reverses to `washington.skanetrafiken.se`, whose
registrable domain is `skanetrafiken.se`, which is correct here. It is not sound.
`com.google.android.youtube` reverses to `google.com`, not `youtube.com`, and
nothing stops an app from choosing a package name in someone else's namespace.

Android already declines the equivalent inference in the other direction, with a
written rationale in `StructureParser.kt`: `webDomain` is attacker-controllable
and the package name is not a web identity, so a non-browser caller gets no
host-based auto-match at all and the user opens the full searchable list instead.
Deriving domains from packages in the extension would put the browser in the
position of trusting a binding the mobile app refuses to trust.

Digital Asset Links (`https://<domain>/.well-known/assetlinks.json`) is the
standard way to make the binding authoritative, and was considered and rejected
for now: it needs a network fetch per domain from the extension, which leaks
which sites the user holds entries for, and it exists to enable *silent*
matching, which is the part Android declined.

### Planned: offer the link instead of inferring it

Not built. When an entry holds an app URI whose reversed package resolves to a
real registrable domain, the entry editor should offer to add that website —
"this entry came from an Android app that looks like skanetrafiken.se, add it?"
— rather than matching on it silently. One click writes an ordinary `https://`
URL and the existing matcher takes over, with no new matching path, no network
call, and the guess visible to the person who can confirm it. `appIdFromUri`
exists for this and has no other caller.

## The fill model: secrets fetched only on explicit pick

A single login match does **not** auto-inject the password on page load. Doing so
would put the password in the DOM where scripts on a cross-registered domain
could read it. Instead:

1. On focusing a candidate field, the dropdown shows the matching entries
   (`query` returns only summaries: name plus a username or masked `•••• 1234`).
   Typing into the username field narrows the list to entries whose saved
   username matches; a value the field already held before the user typed
   (a page pre-fill, an autofocus default) does not count as a search.
2. The user picks one.
3. Only then does the page-bound `AUTOFILL_SELECT` response return the actual
   secrets for that entry.

Cards always used this safer pattern; logins and OTP codes follow it too. The one exception is
"Open website" in the vault, where choosing the login is the pick: see
[launch-and-fill.md](launch-and-fill.md).

The pick must be a **trusted gesture**: the dropdown's `mousedown` handler bails
on `event.isTrusted === false`. Without this, page script could dispatch a
synthetic `mousedown` at a dropdown row to drive `fetchFill` and read the filled
value back. It matters most for cards, which are offered on every site (not
hostname-scoped), so any page could otherwise have silently exfiltrated every
stored card.

Typing needs more than `isTrusted`. Page script's `document.execCommand("insertText")` produces
a trusted `input` event with nobody at the keyboard, so a page could type a login for the user,
raise the save card and narrow the picker's list (whose size the page can read). What execCommand
never fires, in Chromium or Firefox, is a trusted `beforeinput`, while every real insertion does:
keys, paste, drop, an IME, dictation, an emoji picker. So the capture and the picker's typed
filter count an `input` only when a trusted `beforeinput` on the same field came just before it
(`content/user-input.ts`), and only the first `input` after it: one insertion fires one of each,
so a script insert right after a keystroke can't ride on the keystroke's `beforeinput`. It must
also be the insertion that `beforeinput` announced (the same `inputType` and `data`), and one
nobody cancelled. The browser's own autofill (`insertReplacementText`) still counts for capture,
and the capture's submit listener takes only a trusted submit.

The typed filter takes more care still, because its result shows in the picker's size and in
whether the field keeps its mark. It is built from the person's own insertions (`typedQuery`):
what they typed before plus this key, or this key alone over a cleared selection, and only while
the field holds exactly that. Anything else (a paste, an edit mid-text, a value page script put
there) shows the whole list. And it applies only in a field the person moved into themselves, by
clicking it or its label or with Tab (`placedByUser`), until focus leaves: page script can move
focus into a username field while the person types somewhere else on the page. A page that
autofocuses its username field gets the whole list, not a filtered one, until the person clicks
it.

The background re-checks the pick as defense-in-depth (`authorizeFill`): on
`AUTOFILL_SELECT` it resolves the chosen entry and, **for a login**, requires
`hostnameMatches` against the *verified sender* before returning secrets on the
same request's response channel, so a
leaked or guessed entry id can't be filled on a non-matching site. Cards are
deliberately exempt (site-agnostic by design); their only barrier is the
trusted-gesture gate above, plus the visibility/anti-overlay checks that arrive
with the iframe UI. The adapter's request/response path (`AUTOFILL_FIND` /
`AUTOFILL_FETCH`, used by the popup) trusts the hostname in its body, so it is
restricted to **extension-origin senders**: a content script must use the
sender-verified `AUTOFILL_QUERY`/`AUTOFILL_SELECT` pair instead.

Per-login overrides ride on the summary: `autofillEnabled = false` means the
content script must not silently single-match auto-fill (the user must pick from
the dropdown), and `autoSubmit` means submit the form after filling. Auto-submit
is suppressed when an interactive captcha is present (see
[field-detection.md](field-detection.md)).

TOTP codes are computed in the background; only the resulting digits are filled,
never the seed. See [totp.md](totp.md).

## Reaching the list: quiet by default

`pref.autofillTrigger` (Settings -> General -> **When you click a login field**) chooses how the
picker is reached. It is device-scoped because the background reads it on every query, including
while the vault is locked.

| mode | on focus, hover, or typing | what is drawn |
| --- | --- | --- |
| `icon` (default) | nothing opens | the Bramble icon inside every field with something to offer, with a match-count badge |
| `focus` | the list opens | nothing extra; the list opens as before |
| `shortcut` | nothing | nothing; the browser command fills and the pick chip confirms it |

The marks are drawn as soon as the page's answer arrives, on every field a focus would draw one on:
the login pair, any other password box (a sign-up's confirm box too), the card fields, a one-time-code
field, and an email box that would take an alias. A code typed across single-character boxes takes
one mark, on its first box, since a fill writes every box from there; a one-character password box
is a PIN's and takes none. They stay whether or not the user is in a field;
a field loses its mark only when it has nothing left to offer (a typed filter that matches no login,
a value in an alias box). `refreshMarks` in `content.ts` computes the set on each answer, on a lock
change, after a fill and on a mode change, and `affordance.sync` makes the page match it.

Each mark is a closed-shadow host pinned to its field (`content/affordance.ts`), built the first
time the field is on screen. The pick chip and the one-time hint ride the host of the field they
belong to; the live region has a host of its own, so an announcement never depends on a field
being on screen. Every host is one below the menu and the save prompt in stacking order, so an open
menu covers the marks under it whichever host the page added last.

One tracker follows all of them, reading every field's box before writing any host. A scroll, a
resize, a wheel turn, a touch move or a drag has it follow every frame for a second; the last three
are there because a scroll inside a shadow root never reaches `window`. A click, a keystroke, a
focus or a DOM change is worth one look on the next frame, and a second of frames only if that look
finds something moved.
Otherwise it checks every 400ms, which still catches a form the page moves, shows or covers
without an event. The hosts are in the document, so a window scroll carries them along and those
frames write nothing; only an inner scroller or a fixed field needs them. A loop on every frame for
as long as a login page is open would keep the page awake, and most of the time nothing moves.
Some pages take out every node they did not add; a host taken out is built again twice, then the
mark stays off that field, rather than fight the page on every frame.

A mark hides while its field can't be seen. Besides the liveness checks the menu uses, one hit test
inside the field, in its text and clear of the mark where there is room, has to land on the field:
on something inside it, a label for it, something drawn within its box (a placeholder, a site's
icon), or our own menu. It looks under our own marks (`elementsFromPoint`), since on a box barely
wider than its mark, a code box, the only point inside is under the mark. A sticky header scrolled
over the field or a modal's backdrop does not count, so no mark floats on top of them.

Only the mark of the field the user is in is in the accessibility tree; the others are
`aria-hidden`. Every mark is the same button with the same name, at the end of the page, with
nothing to say which field it is for, so a screen-reader user meets the one mark they would have met
when marks followed focus. Every marked field is a combobox (`aria-haspopup="listbox"`), and
`aria-expanded` follows the field whose menu is open.

A mark has **no fill path of its own**: a click only calls the same `showFor` the focus path uses,
and a password still needs a trusted click inside the picker or a browser command. No keypress carries a
Bramble behavior of its own: Enter is the form's submit unless the open menu's highlighted row
takes it, and the mark is the quiet mode's only affordance. A locked vault is
the
one branch: the mark opens the unlock pop-out directly instead of drawing the locked row, which is
the focus-mode path. On WebKit it opens the toolbar popup instead, where a key can unlock
(docs/security-keys.md). `pointer-events: none`
on the host and `auto` on the button keeps the rest of the field clickable.

The mark's size follows the field (`markMetrics` in `content/mark.ts`): the icon is 58% of the
field's height, between 16 and 28px, in a button 6px larger and at least 24px (WCAG 2.2's minimum
target), and it sits as far from the field's inline end as from its top and bottom.

It starts past whatever the field itself draws at that end (`reservedAtEnd`): an icon in the field's
own background (a non-repeating `url()` image positioned at the end), Edge's built-in password
reveal button (unless the page hides it with `::-ms-reveal { display: none }`), and end padding
well beyond the start padding with a site's icon drawn in it. None of these shows up in a hit test:
the first two aren't elements, and an icon in the padding usually ignores the pointer. The padding
counts only when `endPaddingInUse` finds a visible element of the site's sitting inside it, among
what shares the field's nearest three containers; empty padding is ignored, since Apple's sign-in
keeps 43px clear for an arrow it now draws below the field, and the mark sat 45px in from the edge. A site's own control laid over the field is found by
hit-testing five points across the mark's button, its centre and near each edge: from there the
mark steps inward one button width at a time until the spot belongs to the field or to our own
host, and the click zone follows the same inset. A control sitting under the mark would otherwise
take the click, which is what made the second pick on a filled field do nothing. Clearing the reserve must leave half the field,
and at least 60px, for the text; otherwise the mark sits over the end, since mid-field it would take
clicks meant for the text. Chromium's own key icon, drawn when its
password manager has a login for the field, is not in the page and can't be detected, so the two
can overlap there.

The mark is the Bramble app icon drawn in the field's own ink at full strength, so it stays legible
on a light or a dark field. When the field would list two or more entries (cards or one-time codes
on those fields, logins otherwise), a badge at its bottom-right carries the number, capped at `9+`.
One entry is what the mark already says, so it draws no badge, and nor does a generated password,
an alias, or a locked vault, which have no entry count. The badge is filled with the ink and ringed
and numbered in black or white, whichever contrasts more with the ink by WCAG's ratio, so it reads
apart from the icon. The ink is read in the colour space the page wrote it in: a computed colour
stays `oklch()`, `lab()` or `color()` rather than becoming `rgb()`, and reading only `rgb()` drew a
white number on Tailwind's near-white `oklch(0.97 0 0)`.

The entry name is never a tooltip under the input. On a pick, the mark grows a small chip to its
left with the entry name, holds it for 2s, then scrolls it into the berry over another 2s and hides.
The chip borrows the field's ink, so it reads as part of the form. With
`prefers-reduced-motion` the 2s read is kept but the exit is a 200ms fade in place.

The mark's click zone stays live on the field itself, not only on the host element. A click in
that zone opens the field's list even when the host is not over it at that instant: the menu is
collapsing over the field, or the pointer has just arrived. This is what makes the filled password
field's mark work immediately after the username menu closes, instead of the click only focusing
the field. In icon mode the zone is only live on a field that has a mark: a code widget's later
boxes have none, and a click at their end is the user fixing a digit.

While a menu is open it can cover the next field's mark. A click on a row over that mark switches
the menu to the field instead of picking the row. The row's own "Open in Bramble" button, drawn
where the click lands, keeps its click even over the mark: it opens the entry. The content script
maps the click from the iframe to the page and checks the field under it, so the switch works in
both the iframe and shadow renderers.

The mark and chip use the field's inline end (`inset-inline-end`), not a physical side. On an RTL
field the mark sits at the left, the chip slides in from the left with `-100%`, and the mark-zone
hit test mirrors. The chip drops its 124px value reserve below 240px, so at 200% zoom it overlays
the value for its 2s confirmation instead of collapsing to a few pixels.

The mark is not a tab stop: Tab keeps its native focus move. A keyboard user opens the same menu
with `Alt+ArrowDown` on a candidate field, or on an email box that takes an alias. With no logins
cached, the menu waits for the page's answer and opens on the field it was asked for, the way focus
mode opens it. While the mark is up the field carries
`aria-haspopup="listbox"` and `aria-expanded`, and the highlighted row is announced through a
persistent visually hidden live region. `Ctrl`/`Cmd`+`Enter` on a highlighted row opens its details,
so the row's secondary action is not pointer-only. The menu is drawn in an iframe (or a closed
shadow root), so `aria-activedescendant` cannot reference its rows across that boundary; the live
region is the announcement path, and `aria-expanded` carries the open/closed state.

A pick also ends the typed-filter session. The field now holds the chosen username, so clicking the
mark again lists every login for the site rather than filtering down to the entry just filled;
typing in the field starts a new filter.

The first time the user is in a marked field or points at one on an install, a one-time hint says
what the mark is ("Saved logins for this site", "Locked: click to unlock and fill"). It waits for
that moment rather than the page load, so the user is looking at the field when it shows. The
content script reports that it was shown;
the background owns `pref.autofillIconHintSeen` and stops sending `hint` after that, so the hint
cannot follow the user from site to site and a page that never draws it cannot suppress it
elsewhere.

### The keyboard

There is no inline username completion. Typing draws nothing; in `icon` mode the mark is the only
affordance, and it opens the list on a click or `Alt+ArrowDown`. Enter carries no Bramble behavior
of its own: with the menu closed it is the form's own submit; with the menu open an
arrow-highlighted row wins and fills both fields, like a click, and with no highlighted row it
falls through so the form submits normally. The password comes from a pick in the menu or from the
`fill-login` command, both of which are genuine user gestures the page cannot synthesize. Tab
is deliberately not involved: it keeps its native focus move.

An earlier revision completed the username on Enter and capped it there. It was removed rather
than kept: the completion's only action was that keypress, a page-side visibility check cannot
vouch for what the user sees while the key is taken, and the menu and the command already cover
the fill without a second thing to explain.

### The menu's look

The save card draws in the colours the popup draws with: Settings > Appearance's **Mode** (light,
dark, or System, which follows the OS), the open vault's **Colors** palette, and the open vault's
colour as the tint. The menu uses the same palette and tint, but its light or dark set comes from
the field it opens from (see below), not from Mode. The popup's root hands all three to
`shell.shareColors`, which keeps them in extension storage as `display.colors`, as
`shareTextSize` keeps `display.textSize`.
Everything that draws over pages reads the key itself and follows changes. The save card follows
an OS scheme change under System; a menu that has a field scheme keeps it. `content/theme-colors.ts`
serves the shadow menu and the save card, with twins in `autofill-ui.ts` (the iframe menu) and
`corner-field.ts` (the card's Username box). A menu passes the shared colours with `mode` replaced
by its field scheme, so `paintColors` stays the same in all three; the save card passes the stored
colours unchanged and follows Mode. `paintColors`
sets the `.tp-dark` class, a `.tp-tint-*` class for the vault's colour, and lays the palette's
colours for that scheme over Bramble's: card and card text for the surface and ink, then muted
text, border, primary and destructive. Only hex values reach a declaration, as palettes are hex
only. With nothing stored, it is Bramble's colours under the OS scheme, in Bramble's own tint.

Bramble's colours are the app's popover tokens (`packages/core/src/styles/theme.css`), kept once in
`content/html/theme-tokens.ts` and shared by the menu's and the card's stylesheets;
`theme-tokens.test.ts` holds them to the app's. The iframe menu and the Username box can't import
it, so they carry the block verbatim, and `template-parity.test.ts` holds those copies, and the
three `paintColors`, equal. The tint marks only a few things, as in the app: the bar on the row the
keys are on, links ("New login", "Not now", "Show") and focus rings.

The menu chooses light or dark from its anchor field. `content/menu-scheme.ts` composites the
field's translucent ancestors onto the first opaque surface, then falls back to the field's or
page's `color-scheme` when a background image hides the colour. A site that supports both schemes
leaves the choice to Mode, and so does no signal at all (a transparent field inside a payment
frame, or a background image with no declared `color-scheme`), rather than assuming the browser's
white canvas; only a walk that reaches the top page's root treats the canvas as white. A light-only
sign-in therefore gets a light menu even when Bramble is in dark mode; a dark input on a light page
gets a dark menu. The save card keeps following Mode. Colour parsing, luminance and compositing are
shared with the in-field mark in `content/css-color.ts`, so ink and menus use one light/dark cutoff.
The answer is cached for a second, and a render carries it to the iframe or the shadow renderer,
which paint the matching palette set.

The menu is centered on its field. Its width is still the 300–440px clamp (280–400 compact), so a
narrow field gets balanced overhang and a wide field an even inset; `centeredLeft` in
`placement.ts` clamps the result to the viewport, and `relay-host.ts` centers on the relayed rect
the same way. The entrance still unfolds from the top center, which now sits over the field.

The rest of the menu follows the app's shape and type: 20px corners (14px on the rows inside), the
system font, and a round tile per entry with its initials, in the same soft colour the app's list
gives that entry. `iconFor` picks one of 64 tones from the name exactly as the app's
`entryIconIndex` does, so an entry keeps its colour from the app to every site. The tones are
classes (`.tp-ic-0` to `.tp-ic-63`), not a `style` attribute: a page's CSP `style-src` can block an
inline style in the shadow renderer. Both menu renderers carry the same stylesheet (`autofill-ui.ts`
and `content/html/dropdown-styles.ts`); `menu-styles-parity.test.ts` holds every rule they share to
the same declarations, and `template-parity.test.ts` holds `iconFor` and the tones equal in both and
to the app's. The iframe menu's shadow is drawn by its frame (`picker.ts`, `relay-host.ts`), since a
frame cut to the menu's box would show a shadow drawn inside it only in the round corners.

The font stays the system's on pages, never the app's bundled Inter: a page's own `@font-face` can
claim any family name and learn which characters the UI draws (`page-fonts.test.ts`). The save card
is the app's dialog in the same terms: a bold title with a close button, filled fields with a 3:1
edge, and a footer of a tinted text button beside a black pill, with "More" on the left.

For a while (#252) the menu sampled the anchor field instead: its corner radius, background, text
and border colours, and font. That was taken out: a field's colours are often a state rather than
its look, and on Wagepoint's sign-in the menu wore the field's validation red for its border and
divider. The field now supplies only the light/dark choice; radius, surface, ink, border and font
stay the app's.

Settings -> General -> **Dropdown rows** chooses the row layout independently of how the menu is
opened. **Comfortable** (the default) gives the entry title the full row, wrapping to a second line
when it needs one, with the username on the next line; a distinguishing suffix such as "Dad" or
"Mom" is not the part that gets clipped. **Compact** puts the name and username on one line with a
28px monogram and 54px rows for density. The comfortable row keeps the 36px avatar, on any field
height: the density is the setting, never the field's. The keyboard legend is deliberately
gone: the arrow/Enter path still works, and the shortcut is documented in Settings rather than as
`↑↓ ⏎ esc` chrome in the menu. A fresh open gets a 160ms unfold; a filtered re-render does not, so
typing in a field never replays the animation.

### Last used here

A successful login fill remembers the entry for its **registrable domain** in
`autofill.loginCarry` in `chrome.storage.session`. The next query for that site returns it as
`carriedLoginId`, and the content script moves it to the head of the filtered list and marks the row
"Used here" (a text badge in normal rows; a dot with the same title in the compact one, where the
words would crowd out the name). The card carry is the same idea per tab (see "The card the tab already used"); the
login carry is per site because a login is used again across visits and tabs. Identities have
the same per-site carry, in `autofill.identityCarry`, returned as `carriedIdentityId`; the
background puts that identity first in the list itself.

Initials come from grapheme clusters and skip Jr/Sr suffixes; a nameless entry uses its
username, or "Saved login" when both are empty.

Security and lifetime:

- The stored value is `{site: {vaultId, entryId, at}}`: an opaque entry id and the site's
  registrable domain, never a username, password, or entry name. Session storage is memory-only and
  cleared when the browser closes; it is not written to disk, and content scripts cannot read it.
- The background returns the id only when it is already one of the logins in that hostname's query
  response (`result.logins.some(...)`), so a carry can change the order and the badge of a row,
  never what is offered. A page cannot read the query response or the menu.
- It is scoped to the active vault (`vaultId`) and cleared with the index on lock. The map is capped
  at 100 sites (oldest write evicted) and expires after 30 days; the browser session usually ends
  first.
- A menu pick refreshes the query after the fill so the next open leads with the picked login. The
  carry is still recorded and lands on the next natural query.

### Placement and height

The menu opens below the field unless the space there cannot fit the menu with its margin and the
space above is larger, in which case it flips above; the entrance animation follows the direction. The first
frame uses an estimated height (the row count and the compact/normal row height), so a field near
the bottom does not flash below and then jump.

The mark and picker hosts are `position: absolute` children of `<body>`, so their translate counts
from their containing block's origin, not the viewport. Usually that is the document origin minus
the scroll offset, but a page that positions `<html>` or `<body>` (a dialog scroll lock, a fixed
body, a transformed wrapper) moves it. `host-offset.ts` probes the origin with an untranslated 0x0
box beside the host, and the mark, the local picker and the relay host all place themselves through
it. Without the probe, USPS's scroll-locked login page drew the menu about 120px to the right of
the fields.

The menu is also capped to the larger of the two gaps, not just the design's 380px. A menu taller
than both the space above and below used to stay below at its full height and clip against the
window edge; now it draws at the cap and scrolls inside itself, so the bottom border and the last
row are always reachable. The cap is recomputed on every position frame and sent to the iframe when
the viewport changes.

The menu adapts to its own width with container queries, so 200% zoom does not turn the entry
name into a single character. Below 320px the carried badge collapses to its dot; below 260px the
compact row stacks the name over the username; below 220px the avatar is hidden. At 200% zoom on a
320px screen the menu is ~152px wide and the name still gets ~66px, with the open action reachable.

The match list itself is capped at 50 rows. A site with 1,000 saved logins should not put 1,000
DOM rows in an iframe for a menu that shows six; typing narrows the list, and a "Keep typing to
narrow the list" note after the 50th row says why it ended. The query response is capped at 200
matches per kind before it leaves the background, so the structured clone and the per-keystroke
filter stay bounded as well. The width is also clamped to the viewport, so the 280px compact floor
yields at 200% zoom on a narrow screen.

The iframe's list is watched with a `ResizeObserver`. A webfont that arrives after the first paint,
a browser zoom, or a scrollbar appearing can change the list's height; without the observer the
parent keeps the pre-change height and the last row (or the bottom border) is cut off on exactly
the sites whose form fonts load late. The relayed host re-places itself on the same height report.

### Opening an entry from a row

Each match row carries a small "Open in Bramble" action (an external-link glyph at its trailing
edge). It shares one trailing slot with the "Used here" badge: at rest the badge shows and the
action stays out of sight; hovering the row, or moving the keyboard highlight onto it, swaps them.
The slot is one grid cell, so the row's right edge never moves and the text column never reflows.
A touch device has no hover to swap on, so both sit side by side there, always reachable. It is a
navigation, not a fill: the click posts `UI_OPEN_ENTRY` over the picker's private channel, the
content script checks the id against the rows it rendered and the picker's visibility, and then
asks the background to open the full Bramble window on `/vault/<entryId>`.

- The window is the existing pop-out (`popup.html?detached=1`) with a `POPOUT_OPEN` handoff path. If
  a pop-out is already open, the background focuses it and sends a `NAVIGATE` message instead of
  creating a second window; the app's router runs the route's own guards.
- Only an opaque entry id and a route travel. Nothing is filled and nothing is returned to the page.
  The row action lives in the isolated renderer, takes the same trusted-click/visibility gate as a
  pick, and a page cannot synthesize it.
- The action is on match rows only. The locked row and the suggestion/alias rows have no entry to
  open. `Ctrl/Cmd+Enter` on a highlighted row is the keyboard path to the same action; it uses the
  id the iframe reported for the highlight and the same rendered-id check as the click.

### The keyboard command

`fill-login` is relayed by the background and fills the page's login without opening the list. It
ships with `Ctrl+Shift+L` (`Command+Shift+L` on macOS); the user can rebind it in the browser's
extension-shortcuts page.

A command is a genuine user gesture, so it fills directly instead of opening the list. Only the
frame with a focused candidate field acts; every other frame ignores the message, which is what
keeps a tab-wide message from filling a form nobody is looking at. The field itself is page-chosen,
though, so the command only fills a rendered, on-screen login field: a script-focused box that
merely claims a password type, or a real login input the page has parked off-screen and focused with
`preventScroll`, is not a sink the chord can be steered into. The pick still goes through
`AUTOFILL_SELECT`, so the background re-checks the verified page origin before returning a login's
secrets.

`fill-login` chooses the login whose username starts with what is typed in the username field,
else whose name does, else the site's first. It passes over a login whose own autofill is off, which
only a pick fills: the content script skips it, and the background refuses it to a select marked
`shortcut` or riding the grant below. The background issues a one-shot, in-memory grant for
the tab, so this command also fills while **Autofill on web pages** is off; the grant is spent by
the fill, expires after 30 seconds, and dies with the session. Locked, the command opens the
unlock-only pop-out instead of asking the page for anything.

## The master switch

Settings -> General -> **Autofill on web pages** (extension only; mobile's autofill is
enabled in OS settings and desktop has no page of its own to fill). On by default.

Off means the content script draws nothing: not matches, not the "Vault locked" row,
not the generated-password suggestion. Two places enforce it, and the order matters:

- **The background** reads `pref.autofillEnabled` on every `AUTOFILL_QUERY` and every
  `AUTOFILL_SELECT`. A disabled query answers with empty lists and `disabled: true`; a
  disabled select answers `unavailable`, the same word every other refusal uses. A
  content script is not a trusted context, so what a page is told cannot depend on the
  page choosing to ask. The read sits *after* the session snapshot in `AUTOFILL_SELECT`,
  since nothing may await ahead of the locked-start check that rejects a lock/unlock ABA.
- **The content script** treats `disabled: true` as "stop asking": it drops whatever is
  on screen, forgets the cached result, and skips every subsequent query until the switch
  comes back. That is what suppresses the password suggestion, which needs no vault and
  would otherwise still be offered on a signup form.

Flipping the toggle pushes `AUTOFILL_ENABLED` to every tab (`shell.setAutofillEnabled`),
so a page that was already open loses its dropdown immediately, and gets it back without a
reload. The pref is what enforces the switch; the push only settles what is on screen.

The extension-page adapter path (`AUTOFILL_FIND` / `AUTOFILL_FETCH`) is deliberately
*not* gated: the switch is about what happens on a web page, not about the popup's own
view of the vault. Capturing new logins has its own toggle ("Offer to save logins"), and
`DESKTOP_FILL` is exempt as well: that is a credential the user picked in the desktop app,
aimed at this page, and silently dropping it would leave that action unexplained.

### The new-login row

A username field's matches end with a small **New login** link (#213), so a site that already
has logins can get another without leaving the page for the popup. Only on the username field,
where accounts are chosen, and only on a click: the arrow keys skip it, so Enter never opens a
window. It fills nothing: the link sends
`POPOUT_OPEN` with `reason: "new-login"`, and the background opens the create form at
`/vault/new/login` itself. A page names a reason, never a route. The form reads the site
from the tab behind the pop-out (`getCurrentTabOrigin`) and names the login after its host.
The row is in all three renderers: the iframe, the shadow fallback
(`content/html/dropdown-new-login.ts`, kept identical by `template-parity.test.ts`), and the
frame relay.

## When the content script looks at the page again

An SPA can swap a login form in without a navigation, so a `childList`
MutationObserver drives the re-query. It used to do so on every batch, which on a
page that rewrites itself continuously (YouTube, a feed, a video player) meant a
full page parse twice a second in every frame, plus one on every keystroke and
click, because each of those dropped the cached field model first. That is
issue #59. The policy now:

- **A batch is ignored unless it moves something field-shaped**: an `input`,
  `select`, `textarea`, `form`, `iframe`, or a custom element (which renders its
  own subtree, possibly into a shadow root this observer cannot see). Pages known
  to use shadow DOM skip the filter entirely, since their real churn is invisible
  here anyway.
- **Re-queries coalesce** into one pending timer, at most one per 500ms, and run
  outside the observer callback.
- **A hidden tab does not re-query.** Picture-in-picture keeps a backgrounded page
  busy; the deferred re-query runs when the tab is visible again.
- **Event handlers check the target before the model.** `couldBeCandidate()` is a
  type check on the element, so typing in a comment box or clicking a button costs
  nothing. Only a real input reaches the parse behind `isCandidate()`, and an
  input the model has never seen buys exactly one re-parse (a shadow root can
  attach with no mutation to observe).

One path deliberately opts out: a **desktop fill** (`DESKTOP_FILL`, see
[desktop-port.md](desktop-port.md)) re-reads the page before choosing its target. The user picked
that entry in the desktop app, so a model stale by one unobserved change - an input whose `type`
flipped to password, say - would answer "no field to fill" for something they explicitly asked
for. One deliberate action is worth one parse.

`e2e/perf/page-blocking.mjs` is the harness for this: it reports main-thread
blocking time with and without the extension on a real page.

### The picker lets go of a field that has gone

An open picker is parked below its anchor field by a `requestAnimationFrame` loop
in `picker.ts`, because a `scroll` event is `composed: false` and never fires for a
scroll inside a shadow root or a nested modal scroller. The loop re-reads the
field's rect every frame, so it also sees the moment the field stops existing: an
SPA route change unmounts the login form, a second step replaces the first, a modal
closes. **A field that has gone measures 0x0 at the document origin**, which reads
to anything positioning against it as "the top-left corner of the page" - so the
loop used to leave the dropdown stranded up there, still offering entries for a
form that was no longer on screen. `anchorIsLive()` is the check (attached to this
document, occupying a box, and visible); failing it dismisses the picker instead
of repositioning it.

A **modal closing** is the same problem wearing four disguises, and only the first
two are answered by "is it attached and does it measure":

| the modal closes by | what the field looks like afterwards |
| --- | --- |
| unmounting | detached |
| `display: none` | attached, 0x0 at the document origin |
| `visibility: hidden` / `opacity: 0` | attached, laid out, styled invisible |
| collapsing with `overflow: hidden` | attached, laid out, and styled **visible** |

The third pair is what a transition-based modal leaves behind, and it is answered
by `checkVisibility({checkOpacity, checkVisibilityCSS})` — the same call
`isRendered` makes, shared as `isVisibleCss`. It has to answer for **ancestors**,
since what closed is the modal, not the field.

The fourth has no style to read: the field is fine, its ancestor has gone to
nothing and clipped it out of the picture. A **hit test at the field's own centre**
answers it (`anchorIsReachable`), and catches an overlay dropped on top of the
field for free. Three things make it safe:

- It takes the topmost element at the point that is not one of our own marks
  (`elementsFromPoint`), so a field that is really there answers with itself or with
  an icon painted inside it. Accepting an *ancestor* would accept every clipped-away
  field there is, because `<body>` contains the field too. Accepting a mark would
  accept a field whose only visible part is its mark, such as one inside a closing
  modal; looking under it also keeps the menu open on a box the mark nearly covers.
- It runs on `field.getRootNode()`, not the document. For a field inside a shadow
  root the document's own hit test answers with the **host**, never the field, and
  would take the picker down on sight.
- It is skipped when the field's centre is outside the viewport, where there is
  nothing to hit. A field merely **scrolled** out of sight keeps its picker, which
  rides along with it as it always has.

It is rate-limited to ~150ms rather than run per frame: it forces a hit test, and a
dismissal does not need 60Hz. Where it is unavailable (jsdom, any engine without
CSSOM View) it fails open, the way `isVisibleCss` does without `checkVisibility` —
never dismiss on a question you cannot ask.

An `IntersectionObserver` looks like the tool for the clipping case and is not: a
**live** observer never fires when only an ancestor's clip changes, while a fresh
one on the identical page reports zero. `e2e/extension/picker-modal-close.spec.ts`
covers all four, plus the shadow-root and scrolled-away cases that the hit test
must not get wrong.

The relayed picker has no loop of its own (its rect is pushed from the field's
frame, see below), so the same check runs where that rect is taken: on
reposition, and in the MutationObserver, which is the only thing that notices a
route change when nothing scrolled.

`pagehide` takes the picker down too. bfcache freezes the DOM as it stands, and a
picker restored on the return trip would be showing a match set - and a lock
state - from before the trip.

## Writing a value into a field

`fill.ts` writes through the native `value` setter (so React's value tracker sees
a change) and then dispatches the events real input produces: `beforeinput` and
`input` as `InputEvent`s carrying the inserted text and an `inputType`, key
events around a single character, and `change`. A bare `new Event("input")`
carries none of that, and widgets that read `event.nativeEvent.data` rather than
the field's value ignore it.

**Segmented one-time-code widgets** get an extra ladder, because nothing in the
markup says which write a given widget accepts. `fillOtp` tries the code whole
in the first box (a `paste` event, then an `insertFromPaste`), then a character
per box, **checking after each attempt what the boxes actually hold** and
clearing them before falling through. A widget's own re-render overwrites
anything it didn't understand, so reading the boxes back is a truthful test.

Last comes the widget's hidden **mirror** input, if `splitOtpFields` found one:
it holds the assembled code for the form, and on widgets driven by it that write
is what makes the boxes show anything at all. It is never given a single
character, and never the empty string past the end of the code. Doing that was
the bug (see [field-detection.md](field-detection.md)).

Filling a segmented widget means focusing each box in turn, and `focus()` fires a
**trusted** `focusin`. `isFilling()` marks that window so the content script
doesn't read our own focus moves as the user's and reopen the dropdown on the box
it just filled.

### Choosing, not typing: the expiry dropdowns

`fillCard` writes the expiry through one writer that handles a text box and a `<select>` alike.
For a select it tries the card's month and year against each option's `value` first and its
visible text second, widest form first: month "04" then "4", year "2030" then "30", so
`<option value="04">04 - April</option>` and `<option value="7">7</option>` both resolve. If no
option matches, **nothing is written**. A select holding a value it never offered reads as the
placeholder to the form and shows the user no error, which is worse than leaving it alone.
`input` and `change` are both dispatched, since a form's own validation listens for the latter.

### Card and custom fills never write into a hidden field

`fillCard` and `fillCustomFields` skip any field `isRendered` rejects. A form that
hides a box has taken it out of the flow, and filling it anyway can put a secret
somewhere the page never asked for one. The case that prompted the rule: the
Semafone capture frame (see [field-detection.md](field-detection.md)) tokenises
the PAN only, but keeps a `display:none` cvc box whose submit handler still
appends `sf.req.card.securityCode` when it holds a value — so filling it would
send a CVV in a request that was not collecting one. It also stops us feeding the
`data-honeypot-field` inputs Shopify ships alongside its real card number, which
carry genuine `cc-*` tokens and are visually hidden.

`fillForm` is deliberately **not** subject to this. A two-step login can keep its
password field in the DOM but hidden on the identifier step, and filling it there
is the point: the value is waiting when step two renders. The exposure that
motivates the card rule doesn't apply, because a login form isn't assembling a
request out of boxes it has disabled.

`autoFilledFields` carries the other half of the write policy. A value **we**
wrote is off-limits to auto-fill (so a re-query can't re-clobber a field the user
cleared) and fair game for an explicit pick (so choosing a second card in the
dropdown replaces the first rather than silently doing nothing). A value the
**user** typed is never clobbered by a custom-field fill, though an explicit pick
does overwrite the login and card fields — that is what choosing an entry means.

When the vault is locked, every page gets the same answer: `locked`, and nothing
about what the vault holds. A page sees whatever Bramble draws on it, so a hint
that a login exists for this site, or that an alias provider is set up, would be
read by the page too. Locked, every login field gets the unlock mark and row, and
the signup scorer treats every site as one with a saved login. There is no list
of saved sites at rest either: an earlier version kept one in
`autofill.knownHostnames` for this hint, and the background removes it at start.

## Capturing a submitted credential

`capture.ts` decides *when* a typed password counts as submitted. Every path
starts from the same buffer: a trusted `input` on a `type=password` field records
the value (our own `fillField` dispatches are untrusted and don't count).

Two commit policies, because they face opposite constraints:

- **Native `submit`, and Enter inside a password field**: emit **synchronously**.
  These usually precede a full page navigation, which destroys the content
  script, so anything deferred would be lost.
- **A click on a submit control** (`<button>` / `<input type=submit|image|button>`):
  **arm, don't emit.** Formless SPA logins fire no `submit` event at all, so the
  click is the only signal. The credential is snapshotted at click time, because
  by the time we commit the form is gone and there is nothing left to read. The
  commit waits for that password field to stop being rendered, which is the
  evidence the login actually went through. A failed login leaves the field on
  screen and the attempt expires unsaved after `ARM_WINDOW_MS`.

Arming is narrow on purpose. Sites put secondary actions right beside the
password field (skanetrafiken's "Glömt lösenord?" is a `<span role="button">`,
its show-password toggle is a `role="checkbox"` label), and arming on those risks
offering to save a password that was never submitted. Role-based pseudo-buttons
are therefore excluded; relaxing that is safe only because the commit gate, not
the arm gate, is what prevents the prompt.

While armed, the commit condition is polled (`ARM_POLL_MS`, bounded by the arm
window) rather than left to the MutationObserver, which only watches `childList`
and would miss a form hidden by a class on an ancestor. `hashchange`/`popstate`
also drive a check; `history.pushState` fires no event and cannot be patched from
a content script's isolated world, so it is not a signal we can use.

Re-typing the password disarms any pending attempt, which is the ordinary
retry-after-failure path. A legacy fallback still fires when a password field
vanishes within 1500ms of the last keystroke, covering submits driven by
mechanisms none of the above observe.

"Stops being rendered" is the load-bearing wording, and it is not the same as
"is removed". Verified against skanetrafiken's own application, replayed from a
HAR recording (`e2e/hars/`): on a successful login it swaps in the account view
and leaves the password input **connected to the document at 0x0**. A gate keyed
on detachment alone never fires there, which is also why the legacy fallback,
whose check is a bare `input[type=password]` selector with no visibility filter,
could not have saved on that site even inside its window.

## The corner prompt

When the user submits a login form with credentials Bramble does not have, or
that differ from what it has stored, the content script renders an in-page
top-right card offering to save or update.

- The **background owns the dedupe decision**; the content script just renders the
  kind it is handed (`save-login` or `update-login`).
- Each capture gets a `promptId` UUID that rides the round-trip back on the
  response. A stale prompt (vault locked then unlocked, page restored from
  bfcache) cannot commit, because its id no longer matches the live stash.
- An `update-login` prompt lists candidate logins whose stored password differs
  from the submitted one. More than one candidate shows a radio group. When the
  update would change a username, the card shows the one it will write.
- Only a login saved for the capturing host itself (a leading `www.` aside) is
  offered as an update. Any host under a site can capture a login, and its card
  follows the tab to the site's other hosts, so a login saved for another host is
  left to the save card's **Update existing** menu, where picking it is deliberate.
- On `save`, an unambiguous single update-candidate is upgraded to an update;
  multiple candidates mean the user explicitly chose "Save", so it stays a new
  entry (supports multiple accounts on one site).

When the vault is locked the background cannot dedupe (no index). The card's
primary button becomes "Unlock & save" and the response action becomes
`save-unlock-first`, which routes through the popup unlock flow. The capture is
stashed in `chrome.storage.session` under the capturing tab and its registrable
domain; if the page navigates away before the prompt is shown, the next page in
that tab picks the stash back up (a sign-in on login.example.com landing on
www.example.com). Only the tab's top frame is offered it, or may answer it, and
it expires after five minutes, so another tab on the same site, a frame inside
the page, or the same tab much later gets nothing. A capture in a frame is drawn
only when the tab's top page is on the same site (`sameSiteAsTop`): a page that
frames another site's sign-in never gets that card in its own document, and the
stash waits for the tab to reach the site. On a host other than the capturing
one, the save card puts neither value in the page's document: the read-only
Username box stays empty and hidden, the Username frame (which the page can't
read) shows the username, and there is no Password row or **Show**. The
commit itself goes through the background, which writes directly to
`chrome.storage.local` (headless, no gesture; see [storage.md](storage.md)).

A site that replaces `<body>` after a submit takes the card with it, so a save or
update card is put back until answered. This is capped, so a page that keeps
removing it cannot loop with the content script. Passkey cards are not put back.
A redirect to another registrable domain still leaves the card behind, because the
stash is keyed to the tab and the domain that was captured.

### Typing on the card

The card sits in a closed shadow root in the page. That hides its DOM from the
page and nothing else. The events a browser dispatches for a keystroke are
composed: they pass through the page's `window` and `document` on the way in and
on the way out, retargeted to the card's host. With the Username box in that
shadow root, a page heard every key typed into it (`keydown` through `input`,
each carrying the character) from a listener at `window` capture, which runs
before anything inside the card can call `stopPropagation`. It could also read
the box whole (`document.execCommand("selectAll")`, then `getSelection()`) and
write into it (`execCommand("insertText")`), because the box belonged to the
page's document. A Discourse forum answering "c" with its composer is how it was
noticed.

So the box the user types in is an **extension-origin frame**
(`corner-field.html`, `corner-field.ts`), the same boundary the picker has: a
keystroke inside a cross-origin frame never reaches the parent document, and the
page can neither select in the frame nor edit it. The card keeps a read-only
copy of the box in its own shadow root and shows that until the frame reports
in. Where the frame cannot load, the read-only box is what stays: the captured
username still saves, and can be corrected in the vault afterwards. Chromium
blocks the frame under `Cross-Origin-Embedder-Policy`; Firefox 160 loads it
there, and under a `frame-src 'none'` CSP too.

The frame and the card do not talk over the page's window, which the page
shares. Everything the frame says rides extension messaging, which a page can
neither read nor forge:

- The card mounts the frame with a random `id` in its url, known to nothing else
  in the tab.
- The frame sends `CORNER_FIELD` to the background, which passes the payload to
  the tab's top frame, where the card is (`cornerFieldRelay`). It is a relay
  because Firefox gives an embedded extension frame no `tabs` API. The background
  takes the message only from `corner-field.html` framed in a tab, and forwards
  nothing but the payload.
- `open` is answered with the captured username. The frame shows it and reports
  `value`, and the card swaps the frame in on that first report. Every edit is
  another `value`.
- **Save** wants the text as it stands at the click, and a report still in
  flight would cost the last keystroke. The card posts a counter to the frame
  (`CORNER_FIELD_FLUSH`, the one thing sent over a window, and it carries
  nothing), waits for the `value` that echoes it, and only then replies to the
  background. If none comes within a second it saves the last text reported.

A page can embed `corner-field.html` itself, since it is web-accessible. Such a
copy has no `id` a card answers to, and the page cannot read what is typed into
it either.

Moving the card's host element reloads the frame inside it, which any page
script may do. `open` then returns the text last reported, not the captured
username, so the typing survives.

`e2e/extension/corner-prompt-typing.spec.ts` holds this with a page that listens
from its first script, at `window` capture.

### Suppressing the browser's own dropdown, without blinding ourselves

While the picker is anchored to a field it writes `autocomplete="off"` on it, so
the browser's native dropdown doesn't render on top of ours, and restores the
original the moment the anchor moves.

That write is skipped for a field declaring `one-time-code`, because on a
segmented widget that token is often the only thing marking the boxes, and
detection's strongest rung is a query for it. Overwriting it took the anchor out
of the model at the next re-parse (our own host insertion triggers one), so
`currentTargetKind` came back null and the pick was refused: the dropdown opened,
the row was there, and clicking it did nothing. Cloudflare's 2FA form is the case
that showed it, and `e2e/extension/totp-segmented-fill.spec.ts` is what holds it.
Nothing is lost by skipping: a desktop browser has no stored one-time code to
offer, so there was no native dropdown to get out of the way of.

Identity tokens (`given-name`, `address-line1`, `postal-code`, `tel` and the rest of the slot
table in [identities.md](identities.md)) are skipped the same way, because a section's slots are
read from them. `email` is not: a login's username box often carries it, and an identity email box
keeps its slot from its type. On those fields the browser's own address dropdown would open beside
Bramble's, which is why the Default password manager switch also turns the browser's address
autofill off once identities are in use ([default-password-manager.md](default-password-manager.md)).

The general rule the incident leaves behind: **do not write over an attribute
detection reads**. The same hazard sits under `autocomplete="username"` on an
identifier-first page, where the token can be the only signal; that one still
suppresses, and would need the same treatment if it ever bites.

It bit a second time in a different shape: not detection reading the attribute,
but a **decision re-read after the write**. `new-password` is the token that
scores a signup, so classifying save-vs-update at the moment the user clicks the
suggestion scored a form that no longer described itself, and the signup's "save"
became an "update". Both decisions a suggestion carries -- the password and
whether accepting it creates a login -- are now settled together in
`maybeSuggest`, which runs before the picker anchors, and cached on the field.
Regenerating swaps the password and keeps the classification.

The corollary to the rule above, then: **anything derived from an attribute the
picker suppresses must be computed before it anchors, not on the pick.** Unit
tests cannot see this, because they mock the picker and it never performs the
write; `e2e/extension/suggest-password.spec.ts` is what caught it and what holds
it.

## UI isolation: extension-origin iframe and closed shadow DOM

The **match dropdown** renders in a cross-origin **iframe** served from the
extension origin (`autofill-ui.html`, a `web_accessible_resource`), injected by
the content script (`autofill-ui.ts` is the iframe document). This is a true
origin boundary: the page cannot read the iframe's DOM
(`iframe.contentDocument === null`), reach its rows, or synthesize a trusted
click inside it. Entry ids and row text live only inside the iframe, never in a
page-readable surface. Content-script-injected web-accessible-resource iframes are
exempt from the host page's `frame-src` CSP, so this works even on strict-CSP
sites; the one header that blocks it is `Cross-Origin-Embedder-Policy:
require-corp`, where the readiness handshake times out and the content script
falls back to the closed-shadow dropdown.

The shadow (COEP) fallback carries the same list semantics and keyboard path as the iframe:
`role="listbox"` on the list, `role="option"`/`aria-selected` on the rows, the `tp-more` note as
the list's description, and Arrow/Enter/Escape navigation. A COEP e2e opens the fallback and fills
from the keyboard.

The **in-field mark** is deliberately not an iframe: it has to sit inside the field's own box, and
it holds no rows, ids or secrets. It is a page-DOM host with a closed shadow root
(`host.shadowRoot === null`). The badge's count, the chip's entry name and the live region's
announcements are drawn as generated content (below), and its stylesheet names only generic
font families. A page can cover the mark or remove it, which costs the user an affordance, never
a fill: the mark only opens the list, and the list's own origin boundary and trusted-click gate are
unchanged.

The closed-shadow fallback's rows and the corner cards draw vault text (entry
names and their initials, usernames, a card's `•••• 1234`, a suggested
password, the passkey card's accounts, an alias provider's error message) as
**CSS generated content**: the markup holds it in a `data-tp-text` attribute,
and `[data-tp-text]::before { content: attr(data-tp-text) }` draws it. None of
it is a text node in the page's document, so the page's text search
(`window.find`) doesn't match it and a user's drag-selection can't take it,
while assistive technology still reads it. Firefox runs a label's generated
text together across `<div>`s, so the update card's lines are block `<span>`s,
which keeps each radio's name spaced. Text that comes from the vault or the
extension goes the same way on these surfaces: `drawn-text.dom.test.ts` allows
only labels, symbols and the page's own words as text, and
`e2e/extension/page-ui-text.spec.ts` and `e2e/firefox/page-ui-text.mjs` check
the real UI.

The same surfaces name only generic font families (`system-ui`, `sans-serif`,
`monospace`), and their buttons inherit them. A page's own `@font-face` can take
any family name, and a face it declares under one our UI draws with loads for
the characters drawn, which the page sees in `document.fonts`. `ui-monospace`
is no exception in Chromium, which has no such keyword. `page-fonts.test.ts`
holds the stylesheets to this, and the two e2e files check it in the browsers.

Each of these closed shadow roots (the mark, its live region, the corner cards, the fallback list)
takes its stylesheet as a constructed, adopted sheet (`styleShadow` in `content/shadow-style.ts`),
with one `<style>` element only where an engine can't construct one. A page's CSP `style-src`
without `'unsafe-inline'` governs a `<style>` element but not an adopted sheet. On a user's
Wagepoint sign-in (whose CSP is that) Firefox blocked our `<style>` elements ("blocked an inline
style (style-src-elem)", from content-script.js), so the mark drew its icon at full size and the
save card came out as bare HTML. It did in a `web-ext run` of a local build too. Chromium doesn't
apply the page's CSP to them, and the Firefox that `e2e/firefox/driver.mjs` starts didn't either,
for no reason found, so neither reproduces it. `e2e/extension/page-csp-styles.spec.ts` checks the
mark and the save card under that CSP in Chromium.

The iframe holds **no secrets**. It receives only summaries (name, masked
secondary and the entry's built-in icon, see [entry-icons.md](entry-icons.md)) over `postMessage` and reports the user's pick back; the fill still
happens in the content script against the real page inputs, and the background
returns secrets only to the initiating content script's original request.

The iframe sits in the page's DOM, so `window.parent` is the **page's** window,
which the content script shares. A check on the parent's source and origin cannot
tell the content script from the page's own script, and once trusted that way the
iframe obeyed whoever posted to it: a page could focus the field itself (script
focus is a trusted focusin), take the iframe's window off any message it posted
back, and send `UI_KEY` ArrowDown + Enter to fill with no click
(GHSA-mvjj-4qqq-xr7h). So the window carries only a handshake, and everything
else rides a **private `MessageChannel`**:

- The iframe posts `AUTOFILL_UI_READY` to the page origin. The content script
  takes it only when `event.source === iframe.contentWindow` **and** the origin is
  on the extension's url scheme (both browser-set), and answers with
  `UI_CONNECT`, transferring one end of a fresh channel, pinned to READY's origin -
  **not** to `runtime.getURL()`'s. Under Chromium's manifest `use_dynamic_url`,
  getURL hands a content script a per-session GUID origin while the document it
  loads reports the extension's static origin, so pinning to the src origin drops
  the hand-over and the picker silently falls back to the shadow renderer.
- The iframe adopts the **first** port it is handed, acks `UI_CONNECTED` on it,
  and from then on ignores the window entirely. Rows and keys arrive, and picks
  and heights leave, only on that port. The content script counts the iframe
  ready on the ack, not on READY.
- A page that wins the race to hand over its own port gets the iframe's answers
  on its port and the content script hears nothing, so the worst it gets is a dead
  picker; the readiness timeout then falls back to the shadow renderer.
- The content script also honors a `UI_PICK` only for an entry id it rendered.

Because the page controls the host element's geometry, `pickIsTrustworthy()`
runs a **pick-time visibility check** before honoring a pick, on both renderers:
the host must be on-screen, legibly sized, opaque, visible, unclipped, and not
overlaid (`elementFromPoint` at its center must resolve to the host). Opacity is
the effective one: the host's own times every ancestor's, `filter: opacity()`
included, because neither inherits into the host's computed style. Other
ancestor filters are allowed (Dark Reader's filter mode inverts every page's
root). This blocks a clickjacking page that hides/moves/overlays the picker to
coax a real click - the case that matters being cards, which are offered on every
site.

### Relayed placement: hosted-fields checkouts

A card input on a hosted-fields checkout (Shopify, Stripe Elements, Braintree,
Adyen) lives in a cross-origin iframe sized to the input itself; Shopify's is 47px
tall with `scrolling="no"`. A picker mounted in that document is positioned below
the field, and therefore below the frame's viewport, and an iframe cannot paint
outside its own box. The field was always detected; there was simply nowhere to
draw, so nothing appeared at all.

The fix splits **who owns the element** from **who owns the conversation**:

- The **top frame** creates, parks, sizes and destroys the iframe element
  (`relay-host.ts`). It never sees summaries or picks.
- The **field's frame** keeps the channel with the UI document
  (`relay-client.ts`), exactly as a non-relayed picker does. It still calls
  `AUTOFILL_SELECT` on its own verified background channel and fills its own
  inputs, so the secret path is unchanged and no background message types were
  added.

Which fields may relay:

- **Cards relay from every frame.** Cards are offered on every site, so the top page learns
  nothing from a hosted card picker beyond how many cards there are and whether the vault is
  locked.
- **Identities relay from every frame too**, for the same reason: they are offered on every
  site, so a hosted identity menu tells the top page nothing a form of its own wouldn't. A payment
  provider's address form sits in a frame sized to its fields, as its card field does.
- **Logins relay only from a same-site frame.** The top page can read a picker it hosts off its
  own DOM (it appears, it has a height), which for a sign-in frame from another site would say
  whether the user has logins saved for that site. Same-site is decided by the background from
  the browser's account of the sender (`sameSiteAsTop`, eTLD+1 including the private PSL section,
  and the scheme), never by the content script. A cross-site sign-in frame keeps its picker
  inside it, even when that frame is too short to show it.
- **No host upstairs falls back here.** If the top frame never brings the UI up (COEP blocks it
  there, or no content script runs there) within two seconds, the frame stops asking for the
  rest of the page's life and draws its own picker, when it has room for one.

Geometry walks up the frame tree in `frame-relay.ts`, each hop adding its frame
element's box plus border and padding. A hop is honoured only when `event.source`
is the `contentWindow` of a frame element in that document, which a script in that
frame cannot impersonate. **Only geometry and an opaque relay id travel this way**:
every hop is a `message` event on a window the page shares with us, so summaries,
entry ids and secrets must never ride it.

The relayed rect is clamped to the child frame's content box, and a rect that misses
that box is dropped: a frame's word for where its field is cannot park the picker
anywhere on the merchant's page. Only the anchor rect is clamped, so the menu still
extends below a 47px frame when it has to, and horizontally by at most half its own
width around the clamped anchor. Ownership is the second boundary: the UI
announces its relay id to every frame in the tab, so the relay chain records which
frame opened each id and rejects an anchor or withdrawal from any other frame; a
sibling that learns the id cannot move or close another frame's picker.

The **UI announces itself** and the field's frame **pins the announcement whose
`event.origin` is one of our own extension origins**. That check is the whole trust
boundary, so it must never be relaxed to a bare `chrome-extension://` scheme test,
which any installed extension would pass.

The handshake runs in that direction and not the other because `window.frames`
exposes only *document-tree* child browsing contexts, and the host parks the UI
inside a **closed shadow root**, which puts it in a shadow tree. The field's frame
therefore cannot reach the UI by index at all: `window.top.length` counts 1, not 2.
The UI can still walk outward from `window.top`, so it does the announcing. This
was found by e2e, not by reasoning, and reversing it keeps the closed shadow root
without weakening anything, since the pin was always decided by origin rather than
by who spoke first.
A content script cannot use `runtime.getURL()` for this: under `use_dynamic_url`
that returns a per-session GUID origin while the document reports the static
`chrome-extension://<id>`. `ext-origin.ts` accepts both, since both are ours.

Three checks carry the security of the relayed path, all in `relay-client.ts`:

1. The UI window is pinned from an announcement on one of our origins, and never
   rebinds.
2. That window is handed a private `MessageChannel` port, posted with an exact
   `targetOrigin`, and nothing is sent or taken until the UI acknowledges on that
   port. Rows, keys and picks then travel only over it.
3. A pick must name an entry we actually rendered.

Check 2 is the same port hand-over the local picker uses, and for the same reason.
The field's page script shares the field frame's window and hears the UI's
announcement too, so a window message from that frame is indistinguishable from one
from our content script: matching `event.source` and `event.origin` proves nothing.
A port it never held does. The UI takes the first port offered for its relay id; if
page script wins that race, the content script never gets the acknowledgement on its
own port, so it never sends rows and never hears a pick: a dead picker, never a fill.
After two seconds the frame falls back to drawing its own picker, as it does when
no host comes up.

Check 3 stays because the UI document is reachable by anything in the tab. A page
that drives it can relabel what is on screen (which it could equally do with its own
DOM), but it cannot name an entry we did not offer.

The anti-clickjacking guard moves with the element. Because the pick never passes
through the top frame, `pickIsTrustworthy()` cannot run at pick time, so
`relay-host.ts` evaluates the same conditions continuously on its rAF loop and
destroys the host the moment it stops being legible. That is prevention rather than
detection, and the page cannot suppress it: the verdict comes from computed style
the top frame reads itself, not from any message. A hit test can't see a
`pointer-events: none` decoy, so on Chromium the UI document also holds relayed
clicks to the browser's own visibility vouch, exactly as a local picker does. Only
that document can ask for it: a page that frames its own copy of the UI never runs
the host's watchdog.

Keyboard nav works without moving focus off the page field: when the iframe is
open, the content script forwards only Up/Down/Enter/Escape to it as `UI_KEY`
(never characters). The iframe moves a highlight, which gates Enter - with a
highlight, Enter picks that row; without one, Enter falls through so the form
submits normally. The non-relayed content script tracks the gate itself from the
renders and arrows it sent (the iframe applies them in order on the port), not
from the iframe's `UI_HIGHLIGHT`: that report lands a round trip late and lost
the race to a quick Enter. The relayed path still gates on `UI_HIGHLIGHT`.

### The card the tab already used

Because each frame fills only its own inputs, a per-field hosted-fields checkout
asks once per box: the number frame, then the expiry frame, then the CVV frame,
each offering every stored card with nothing marking the one just used. Picking a
different card in the second frame is how a Visa number ends up beside another
card's CVV.

So a successful card fill leaves a **carry** in the background: `{owner, tabId,
entryId, expiresAt}`, in memory, good for five minutes. The next query from that
tab gets it back as `carriedCardId`, and the content script moves that card to the
head of the list and marks it ("Used here"). The pick that lands in the next frame
is then the same card by default rather than whatever sorts first.

Focusing a card field therefore **always re-asks**, where every other kind paints
from the cache alone. Nothing happens in the CVV frame while the number is filled
next door, so its cached answer is the one it took at load, and the carry would
never reach the frame that needs it most. The dropdown paints from cache
immediately and the refresh repaints it; `renderKey` carries the carried id, so an
unchanged answer is a no-op rather than a flicker. `card-carry.spec.ts` fails on
the stale list without it.

What it deliberately is not: a fill. Nothing is pushed to a frame, and the carry
is an id the same response already carries in `cards`, so a frame that never asked
learns nothing and the rule that query results are never tab-addressed still
holds. The badge is ordering and a label only, never the keyboard highlight:
taking that would make Enter fill a card on a form where Enter submits (see the
Enter gate above).

The carry is bound to the session that created it (`autofillSessionOwner`), so a
lock, a vault switch or a lock/unlock ABA drops it; `tabs.onUpdated` with a url
and `tabs.onRemoved` drop it when the page leaves under it; and it is scoped to
one tab, so a checkout in another tab never sees it.

The **corner prompt** (save/update) still renders in a **closed shadow root**
(`attachShadow({ mode: "closed" })`): `host.shadowRoot` is `null`, page CSS can't
reach in, and the captured username/password in its inputs aren't page-readable.
This is defense-in-depth, not a hard origin boundary (the host lives in page
light DOM, so a site can tell a prompt exists). Note the captured credential is
one the user just submitted to the page's own form, so that origin already holds
it; the boundary guards against incidental exposure, not a page-unknown secret.

## Threat model: what the fill path defends against

Two attacks a hostile page could mount to steal credentials through autofill, and
the layered defenses that stop them. Cards are the prize in both, because cards
are offered on **every** site (not hostname-scoped), so any page can list and try
to exfiltrate them.

**1. Silent (zero-click) exfiltration.** A page tries to drive a fill with no
user interaction, then reads the injected value back out of its own form. It
might dispatch a synthetic `mousedown` at a dropdown row, or post a forged
`UI_PICK` to the content script. This is the worst case: just visiting the page
would leak data, no social engineering needed. Stopped by three independent
layers:

- the dropdown's `mousedown` handler bails on `event.isTrusted === false`, so a
  synthetic event can't pick (the capture listeners gate the same way);
- the dropdown renders in a cross-origin iframe the page can neither read nor
  dispatch events into;
- picks reach the content script only over the private channel handed to the
  iframe, and the iframe takes rows and keys only from that channel, so a page's
  own `postMessage` can neither pick nor drive the picker into picking (see "UI
  isolation"; `picker-iframe.spec.ts` runs the page script from
  GHSA-mvjj-4qqq-xr7h).

**2. Clickjacking (UI redress).** The page can't fake a click, so it tricks the
user into a *real* one. It makes the dropdown invisible (`opacity`), tiny, or
off-anchor, or covers it, and lines a row up under something the user means to
click (a play button, a cookie banner). The click is genuine and lands in the
iframe, so every other defense passes, but the user never knew they were filling
a credential and the page reads it back. Stopped by `pickIsTrustworthy()`, which
honors a pick only when the host is actually visible to the user: on-screen,
legibly sized, opaque (counting ancestors), unclipped, and not overlaid
(`elementFromPoint` at its center resolves to the host). It runs on the shadow
fallback too, which a page can force by keeping the iframe from loading.

Two more gates apply to **clicks** only. Keyboard picks (↓ then Enter in the
focused field) are deliberate and skip both:

- **Early clicks.** A click is dropped until the picker has sat still for 500 ms,
  and the clock restarts whenever it appears, un-hides or moves. A page that can
  open the picker (script focus) or move its field can otherwise put it under a
  click the user is already making, a double-click lure being the classic.
- **Browser-vouched visibility (Chromium).** Hit testing skips an overlay with
  `pointer-events: none`, so a decoy painted over the picker passes
  `elementFromPoint` while the user's click goes straight through it to a row.
  The iframe watches itself with IntersectionObserver v2 (`trackVisibility`) and
  refuses clicks unless the browser reports it unobscured, unfiltered and
  opaque, and has for 500 ms: a decoy lifted just before a click doesn't count.
  That holds for relayed pickers too. The content script watches the shadow
  fallback the same way (`content/visibility-vouch.ts`). A refused click shows
  "Use ↓ and Enter to fill on this page". It also refuses under any filter on the
  page root, so with Dark Reader's filter mode clicks don't fill in Chromium and
  the keyboard does.

The save, update and passkey card takes the same three click gates on Save,
Update, Save as new, Unlock and save, Show, and the passkey buttons: on screen and
uncovered, steady for 500 ms, and vouched for by the browser. Steady is judged
frame by frame: the 500 ms count from a frame that found the card on screen, and
its box and its buttons' boxes where the frame before had them. So hiding,
covering, moving or relaying the card starts the wait again, and so does putting
it back after the page replaces its body. The buttons are measured too, because
page CSS such as `direction` inherits into the card and can swap them inside a
box that stays put. Counting from a frame means a page that blocks its main
thread can't spend the wait while it keeps a change from being drawn, and a
click on a card that moved since the last frame is refused. A click the browser
can't vouch for shows "Use Tab and Enter on this page"; one that is only too soon
shows nothing. A key press on a focused button
skips the vouch, as the page can't move focus into the card. Dismissing is never
gated.

Both menus and the card reset `-webkit-text-fill-color`: it inherits through the
shadow boundary and beats `color`, so a page could otherwise blank the text
while every visibility check passes.

Firefox has no `trackVisibility`, so a static `pointer-events: none` decoy is
still open there; putting the picker in the top layer (`popover`) is the
candidate fix. `picker-iframe.spec.ts`, `autofill-inline.spec.ts` (the shadow
fallback) and `corner-prompt-save-new.spec.ts` (the card) run the decoy in
Chromium.

**Blast-radius containment.** If a fill is somehow triggered anyway,
`authorizeFill` (background) still requires a **login** to match the verified
page origin before secrets are returned, so a login can't be filled on a site it
isn't registered for. Cards are deliberately site-agnostic and have no such
backstop, so the visibility guard above is their main protection, which is why it
matters most for them.

These are defense-in-depth, not guarantees: clickjacking in particular is an arms
race, and the visibility heuristics catch the obvious cases (hidden, tiny,
overlaid) rather than every clever partial overlay.

## Password generation

The login form's generator (`randomPassword` in `app/entry-modes/login.tsx`)
produces a 16-character password from an 88-character set. Because 88 does not
divide 256, `byte % n` would over-represent the first `256 % n` characters, so it
**rejection-samples**: only bytes in the largest multiple-of-n slice of `[0, 256)`
are accepted, giving every position equal probability. Bytes are drawn in 16-byte
chunks to amortise the `getRandomValues` call; worst-case expected rejection rate
at n=88 is about 12.5%.

The content script carries its own copy of the same algorithm
(`content/password-gen.ts`, 20 characters) for the signup suggestion below, since
it is a flat bundle with no cross-package runtime imports.

## Suggesting a strong password on signup and password change

When the user focuses a password field that looks like account creation or a
password rotation (see [field-detection.md](field-detection.md), "Signup
detection"), the dropdown shows a **generated-password row** above any matches: the
suggested password previewed as its first six and last four characters in monospace, with a "Use
suggested password" caption and a
regenerate button. Both renderers carry it (`content/html/dropdown-suggest.ts` for
the shadow fallback, `suggestRow` in `autofill-ui.ts` for the iframe), navigable by
keyboard like any other row.

The suggestion is generated **in the content script** and passed to the iframe as
render data, never fetched from the vault. Choosing it (`UI_USE_SUGGESTED`, gated
by the same anti-clickjacking `pickIsTrustworthy` check as a secret pick):

1. fills the new-password field and any confirm sibling (`fillPasswordFields`),
   leaving a change form's current-password box for the user,
2. fires a `CORNER_PROMPT_CAPTURE` with whatever username/email the user already
   typed plus the generated password, reusing the entire corner-prompt save path
   above (including the navigation-surviving stash), and
3. records the password with `noteGeneratedPassword`, so the real submit captures
   it again.

The second capture exists because the first is early: the username is often not
typed yet, and the card may be dismissed or lost before the account exists. So
the first submit captures even if the pick-time card was dismissed.

It fires only while a field on the page still holds the suggestion, and takes the
username paired with that field (`usernameFieldFor`: the nearest text input
before it, which also works once a show-password toggle makes it a text field,
else an `autocomplete` username or email field or a lone email field in the same
form), not the page's main login form. A submit or button click counts only for the form holding the suggestion,
and Enter only in a password box that holds it. A `type="button"` Cancel inside
that form, or any button on a page with no forms, cannot be told from a submit
and still counts.

It stays pending so a rejected signup can be resubmitted, but after the first
submit only a username the user typed, and changed, captures again. That drops
the double send when Enter submits the form, respects a card dismissed since, and
stops a page script raising the card by assigning the username field's value.

Both captures are flagged `generated`. A random 20-character password identifies
its login, so once it is saved the background says nothing, or offers an update
if the username has changed.

The corner prompt's own dedupe then decides the rest: on a signup form (no matching
login) it offers **Save**; on a change-password form (an existing login for the
site) it offers **Update**, and `commitCornerUpdate` rotates the password on the
chosen entry. Because a change form has no username field the capture's username is
empty, so the update **keeps the entry's existing username** rather than blanking
it. The row is offered only on an empty field, and never on the current-password
field itself.

### An account-creation form offers identities, and no logins

A signup form is where the user is **inventing** a credential, so its logins are
clutter. Existing matches on the email field are suppressed, and while the vault is
locked so is the row, which would offer a window and a master password to fill a
form that has nothing to fill from a login (`isCreationField`). The generated-password
row is what the picker says on the password boxes.

The form's identity fields are another matter: for someone with identities, its name,
phone and birthday boxes offer them, and its email box offers them with the alias row
after them. Picking one fills the details the form asks for and never touches a
password box. See [identities.md](identities.md), "Which detector wins a field".

`isAccountCreationForm` answers this for the password field; its neighbours cannot
ask it, since there is nothing in an email box that says "signup".
`isOnAccountCreationForm` puts the question to the form's own new-password field
instead. The verdict is cached per field, for the reason the suggestion is: the
picker rewrites its anchor's `autocomplete` to suppress the native dropdown, so a
form re-read after it has anchored no longer describes itself. Caching also keeps
the scoring off the per-keystroke path, since `input` re-decides what to show.

A signup split across steps has no password box to score, so it is judged on a
**confirm-email pair** instead: a form that asks for the email twice. That is the
only signal safe enough to act on there. A two-step *login*'s email screen is a
signup's email screen minus one field, and the page-level signals cannot tell them
apart — a `/signin` route with a "Create account" link scores like a signup — while
getting it wrong silently kills autofill on the screen where it is worth the most.
`e2e/extension/signup-picker.spec.ts` guards every suppression case with the
two-step login screen it must not swallow.

`src/dev/dropdown-break.html` is a dev-only harness for the menu's worst-case data. It is not a build input and does not ship.
