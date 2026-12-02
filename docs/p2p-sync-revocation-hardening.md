# P2P sync: revocation hardening (design note)

Status: **Item A implemented + phase-1 shipped 2026-07-09** - roster-entry signing +
password-authority admission producer, device-tested on browsers + iOS. **The per-device admission key
is superseded (2026-11-27)** by one admission key per group: see [Group admission
key](#group-admission-key-2026-11-27). It is built, and it is enforced from its first release, with no
staged flip. **No app release carries it until pairing proves the password with a PAKE** ([Pairing
proves the password](#pairing-proves-the-password-2026-11-27)); what is left is in [Before the
release](#before-the-release-that-turns-admission-on). **Item B (group-key rotation) deferred**
(accept the metadata residual).
The design/threat sections below are the original scoping;
the "Producer + verify-side status", "Decisions & residuals", and transport-fix sections at the end
record the built state + open follow-ups. Assumes the reader knows [p2p-sync.md](p2p-sync.md).

Platform/threat facts are dated **mid-2026**; re-verify before acting on them later.

## What is already done (context)

The security review already closed the open revocation holes:

- **Future-stamp ingest guard** (`isFutureStamp`, `mergeRemoteRoster`, `sanitizeRemoteEntriesPayload`):
  a remote roster/entries payload has its future-dated (poisoned) HLC stamps dropped before merge,
  so a member can no longer stamp its own entry years ahead to become permanently un-revocable.
- **Live-session enforcement** (`currentRoster`, `reapRevoked`, inbound refuse): the roster-auth
  gate reads the roster fresh, revoked peers are dropped from a running session (outbound and
  inbound), and a gossiped revocation reaps across the mesh at once rather than at the next tick.

Both fixes live in `packages/core/src/sync/{roster,merge,entries-payload}.ts` and
`transport/roster-sync.ts`. What remains is **incremental hardening on top of already-closed
holes**, and both items change the released, synced format, so they need version-tolerant wire
changes and a rollout plan.

The current trust model (unchanged by these items): every enrolled device shares the group key and
the VEK and is fully trusted. These items narrow what a *compromised member* can do and what a
*revoked* device retains.

---

## Item A: sign roster mutations

### Threat

The roster is an unauthenticated CRDT. Channel auth proves the *gossiping* peer is a member, but
the roster it gossips is merged verbatim. So a compromised member `M` can gossip a roster entry
that **impersonates another device**: `{ id: "laptop", publicKey: <M-controlled key>, hlc: newer }`
replaces the honest laptop's entry with `M`'s key, hijacking that identity/slot. `M` can also mint
entirely new member entries (rogue devices) without going through PSK enrollment.

The future-stamp guard already stops the *permanent-revocation* variant. Signing closes the
*impersonation* and *rogue-injection* variants.

### Design

Bind each roster entry to the key that controls its `id`:

- **Device signing key.** Each device needs a *signature* key. The existing Noise static key is
  X25519 (DH, not signatures). Two options:
  1. **Add an Ed25519 device keypair** at enrollment. Simplest; `ed25519-dalek` is already a
     transitive dep candidate. The roster entry carries the Ed25519 verify key in a new field.
  2. **XEdDSA** over the existing X25519 static key (à la libsignal), so no new key. Avoids a
     second key but requires implementing/auditing XEdDSA in `core-rust`.

  Recommend option 1 (explicit Ed25519 key) for clarity and reviewability; the extra key is
  generated alongside the Noise static key at enrollment and stored the same way (local only).

- **What is signed.** `sig = Ed25519(entry_sig_key, canonical(id, publicKey, sigKey, addedAt, hlc))`,
  where `canonical(...)` is a stable serialization (reuse the NIP-01-style approach from
  `nostr.ts serializeForId`, or a fixed field order). The signature covers the id↔key binding and
  the stamp, so neither can be forged or backdated for another id.

- **Verify on merge.** `sanitizeRemoteRoster` (or a new `verifyRemoteRoster`) rejects any device
  entry whose signature does not verify against its own `sigKey`. A member can then only create or
  update entries for ids it controls.

- **Revocations.** A tombstone is signed by the revoker (any member — revocation stays a
  member-level authority, matching today's model). Signing a tombstone mainly gives provenance; it
  does not prevent a compromised member from revoking honest devices (that is inherent to
  "any member is trusted" and is a DoS, out of scope). Keep tombstone verification lenient:
  accept a tombstone signed by *any* current member key.

- **New ids require enrollment, not gossip.** To stop a compromised member seeding rogue devices,
  gate *new* ids: a device id not previously seen is admitted only when it arrives through the
  `enroll-host` PSK path (which already binds the joiner's key to the handshake), not through plain
  gossip. Practically: `mergeRemoteRoster` may update/tombstone known ids but only `addDevice`
  (local, post-enrollment) introduces a new id. This is the higher-value half of Item A and can
  ship even before full entry signing.

### Wire format & version negotiation

- `RosterEntrySchema` gains **optional** `sigKey` and `sig` (base64). Optional so an old device's
  unsigned entries still parse during rollout.
- Enforcement is staged: **phase 1** verify-if-present (a present-but-invalid signature is
  rejected; absent is accepted); **phase 2**, once all devices emit signatures, require them.
- A `rosterVersion`/capability bit in the `hello` (see mesh discovery) lets peers know whether the
  other side signs, so phase 2 flips only when the whole group is capable.

### Offline / mixed-version

- Unsigned legacy entries remain valid through phase 1, so an offline device that predates the
  change is not evicted. Re-signing happens the next time each device re-emits its own entry.
- Never reject a *whole* roster because one entry fails; drop only the offending entry (mirrors the
  future-stamp guard), so one bad gossip can't wedge sync.

### Testing

- Pure unit tests (like the future-stamp tests): forged entry for another id rejected; backdated
  re-sign rejected; valid self-signed entry accepted; unsigned entry accepted in phase 1, rejected
  in phase 2; new-id-via-gossip rejected while update-known-id accepted.
- Multi-device: enroll 3 devices, compromise-simulate one gossiping a forged entry, confirm the
  others reject it and the honest identities survive.

---

## Item B: rotate the group key on revocation

### Threat

A revoked device is denied at the Noise/roster layer (cannot sync the vault) but **still knows the
group key**, so it can still derive every epoch's signaling room and read signaling metadata
(who is online, activity timing, device count) and, in principle, attempt to rejoin discovery.
Rotating the group key on revocation fully evicts it: new room, new signaling key, no rejoin.

### Design

- **Rekey.** On revocation, the revoking device generates `groupKey'` and bumps a `keyEpoch`
  integer stored with the group config (`sync.group`). The signaling room and signal-encryption
  subkey are already HKDF-derived from the group key (`nostr.ts`), so they change automatically.
- **Distribution.** Send `{keyEpoch, groupKey'}` to each *surviving* member over its authenticated
  Noise KK channel (the same transport that carries entries). Reuse `roster-sync` broadcast: add a
  `rekey` envelope kind alongside `entries`/`roster`. A member adopts `groupKey'` only from a peer
  it has KK-authenticated (so the revoked device, which fails KK, can never deliver a rekey).
- **Room during rotation.** The revoking device must reach survivors to hand them the key, but if it
  switches to the new room immediately, survivors still on the old room won't meet it. So: after
  rotating, **subscribe to both the old and new rooms** for a grace window (reuse the existing
  epoch-rooms current+previous mechanism, generalized to key-epochs), publishing rekeys on the old
  room until each survivor acks on the new one.

### The hard part: offline devices

A device offline during rotation never receives `groupKey'`. When it wakes it will:
- derive the **old** room from its stored (now-stale) group key, and
- find no peers there (survivors moved on), so it is **stranded**.

Options (pick one; this is the crux of Item B):

1. **Key history + grace re-admit.** Survivors keep the previous group key for a grace period
   (e.g. 30 days) and keep listening on its room. A stranded device announces on the old room; a
   survivor recognizes it (still in the roster), completes KK, and hands it `groupKey'`. Simple and
   robust *if* the stranded device wakes within the grace window and was not itself revoked. Risk: a
   *revoked* device also knows the old key and old room — so re-admission MUST re-check the roster
   (it will fail: the revoked id is tombstoned) before handing over the new key. This is the
   recommended option; it degrades to "reconnect within N days of a revocation".
2. **Out-of-band re-pair.** A stranded device re-enrolls via a fresh PSK pairing code (the
   `enroll-host` path), same as a new device. Always works, but is manual and user-visible.
3. **No rotation, accept the metadata residual.** Do nothing (today's behavior): a revoked device
   retains only signaling-metadata visibility, never vault content. Lowest effort; leaves the
   metadata leak documented in p2p-sync.md open.

Recommend **option 1 with option 2 as the manual fallback** past the grace window.

### Admin-authority variant (server-free, human-in-the-loop re-admit)

The *automatic* form of option 1 has a fail-open: a survivor may re-admit a device before the
revocation tombstone has reached it (the roster is eventually consistent), i.e. re-admit the very
device that was just revoked - worse than not rotating. Closing that window *automatically* requires
a strongly-consistent, always-available coordinator (a server / Cloudflare Durable Object holding
signed tombstones + `keyEpoch` + ack state, gossip as backstop, group key never leaving the
devices). That works, but reintroduces a semi-trusted availability dependency and a churn-metadata
surface, against this project's server-minimizing posture.

This variant keeps the design **server-free** by putting a human in the loop. Authority lives on a
user-designated **admin device**, and the human approval *is* the roster re-check that closes the
fail-open. Two mechanisms:

1. **Admin-signed revocations (authority).** Only an admin device's Ed25519 key (from Item A) may
   sign a revocation/rotation. Narrows today's "any member can revoke any member" DoS to "any admin".
   Signatures verify offline, so an admin need only be online to *author* a revocation, never to
   *serve* a registry.
2. **Admin-approved re-admit (offline fix).** A stranded (offline-then-woke) device is re-admitted
   only via an explicit approval on an admin device, which re-checks the roster at approval time
   before handing over `groupKey'`. That check - gated behind a human looking at a specific named
   device plus a channel-bound verification code - is what prevents re-admitting a revoked device.

Designation: the group creator is admin by default; **recommend >=2 admins** (a single admin cannot
revoke itself, and re-admit waits on an admin being reachable). Non-admin devices sync normally but
cannot remove or reconnect devices.

#### User flow

- **Normal removal (lost phone).** On an admin device: Settings -> Devices -> pick the device ->
  Remove, confirm with biometric / master password. The admin signs the revocation, rotates the key,
  and pushes `groupKey'` to online survivors over their authenticated channels; UI shows progress
  ("iPhone removed. Pixel updated. Work laptop is offline - it'll reconnect next time you open it").
  Online survivors update silently (optional security-log entry). The revoked device is denied *and*
  can no longer derive the new room.
- **Re-admit within the grace window (the security-critical tap).** The offline device wakes, lands
  in the now-empty old room, and a still-listening survivor answers with a *signed* "group moved to a
  newer epoch, ask an admin" notice (no key). The device shows "This device was offline when your
  group's key changed. Approve it from an admin device" + a verification code. An admin device shows
  a matching prompt ("Work laptop wants to reconnect. Code 4821 - matches? [Approve]"). On approve
  (biometric), the admin re-checks the roster, then delivers `groupKey'` over a fresh authenticated
  channel. **This approval is the roster re-check that closes the fail-open.** Feels like an
  approve-this-sign-in 2FA prompt.
- **Past the grace window.** No survivor is still listening on the old room, so it degrades to a full
  re-link: the device shows "Re-link this device", the user gets a pairing code/QR from an admin and
  re-enrolls it like a new device. Always works; more steps. (This is option 2.)

#### Edges

- **Admin offline when approval is needed:** the reconnecting device shows "Waiting for approval from
  an admin device"; with >=2 admins the user uses whichever is awake. This is the honest cost of
  server-free: authority lives on a device, so a reconnect waits on that device being reachable.
- **Admin device lost:** with >=2 admins, remove it from the other admin (normal removal). With a
  single admin that is gone, break-glass: re-found the group from a surviving device via the master
  password / recovery code and re-pair the rest. This is why the >=2-admins nudge exists and why
  dropping to one admin warns.
- **Remove attempted from a non-admin device:** the action is disabled with "Only an admin device can
  remove or reconnect devices. Your admins: ...".

#### Caveats (honest)

- It does **not** close the timing window for an automatic path - there is no automatic path. The
  window is closed by requiring a human approval that re-checks the roster.
- Availability cost: a reconnect waits on an admin device being reachable (mitigated by >=2 admins).
- Unlike the server/DO option, no third party learns group churn.
- Testing: the roster-recheck-on-approval logic is unit-testable; the multi-device grace/beacon
  behavior still needs the Chrome-profile matrix.

**Status: leading server-free candidate, not yet committed.** The fork is: accept a human in the
loop (this variant) vs. a strongly-consistent coordinator for fully-automatic re-admit (server/DO).

### Wire format & version negotiation

- `sync.group` gains `keyEpoch` and a short `keyHistory` (recent `{epoch, groupKey}` for the grace
  window). Additive.
- `hello`/discovery advertises the sender's `keyEpoch` so a peer on an older epoch knows to expect
  (or request) a rekey.
- A device tries the current key first, then recent history keys, when decrypting signaling — so it
  can still meet peers straddling a rotation boundary.

### Rollout

- Ship the *ability to adopt* a rekey before ever *triggering* one, so older devices can receive a
  key change before any device initiates rotation. Only after adoption is broadly deployed does
  revocation start triggering rotation.

### Testing

- Multi-device is mandatory here (unit tests cannot cover rekey-with-offline-peers):
  - Revoke device C with device D **online**: D adopts `groupKey'`, C cannot derive the new room.
  - Revoke device C with device D **offline**: bring D back within the grace window → D is
    re-admitted and gets `groupKey'`; C stays out.
  - Bring D back **past** the grace window → D requires re-pair (option 2).
  - Two near-simultaneous rotations converge to one `keyEpoch` (use the same HLC/`keyEpoch` max
    rule as roster merge to pick a winner deterministically).

---

## Sequencing recommendation

1. **A (new-id gate)** — small, high value, low risk: only `addDevice`/enrollment introduces a new
   roster id; gossip may only update/tombstone known ids. Ships without any signing.
2. **A (entry signing)** — add the Ed25519 device key + optional `sigKey`/`sig`, verify-if-present,
   then require. Version-negotiated.
3. **B (group-key rotation)** — the largest change; needs the key-history/grace design and a full
   multi-device test matrix. Do last, behind adopt-before-trigger rollout.

Do not start B before A is landed and the group is broadly on a signing-capable build, because B's
re-admission relies on the roster check being trustworthy.

## Decision & implementation notes (2026-07-07)

**Decision:** Item B (group-key rotation) is deferred - accept the metadata residual (option 3). Item
A proceeds now.

**Code-grounded findings (from reading `sync/{roster,merge,device-clock}.ts`):**

- **`sync.deviceId` is a stable, persisted UUID** (device-clock.ts) that doubles as the HLC node id,
  reused across sessions and re-enrollments. So B1's re-add cannot be closed by "sticky tombstones":
  that would permanently lock out a legitimately re-enrolled device keeping its stable id. B1 closes
  via the *same signing* as A1 - a re-add needs an enrollment-admission signature a revoked device
  cannot produce. (`roster.test.ts:58` "re-enrolling with a newer stamp brings a device back" encodes
  today's LWW resurrection; that behavior changes under signing.)
- **`merge.ts` is a shared generic CRDT** used by *both* entries and roster. Roster-specific rules
  (signature verify, new-id gate) go in the roster layer (`sanitizeRemoteRoster`/`mergeRemoteRoster`
  or a new `verifyRemoteRoster`), NEVER the shared kernel (entries rely on LWW resurrection).
- **`core-rust` is the single signer.** It already signs (`nostr.rs`, BIP340/secp256k1); add an
  Ed25519 module (`ed25519-dalek`) exported to wasm + uniffi so all four platforms verify with one
  implementation (kills the "four impls must agree" risk). Verify-on-merge runs in the crypto host
  (offscreen/wasm), like the other `CRYPTO_*` ops.
- **Versioning:** the `hello` already carries capabilities (`rtc`, mesh.ts); add a `rosterVersion`
  signing-capability bit for the phase-1 verify-if-present -> phase-2 require flip.

**Signature model (A1 close):** TOFU id->key binding. The first entry seen for an id fixes its
`sigKey`; every later update to that id must verify against that first-seen key, so a compromised
member cannot rewrite another device's entry. New ids (and re-adds of tombstoned ids) are admitted
only via the `enroll-host` PSK path carrying an admission signature from an existing member, never via
plain gossip - this is the new-id gate, and it is why entry signing and the gate are co-designed, not
shippable separately.

**Increments (revised order):**

1. **TS foundation:** additive optional `sigKey`/`sig` on `RosterEntrySchema` + `canonicalRosterEntry()`
   (the byte-identical signable form: `id, publicKey, sigKey, addedAt, hlc`) + tests. No behavior
   change; pins the cross-language canonical bytes.
2. **`core-rust` Ed25519** keygen/sign/verify (mirrors `nostr.rs`) + wasm/uniffi exposure. Needs the
   `ed25519-dalek` dep (registry fetch).
3. **Sign + verify on merge:** sign own entry at enrollment; TOFU verify + new-id gate in the roster
   merge (verify-if-present, drop only the offending entry).
4. **`hello` capability + phase-2 "require signatures".**

Multi-device acceptance runs on Chrome profiles (not Android-gated).

## Rogue-injection close: password-authority admission (2026-07-08)

> Superseded on 2026-11-27 by [Group admission key](#group-admission-key-2026-11-27). Kept as the
> record of what shipped: released builds still publish and check this per-device key.

Impersonation (A1) and re-add (B1) are closed by signing + sticky tombstones. The remaining A1
variant - a compromised *member* conjuring a brand-new rogue device id as a revocation backup - is
NOT closeable by member-level admission signatures (a compromised member is a valid admitter). It IS
closeable by binding admission to the **master password**, which a member holds only transiently (a
member holds the VEK, not the KEK). Residual: an attacker who also captures the password can forge
admissions - but then revocation is moot regardless (rotate the password); out of scope.

**The admission key (per-device, password-derived, never at rest or in memory).**

    adm_key = Ed25519(HKDF(KEK, "roster/admission/v1")),  KEK = Argon2(password, this device's slot salt)

Derived ONLY at device registration from a *fresh* password entry, used to sign, then zeroized. Never
stored; never loaded on a normal unlock. A compromised member that scraped the VEK + device keys but
never captured a password re-entry cannot derive it. Per-device (KEK differs by slot salt), so there
is NO group-wide secret to distribute and NO migration - each device derives its own. The oracle it
adds (admission pubkey + slot salt -> offline password crack) is one the attacker already has from
the compromised device's password slot, so no new surface.

**Fields (additive).** `RosterEntry` gains optional `admissionKey` (base64 verify key, added to
`canonicalRosterEntry` so it is covered by the device's self-signature, TOFU-anchored like `sigKey`)
and `admission` (`{ by: <admitter id>, sig: <base64> }`, the admitter's signature over the admitted
entry's canonical; absent for the initial enrolled set). An admitter that shares a key with the entry
it admits counts for nothing. A `stableSig` over a stamp-free `canonicalAdmission` was tried on main
and deleted unreleased: admission records replaced it (see "Group admission key (2026-11-27)"
below).

**Flows.**
- *Group creation:* the first device derives + publishes its `admissionKey` (it is the root, no `admission`).
- *Add a device (the "sudo" moment):* the inviter re-enters the master password -> Argon2 -> KEK ->
  derives its admission key -> signs the joiner's entry -> attaches `admission` -> zeroizes. The
  enrollment host signs before the bundle goes, and the bundle carries the admitted entry, so the
  joiner's own copy and its later re-stamps hold the admission. The
  joiner was meant to derive + publish its own `admissionKey` at join; that was never built (only an
  inviting device publishes one, at its first invite). New UX: a password prompt on "Add device".
- *Verify (`verifyRemoteRoster`):* a brand-new id is admitted only if its `admission.sig` verifies
  against a *current, live* member's anchored `admissionKey`. Known ids: TOFU. Tombstoned: dead
  (sticky). Verify-if-present in phase 1; phase-2 "require" (with #4) flips the teeth on.
- *Password change:* re-derive the admission key, update this device's own `admissionKey` (re-sign).
  Only affects future admissions - admission is a new-id gate, never re-checked, so nothing is invalidated.

**Bootstrapping trust** = the PSK enrollment ceremony: the initial roster received in the
authenticated bundle is trusted on first sight (anchored); everything after must be admission-signed.

**Build order:** (1) schema + `admissionKey` in canonical + `verifyRemoteRoster` admission gate
(pure, unit-tested) + `verifyRosterEnvelope` admission verify; (2) core-rust admission derive/sign op
(Argon2 -> KEK -> HKDF -> Ed25519, reuses existing deps); (3) enrollment: publish `admissionKey`,
password re-prompt, produce the admission sig; (4) phase-2 require via the #4 capability. No group-key
rotation, no admin-device concept.

### Producer + verify-side status (2026-07-08)

**Producer built (extension); verify side left exactly as validated.** Steps (1)-(3) are wired end to
end on the extension: on "Add device" the inviter re-enters the master password (a new gate modal in
`SyncConnectSection`), which derives this device's `admissionKey` (`roster_admission_public_key`,
published on its own re-stamped + re-signed entry) and, when the joiner's entry arrives,
admission-signs it (`roster_admission_sign` -> `admission: { by, sig }`). Shell ops
`syncAdmissionPublicKey` / `syncAdmissionSign` route popup -> background -> offscreen; the admission
signing key is derived transiently in the offscreen and **never persisted** (unlike the Ed25519
device signing key). Core's `inviteDevice` requires the re-entered `password`; a vault with no
password slot may not invite at all (`MasterPasswordRequiredError`, see below). The core
producer is platform-agnostic, so mobile signs + admits automatically once its shell exposes the four
methods (`syncSigningPublicKey` / `signRoster` / `syncAdmissionPublicKey` / `syncAdmissionSign`).

**BLOCKER before flipping `rosterRequireAdmission` (phase 2): pin `admissionKey`.** (Resolved
differently on 2026-11-27: the group admission key below has nothing to pin.) The signature
model above says `admissionKey` is "TOFU-anchored like `sigKey`", but `verifyRemoteRoster` does NOT
yet pin it: for a known id it pins `sigKey` only. A compromised member holds the device's `sigKey`
**secret** (it sits in `chrome.storage.local` in the clear), so it can rewrite an existing member's
entry to carry an attacker-controlled `admissionKey` (re-signed with the held sigKey), then admit a
rogue device under it - bypassing admission WITHOUT the password, defeating the whole point. This
doesn't block the producer release, but it MUST be closed before the flip. Also before the flip: a
device paired by a build that signed after sending the bundle holds an unadmitted copy of itself, and
its re-stamps go out with no admission, so a device first seeing one would refuse it. Those need
re-admitting or a grace path. The fix - anchor `admissionKey`
first-seen and reject a later swap - collides with "password change re-derives `admissionKey`" (a
legit rotation is indistinguishable from the attack using only the sigKey the attacker holds); the
complete form is a **rotation chain** (a new `admissionKey` signed by the old admission key, which
needs the old password the attacker lacks). Land this WITH the phase-2 flip and its multi-device
test pass, NOT with the producer release. Tracked as a flip prerequisite in the audit + flags.

Same-priority note for `rosterRequireSignatures`: `sigKey` pinning is already implemented, so that
flip is sound as coded - but it closes **impersonation only**, not rogue-injection (a rogue new id
with a valid self-signature passes the signatures gate; only a sound admission gate stops it).

## Group admission key (2026-11-27)

Pinning the per-device key could not be finished:

- Most devices never published one. Joiners never did, and an inviting device publishes only at its
  first invite, so pinning the first key seen would trust whatever a compromised device published
  first.
- A password change re-derives the key, which looks exactly like the swap pinning exists to stop.
- What released builds actually carry is admission `{ by, sig }`. `stableSig`, `canonicalAdmission`
  and `revokedKeys` were only ever on main. A released build drops a new device whose admission
  fails, and any re-stamp of an admitted entry makes it fail.
- Nothing attached to another device's entry spreads: the roster keeps the local copy of an entry
  when two copies carry the same stamp, only the owner can re-stamp, and a build that doesn't know a
  field strips it.

So admission moves to one key per group.

**The key.** `salt = SHA-256("bramble/admission-salt/v1\n" + groupKeyB64)`, first 16 bytes, and
`key = roster_admission_public_key(password.normalize("NFC"), salt)`. The salt comes from the group
key alone, so a joiner can derive the key from the pairing code before the vault is sent. No new
native crypto: the shipped functions take any salt.

**Trust is each device's own.** A device stores `sync.admission = { slotId, key, previous }`: the key
derived under its current password slot, and its earlier keys. It trusts `key` plus every key
reachable through `link` records forward from it, recomputed at each password change. Trust never only
grows, or a leaked old password would admit devices forever.

**Records.** `roster.records` is a top-level list merged by union:

- `admit { key, devices, sig }` vouches for devices by id, publicKey, sigKey and addedAt.
- `link { from, to, sig }` is signed by the old key at a password change.

A device keeps a record whose signature is valid and whose key it trusts, plus links from its own
earlier keys. A device with no key yet can't tell real records from junk, so it keeps at most four
valid records per device and four links, counted over everything it holds after a merge: records it
already holds win over new ones, and a record that failed to verify is remembered and not checked
again.

**Who signs.** A new device signs its own record at join, and sends it only once pairing has proved
it knows the master password ([Pairing proves the password](#pairing-proves-the-password-2026-11-27)).
The inviter checks the record before the confirm prompt and before the vault is sent: a joiner that
can't prove the master password gets nothing. The inviter never signs for a joiner; one too old to
prove the password is refused. A password change re-signs, under the new key, the records that
verified under the old one. No device vouches for devices merely because they are in its roster, or a
rogue already there would be laundered.

**The gate.** A brand-new id is merged only if an `admit` record under a trusted key names it. Known
ids are untouched. The legacy `admission` is never checked again. A device that can't check fails
closed: a host without roster verification merges no new id, and an inviter without a judge sends no
vault. `rosterRequireSignatures` and `rosterRequireAdmission` stay in `flags.json` as code switches,
both `true`, and no setting turns them off.

**A device with no key waits, it doesn't trust.** A device that hasn't had its master password typed
since updating can check nothing, so it refuses new devices: each goes on a waiting list, a card under
the vault list asks for the master password, and the mailbox keeps that device listed when a record
names it. The card can be closed and never gates the vault; a synced vault must have a master
password and can't turn it off, so asking for it is fair. A vault that began syncing with a key
before 2026-11-04 and has no password is told to turn one on.

**A device on an old password doesn't invite.** It is behind when links lead from its key to another
key and no links lead back, and then it asks for the password to be changed there first. A change
back to an earlier password (A to B to A) leads back, so it strands nobody. A password change
publishes its link only after the new slot is saved, so a failed save publishes nothing.

**Legacy fields.** New builds publish no `admissionKey` and attach no `admission`, and a device removes
a legacy `admission` from its own entry when it re-stamps it. An entry on a revoked key lives only
while a kept `admit` record names it, so a record a device already holds for such a member is kept
whatever its key: typing a master password that differs from the one the record was signed under
(after a recovery-code reset, say) must not drop the desktop app that paired again with its old key.

**Rollout.** One release, on every target, with both flags on. A device on an older build keeps the
old rules until it updates: it accepts any device a member adds, and an updated device won't add it as
a new device ("update it there"). A group that isn't ready when the release lands makes new devices
wait until the master password is typed. An entry still unsigned, because its device hasn't opened a
build since the 2026-08-22 backfill, keeps syncing, but updated devices ignore changes to it (a
rename, say) until it does. The mailbox server is redeployed before any release that turns the mailbox
on, since uploads now name their recipients and the inbox lists wanted files by hash.

**Release the browsers before the desktop.** Over the desktop-browser link the desktop invites and
the browser joins. An updated browser joins an older desktop, but an updated desktop refuses an
older browser, and the desktop auto-updates within hours while the browser stores review for days.
So the release that turns admission on ships Chrome and Firefox first, and the desktop once their
store updates are live; browsers already linked keep syncing either way.

**Costs, accepted 2026-11-27.**

- One master password entry per existing device, from a card that can be ignored.
- A device reset with a recovery code can't add devices the others accept until they share its
  password, and the same holds for a group whose devices already have different passwords because
  one was changed on a single device before this release. One master password across a vault's
  devices is fine.
- Devices on different passwords can guess each other's password offline (Argon2id, 64 MiB). The
  password strength meter covers it, and with one password everywhere there is nothing new.
- A group that isn't ready when the release lands makes new devices wait.
- An updated device can't add one on an older build: update it first.

**Residuals.** A released-build member keeps accepting unadmitted devices until it updates. A removed
device whose holder knows the current password can still sign records: revocation and VEK rotation are
separate work, as is who may remove devices. Every member, current or former, holds the admission key
and can guess the password offline against it, which its copy of the vault's password slot already
allows.

### A device the roster doesn't hold (2026-12-01)

A device closed every peer missing from its own roster before any roster changed hands, so it could
learn of a new member only from a member it already accepted. If that member went offline first, the
new members were refused for good and neither side said so. A report of 2026-12-01 had a Firefox
whose only accepted peer, a Windows desktop, was out of reach, refusing an Android and a Firefox that
had joined after it last synced. Issue #205 was the same gap.

**It is heard out, over the relay.** The session finishes the Noise handshake with such a peer, which
proves it holds the key it claims, and reads the first message every version sends after one, its
envelope, a frame at a time. Only the roster in it is kept: this build sends its roster ahead of its
vault, so a hearing stops there, and a released build's roster is found behind its vault without the
vault being parsed or kept. From that roster it takes only the peer's own entry, signed by it, and
the records naming that entry (with a key, only those under a key this device trusts: anyone holding
the group key can sign one under a key it made up; without one, every record naming it, to check
once the password is typed, when those it doesn't trust are dropped), and keeps the device as having
introduced itself. It sends nothing: a heard peer is a type that can be read and closed but not
written to. It merges nothing: no removal,
no other device and none of the entries count. Released peers need no change, since they see an
ordinary session that closes. Nobody is heard over the desktop app's local link: the link carries no
vault and the desktop has one identity for all its vaults, so a browser syncing another vault there
would be kept waiting in this one, where it could never be let in.

**The user lets it in.** A record under a trusted key naming it is not enough on its own. Today a
member's roster carries every new device in, so some member's user approved it when pairing; a device
that only vouches for itself has no such approval. Letting it in automatically would let anyone with
the group key and the master password join unasked, for instance the finder of a lost device that
was removed, who today stays out even knowing the password. So:

- **Its own records never count without the tap** on this build, however they arrive: in a hearing,
  in its own mailbox post, or alongside what a member's roster said of it. Records count without a
  tap only when they arrive in a member's roster. An introduction lends a member's entry nothing and
  takes nothing from it: a member's word with records stands over the device's own, one with none
  adds nothing to it, and records only ever pass between two of the device's own words about the
  very same device, id and keys alike. So a device desktop 0.23.0 named, which strips records, waits
  for the user's tap once it introduces itself with a record this device trusts. Over the mailbox, a
  sender the roster doesn't hold is refused, and asked for a snapshot once a member's roster or the
  user lets it in.
- **Released builds don't hold to this over the mailbox.** Chrome 1.44.0 and 1.45.0, desktop 0.23.0,
  Android 0.36.0 and iOS 1.31.0 don't check that a sender is a member: they merge the roster in a
  listed sender's post, its own record included, and pass the device on in their roster with that
  record, which then lets it in here too. So this build lists with the mailbox only waiting devices a
  member's roster named with a record, never one that introduced itself or one named with none
  (desktop 0.23.0 names devices with none). A released build still lists every device on its own
  waiting list, so until those builds update, a device with the group key and the master password
  that one of them lists, or that desktop 0.23.0 accepted, can get in by its own post.
- Settings > Sync shows each waiting device by 16 characters of its key in fours, 96 bits, as each
  member's row does, so the user can compare it with the same device's row elsewhere: no one can make
  another key match that many, where the 8 shown before could be found by trying keys. Nothing a
  device says of itself is shown: one that introduced itself is "A device", with no name and no date,
  in Settings and on the card; one a member's roster named shows the name and date that roster gave.
- With a key and a trusted record naming it, **Let in** sits beside Remove, with "Let it in if it's
  yours." The card under the vault list opens Settings > Sync; it never lets a device in itself.
  Without a key yet, Let in asks for the master password first, then lets it in if a record under the
  derived key names it.
- Let in and Remove act on the device the user saw: they carry its id and keys, and Remove whether it
  only introduced itself, and refuse, saying so, when what waits under that id has changed since.
- Typing the master password lets in waiting devices a member's roster brought with a record this
  device trusts, never these.
- Let in checks again against the roster it writes into: a key the group removed since, or one a
  member holds under another id, stays out, and neither the row nor the card offers it. Only a
  member's roster brings a removed key back.
- Let in, the password box and the card say when something didn't happen, including when this device
  can't check new devices at all.

**A device with no record of its own** can't be let in by a tap, and is shown anyway. Desktop 0.23.0
strips records; a build before admission never had one; a current device has none until its master
password is typed there once, which a device unlocked with biometrics may not have done since it
updated. Such a device, or one whose records this device doesn't trust, is shown in Settings > Sync by
its key alone, "A device is trying to sync with this one.", with "Open Bramble on your other devices
and enter your master password there.", with Remove, and never with Let in: typing the password
there signs the record a tap can use, and it is heard again half an hour later for it. At most two
such rows, the ones heard last, kept for a day after, in room the other waiting devices leave. A
device that introduced itself while this one had no key keeps its records until the key is there:
when the master password is typed here, and whenever devices are added to the list after, records
under a key this device doesn't trust are dropped, and it becomes one of these. On the device itself,
with no key and no record naming it, the card under the vault list asks for the master password,
since others that don't hold it can't tell it was added. Desktop 0.23.0 has no master password
prompt for this: it has to update first. A device a member's roster named with no record shows "Open
Bramble on that device and enter your master password there.", which fits a current device as well
as an old one.

**Remove declines it here alone.** The devices a hearing turns up are mostly the user's own, and a
removal in the roster would evict that device from every member, on the word of the one device that
didn't know it. Remove on a device that only introduced itself forgets it on this device and keeps
it from waiting or being shaken hands with again; nothing goes into the roster, and a member's roster
can still bring it. Remove on a device a member named still removes it for the group.

**Kept apart from older builds.** Devices that only introduced themselves, and those declined, live
under `sync.introduced`, which no released build reads. `sync.waiting` keeps only devices a member's
roster named, in the format released builds read and write. A released build drops what it doesn't
know, so after a downgrade it would let any device on `sync.waiting` in at the next master password
and list it with the mailbox; it can't do that to devices it never sees. They are back after the
update. A downgraded build doesn't remove `sync.introduced` when the vault is deleted.

**Refused outright,** with no waiting: a claimed key not shaped like one, a key the group removed and
one the user declined (all before the handshake), a removed id, an id a member holds under another
key, an entry carrying a member's key, a stamp in the future, a signature that fails, and anything
past the bounds below.

**Bounds,** because anyone holding the group key can knock:

- **What is kept.** An id and stamp shaped like a device id, at most 64 characters, a name of at most
  64, keys shaped like keys, no legacy admission, and at most four records naming it, each of at most
  16 devices and 4 KiB, those naming it alone first. Every roster's strings are bounded too, far above
  anything a released build writes: ids and nodes 128 characters, keys and names 256, signatures
  16 KiB, and a date the date a Date can hold (8.64e15 ms), since dates are shown and one past it
  can't be. An item past them is dropped on its own, keeping the rest of the roster; released builds
  never write one, and the screens show a date that still can't be formatted as nothing rather than
  failing.
- **How big a member's roster may make this one.** 256 devices, 4096 removals by id and as many by
  key, 1024 records: far past any group's (a mailbox lists 64). A roster that would take this
  device's past one is refused whole, as one that fails its checks is: ours stays as it was and its
  entries still merge. One already past a cap isn't frozen, only kept from growing.
- **What is read.** At most 16 MiB of the first message, a frame at a time, and a roster of at most
  1 MiB. Its first frame must come within ten seconds of the handshake, and the rest at 16 KiB a
  second on average, two minutes at most: every version sends at once, a released one its whole vault
  first, far faster than that. Judging what it sent and keeping its device take thirty seconds each
  at most. Anything that isn't a sync envelope is refused as soon as it shows.
- **How many.** One at a time per session, from its handshake to the end of its hearing; a turn is
  given back past its cap whatever is stuck. A stranger that knocks meanwhile is turned away before
  any handshake and waits in line, eight at most, and the turn is kept for the first in line while it
  keeps coming back (a released build knocks every thirty seconds; one gone forty-five leaves the
  line). So one knocker returning under a new key each time can't keep a real device out; many at
  once can (see Residuals). At most eight devices kept waiting in ten minutes: refusals, failures
  and devices with no record don't count, the last whether there was room for them or not, so junk
  refused at once can't close the window. Before the handshake, reading the hearing log and whether
  the user declined the stranger take five seconds at most: a log not read in time is an empty one,
  and a declined check not answered means it isn't heard this time. Only the relay session hears; the
  desktop app and the extension also run a session over their link, which doesn't. So these are per
  device.
- **When again.** Six hours after one was kept waiting; half an hour after one with no record, kept
  or not; a day after a final refusal, or as soon as this device's roster changes; ten minutes after
  a hearing that failed on the way or found the list full, doubling each time up to six hours. The
  vault keeps this (`sync.hearings`, 256 devices at most, the latest kept), so a lock and unlock or
  Sync now doesn't hear a refused device again at once.
- **After a hearing.** What the peer still sends is read and dropped until it has been quiet for
  twenty seconds, a minute at most: over the relay nothing tells it this end closed, and its next
  frame would open another connection. The hearing's Noise session is dropped. A session that stops
  ends its hearings and keeps nothing they heard, and each host drops what a session heard once that
  session or its vault has moved on.
- **On the waiting list.** Eight at most, devices a member named ahead of those that introduced
  themselves, and devices the roster now holds or removed forgotten first. A device's word never
  replaces what a member's roster said of that id, nor another device's word under it. With a key,
  a device that introduced itself keeps only records under a key this device trusts. Where this
  device's admission state can't be read (the extension's offscreen document asks the background
  for it), the hearing fails and keeps nothing, rather than taking the failure for "no key yet".
- **Its Noise session.** Dropped when a hearing ends, and when a handshake fails or stalls, even one
  the crypto host makes after the attempt was given up. The host keeps 64 handshakes in progress and
  1024 sessions at most, the oldest of each going first. A member's session, in entry and file sync
  alike, is dropped when the peer is reaped, removed or gone, when the same device connects again,
  and when the session stops, so live ones aren't pushed out. A send that fails all the same lets
  that peer go, to connect again, and the others still get theirs.

**One writer at a time.** The group, the admission state and both lists are written by the app's
screens, the sync host, the mailbox and the enrollment host, each reading, merging and writing back.
Each holds one lock around its read and the write that follows: a Web Lock, which an extension's
popup, options page, offscreen document and background share, or a promise chain where there are no
Web Locks. Let in reads the roster again inside it. Slow native work stays outside it: the admission
key's Argon2 and the signing of this device's entry and record run first, and the lock is taken only
to store what they made, once the group, slot and entry are checked to be the ones it was made for.
This device's sync key, a credential-store read on the desktop, is read before it, and the host is
told the roster changed after it (an IPC per browser link on the desktop), within ten seconds: the
change stands either way, and the host looks again when sync next starts.
Leaving a group, on Disconnect or when the desktop app's group removed this browser and it links
again, removes the group, the admission state, both lists and the hearing log together, under it.

**Synced means both ways.** A member counts as synced, for the log line and for the desktop link's
proof, only once its first envelope arrives. A device that only heard this one out sends nothing.
Released builds still log "synced with" at the handshake, so one that this device only heard out
says it synced: that line is theirs, and goes once they update.

**Residuals.** Someone holding the group key, with no password, can:

- keep a real device from being heard for as long as they keep at it, by knocking with many keys at
  once so the line stays full before it gets a place. A knock costs them almost nothing: a key they
  claim, with no handshake and no key pair behind it. A made-up key holds the turn about fifteen
  seconds by never answering the handshake; a real key pair, free to make, holds it up to two
  minutes by trickling an envelope at sixteen KiB a second. In a test, ten made-up keys knocking
  twice a second kept a real device unheard for half an hour, and would have for as long as they
  went on. Giving the turn only once a key is proved would not help: a made-up key is told from a
  real one only by the handshake, so the wait would move to the handshakes, which are bounded for
  the same reason, and a real key pair costs nothing. Nothing they send is kept on a device with a
  key; the real device is heard once they stop, and a member's roster that names it brings it in
  meanwhile.
- keep the two rows for devices with no record full of their own keys. The advice there is the same
  for any device, entering the password on the user's own devices is what lets a real one in, and
  Remove turns each away here for good.
- on a device with no key yet, which can't check records, fill the waiting list's eight places and
  the eight in ten minutes with records under keys they made up. Once the password is typed there,
  those records are dropped at once, and what is left is at most two rows with no record, for a day.

Two devices that don't know each other still can't meet, since neither speaks first. A
device on a released build keeps refusing in silence until it updates. A re-added device on a removed
key can't introduce itself: a member's roster has to bring it. A released build whose envelope tops
16 MiB, a vault of many thousands of entries, can't introduce itself; once updated it sends its roster
first. A browser that joined from another device, linked to a desktop app that doesn't know it, can't
introduce itself to that desktop, which hears only over the relay while the browser leaves the
desktop to the link; a member that knows both brings it.

### Pairing proves the password (2026-11-27)

The joiner's first message carried its record, and a record holds a key derived from the password.
Whoever made the pairing code could collect it and guess the password offline, and since they also
picked the group key, and so the salt, one precomputed table served every victim. A
password-authenticated key exchange (PAKE) replaces the upfront record: each side learns only whether
the other typed the same password, and an attacker on either side gets one guess per live attempt and
nothing to test offline.

- **The exchange.** CPace on ristretto255 (draft-irtf-cfrg-cpace, the balanced PAKE the CFRG
  selected), in the Rust core, so one implementation reaches the extension (wasm), iOS and Android
  (native bindings) and desktop (Tauri). It is a short construction over curve25519-dalek, which the
  tree already carries through ed25519-dalek, and the draft's ristretto255 test vectors pin it.
- **Its input** is the normalized master password through the Argon2id that derives the admission
  key, under the group salt, then HKDF on its own label. It costs each side one more Argon2id run.
  Vault slots take the password as typed, so the joiner's check of the inviter's slot also tries the
  composed and decomposed forms: one password typed two ways pairs.
- **Bound to the session.** The exchange runs inside the Noise session, after the handshake. Its
  session id is the Noise handshake hash and its channel identifier is both static keys, so a relay
  can't splice an exchange from one connection into another. Each side then sends a confirmation keyed
  by the exchange's output, checked in the Rust core, and neither moves on without the other's. The
  exchange's secrets never leave the core and are dropped when the pairing session closes.
- **One inviter per join.** A joiner takes the first peer that proves the inviter's key and closes
  the rest before saying anything, so a fake inviter can't open many connections and try a guess on
  each.
- **Order.** The joiner's hello carries its roster entry and its first exchange message; an older
  inviter reads the entry and drops the rest, as it does with the record today. A current inviter
  answers with its own message and confirmation. The joiner checks that, sends its confirmation, then
  its record. Only then does the inviter judge the record, show the confirm prompt and send the vault.
- **Failure says why.** A confirmation that doesn't check out tells both sides the passwords differ.
  The inviter shows "That device's master password doesn't match this one. Nothing was sent." and the
  joiner "That doesn't match your other device's master password.", not "Your other device didn't
  confirm". The joiner waits for the inviter's answer to its notice before closing, so the reason
  arrives.
- **Never falls back.** A current joiner sends nothing derived from the password before a confirmation
  checks out, whatever the other side claims to be. Otherwise anyone who tricks someone into joining
  would just claim to be old.

| Inviter | Joiner | What happens |
| --- | --- | --- |
| current | current | The exchange, then the record, then the confirm prompt, then the vault. |
| older | current | The vault arrives with no exchange answer, so the joiner has sent no record. The vault must carry the inviter's password slot and the typed password must open it; otherwise the joiner stops and keeps nothing. Every released inviter sends that slot. Only after that check does the joiner keep the vault and publish its record. Updated devices keep it waiting until that record reaches them, which happens once the older inviter updates and has its master password typed. A fake older inviter learns one guess at most: it would need a password slot the joiner's password opens. |
| current | older | Refused: "That device is running an older version of Bramble: update it there, then generate a new code." |
| older | older | Unchanged, and unprotected until both update. |

## Decisions & residuals (2026-07-09)

**No remote self-destruct on revoke.** Considered wiping a revoked device's local vault when it
learns it was removed; rejected. It only ever fires on *honest* devices (a compromised device won't
run our wipe code and has already copied the data), it hands a compromised member a "revoke + wipe
any honest device" weapon (strictly worse than today's DoS ceiling), and it is a data-loss footgun
on an accidental / wrong removal. The legitimate "cut them off" is group-key rotation (Item B,
deferred); the accepted residual is that a revoked device keeps its offline data + a stale UI but no
further access, and is not notified (every survivor refuses it, so a tombstone has no path to reach
it).

**Pairing requires a master password (decided 2026-11-04).** Admission is password-derived
(`Ed25519(HKDF(KEK, ...))`, `KEK = Argon2(password, salt)`), and a vault unlocked by keys alone has
no password to derive from. It used to enroll joiners unsigned with no re-auth; it now may not
invite at all: `inviteDevice` throws `MasterPasswordRequiredError`, and "Add a device" (and the
desktop's "Connect a browser") asks the user to turn a master password on first. A vault in a sync
group cannot turn its password off either (`disableMasterPassword` refuses; the Security toggle says
to disconnect first), since any member may need to pair the next device. A key-only vault that was
already synced before this rule stays in its group; it just cannot invite. A PRF-derived
admission key (`HKDF(prf_secret, "roster/admission/v1")`) was the alternative; it is not pursued,
because pairing is a master-password action by decision (it would also have needed one admission key
per device across a password and several keys, each deriving a different one).

## Sync transport fixes surfaced during device testing (2026-07-09)

Not audit findings, but P2P bugs found while device-testing the admission work; all landed on
`security/review-fixes`. Recorded here because they interact with revocation/enrollment:

- **Re-add lockout -> fresh-id-on-join.** A revoked device reused its stable, tombstoned id and was
  dropped everywhere; `joinGroup` now rotates the device id first. (See p2p-sync.md revocation.)
- **Mesh `known`-set never pruned.** A bounced peer wasn't re-discovered until the mesh restarted;
  now cleared on peer close, so a suspended/blipped peer reconnects on its next hello.
- **Broadcast-on-write.** A vault-blob change fires an immediate broadcast (loop-safe: a no-op merge
  skips the write, so it can't echo), so a local edit doesn't wait for the rebroadcast tick.
- **Mobile `resetSyncState`.** The mobile shell now implements it, so a new vault wipes group + device
  keys + relay + the live mesh instead of inheriting the old group (the extension already did).

## Phase-1 rollout status: the migration clock (as of 2026-08-22)

The phase-1 producer - devices **emit** roster signatures + password-authority admission but do NOT
enforce (`rosterRequireSignatures` / `rosterRequireAdmission` both `false` = verify-if-present) -
shipped **2026-07-09**:

- **Chromium 1.5.0** (`4de9f6fa`), **Firefox 1.2.0** (`9a1f6656`), **Android 0.6.0** (`378102ce`) -
  all cut 2026-07-09, and all contain the signing/admission producers (`3fe00816`, `0bfc7eee`,
  `667e4a46`) + the cross-language phase flags (`e196703b`).
- **iOS**: the producer landed 2026-07-09 (`667e4a46`) but shipped in **iOS 1.2.0** (`1d802887`, cut
  2026-07-13, build 206070081), which reaches users only after App Store review + phased rollout - so
  iOS trails the others by several days.

**Clock as of 2026-08-22: 44 days, and every target has shipped many releases since**
(Chromium 1.18.2, Firefox 1.16.0, Android 0.14.0, iOS 1.8.0). Desktop did not exist when this
section was written and is a **fifth** target; its shell implements all four signing/admission
methods, so it produces like the others.

**Waiting was never going to finish this, which is why the flip stalled.** Migration is passive and
there was nothing to be passive *about*: `signOwnEntry` is called in exactly three places
(`useSyncEnrollment.ts`: create group, join group, invite with the password re-entered). Nothing
re-signed on startup, on sync, or on rename, so a device enrolled before 2026-07-09 in a group that
had not paired since stayed unsigned no matter how long anyone waited.

**Fixed by a backfill (2026-08-22).** `ensureOwnEntrySigned()` in `useSyncEnrollment.ts`, called from
a post-unlock effect in `useVault.tsx`: if this device's own entry has no `sigKey`, re-stamp,
re-sign, store, and let the ordinary broadcast carry it. Idempotent, and shared by all three shells
because they render the same core app. It needs the app opened once per device, which is what the
readiness display below is for. Now the clock genuinely runs: it starts from the release that
carries the backfill, not from 2026-07-09.

### Before the release that turns admission on

That release carries the group admission key with both flags on (see
[Rollout](#group-admission-key-2026-11-27)). The backfill, the group admission key, waiting devices and
the gate are built. Before it ships:

1. [ ] **The PAKE** replaces the joiner's upfront record
   ([Pairing proves the password](#pairing-proves-the-password-2026-11-27)), on all five targets,
   with the native libraries rebuilt for iOS and Android.
2. [ ] **Review fixes:** behind only when links don't lead back, and the link published after the
   slot is saved; the keyless cap counted after the merge; fail closed without a judge or roster
   verification; the extension popup checking a joined device's record; a re-added device that older
   builds send without a record going on the waiting list instead of vanishing.
3. [ ] `rosterRequireSignatures` and `rosterRequireAdmission` set to `true` in `flags.json`.
4. [ ] Mixed-version matrix with both flags on, against the released build: a device a released build
   added waits; a device with no key makes a new device wait, then lets it in once the password is
   typed; an updated inviter refuses a released-build joiner; a released-build inviter adds an updated
   joiner, which publishes its record; current builds keep syncing both ways.
5. [ ] Device checks on iPhone, Pixel and macOS, including the native salt and PAKE bindings.
6. [ ] Help articles for the waiting card and the Settings > Sync notices.
7. [ ] The mailbox server redeployed before any release that turns the mailbox on.
8. [ ] Chrome and Firefox released before the desktop, which waits until their store updates are
   live (see Rollout).
