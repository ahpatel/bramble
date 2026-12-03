# Hosted service transparency

Bramble hosts two services on Cloudflare Workers: the mailbox (`mailbox.bramble.sh`,
`services/mailbox`) and the signalling relay (`relay.bramble.sh` and its `workers.dev` address,
`services/nostr-relay/cf-worker`). Nothing on Workers can prove to an outsider which code a Worker
runs: Cloudflare offers no attestation for it. So the claim that each runs this repository's code,
and that nothing else sees its requests, is made checkable instead. Every deploy comes from one
workflow, from `main`, with the commit on record. Once an hour a public check rebuilds each live
commit, compares the build with what Cloudflare says it is serving, looks for anything else on the
account that could see the service's requests, and reads Cloudflare's audit log for changes made
any other way. When anything differs, the check fails in public.

It detects; it does not prevent. And Cloudflare stays trusted: see "What it does not cover".

**Status:** running since 2026-12-02. Both services were first deployed through the workflow from
`dc235136`: the mailbox as version `241fbec6` (`index.js` SHA-256 `9108db3c…`), the relay as
`99b2ac26` (`1bde7f19…`). Before that, each was deployed by hand, and checked by hand to be a build
of this repository byte for byte: the mailbox of `86c3012d`, the relay of `72a8244f`.

## What is at stake

Both services are built to be distrusted. Changed code still could not read a vault, an entry or a
file, forge a message or add a device. What rests on trust is how each treats metadata.

- **The mailbox** (docs/mailbox-service.md, "Trust model") knows which mailboxes exist, the size
  and time of each message and which device collected what, and promises to store no IP address. A
  changed Worker could store more, keep it longer, or tie it to an account.
- **The relay** (docs/p2p-sync.md, docs/turn-credentials.md) forwards encrypted signalling between
  devices in a room whose id is derived from the vault's group key, and stores nothing of it. The
  TURN guard keeps a requester only as an HMAC of its address under a salt that changes monthly,
  and for at most a day. A changed Worker could keep the messages, or log which addresses meet in
  which room.

## How a deploy works

`.github/workflows/service-deploy.yml`, dispatched on `main` with `service=mailbox` or
`service=relay`:

1. waits for CI to pass on the commit (`release-tested.yml`, as every release does);
2. builds the Worker the way `wrangler deploy` does (`wrangler deploy --dry-run --outdir`);
3. after the `service-deploy` environment's one approval: refuses any token but the deploy token,
   builds again (no cache), attests the bundle's provenance (a GitHub attestation, so the digest is
   also in Sigstore's public log), applies the mailbox's D1 migrations, and deploys with the
   commit as the version's tag and the run as its message;
4. reads back, with the watch's read-only token, what Cloudflare now serves and requires it to be
   the attested bundle.

Both builds are reproducible. For the mailbox, builds in two checkouts on a Mac and in a clean
Linux container that installed only its dependencies gave the same `index.js`; for the relay, a
clean checkout of `72a8244f` rebuilt the live code exactly. Only the source map's paths differ, and
`wrangler deploy` rewrites them relative to the project as it uploads.

## The hourly check

`scripts/service-watch.ts`, run every hour for each service by `.github/workflows/service-watch.yml`
with a read-only token. It keeps no state, and fails if any of the following is not so. GitHub
starts this repository's scheduled runs hours late, and this one not at all, so a Cron Trigger on
Cloudflare starts it at :41 instead (`services/check-clock`). If that stops, the check stops, and
bramble.sh/transparency shows it as not checked recently.

**The code**

- One version serves every request; none is being rolled out beside it.
- That version is tagged with a commit, and the commit is on `main`.
- The code Cloudflare returns for it is the build of that commit, byte for byte. The check fetches
  the commit, installs the service's dependencies from its lockfile, builds, and compares
  `index.js`, and the source map in everything but its paths.

**The setup**, against `wrangler.jsonc` at that commit

- The bindings: the same D1 database, R2 bucket, Durable Objects, rate limits, variables and secret
  names, and no other binding. A secret added to the relay would show here, `RELAY_TOKEN`
  (which makes it private) included.
- The compatibility date and flags, the Durable Object migration, and the cron.
- Nothing that receives its requests: no Tail Worker, Logpush off for the Worker, invocation logs
  and traces off (both record the URL, and the mailbox's URL holds the mailbox id), Workers Logs as
  configured.
- Its address is its custom domain and no other Worker's, no Workers route covers it, and the
  Worker answers at no other address: not at another domain, not at a preview URL, and at its
  `workers.dev` address only where `wrangler.jsonc` says so (the relay's, which released apps use).
- A key in `wrangler.jsonc` the check doesn't compare is itself a failure, so a new setting can't
  pass unexamined.

The relay's `wrangler.jsonc` is also what self-hosters deploy to their own accounts, so the hosted
relay's own facts, its address and its four TURN secrets, are in the check's table of services
instead (`SERVICES` in the script): a route or a required secret there would break their deploys.

**The account**

- `bramble.sh` is on the Free plan, which has no Snippets, Instant Logs or Logpush of its requests,
  so nothing outside the Worker can log or rewrite them. Each Worker's own Logpush is off (above),
  so no account-level job receives its events either. On any other plan the check fails until it
  lists those features too. (It reads the plan instead of listing Logpush jobs because listing them
  takes a token that can also create them.)
- In the audit log for the last 25 hours, nothing that reaches the service was changed except by
  an account-owned token during a `service-deploy.yml` run. What reaches it: the Worker (code, settings,
  secrets, deployments, live tails), its stored data (the mailbox's D1 database, where a query run
  directly reads the metadata without going through the code, and its R2 bucket; the relay's
  Durable Objects), its address, any Logpush job, and `bramble.sh`'s rules, Snippets and Workers
  routes (a rule meant for the website can act on these requests too). Views are skipped, except
  views of the stored data; so are changes Cloudflare's own systems make. Changes by Cloudflare
  staff are reported.

A change outside the workflow stays in the report for 25 hours of runs, even if it was undone at
once. Each is listed by time, kind of actor and API path. The report never names a person, an
address or the account.

**The reports** are the run summaries at
<https://github.com/bramble-sh/bramble/actions/workflows/service-watch.yml>, one job per service,
and the latest result of each is on <https://bramble.sh/transparency>.
The check needs a token to Cloudflare's API for this account, so it runs here rather than on your
machine. Its code is in this repository, and a change to it is a public commit like any other.

**Checking a build yourself.** Each report gives the live `index.js` SHA-256 and its commit. From a
clone at that commit (`mailbox` here; `relay` builds `@vault/signaling-relay`):

```sh
pnpm install --frozen-lockfile --filter "bramble-mailbox-server..."
node scripts/service-watch.ts mailbox --build out    # prints index.js's SHA-256
gh attestation verify out/index.js --repo bramble-sh/bramble \
  --signer-workflow bramble-sh/bramble/.github/workflows/service-deploy.yml
```

The first shows the commit builds to the reported code; the second, that `service-deploy.yml`
built and attested exactly that file.

## What it does not cover

- **Cloudflare.** It runs the code, terminates TLS, sees every address, and answers the API the
  check asks. Nothing here proves the code it reports is the code it runs, and nothing can catch
  what it does without logging.
- **It detects; it does not prevent.** The apps don't refuse a service that fails the check. A
  changed Worker could serve for up to an hour before a report fails.
- **Only what is listed.** The check reads the things above and nothing else on the account. A way
  to reach the services' requests that isn't on the list is a gap; when one is found, it goes on
  the list.
- **Which account token.** The audit log records an account-owned token's change as the
  account's, naming no token. So a change by another account-owned token during a deploy run
  would pass as the deploy's. No account-owned token but the deploy token may write to Workers,
  D1 or `bramble.sh`'s rules (see "Setting it up").
- **R2's S3 API.** Reading the mailbox's bodies through it is not in the audit log (creating the
  key to do it is). The bodies are ciphertext.
- **Billing** is a separate, closed-source Worker. The mailbox's code, checked here, decides what
  billing can do through the `Accounts` RPC: open an account, find one by its number, credit,
  freeze and delete. What billing does with that is outside this.
- **TURN** is Cloudflare's own service. The relay's code, checked here, decides who gets a
  credential; the TURN servers that carry the relayed traffic are Cloudflare's.

## If the check fails

1. **A deploy is under way, or failed partway.** The next good deploy clears a code or setup
   mismatch; say so publicly if the report stays red.
2. **A change was made by hand** (an emergency fix, a query on the database, a live tail): say
   publicly what it was and why, then deploy through the workflow. The audit entries stay in the
   report for a day.
3. **"couldn't check …"**: the token or an API changed. Fix the check.
4. **Anything else**: assume someone other than the maintainer changed the account. Rotate the
   tokens, say so publicly, and find out how.

## Setting it up

Two account-owned API tokens (Manage Account > Account API Tokens), each for both services, using
Cloudflare's Workers roles rather than the legacy Workers Scripts permissions. The audit log records
an account-owned token's change as the account's, naming no token, which is how the check tells a
deploy from a person; it counts one as the deploy only during a `service-deploy.yml` run. So no
other account-owned token may write to Workers, D1 or the zone's rules.

| Token | Secret | Permissions |
|-------|--------|-------------|
| Deploy | `SERVICE_DEPLOY_TOKEN` in the `service-deploy` environment (required reviewer, `main` only) | Workers: Editor. D1: Edit. Zone `bramble.sh`: Workers Routes Write, Zone Read |
| Watch | `SERVICE_WATCH_TOKEN`, a repository secret | Workers: Content Read-only. Account Settings: Read (the audit log). Zone `bramble.sh`: Workers Routes Read, Zone Read |

Editor deploys and updates existing Workers but can't create or delete one. The watch token can
change nothing, but the Workers roles don't separate reading a Worker from tailing it, so it could
start a live tail of requests; starting one is in the audit log, and the check reports it like any
other change. Both workflows take the account id from the existing `CLOUDFLARE_ACCOUNT_ID`
repository secret.

The deploy token's id is `DEPLOY_TOKEN_ID` in `scripts/service-watch.ts`. For a new token, print
its id with:

```sh
CLOUDFLARE_API_TOKEN=<deploy token> CLOUDFLARE_ACCOUNT_ID=<account id> \
  node scripts/service-watch.ts --token-id
```

Create the environment, with its reviewer, before the workflow first runs: a run creates a
missing environment without one.
