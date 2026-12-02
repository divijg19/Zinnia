# Deployment and runtimes

## Deploy your own

1. Fork Zinnia and import the fork into Vercel. The repository supplies the install and build commands.
2. Set `PAT_1` to a GitHub token with read access to public data. Stats, top languages, and trophy require it. Streak can use GitHub's public contributions pages; LeetCode needs no GitHub token.
3. Set `baseUrl`, `profile` (the public README repository as `OWNER/REPO`), and the exact card paths and usernames in `config/embeds.json`.
4. Deploy and use the resulting URLs in your profile README.

### Lock a deployment to its own cards

Set `EMBED_LOCK=1` in Vercel for the environments you want to lock and redeploy.
Only card URLs listed in the manifest can render; leave the variable unset
to allow other accounts and variants. Forks configure their own manifests
and environment variables.

Use an explicit link around each image so a click opens instructions instead
of GitHub's Camo image URL. Use the exact manifest card URL as the image source:

```markdown
[![GitHub stats](https://YOUR-DEPLOYMENT.vercel.app/api/stats?username=YOUR_NAME&theme=watchdog)](https://YOUR-DEPLOYMENT.vercel.app/embed-locked)
```

The link works for both allowed and blocked images. A bare image provides no
click target that Zinnia can control. A direct browser visit to a denied card
URL redirects to `/embed-locked`; an image request gets a non-cacheable denial
SVG instead. The lock controls what the origin renders, not which README can
embed an allowed URL. Existing CDN or Camo copies can outlive the change.

After deploying, run `bun run embed:check` and use your deployment URL in
these probes:

```sh
bun run warm --base https://YOUR-DEPLOYMENT.vercel.app
bun run embed:smoke --base https://YOUR-DEPLOYMENT.vercel.app --cold
```

If you enabled the lock, also test a denied URL with a fresh `_cb` value:
as an image it should show the denial card, and as a browser navigation it
should open instructions.

## Two runtimes, with a line between them

|           | Runtime     | What it runs                                                                  |
| --------- | ----------- | ----------------------------------------------------------------------------- |
| Toolchain | **Bun**     | `bun install`, `bun build` (renderer shards), the scripts, the demo generator |
| Runtime   | **Node 26** | the deployed Vercel functions, and the process vitest runs in                 |

`engines.node` is `26.x`, which is what Vercel deploys with, and every CI job
runs the same major - the workflow defines it once as `NODE_VERSION`, and a
guard step fails the build when the runtime under test is not the one in
`engines.node`. A Node major is a deployment contract, so it does not float.

Bun follows the latest stable release via `.bun-version`. GitHub Actions and
Vercel's install and build commands read that file; local developers can use
`bun upgrade` to follow the same release channel. `bun.lock` pins dependencies.
Vercel uses `bunx` to select the build toolchain. Its `bunVersion` setting
selects a function runtime, so it is not used for this Node deployment.
The Node function builder reuses the root frozen install: the empty
per-function `installCommand` skips its separate, platform-default install.

Vitest runs on Node. Running it under Bun (`bun --bun`) is not an option: it
fails a float-equality assertion that Node computes exactly.

One platform limit is worth knowing: Vercel's Node runtime ships **small-ICU**
data, so every `Intl` call there resolves to `en-US`. Nothing parses locale
output as data any more, but the remaining uses are display labels, so a
non-English `?locale=` renders English labels in production.

## The build

`bun run build` runs three `bun build` shards concurrently through
`scripts/build-shards.sh`. Every shard emits ESM for Node with `--minify`,
external source maps, code splitting, and package dependencies kept external
(`--packages=external`), so runtime dependencies such as `sharp` resolve from
`node_modules` instead of being inlined:

| Entry point                           | Output                        |
| ------------------------------------- | ----------------------------- |
| `leetcode/packages/core/src/index.ts` | `leetcode/packages/core/dist` |
| `trophy/src/renderer.ts`              | `api/_build/trophy`           |
| `streak/src/index.ts`                 | `streak/dist`                 |

Vercel invokes `build:vercel` with the selected Bun. Each renderer bundle
is included only in the function that loads it through `includeFiles` in
`vercel.json`. Stats and top languages use imports from `stats/src/` rather
than a separate renderer bundle. To deploy by hand, set `VERCEL_TOKEN` and
run `bun run vercel:deploy`.

## The functions

Every file in `api/` becomes a Vercel function, so that directory holds
routes only. Shared modules live in `lib/`, and a file in `api/` whose name
starts with an underscore is shared code that Vercel never routes to -
`tests/api/route_reachability.test.ts` keeps that honest.

| Route                                         | Handler                                                        |
| --------------------------------------------- | -------------------------------------------------------------- |
| `/api/stats?username=…`                       | stats card                                                     |
| `/api/top-langs?username=…`                   | top-languages card                                             |
| `/api/streak?username=…` (`user=` also works) | contribution streak                                            |
| `/api/trophy?username=…`                      | profile trophies                                               |
| `/api/leetcode?username=…`                    | LeetCode stats                                                 |
| `/api/health`                                 | health **SVG** card (`?text=` custom label)                    |
| `/api/healthz` (`/api/__health` alias)        | health **JSON** readiness probe (`{"ok":true}` + `X-Ready: 1`) |

Stats and top-langs share the `createCardHandler` wrapper
(`lib/card-handler.ts`). There is no `/api/github` route.

`/api/health` returns an SVG card, so it can be embedded directly in a
README; it accepts `?text=` and `?cache=` and defaults to a 60s TTL.
`/api/healthz` is a machine probe: a JSON body and an `X-Ready` header, with
no rendering and no cache headers. `/api/__health` rewrites to
`/api/healthz`; it used to be its own file, and Vercel never routed to it
because files in `api/` whose names begin with an underscore are shared
code, not functions.

## Continuous integration

`.github/workflows/ci.yml` runs five jobs:

| Job                      | What it does                                                  |
| ------------------------ | ------------------------------------------------------------- |
| Lint and typecheck       | biome, then `tsc --noEmit`                                    |
| Build shards             | the three renderer shards, uploaded as an artifact            |
| Tests                    | vitest, with the build outputs from the previous job          |
| Demo build + determinism | builds the demo twice and diffs the checksums, then smokes it |
| Embed manifest           | the manifest against the profile README                       |

The separate `Vercel` integration check deploys a pull request preview,
which exercises the deployed resolution of the `api/` tree.

## Deploying by hand

```sh
export VERCEL_TOKEN=…
bun run vercel:deploy
```
