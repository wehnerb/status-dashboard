// ============================================================
// src/index.js  --  status-dashboard
// Fargo Fire Department station display system
//
// PURPOSE
//   One page that shows the /healthz result of every station
//   display Worker (production AND staging) as a status light,
//   plus the exact message from any check that is not passing.
//
// ROUTES
//   GET/HEAD /            -> the dashboard (HTML, no JavaScript)
//   GET/HEAD /healthz     -> this Worker's own plain-text health
//                            (same format as the other Workers,
//                            so UptimeRobot can watch it too)
//   GET/HEAD /robots.txt  -> disallow all crawlers
//
// HOW A WORKER'S /healthz IS READ
//   Every Worker returns plain text, one "key: value" per line:
//     status: healthy | degraded
//     worker: <name>
//     <check-name>: reachable | skipped (...) | <failure text>
//   Line order is NOT assumed, and lines without a colon (for
//   example the bare "OK" line station-image-proxy prints) are
//   ignored. Any line other than "status" and "worker" is a
//   dependency check, so new checks appear automatically.
//
// STATE RULES (per Worker, per environment)
//   Healthy  - status is "healthy" and no check is failing
//   Degraded - status is "degraded", OR status says healthy but a
//              check is failing (inconsistent output is never
//              shown as green)
//   Down     - no response, timeout, network error, an
//              unparseable body, or any other reported status
//   A check is "ok" if its value starts with "reachable",
//   "skipped" if it starts with "skipped" (informational, never
//   counted as a failure), and "failing" otherwise.
//
// SECURITY
//   - No secrets are used; every /healthz URL is public.
//   - All text received from other Workers is HTML-escaped and
//     length-limited before it is rendered.
//   - No JavaScript is served; the CSP forbids scripts.
//   - X-Frame-Options is intentionally NOT set (project rule).
//   - The page is marked noindex and robots.txt disallows all.
//
// REQUEST COST
//   One page load = 1 request here + 1 request per monitored
//   endpoint (see CACHE_SECONDS for the short result cache that
//   protects the account's daily request limit and the
//   upstream services some /healthz checks contact).
//
// SHARED UTILS
//   src/shared/ is synced from the ffd-station-display-utils
//   repo. Never edit those copies here.
//
// CODING RULES FOLLOWED: string concatenation only (no template
// literals); shared color constants used wherever they exist.
// ============================================================

import {
  DARK_BG_COLOR,
  FONT_STACK,
  ACCENT_COLOR,
  TEXT_PRIMARY,
  TEXT_SECONDARY,
  TEXT_TERTIARY,
  BORDER_SUBTLE,
  BORDER_STRONG,
  CARD_BASE,
  CARD_HEADER,
} from './shared/colors.js';

import {
  STATUS_OK_COLOR,
  STATUS_OK_BG,
  STATUS_OK_TEXT,
  STATUS_DEGRADED_COLOR,
  STATUS_DEGRADED_BG,
  STATUS_DEGRADED_TEXT,
  STATUS_DOWN_COLOR,
  STATUS_DOWN_BG,
  STATUS_DOWN_TEXT,
  STATUS_SKIPPED_COLOR,
} from './shared/status-colors.js';

// ============================================================
// CONFIGURATION  --  everything you would normally change
// lives in this block. Nothing below it needs editing to add or
// remove a Worker.
// ============================================================

// Cloudflare workers.dev subdomain that hosts every Worker.
const WORKERS_SUBDOMAIN = 'bwehner';

// Worker names to monitor. To add a Worker, add its name here.
// (This Worker is intentionally not listed; it has its own
// /healthz route for UptimeRobot.)
const WORKER_NAMES = [
  'calendar-display',
  'daily-message-display',
  'department-news-display',
  'newsletter-slides-display',
  'probationary-firefighter-display',
  'river-level-display',
  'slide-timing-proxy',
  'station-image-proxy',
  'weather-display',
];

// Environments to check for every Worker. The suffix is
// appended to the Worker name to build the hostname.
const ENVIRONMENTS = [
  { key: 'production', label: 'Production', suffix: '' },
  { key: 'staging',    label: 'Staging',    suffix: '-staging' },
];

// Path of the health endpoint on every Worker.
const HEALTHZ_PATH = '/healthz';

// How long to wait for one /healthz before calling it Down.
const FETCH_TIMEOUT_MS = 8000;

// Seconds a finished dashboard is reused before it is rebuilt.
// Protects the daily request limit and upstream services from
// refresh spam or crawlers. Set to 0 to disable caching
// (always live).
const CACHE_SECONDS = 10;

// Safety limits for text received from other Workers.
const MAX_BODY_CHARS          = 4096;  // read at most this much of a body
const MAX_VALUE_DISPLAY_CHARS = 300;   // show at most this much per value
const SNIPPET_CHARS           = 160;   // body preview length for unreadable responses

// The free plan allows 50 subrequests per request. Stay below.
const MAX_SUBREQUESTS = 45;

// All displayed times use Central time (honors daylight saving).
const DISPLAY_TIME_ZONE = 'America/Chicago';

// Title shown at the top of the page.
const PAGE_TITLE = 'FFD Station Displays — Worker Status';

// Check value prefixes (compared case-insensitively).
const CHECK_OK_PREFIX      = 'reachable';
const CHECK_SKIPPED_PREFIX = 'skipped';


// ============================================================
// STATE DEFINITIONS  --  colors come from shared utils
// ============================================================

const STATE_OK       = 'ok';
const STATE_DEGRADED = 'degraded';
const STATE_DOWN     = 'down';

// rank is used to pick the "worst" state for the page banner.
const STATE_META = {
  ok: {
    label: 'Healthy',
    rank: 0,
    color: STATUS_OK_COLOR,
    bg: STATUS_OK_BG,
    text: STATUS_OK_TEXT,
  },
  degraded: {
    label: 'Degraded',
    rank: 1,
    color: STATUS_DEGRADED_COLOR,
    bg: STATUS_DEGRADED_BG,
    text: STATUS_DEGRADED_TEXT,
  },
  down: {
    label: 'Down',
    rank: 2,
    color: STATUS_DOWN_COLOR,
    bg: STATUS_DOWN_BG,
    text: STATUS_DOWN_TEXT,
  },
};

// Per-check states shown as small dots inside each card.
const CHECK_OK      = 'ok';
const CHECK_SKIPPED = 'skipped';
const CHECK_FAILING = 'failing';

const CHECK_COLORS = {
  ok:      STATUS_OK_COLOR,
  skipped: STATUS_SKIPPED_COLOR,
  failing: STATUS_DOWN_COLOR,
};

// ============================================================
// SMALL HELPERS
// ============================================================

// Escape text for safe insertion into HTML (element text AND
// quoted attribute values).
function escapeHtml(value) {
  var map = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };
  return String(value).replace(/[&<>"']/g, function (ch) {
    return map[ch];
  });
}

// Shorten long text so one bad response cannot flood the page.
function truncate(value, maxChars) {
  var text = String(value);
  if (text.length <= maxChars) {
    return text;
  }
  return text.slice(0, maxChars) + '…';
}

// Turn a response body into one short, readable line for display
// when it could not be parsed (for example a Cloudflare error
// page). Tags are removed and whitespace is collapsed. The result
// is still plain text and is HTML-escaped when rendered.
function makeSnippet(body) {
  if (typeof body !== 'string') {
    return '';
  }
  var text = body
    .slice(0, MAX_BODY_CHARS)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return truncate(text, SNIPPET_CHARS);
}

// Build the public /healthz URL for one Worker in one environment.
function buildTargetUrl(workerName, environment) {
  return (
    'https://' +
    workerName +
    environment.suffix +
    '.' +
    WORKERS_SUBDOMAIN +
    '.workers.dev' +
    HEALTHZ_PATH
  );
}

// Format a Date as Central time, e.g. "Dec 14, 2026, 11:52:03 AM CST".
function formatCentralTime(date) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: DISPLAY_TIME_ZONE,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  }).format(date);
}

// ============================================================
// PARSING AND CLASSIFICATION
// ============================================================

// Turn the plain-text /healthz body into a structured object.
// Never throws. Returns { status, worker, checks[] } where
// status/worker are null when absent and each check is
// { name, value, state }.
function parseHealthz(body) {
  var result = { status: null, worker: null, checks: [] };
  if (typeof body !== 'string') {
    return result;
  }

  var lines = body.slice(0, MAX_BODY_CHARS).split(/\r?\n/);
  var i;
  for (i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    if (line === '') {
      continue;
    }

    // Lines without a colon (e.g. a bare "OK") carry no key/value.
    var colonIndex = line.indexOf(':');
    if (colonIndex < 1) {
      continue;
    }

    var key = line.slice(0, colonIndex).trim();
    var value = line.slice(colonIndex + 1).trim();

    // Ignore anything that does not look like a simple key, such
    // as a URL or free text that happens to contain a colon.
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) {
      continue;
    }

    var keyLower = key.toLowerCase();
    if (keyLower === 'status') {
      result.status = value;
    } else if (keyLower === 'worker') {
      result.worker = value;
    } else {
      var valueLower = value.toLowerCase();
      var checkState = CHECK_FAILING;
      if (valueLower.indexOf(CHECK_OK_PREFIX) === 0) {
        checkState = CHECK_OK;
      } else if (valueLower.indexOf(CHECK_SKIPPED_PREFIX) === 0) {
        checkState = CHECK_SKIPPED;
      }
      result.checks.push({ name: key, value: value, state: checkState });
    }
  }
  return result;
}

// Word a count of checks correctly ("1 check", "2 checks").
function countChecks(count) {
  return count + (count === 1 ? ' check' : ' checks');
}

// Decide the Worker's overall state from a parsed response.
// Returns { state, message } where message explains any
// non-healthy result in one line (empty string when healthy).
function classify(parsed) {
  if (parsed.status === null) {
    return {
      state: STATE_DOWN,
      message: 'Response had no "status:" line, so it could not be read.',
    };
  }

  var statusLower = parsed.status.toLowerCase();
  var failing = parsed.checks.filter(function (c) {
    return c.state === CHECK_FAILING;
  });

  if (statusLower === 'healthy') {
    if (failing.length > 0) {
      return {
        state: STATE_DEGRADED,
        message:
          'Reports healthy, but ' +
          countChecks(failing.length) +
          (failing.length === 1 ? ' is' : ' are') +
          ' failing.',
      };
    }
    return { state: STATE_OK, message: '' };
  }

  if (statusLower === 'degraded') {
    return {
      state: STATE_DEGRADED,
      message:
        failing.length > 0
          ? countChecks(failing.length) + ' failing.'
          : 'Reports degraded with no failing check listed.',
    };
  }

  return {
    state: STATE_DOWN,
    message:
      'Reported status: ' + truncate(parsed.status, MAX_VALUE_DISPLAY_CHARS),
  };
}

// ============================================================
// PROBING  --  one /healthz request, never throws
// ============================================================

// Fetch one Worker's /healthz and return a result object:
// { workerName, envKey, envLabel, url, state, message,
//   httpStatus, ms, checks[] }
async function probeTarget(workerName, environment) {
  var url = buildTargetUrl(workerName, environment);
  var result = {
    workerName: workerName,
    envKey: environment.key,
    envLabel: environment.label,
    url: url,
    state: STATE_DOWN,
    message: '',
    httpStatus: null,
    ms: null,
    checks: [],
  };

  var controller = new AbortController();
  var timer = setTimeout(function () {
    controller.abort();
  }, FETCH_TIMEOUT_MS);
  var startedAt = Date.now();

  try {
    var response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      redirect: 'manual',
      headers: {
        'User-Agent': 'ffd-status-dashboard',
        'Cache-Control': 'no-cache',
        Accept: 'text/plain',
      },
    });

    var bodyText = await response.text();
    result.httpStatus = response.status;
    result.ms = Date.now() - startedAt;

    // A redirect is not a valid health response.
    if (response.status >= 300 && response.status < 400) {
      result.message = 'Unexpected redirect (HTTP ' + response.status + ').';
      return result;
    }

    // The body decides health. The HTTP code is shown for
    // information (a degraded Worker may answer 200 or 503).
    var parsed = parseHealthz(bodyText);
    var verdict = classify(parsed);
    result.state = verdict.state;
    result.message = verdict.message;
    result.checks = parsed.checks;

    // Unreadable body: include the HTTP code and a short preview of
    // what was received (for example a Cloudflare error page) to aid
    // debugging.
    if (parsed.status === null) {
      result.message =
        'Response (HTTP ' +
        response.status +
        ') had no "status:" line, so it could not be read.';
      var snippet = makeSnippet(bodyText);
      if (snippet !== '') {
        result.message += ' Received: ' + snippet;
      }
    }
  } catch (err) {
    result.ms = Date.now() - startedAt;
    if (err && err.name === 'AbortError') {
      result.message =
        'No response within ' + FETCH_TIMEOUT_MS / 1000 + ' seconds.';
    } else {
      result.message =
        'Request failed: ' +
        truncate(err && err.message ? err.message : String(err), 200);
    }
  } finally {
    clearTimeout(timer);
  }

  return result;
}

// Probe every Worker in every environment in parallel.
// Returns an array of result objects in configuration order.
async function probeAll() {
  var targets = [];
  var w;
  var e;
  for (w = 0; w < WORKER_NAMES.length; w++) {
    for (e = 0; e < ENVIRONMENTS.length; e++) {
      targets.push({ name: WORKER_NAMES[w], environment: ENVIRONMENTS[e] });
    }
  }

  // Guard against exceeding the subrequest limit.
  var truncated = false;
  if (targets.length > MAX_SUBREQUESTS) {
    targets = targets.slice(0, MAX_SUBREQUESTS);
    truncated = true;
  }

  var results = await Promise.all(
    targets.map(function (t) {
      return probeTarget(t.name, t.environment);
    })
  );
  return { results: results, truncated: truncated };
}

// ============================================================
// RENDERING
// ============================================================

// Group results by Worker name, preserving configuration order.
function groupByWorker(results) {
  var groups = [];
  var index = {};
  results.forEach(function (r) {
    if (index[r.workerName] === undefined) {
      index[r.workerName] = groups.length;
      groups.push({ name: r.workerName, items: [] });
    }
    groups[index[r.workerName]].items.push(r);
  });
  return groups;
}

// Worst state across a set of results.
function worstState(results) {
  var worst = STATE_OK;
  results.forEach(function (r) {
    if (STATE_META[r.state].rank > STATE_META[worst].rank) {
      worst = r.state;
    }
  });
  return worst;
}

// Page-level banner text from the results.
function bannerText(results) {
  var down = results.filter(function (r) { return r.state === STATE_DOWN; }).length;
  var degraded = results.filter(function (r) { return r.state === STATE_DEGRADED; }).length;
  if (down === 0 && degraded === 0) {
    return 'All ' + results.length + ' endpoints healthy';
  }
  var parts = [];
  if (down > 0) {
    parts.push(down + ' down');
  }
  if (degraded > 0) {
    parts.push(degraded + ' degraded');
  }
  return parts.join(', ') + ' of ' + results.length + ' endpoints';
}

// One small status light. The label next to it carries the
// meaning too, so color is never the only signal.
function renderLight(color) {
  return '<span class="light" style="background:' + color + '"></span>';
}

// Render one environment row inside a Worker card.
function renderEnvironment(r) {
  var meta = STATE_META[r.state];
  var html = '';

  html +=
    '<div class="env" style="border-left-color:' + meta.color +
    ';background:' + meta.bg + '">';

  // Header: light, environment, state label, technical details.
  html += '<div class="env-head">';
  html += renderLight(meta.color);
  html += '<span class="env-name">' + escapeHtml(r.envLabel) + '</span>';
  html +=
    '<span class="env-state" style="color:' + meta.text + '">' +
    escapeHtml(meta.label) + '</span>';

  var details = [];
  if (r.httpStatus !== null) {
    details.push('HTTP ' + r.httpStatus);
  }
  if (r.ms !== null) {
    details.push(r.ms + ' ms');
  }
  // Meta text and the raw link stay together on one line.
  html += '<span class="env-right">';
  html += '<span class="env-meta">' + escapeHtml(details.join(' · ')) + '</span>';
  html +=
    '<a class="env-link" href="' + escapeHtml(r.url) +
    '" rel="noopener noreferrer">raw</a>';
  html += '</span>';
  html += '</div>';

  // Summary message for anything that is not healthy.
  if (r.message !== '') {
    html +=
      '<p class="env-msg" style="color:' + meta.text + '">' +
      escapeHtml(r.message) + '</p>';
  }

  // Individual checks.
  if (r.checks.length > 0) {
    html += '<ul class="checks">';
    r.checks.forEach(function (c) {
      html +=
        '<li class="check check-' + c.state + '">' +
        renderLight(CHECK_COLORS[c.state]) +
        '<span class="check-text">' +
        '<span class="check-name">' + escapeHtml(c.name) + ':</span> ' +
        escapeHtml(truncate(c.value, MAX_VALUE_DISPLAY_CHARS)) +
        '</span></li>';
    });
    html += '</ul>';
  } else if (r.state === STATE_OK) {
    html += '<p class="env-note">No dependency checks reported.</p>';
  }

  html += '</div>';
  return html;
}

// Stylesheet. Built from shared tokens by concatenation.
function buildCss() {
  return (
    ':root{color-scheme:dark}' +
    '*{box-sizing:border-box}' +
    'body{margin:0;padding:20px;background:' + DARK_BG_COLOR +
    ';color:' + TEXT_PRIMARY + ';font-family:' + FONT_STACK + ';line-height:1.4}' +
    'main{max-width:1400px;margin:0 auto}' +
    'h1{margin:0 0 4px;font-size:1.6rem;padding-bottom:8px;border-bottom:3px solid ' + ACCENT_COLOR + '}' +
    '.sub{margin:8px 0 14px;color:' + TEXT_SECONDARY + ';font-size:.9rem}' +
    '.sub a{color:' + TEXT_PRIMARY + '}' +
    '.banner{display:flex;align-items:center;gap:10px;padding:12px 14px;margin-bottom:16px;' +
    'border:1px solid ' + BORDER_STRONG + ';border-left-width:6px;border-radius:6px;font-size:1.15rem;font-weight:700}' +
    '.warn{margin:0 0 14px;padding:10px 12px;border-radius:6px;background:' + STATUS_DEGRADED_BG +
    ';color:' + STATUS_DEGRADED_TEXT + ';border-left:4px solid ' + STATUS_DEGRADED_COLOR + '}' +
    '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(340px,1fr));gap:14px}' +
    '.card{background:' + CARD_BASE + ';border:1px solid ' + BORDER_SUBTLE + ';border-radius:8px;overflow:hidden}' +
    '.card h2{margin:0;padding:10px 14px;font-size:1.05rem;background:' + CARD_HEADER + '}' +
    '.env{margin:10px;padding:8px 10px;border-left:5px solid;border-radius:4px}' +
    '.env-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}' +
    '.env-name{font-weight:700}' +
    '.env-state{font-weight:700;letter-spacing:.02em}' +
    '.env-right{display:inline-flex;align-items:center;gap:8px;margin-left:auto;white-space:nowrap}' +
    '.env-meta{color:' + TEXT_TERTIARY + ';font-size:.8rem}' +
    '.env-link{color:' + TEXT_SECONDARY + ';font-size:.8rem}' +
    '.env-msg{margin:6px 0 2px;font-weight:700;font-size:.9rem}' +
    '.env-note{margin:6px 0 0;color:' + TEXT_TERTIARY + ';font-size:.82rem}' +
    '.checks{list-style:none;margin:6px 0 0;padding:0}' +
    '.check{display:flex;align-items:flex-start;gap:8px;font-size:.85rem;padding:2px 0;color:' + TEXT_SECONDARY + '}' +
    '.check .light{margin-top:5px;width:8px;height:8px}' +
    '.check-failing{color:' + STATUS_DOWN_TEXT + ';font-weight:700}' +
    '.check-name{font-weight:700}' +
    '.light{display:inline-block;flex:0 0 auto;width:14px;height:14px;border-radius:50%}' +
    '.foot{margin-top:18px;color:' + TEXT_TERTIARY + ';font-size:.8rem}'
  );
}

// Build the complete dashboard HTML document.
function renderDashboard(probe, generatedAt) {
  var results = probe.results;
  var overall = worstState(results);
  var overallMeta = STATE_META[overall];
  var groups = groupByWorker(results);

  var html = '<!DOCTYPE html><html lang="en"><head>';
  html += '<meta charset="utf-8">';
  html += '<meta name="viewport" content="width=device-width, initial-scale=1">';
  html += '<meta name="robots" content="noindex, nofollow">';
  html += '<title>' + escapeHtml(PAGE_TITLE) + '</title>';
  html += '<style>' + buildCss() + '</style>';
  html += '</head><body><main>';

  html += '<h1>' + escapeHtml(PAGE_TITLE) + '</h1>';
  html +=
    '<p class="sub">Checked ' + escapeHtml(formatCentralTime(generatedAt)) +
    ' · <a href="/">Refresh</a>' +
    (CACHE_SECONDS > 0
      ? ' · results reused for up to ' + CACHE_SECONDS + ' seconds'
      : '') +
    '</p>';

  html +=
    '<div class="banner" style="border-left-color:' + overallMeta.color +
    ';background:' + overallMeta.bg + ';color:' + overallMeta.text + '">' +
    renderLight(overallMeta.color) +
    '<span>' + escapeHtml(overallMeta.label) + ' — ' +
    escapeHtml(bannerText(results)) + '</span></div>';

  if (probe.truncated) {
    html +=
      '<p class="warn">Too many endpoints are configured for one request ' +
      '(limit ' + MAX_SUBREQUESTS + '); some are not shown. ' +
      'Reduce the list in the configuration block.</p>';
  }

  html += '<div class="grid">';
  groups.forEach(function (group) {
    html += '<section class="card"><h2>' + escapeHtml(group.name) + '</h2>';
    group.items.forEach(function (r) {
      html += renderEnvironment(r);
    });
    html += '</section>';
  });
  html += '</div>';

  html +=
    '<p class="foot">Each light reflects the Worker’s own /healthz ' +
    'page. Gray lines are checks the Worker skipped on purpose.</p>';
  html += '</main></body></html>';
  return html;
}

// ============================================================
// RESPONSE HELPERS
// ============================================================

// Security/privacy headers added to every response.
// X-Frame-Options is deliberately omitted (project rule).
function baseHeaders(contentType) {
  return {
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
  };
}

// Build the dashboard Response (with cache headers when enabled).
async function buildDashboardResponse() {
  var probe = await probeAll();
  var html = renderDashboard(probe, new Date());
  var headers = baseHeaders('text/html; charset=utf-8');
  headers['Cache-Control'] =
    CACHE_SECONDS > 0 ? 'public, max-age=' + CACHE_SECONDS : 'no-store';
  return new Response(html, { status: 200, headers: headers });
}

// Serve the dashboard through the short Workers Cache API cache.
// Cache failures never break the page; they fall back to live.
async function serveDashboard(request, ctx) {
  if (CACHE_SECONDS <= 0 || typeof caches === 'undefined') {
    return buildDashboardResponse();
  }

  // One shared cache entry regardless of query string.
  var cacheUrl = new URL(request.url);
  cacheUrl.search = '';
  cacheUrl.pathname = '/';
  var cacheKey = new Request(cacheUrl.toString(), { method: 'GET' });
  var cache = caches.default;

  try {
    var hit = await cache.match(cacheKey);
    if (hit) {
      return hit;
    }
  } catch (err) {
    // Fall through and build a live response.
  }

  var response = await buildDashboardResponse();
  try {
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
  } catch (err) {
    // Ignore cache write problems.
  }
  return response;
}

// This Worker's own health endpoint (same format as the others).
function serveHealthz() {
  var body = 'status: healthy\nworker: status-dashboard\n';
  var headers = baseHeaders('text/plain; charset=utf-8');
  headers['Cache-Control'] = 'no-store';
  return new Response(body, { status: 200, headers: headers });
}

// robots.txt: ask all crawlers to stay away.
function serveRobots() {
  var headers = baseHeaders('text/plain; charset=utf-8');
  headers['Cache-Control'] = 'public, max-age=86400';
  return new Response('User-agent: *\nDisallow: /\n', {
    status: 200,
    headers: headers,
  });
}

// ============================================================
// WORKER ENTRY POINT
// ============================================================

export default {
  async fetch(request, env, ctx) {
    // Only read-only methods are accepted.
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      var denied = baseHeaders('text/plain; charset=utf-8');
      denied['Allow'] = 'GET, HEAD';
      return new Response('Method not allowed', { status: 405, headers: denied });
    }

    var path = new URL(request.url).pathname;

    if (path === '/') {
      return serveDashboard(request, ctx);
    }
    if (path === HEALTHZ_PATH) {
      return serveHealthz();
    }
    if (path === '/robots.txt') {
      return serveRobots();
    }

    return new Response('Not found', {
      status: 404,
      headers: baseHeaders('text/plain; charset=utf-8'),
    });
  },
};
