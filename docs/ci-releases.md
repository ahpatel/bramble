# Plan: releases from CI, without the YubiKey

Today every release is cut from one Mac. The builds run there, the keys are unlocked there with a
PIN and a touch, and the publish happens there. That machine is the bottleneck and the single point
of failure, and this plan removes it: **builds and signing move to GitHub Actions, and the YubiKey
stops being part of a release.**

It is a deliberate trade, and the point of writing it down is that the trade is explicit.

## What was decided

- **A release still needs one human tap.** Every environment holding a credential has a required
  reviewer. The tap moves from a YubiKey on a desk to an approval on a phone, and it keeps the
  property that matters most: repository write access alone can never sign anything.
- **The APT repository signs in CI with its standby key** (`apt-release.yml`, from desktop 0.12.0).
  The original key was generated on the YubiKey's OpenPGP applet with off-card backup declined, so
  there was nothing to move; instead an exportable standby key went into the keyring the package
  ships, reached users through 0.9.0 and 0.11.0, and only then started signing. See
  [apt-releases.md](apt-releases.md#the-keyring-and-how-a-key-is-rotated).
- **Credentials start as GitHub environment secrets.** Fetching them from an external store over
  OIDC is better custody and comes later; see [Keeping OIDC cheap](#keeping-oidc-cheap).

## What changes about trust

One sentence, because it is the whole decision:

> Today, nobody who takes over the GitHub account can sign anything. Afterwards, an approved
> workflow run is the Android keystore, the desktop updater key and the Chrome Web Store key.

The updater key is the sharp one. A signed update is code execution on every machine the app is
installed on, and it cannot be rotated: the public half is compiled into builds users already have,
so replacing it strands them on a manual re-download. That risk is accepted here, and these are the
things that keep it defensible:

| Control | Why |
|---|---|
| Required reviewer on every environment | Repository write is not enough. A run waits for a person |
| The release commit is made by an app, not by `GITHUB_TOKEN` | The ruleset on `main` requires a pull request, CodeQL and a green `CI`, which a commit that does not exist yet can never satisfy. `GITHUB_TOKEN` should not be exempted: a ruleset evaluates it as the GitHub Actions app, so the exemption would cover every workflow (adding `github-actions[bot]` as a *user* was measured and does nothing). So a `bramble-release-bot` app, owned by the organization and installed only on this repository with **contents:write and nothing else**, is on the bypass list, and workflows mint a short-lived token per run. It may commit; it may not dispatch a workflow, read a secret, or touch anything else |
| One environment per target | A Firefox release cannot read the Android keystore |
| No third-party actions in a job holding a permanent key | Their supply chain becomes ours the moment they run beside a key |
| Every action pinned by commit, never a tag | A moved tag is a supply chain compromise with a signing key attached |
| No cache of any kind in release jobs | A cache entry is mutable state any run on this repository can write, so a restored `target/` or pnpm store puts bytes in a signed artifact that did not come from that checkout. Both defaults are on: `setup-rust-toolchain` needs `cache: false` and `setup-node` needs `package-manager-cache: false`, since it caches off `packageManager` in package.json whether or not `cache:` is set |
| Offline passphrase backups stay exactly as they are | They stop being the day-to-day path and become the recovery path |
| Post-publish verification stays | `release.yml` re-verifies every updater artifact against the public key compiled into the app |
| CI must pass on the commit first | A Tested job waits for `ci.yml` on the commit being released and fails unless it passed, before anything builds or asks for approval (see [What a release page shows](#what-a-release-page-shows)) |

## The credentials

| Secret | Today | Becomes | Cost if it leaks |
|---|---|---|---|
| Android keystore + 2 passwords | `android-release-keystore.age` | base64 `.jks` + 2 secrets | **Permanent.** Android pins the cert; rotating forces uninstall, losing vaults |
| Desktop updater key | `desktop-updater-key.age` | one secret | **Permanent.** Strands every install if rotated |
| CWS RSA key | `cws-signing-key.age` | PEM secret | Support ticket, up to a week |
| CWS service account | `cws-service-account.age` | JSON secret | Revoke in GCP, minutes |
| AMO key + secret | `amo-api-credentials.age` | 2 secrets | Regenerate at will |
| App Store Connect key | `asc-api-key.age` | already done | Revoke and reissue |
| Developer ID certificate | login keychain | `.p12` + password | Re-issue from Apple |
| R2 + Cloudflare purge | `.env.local` | `apt-release` secrets | Rotate freely |
| APT repository GPG | YubiKey OpenPGP applet | standby key in `apt-release`; the YubiKey key no longer signs | Through the shipped keyring, a release ahead |

`scripts/ci-secrets.ts` performs the migration: decrypt each wrapper with one touch and push it
straight to the right environment with `gh secret set --env`, never writing plaintext to disk. One
run, one set of touches, and then the token goes in a drawer as the recovery path.

## The shape

Each target gets one workflow that builds, signs and publishes. There is no "CI builds, you sign"
split any more, because the keys are in CI too. Windows keeps its own shape inside that: Azure's
signing identity trusts only `sign-windows.yml`'s environment, so that workflow stays separate, throwaway updater key and all, with a build job and a sign job of its
own (see release-signing.md, "Windows"). What moved is the other end:
`build-windows.ts --ci-start` is dispatched by the desktop workflow's first job instead of a Mac,
and `--ci-collect`, which re-signs the installer for the updater, runs in the publish job that holds
the real key.

`pnpm run release <target> <version>` stays the entry point, reduced to what it should always have
been: validate the version, dispatch, watch. Everything with an ordering invariant moves into the
workflow, where it stays in one place:

- The version bump and the release commit must exist before the build, because a runner can only
  build a commit it can fetch. This is already true for Windows today.
- The tag goes on only once every artifact exists.
- The GitHub release is published before `latest.json` is committed, because that manifest is the
  live update channel and must never name an artifact that is not there yet.
- APT publishing runs last, and its failure is not fatal to anything above it.

**The release commit is made through GitHub's API** (`createCommitOnBranch`, in
`scripts/github-commit.ts`). GitHub signs it, so it shows as verified with no signing key on the
runner, and it takes an expected head, so it lands only onto the commit that was built, or onto
other releases' version bumps that landed since (`commitOverReleases`). Those are the one thing it
may go over: every commit in between has to be `chore(release)`, touch only release metadata (each
target's version, the desktop update manifest and cask), and touch none of this release's own
files, so the tree tagged is what was built plus other targets' version numbers. Anything else on
main refuses it, as before. Nothing touches main until the artifact is built and signed, which is
stricter than the local route, where the bump is committed first and rewound on failure.

Before that exception, releases dispatched together refused each other: each expected main to be
exactly where its build started, so any bump landing mid-build, however far apart the approvals,
cost a rebuild. That refused Firefox 1.27.0 and Desktop 0.10.0 on 2026-09-26, and left Android
0.22.0's first build unable to land at all.

**Each target splits into two jobs along the line of the key.** A *build* job holds no secret, so it
may use third-party actions for the toolchain, and it hands an unsigned artifact to a *publish* job
that is the only place the key exists and runs first-party actions only. The environment's approval
gates the publish job, so what gets approved is a finished build. Android is the template:
`.github/workflows/android-release.yml`.

**A release made with the workflow's own token fires no other workflow**, so `release.yml`'s
post-publish checks never run for it. Each publish job verifies its own draft before undrafting it
instead, which is the better place for the check anyway: a bad artifact never goes public at all.

## What a release page shows

Releasing often is only reassuring if each release says what it changed and what it passed, in a
form nobody has to take on trust. So every release workflow starts with a **Tested** job
(`release-tested.yml`, called by all five): it waits for CI (`ci.yml`) to finish on the commit being
released and fails unless it passed. Nothing builds, and no approval is requested, before that. The
release script's own gate (lint, type checks, unit tests) still runs in the build job, but CI is
the full suite: the browser end-to-end tests, two-device sync, the transport security contract on
Chromium and Firefox, and the Linux desktop build. It is the commit itself that has to pass, so a
release dispatched right after a push waits for that push's CI, and a release commit that landed
since (another target's version bump) is waited for too. A failed or flaky run stops the release
until it is fixed or re-run; the page then says which attempt passed.

The job holds no secret and installs nothing: it runs `scripts/release-evidence.ts` on Node alone,
with a token that can read this repository's runs. iOS runs it for a release build only, not for a
one-off build, a credentials check or a listing upload.

Every GitHub release page then ends with two generated sections, added on the runner below the
handed-over notes, so they cannot be edited out before it publishes:

- **Security-relevant changes**: each commit since the previous release of that target that
  changed a file the target ships and that is on the security-sensitive list,
  `SECURITY_PATHS` in `scripts/release-paths.ts` (cryptography, the vault format, sync, unlock,
  autofill, passkeys, each app's native code, permissions, the updater). Tests, docs and version
  bumps never count. "None" is said in so many words. Anyone can recompute it from a clone:
  `node scripts/release-evidence.ts security <previous tag> <tag> <target>`.
- **How this release was checked**: the CI run that passed (and on which attempt), every job in it,
  the release run that built and signed it, how to rebuild it reproducibly and what the daily
  check covers, and for desktop the Sigsum log.

The email and blog summary stop at a page's first heading, so neither section reaches them. iOS
has no release page, so it gets the gate and nothing else.

The list is a judgement written down: a path on it that stops existing fails
`release-evidence.test.ts`, but a new sensitive directory has to be added by hand. Too broad costs
little (a harmless commit listed); too narrow is the failure that matters, so when in doubt, add it.

## Keeping OIDC cheap

Every credential is resolved from environment variables through one helper, the way
`scripts/asc-api-key.ts` already does: environment first, local wrapper second. Nothing in a build
or signing path ever reads a secret store directly.

That means moving to OIDC later adds one step per workflow, which fetches from the store and
exports the same variables. No build code, no signing code and no lane changes. The two permanent
keys are the ones worth moving first when that happens.

For the Android keystore there is a stronger option than fetching: `apksigner` can sign through a
PKCS#11 provider, so that key could live in a cloud HSM and never be exported at all. The updater
key cannot follow it, being Ed25519, which the major KMS offerings do not sign with.

## Phases

Each phase ends with something that can be released from CI end to end, which rules out doing one
desktop OS at a time: macOS, Linux and Windows ship as **one** release, under one `<version>-desktop`
tag with one `latest.json`, so none of them can leave the Mac until all three can.

| Phase | Delivers | Needs |
|---|---|---|
| **0** | `RELEASE_APP_ID` + `RELEASE_APP_PRIVATE_KEY` from the release app above, then `pnpm run ci:secrets`: the four environments, each with a required reviewer, and every wrapper decrypted into them. Done | One YubiKey session, the last |
| **1** | **Android**, fully from CI. Built: `android-release.yml`, `release android` | keystore + password |
| **2** | **Firefox**. Built: `firefox-release.yml`, `release firefox`, with an AMO preflight | AMO credentials |
| **3** | **Chrome**. Built: `chrome-release.yml`, `release chromium`, with a store preflight | CWS key + service account |
| **4** | **Desktop**. Built: `desktop-release.yml`, `release desktop`: Linux in the Debian container on native amd64 + arm64 runners, macOS compiled in a job holding no secrets, Windows through `sign-windows.yml` and Azure Artifact Signing, then one approved macOS job that bundles, codesigns, notarizes, signs every updater artifact and publishes. APT through `apt-release.yml`, after the release, behind its own approval | updater key, Developer ID `.p12`, ASC key |
| **later** | OIDC custody | |

Android leads because it is self-contained and proves every part of the pattern in one place: a
build, a signature with a permanent key, and a GitHub release published from a runner rather than
from a laptop. Desktop is last because it is the biggest, and the one where the most ordering
invariants have to move intact: bump before build, tag after artifacts, release before manifest,
APT last.

Shipping all three together is also why desktop is the one target that can be told to leave a
platform out: `release desktop <version> --skip=windows`, or several, comma-separated. It exists
because Windows signing depends on an Azure account outside this repository, so Windows can be
unavailable for reasons macOS and Linux are not, and a release should not have to wait on it. The cost is that `latest.json`
holds one version for every platform, so a skipped platform drops out of the manifest rather than
staying where it was, and its users' manual update checks fail until it is back. The dispatcher
warns for each skipped platform that has already shipped and then proceeds; it refuses only the case
where nothing could work, a Windows build with Azure signing unconfigured. The long-term fix is
per-platform manifests through Tauri's `{{target}}` endpoint templating, which needs a release with
the new endpoint in it before it helps anyone.

Linux still gets the most out of this, just inside phase 4 rather than ahead of it: both
architectures build natively and in parallel, where today one is emulated on a Mac, and the
`container: debian:12` job keeps the glibc floor exactly while deleting the rsync-into-a-volume
dance that exists only because the build host is not Linux.

## Releasing a pair at once

`release browser <patch|minor|major>` dispatches chromium then firefox; `release mobile ...` does
ios then android. A keyword, never a version: these targets version independently, so one number
cannot mean the same release in both, and each resolves its own from `main`.

Each target runs as its own release process, so a failure stops that one and not the pair, and
every guard, prompt and editor behaves as it does when run alone. That also means **one set of
notes and one approval per target**: the saving is the typing, not the attention.

They do not watch. Watching is serial, so the first would block on its approval while the second
sat undispatched; the run URLs are printed instead.

Neither the dispatch order nor the approval order matters: each release commits over the others'
version bumps (see the release commit, above), and retries if two land in the same second. `all`
still does not exist: four approvals and four sets of notes, to save one command.

## The release page summary

The text above "All changes" on a release page is the target's What's new notes,
`packages/core/src/app/release-notes/en/<target>.md`, when they name the version being released:
written and approved before the dispatch, translated, committed, and shown in the app after the
update (docs/whats-new.md). The dispatch uses them as they are, with no draft and no editor, so the
page, the email and the blog post below cannot say something the app does not. Without notes for
the version the dispatch warns, drafts the summary from the commits as before, and that release
shows no card.

## Publishing release notes

`--publish-release-notes` on a GitHub-route release (`pnpm release desktop minor
--publish-release-notes`) sets the workflow's `publish_release_notes` input, off by default, which
runs the release's no-op "Publish release notes" job instead of skipping it: the API shows a run's
jobs but not its inputs. `publish-release-notes.yml` runs whenever a release run finishes. While
any other release that asked to publish is still going it does nothing, so the last one to finish
drafts once for every such release published that week: "General updates" for what every platform
got, then Desktop, Browser extensions and Mobile, merged by DeepSeek (without it each platform
lists its own notes). The draft is in that run's summary, and the publish job waits for an approval
in the `release-notes` environment. Approving it emails Buttondown subscribers and posts the same
text on the blog (`website/src/content/blog/whats-new-<date>.md`, committed to main by the release
app, which deploys the site). The post's `releases:` lists the tags it covers, which is where the
apps' "Read more" lands (`/whats-new/<target>/<version>`, website/functions/whats-new). At most one email goes out every seven days, checked when drafting
and again when publishing; hand-written emails count. iOS never takes part, since it publishes
after App Store review. To draft again after rejecting one: `gh workflow run
publish-release-notes.yml`.

To see what would be published without running anything: `pnpm release-notes:preview [tag...]`
merges each workflow's newest release (or the tags given) and prints the email, skipping the
run and weekly checks. It only reads GitHub releases and calls DeepSeek; nothing is sent or
committed.

Setup: environment `release-notes-draft` (no reviewer) holds `DEEPSEEK_API_KEY` and a read-only
`BUTTONDOWN_API_KEY`; environment `release-notes` (required reviewer) holds the sending
`BUTTONDOWN_API_KEY`, so it is out of reach until the approval.

## Server images

The self-hostable mailbox server and signalling relay are published as Docker images for amd64 and
arm64 (`server-images.yml`): `ghcr.io/bramble-sh/mailbox` and `ghcr.io/bramble-sh/relay` on
GitHub's registry, and the same images, one push with one digest, as `bramblepass/mailbox` and
`bramblepass/relay` on Docker Hub, where most people search. There's no signing key: each image
carries a build provenance attestation, so anyone can check where it came from, pulled from either
registry, with
`gh attestation verify oci://ghcr.io/bramble-sh/mailbox:<version> --repo bramble-sh/bramble`
(the server READMEs give the full command, pinned to this workflow with `--signer-workflow`).

GitHub's registry takes the job's own token. Docker Hub takes `DOCKERHUB_TOKEN`, a Read & Write
access token of the `bramblepass` account that expires a year after it was made: rotate it by
generating a new one on Docker Hub and running
`gh secret set DOCKERHUB_TOKEN --env server-images --repo bramble-sh/bramble`. It lives in the
`server-images` environment, so the push waits for its tap, and write access alone can't put an
image in front of self-hosters.

```sh
gh workflow run server-images.yml -f image=mailbox -f version=0.1.0             # or image=relay
gh workflow run server-images.yml -f image=mailbox -f version=0.1.0 -f dry_run=true
```

It waits for CI on the commit like every release, builds both architectures, and starts the amd64
image to check it answers, before the approval and again after it, since the publish job rebuilds
without a cache. A publish pushes `<version>` and `latest` and tags the commit
`<version>-mailbox` or `<version>-relay`. Each server versions on its own, and the version must be
above that server's last tag.

## Hosted services

The hosted mailbox and signalling relay are Cloudflare Workers, deployed only by
`service-deploy.yml`: from `main`, after CI passes, behind the `service-deploy` environment's tap,
with the commit as the version's tag and the bundle's provenance attested. `service-watch.yml`
checks every hour that what Cloudflare serves is still the build of a commit on `main`, and that
nothing else changed it ([hosted-service-transparency.md](hosted-service-transparency.md)).

```sh
gh workflow run service-deploy.yml -f service=mailbox     # or relay; -f dry_run=true builds and stops
```

## What this never buys

- **Store review.** Chrome Web Store, AMO and App Store review stay human and stay slow.
- **Freedom from the approval tap**, by choice. Removing it would make repository write equivalent
  to holding every permanent key.
