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

`.github/workflows/embeds.yml` runs all three every six hours against the
production origin: the manifest check, the warmer and the smoke check. Smoke
still runs after a warm failure to show whether the cards can be served. A
passing smoke check does not clear a warm failure.
Warm and smoke default to the manifest origin. A manual dispatch or reusable
workflow caller can supply `base` to probe a preview; parity still checks the
production URLs in the configured profile README.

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

Set `EMBED_LOCK=1` in Vercel for the deployment environments you want to lock,
then redeploy. The manifest is the allowlist: other usernames and card options
are denied before the application reads a render cache or calls an upstream
service. Leave the variable unset to serve arbitrary cards.

Denied image requests display an SVG explaining the restriction. Opening the
denied URL in a browser leads to `/embed-locked`, which explains how to deploy a
fork. To make a README image clickable, wrap it in a link; GitHub does not use
links inside SVG images. For example:

```markdown
[![GitHub stats](https://YOUR-DEPLOYMENT.vercel.app/api/stats?username=YOUR_NAME)](https://YOUR-DEPLOYMENT.vercel.app/embed-locked)
```

Use the exact image URL from your manifest in the example. The denial SVG
returns `200` so image proxies can display it; the `EMBED_LOCKED` marker tells
the embed checks it is a denial. Denials and redirects are sent with
`Cache-Control: no-store`.

The lock does not verify which README embedded a public card. Existing copies
in CDN or GitHub Camo caches may still be served until they expire or are purged.
