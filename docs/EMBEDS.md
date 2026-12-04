# Embeds

The cards are meant to be embedded in a GitHub profile README, where GitHub
proxies every image through **Camo**. Camo fetches an origin image with a ten
second socket timeout, and it does not cache a failure: a response that
arrives too late, or with the wrong media type, renders as a broken image
rather than a slow card.

Everything in this document is about that.

## The manifest

`config/embeds.json` lists the card URLs that are embedded in the profile
README. Both scripts read it, so the card that is checked is the card that is
embedded.

```json
{
	"baseUrl": "https://YOUR-DEPLOYMENT.vercel.app",
	"profile": "YOUR-NAME/YOUR-NAME",
	"embeds": [{ "name": "stats", "path": "/api/stats?username=…" }]
}
```

## The warmer

```sh
bun run warm --base https://YOUR-DEPLOYMENT.vercel.app
```

Re-requests every card with a CDN cache-buster and `_refresh=1`. The origin
refreshes an existing render when it is at least five hours old, retaining the
previous body if the refresh fails. An earlier request remains a cache hit.
The warmer reports `already fresh` for a render-cache hit and `rendered` for a
successful miss. A stale or fallback card is still useful to readers, but it
fails warming. Missing or unknown cache status also fails warming because it
cannot verify the outcome. With the six-hour schedule, successful refreshes
keep the render cache inside its freshness window.

The difference is visible. Measured against the live deployment, the same card
answers in **7.7s cold and 0.6s warm**. The cold number is what a visitor
sees when the cache has expired, and a cold render that runs long is not a
slow card - it is a broken image on the profile page.

The warmer allows **8.5s per attempt** by default. That covers the 7s server
ceiling for a cold render plus the measured platform overhead while staying
below Camo's timeout. It retries a failing card twice by default and prints
failed attempts even if a later attempt succeeds. Override the budget with
`--budget` (milliseconds).

## The smoke check

```sh
bun run embed:smoke --base https://YOUR-DEPLOYMENT.vercel.app --cold --budget 5000
```

Requests every card in the manifest and checks the status, the media type, the
`ETag`, a cacheable `Cache-Control`, and a structurally renderable `<svg>`
with intrinsic `width`/`height`/`viewBox`, a
brace-balanced stylesheet and no element hidden behind an animation. It fails
when any response exceeds the **5s** default serving budget, leaving headroom
for Camo. `--cold` adds a unique CDN cache-buster without invalidating the
origin's render cache or asking it to refresh.

Note that GitHub Camo caches each card for its `max-age`, so a newly
deployed fix does not reach a browser that already holds the old copy. Purge
Camo or use a cache-busting parameter when verifying.

## The manifest check

```sh
bun run embed:check
```

Compares the manifest with the README of the profile repository and fails
when they drift: a card that is embedded but not in the manifest is never
warmed, and a card in the manifest that nobody embeds means the manifest no
longer describes reality.
The repository comes from `profile`; `ref` is optional and defaults to
`main`. Use `--profile OWNER/REPO` and `--ref REF` to override them.

## The schedule

`.github/workflows/embeds.yml` is scheduled every six hours against the manifest
origin. GitHub can delay or drop scheduled runs. The workflow checks manifest
parity, probes the exact reader-facing URLs before refreshing, then refreshes
cards serially with one retry per failed card. The summary separates reader
health, refresh outcome, and Redis publication. A stale SVG can pass reader
health while still indicating degraded freshness. Use `embed:smoke --cold` for
a separate CDN-bypass probe; it can still hit origin memory or Redis.

Set `EMBEDS_REFRESH_TOKEN` to the same dedicated secret in Vercel Production
and GitHub Actions, then redeploy. Authenticated refreshes use the cold-render
budget even when a previous render exists. They operate on manifest cards
only and return non-cacheable diagnostics. Without the secret, the workflow
uses the ordinary public refresh hint and its existing deadline.

A manual dispatch or reusable workflow caller can supply `base` to check a
preview without refreshing it or sending production credentials. Opt in to
the public refresh hint for that origin with `warm_override: true`. Parity
still checks the production URLs in the configured profile README.

The same runner is available locally:

```sh
bun run embed:maintain                                      # manifest origin
BASE=https://preview.example bun run embed:maintain          # check-only
BASE=https://preview.example WARM_OVERRIDE=true bun run embed:maintain
```

The summary shows the observed cache status, refresh time including retries,
and Redis snapshot ages before and after refresh.

To verify the deployed app is publishing to Redis, set the GitHub Actions
secrets `EMBEDS_REDIS_REST_URL` and `EMBEDS_REDIS_READ_ONLY_TOKEN` on the
repository. If production overrides `PAT_STORE_NAMESPACE`, set the Actions
variable `EMBEDS_REDIS_NAMESPACE` to the same value. The trusted default-branch
run reads snapshots before and after refresh and checks freshness and SVG
validity. Due or newly rendered cards must have advanced timestamps; an
unchanged snapshot is fine for a card that wasn’t due. The Redis check skips
when neither secret is configured or when a custom `base` is supplied.

The pull request pipeline runs the manifest check and the contract suite
(`tests/api/embed_manifest.test.ts`), which needs neither a deployment nor a
token.

## Embedding a card

Point it at **your own** deployment - the cards are served by the instance you
deployed, not by a shared one:

```html
<img
  src="https://YOUR-DEPLOYMENT.vercel.app/api/stats?username=YOUR_NAME&theme=watchdog"
  alt="GitHub Stats"
/>
```

- `username` identifies the account. `?user=` also works for stats, top
  languages, streak, and trophy.
- `theme` takes a name from the [theme registry](THEMES.md).
- `?debug=1` returns JSON diagnostics instead of an image - see
  [the response contract](RESPONSE-CONTRACT.md).

## After a fork

`config/embeds.json` still points at the instance it was written for. Set its
`baseUrl` to your deployment, `profile` to the public repository containing your
profile README, and the card usernames to yours.

## Lock a deployment to its own cards

See [deployment locking](DEPLOYMENT.md#lock-a-deployment-to-its-own-cards)
for setup and clickable README markup. Denied images return `200` so image
proxies can display the SVG; the `EMBED_LOCKED` marker makes probe checks fail.
