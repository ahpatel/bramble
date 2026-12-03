# Group key rotation

Status: design, not built (2026-12-02).

Today a rotation leaves every other device behind, and each pairs again by hand
([vault-key-rotation.md](vault-key-rotation.md)). This design hands the new key to the devices that
stay, over sync, including ones that are offline or reachable only through the mailbox, and leaves
the lost device out.

## The shape

The rotating device makes a new vault key K2 and a new group key G2, removes the lost device, and
publishes a **key envelope** for every device that stays: K2, G2 and the group's new emergency-code
slot, sealed to that device alone. Each device opens its envelope, moves its own copy to K2 the way
pairing again does today, and joins G2. Nothing else about sync changes.

## Who stays

The user picks the lost device in the rotation dialog, and it is removed first, with the ordinary
roster tombstone. That decides the recipients: every active device in the roster except the lost
one. A device the user forgot to pick gets an envelope, so picking is the security step and the
dialog has to make it plain.

## Sealing to one device

An envelope is opened by one device's own key, not by anything the group shares: the lost device
holds K1, G1 and everything sealed under them, including the G1 mailbox.

- Each device already has an X25519 static key (its Noise key), kept outside the vault (Keychain
  or Keystore on the phones, `chrome.storage` on the extension) and published in its signed roster
  entry. An envelope is HPKE (base mode, X25519, HKDF-SHA256,
  AES-256-GCM) to that key, with the rotation's id and the recipient's roster id as associated data.
  This is one new Rust export on every host (seal and open), the only native change.
- The envelope is signed by the rotating device's roster signing key. A device accepts one only from
  a member that is in its roster and not revoked, so the lost device can't push a rotation of its
  own once the removal has reached a device.
- A member can already read every entry, so a rotation it starts gives it nothing new. What the
  signature has to stop is a revoked or never-admitted device starting one.

## Delivery

Envelopes ride in the G1 roster as a top-level list merged by union, like admission records, so
every G1 member carries every envelope whether or not it can open it, the lost device included.
P2P gossip and the mailbox both carry the roster already, so an offline device finds its envelope
whenever it next hears from any member, or from the mailbox.

- The rotating device keeps a G1 session for this alone: roster in, roster out, no entries. It
  leaves G1 once every recipient has said it moved (below) or after a cap (30 days), whichever comes
  first.
- A device that has moved does the same until the cap: any device in G2 can hand a straggler its
  envelope.
- Older builds strip roster fields they don't know. A top-level list survives that only where the
  roster merge keeps unknown lists; if it doesn't, an older device in between can drop envelopes,
  which costs latency, not safety, since another member re-sends.

## Moving a device

Moving needs the master password, because the device's password slot has to wrap K2, and nothing
on the device holds the key-encryption key between unlocks. So it happens at an unlock:

1. Unlocked with the password: the device opens its envelope and moves at once, the way
   `pairAgain` does after its handshake: own payload sealed again under K2, file keys wrapped again
   through the old password slot, one verified write with a new password slot and the forwarded
   emergency-code slot.
2. Unlocked with biometrics or a security key: it asks once for the master password ("Your vault's
   key was changed on another device. Enter your master password to finish."). Until it is given,
   the device keeps working on K1, on its own.
3. It joins G2, publishes that it moved (a signed record in the G2 roster naming the rotation id),
   and the rotating device counts it ("3 of 4 devices have the new key").

Security keys and biometrics are dropped on each device as it moves, as in a manual rotation.

## While devices are on two keys

Devices on K1 and on K2 must not trade payloads at all: the 2026-12-02 investigation found
deletions, settings and file records crossing even when entries were refused
([vault-key-rotation.md](vault-key-rotation.md), "What the devices left behind see"). Being in
different groups already keeps them apart. Within G1, the envelope list is the only thing a moved
device sends.

## Offline and lost

- A device offline past the cap pairs again by hand, as today; its own changes come with it.
- A device lost before it moved holds K1 only. Removing it later is an ordinary revocation in G2,
  where it never was.
- If the lost device is online and unlocked when the rotation starts, it sees the removal and the
  envelopes, and can open none of them.

## With remote erase

The rotation dialog is where an erase order is sent ([remote-erase.md](remote-erase.md)): remove,
erase and rotate in one step. The erase key is pinned per device and derived from the emergency code
the rotation replaces, so the order is signed before the new code exists, and each device pins the
new erase key when it moves.

## Open questions

- The cap, and whether a device that moved keeps listening on G1 for stragglers by default.
- Whether to let the user re-run the rotation's envelopes for one device (a device restored from a
  backup made before the rotation).
- What a device shows while it waits for the password on a biometric unlock, on the vault list and
  in Settings → Sync.
