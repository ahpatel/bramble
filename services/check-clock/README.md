# Check clock

A Cloudflare Worker with no address that starts the public checks on bramble.sh/transparency on
time: `service-watch.yml` every hour at :41 and `verify-releases.yml` every day at 06:17 UTC.
GitHub starts this repository's scheduled workflows hours late, and the hourly one not at all. The
workflows keep their own schedules as a fallback.

It holds one secret, `GITHUB_TOKEN`: a fine-grained token owned by `bramble-sh`, for
`bramble-sh/bramble` only, with Actions: Read and write. It can start, cancel or re-run workflows,
but not change code or reach any secret.

```sh
pnpm --filter @vault/signaling-relay exec wrangler deploy --config ../../check-clock/wrangler.jsonc
pnpm --filter @vault/signaling-relay exec wrangler secret put GITHUB_TOKEN --config ../../check-clock/wrangler.jsonc
```
