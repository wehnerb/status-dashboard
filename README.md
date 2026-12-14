# status-dashboard

One page that shows the `/healthz` result of every Fargo Fire Department
station display Worker (production **and** staging) as a status light, plus
the exact message from any check that is not passing.

- **Live page:** `https://status-dashboard.bwehner.workers.dev/`
- **Its own health endpoint:** `https://status-dashboard.bwehner.workers.dev/healthz`
- **Platform:** Cloudflare Workers (free tier), deployed by GitHub Actions
- **Environments:** production only. There is intentionally no staging
  environment; this tool cannot affect the station displays.

## How it works

1. A visitor opens `/`.
2. The Worker requests `/healthz` from every Worker listed in
   `WORKER_NAMES` (both `ENVIRONMENTS`) in parallel, with an 8 second timeout.
3. Each plain-text response is parsed (one `key: value` per line):

   ```
   status: healthy | degraded
   worker: <name>
   <check-name>: reachable | skipped (...) | <failure text>
   ```

   Line order is not assumed. Lines without a colon are ignored. Any line
   other than `status` and `worker` is treated as a dependency check, so new
   checks appear automatically with no code change here.
4. Each endpoint gets a state:

   | State | Light | Meaning |
   |-------|-------|---------|
   | Healthy | green | `status: healthy` and no failing check |
   | Degraded | yellow | `status: degraded`, or healthy but a check is failing |
   | Down | red | no response, timeout, network error, unreadable body, or any other reported status |

   A check is *ok* if its value starts with `reachable`, *skipped* (gray,
   never a failure) if it starts with `skipped`, and *failing* otherwise.
   The HTTP status code is displayed for information; the body decides health.
5. The finished page is reused for `CACHE_SECONDS` (10) to protect the
   account's daily request limit and any upstream service a `/healthz`
   contacts. Set it to `0` for always-live results.

The page contains no JavaScript. All text received from other Workers is
HTML-escaped and length-limited. Times are shown in Central time.

## Configuration

Everything you would normally change is in the **CONFIGURATION** block at the
top of `src/index.js`:

| Setting | Purpose |
|---------|---------|
| `WORKERS_SUBDOMAIN` | workers.dev subdomain (`bwehner`) |
| `WORKER_NAMES` | Workers to monitor |
| `ENVIRONMENTS` | Environments to check and their hostname suffix |
| `FETCH_TIMEOUT_MS` | Time allowed per `/healthz` |
| `CACHE_SECONDS` | Result reuse window (0 = always live) |
| `MAX_SUBREQUESTS` | Safety cap (free plan allows 50 subrequests per request) |

### Adding a new Worker to the page

Add its name to `WORKER_NAMES`, then commit to a branch and open a pull
request to `main`. Merging deploys it. The new Worker's `/healthz` must use
the `key: value` format above.

## Request cost

One uncached page load = 1 request to this Worker + 1 request per monitored
endpoint (currently 9 Workers x 2 environments = 18). With the cache, repeated
loads inside the cache window cost nothing extra. The page is noindex and
`robots.txt` disallows crawlers, but the URL is public, so the cache is the
protection against refresh spam.

## Deployment

Pushing or merging to `main` runs `.github/workflows/deploy.yml`, which runs
`wrangler deploy`. Pull requests are not deployed. Required GitHub repository
secrets:

- `CLOUDFLARE_API_TOKEN` (Workers edit permission)
- `CLOUDFLARE_ACCOUNT_ID`

No Worker secrets are needed; every `/healthz` URL is public. If a `/healthz`
ever moves behind authentication, add the credential as a Worker secret and
send it from `probeTarget()` in `src/index.js` (never hardcode it).

## Shared utilities

`src/shared/` is synced from the `ffd-station-display-utils` repository.
**Do not edit those files here;** they are overwritten on the next sync.

How the sync works for this repository (it differs from the other Worker
repositories because there is no staging branch):

1. `notify-workers.yml` in the utils repository sends a `utils-updated` event
   to this repository. This repository must be in that file's `REPOS` list,
   and the `WORKER_REPO_DISPATCH_TOKEN` token must have access to it.
2. `.github/workflows/sync-utils.yml` copies the shared modules into
   `src/shared/`, opens a pull request to `main`, and merges it.
3. Changes made by GitHub Actions with the built-in token do not start the
   deploy workflow, so the sync workflow starts `deploy.yml` itself
   (`workflow_dispatch`). Confirm in the Actions tab that a deploy ran.

This repository's Actions settings must allow GitHub Actions to create and
approve pull requests (Settings -> Actions -> General).

All status-light colors come from `src/shared/status-colors.js` (shared
utils). To change a status color, change it in the utils repository, not here.
Only font weights 400 and 700 are used, matching the other Worker repositories.

## Moving to a new Cloudflare or GitHub account

1. Copy this repository to the new GitHub account.
2. Create a Cloudflare API token with Workers edit permission and add it, plus
   the account ID, as the two repository secrets above.
3. Change `WORKERS_SUBDOMAIN` in `src/index.js` to the new account's
   workers.dev subdomain, and update `WORKER_NAMES` if Worker names changed.
4. Push to `main`. The workflow deploys the Worker.

## Troubleshooting

- **A card says "Request failed" or "No response within 8 seconds":** open the
  card's `raw` link. If it also fails there, the monitored Worker is down. If
  it loads in a browser but fails here, see the next item.
- **Every card is Down with HTTP 404 (or a Cloudflare error such as 1042):**
  By default Cloudflare does not let a Worker call another Worker on the same
  account over its public workers.dev URL. `wrangler.toml` therefore sets
  `compatibility_flags = ["global_fetch_strictly_public"]`; if that line is
  ever removed, every card fails this way. The unreadable-response message
  shows the first part of what was received. If the flag is not enough, the
  alternative is a service binding (one `[[services]]` entry per monitored
  Worker in `wrangler.toml`).
- **A check shows red but the Worker's own page looks fine:** the check text is
  copied verbatim from that Worker's `/healthz`; read it for the cause (for
  example a 401 from a rotated credential).
- **Page looks stale:** results are reused for `CACHE_SECONDS`; wait and refresh.
