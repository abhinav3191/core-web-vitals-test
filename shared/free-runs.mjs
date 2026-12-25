// Free runs: lets visitors without a Google API key test a few pages with the
// site's own key. The key is a Cloudflare secret and never reaches the browser.
//
// Cloudflare settings (Settings > Variables and secrets / Bindings):
//   GOOGLE_API_KEY         secret, required
//   DB                     D1 database binding, required (tables are created on first use)
//   TURNSTILE_SITE_KEY     optional bot check, needs both
//   TURNSTILE_SECRET_KEY   secret
// Without the key or the database, free runs are simply off.

export const LIMITS = {
  runsPerVisitor: 10,
  resetDays: 30,             // a visitor's count starts again after this long
  pagesPerRun: 10,
  siteTestsPerDay: 4000      // lab tests a day for all visitors (Google allows about 25,000)
};
const RUN_LIFETIME_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_BODY = 40000, MAX_URL = 2048;
const CRUX_URL = "https://chromeuxreport.googleapis.com/v1/records:queryRecord";
const PSI_URL = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
const TURNSTILE_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const METRICS = ["largest_contentful_paint", "interaction_to_next_paint", "cumulative_layout_shift"];
const DEVICES = { mobile: "PHONE", desktop: "DESKTOP" };

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}
// Same shape as Google's errors, so the page reads both the same way
const fail = (status, code, message) => json(status, { error: { code, message } });

async function hmac(secret, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
  return [...sig].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 40);
}

// An IPv6 connection owns a whole /64 block, so count the block, not the address
export function ipGroup(ip) {
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.toLowerCase().split("::");
  let parts = head ? head.split(":") : [];
  if (tail !== undefined) {
    const end = tail ? tail.split(":") : [];
    parts = [...parts, ...Array(Math.max(0, 8 - parts.length - end.length)).fill("0"), ...end];
  }
  return parts.slice(0, 4).map(p => p.replace(/^0+(?=.)/, "")).join(":");
}

// Only a scrambled form of the IP address is stored
async function visitorId(request, env) {
  const ip = request.headers.get("cf-connecting-ip");
  return ip ? hmac(env.GOOGLE_API_KEY, "visitor:" + ipGroup(ip)) : null;
}
const urlId = (env, run, url) => hmac(env.GOOGLE_API_KEY, "url:" + run + ":" + url);

let schemaReady = null;
function ensureSchema(db) {
  schemaReady ||= db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS free_visitors (visitor TEXT PRIMARY KEY, runs INTEGER NOT NULL, since INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS free_days (day TEXT PRIMARY KEY, tests INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS free_runs (id TEXT PRIMARY KEY, urls TEXT NOT NULL, created INTEGER NOT NULL, " +
      "lab_left INTEGER NOT NULL, field_left INTEGER NOT NULL)")
  ]).catch(e => { schemaReady = null; throw e; });
  return schemaReady;
}

function isPageUrl(u) {
  if (typeof u !== "string" || u.length > MAX_URL) return false;
  try { return /^https?:$/.test(new URL(u).protocol); } catch { return false; }
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) return null;
  try { const b = JSON.parse(text); return b && typeof b === "object" ? b : null; } catch { return null; }
}

/* ===================== STATUS ===================== */
async function status(request, env) {
  const id = await visitorId(request, env);
  if (!id) return json(200, { enabled: false });
  const row = await env.DB.prepare("SELECT runs, since FROM free_visitors WHERE visitor = ?").bind(id).first();
  const used = row && row.since > Date.now() - LIMITS.resetDays * DAY_MS ? row.runs : 0;
  return json(200, {
    enabled: true,
    left: Math.max(0, LIMITS.runsPerVisitor - used),
    limit: LIMITS.runsPerVisitor,
    resetDays: LIMITS.resetDays,
    maxPages: LIMITS.pagesPerRun,
    siteKey: env.TURNSTILE_SITE_KEY || null
  });
}

/* ===================== START ===================== */
async function passesBotCheck(env, token, ip) {
  if (!env.TURNSTILE_SECRET_KEY) return true;
  if (typeof token !== "string" || !token || token.length > 2048) return false;
  const res = await fetch(TURNSTILE_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token, remoteip: ip })
  });
  return res.ok && (await res.json()).success === true;
}

async function start(request, env) {
  const body = await readBody(request);
  const urls = Array.isArray(body?.urls) ? [...new Set(body.urls)] : [];
  if (!urls.length || !urls.every(isPageUrl)) return fail(400, "bad_request", "One of the page URLs isn't valid. Check the list and try again.");
  if (urls.length > LIMITS.pagesPerRun) return fail(400, "too_many_pages", "Free runs cover up to " + LIMITS.pagesPerRun + " pages.");
  const id = await visitorId(request, env);
  if (!id) return fail(400, "bad_request", "Free runs aren't available on this connection.");
  if (!await passesBotCheck(env, body.token, request.headers.get("cf-connecting-ip"))) {
    return fail(403, "bot_check", "The bot check didn't pass. Reload the page and try again.");
  }

  const now = Date.now(), cutoff = now - LIMITS.resetDays * DAY_MS;
  const day = new Date(now).toISOString().slice(0, 10);
  const tests = urls.length * 2;

  // Each count and its limit check are one statement, so parallel requests can't slip past
  const visitor = await env.DB.prepare(
    "INSERT INTO free_visitors (visitor, runs, since) VALUES (?1, 1, ?2) ON CONFLICT (visitor) DO UPDATE SET " +
    "runs = CASE WHEN since <= ?3 THEN 1 ELSE runs + 1 END, since = CASE WHEN since <= ?3 THEN ?2 ELSE since END " +
    "WHERE runs < ?4 OR since <= ?3 RETURNING runs"
  ).bind(id, now, cutoff, LIMITS.runsPerVisitor).first();
  if (!visitor) return fail(429, "used_up", "You've used your " + LIMITS.runsPerVisitor + " free runs. Add your own free Google API key to keep testing.");

  const today = await env.DB.prepare(
    "INSERT INTO free_days (day, tests) VALUES (?1, ?2) ON CONFLICT (day) DO UPDATE SET tests = tests + ?2 " +
    "WHERE tests + ?2 <= ?3 RETURNING tests"
  ).bind(day, tests, LIMITS.siteTestsPerDay).first();
  if (!today) {
    await env.DB.prepare("UPDATE free_visitors SET runs = runs - 1 WHERE visitor = ? AND runs > 0").bind(id).run();
    return fail(503, "site_busy", "Today's free runs for this site are all used. Try again tomorrow, or add your own free Google API key.");
  }

  const run = crypto.randomUUID();
  const ids = await Promise.all(urls.map(u => urlId(env, run, u)));
  await env.DB.batch([
    // Room for the page's own retries: 2 tries per lab test, 4 per field lookup
    env.DB.prepare("INSERT INTO free_runs (id, urls, created, lab_left, field_left) VALUES (?, ?, ?, ?, ?)")
      .bind(run, JSON.stringify(ids), now, tests * 2, tests * 4),
    env.DB.prepare("DELETE FROM free_runs WHERE created < ?").bind(now - RUN_LIFETIME_MS),
    env.DB.prepare("DELETE FROM free_visitors WHERE since <= ?").bind(cutoff),
    env.DB.prepare("DELETE FROM free_days WHERE day < ?").bind(new Date(now - 7 * DAY_MS).toISOString().slice(0, 10))
  ]);
  return json(200, { run, left: LIMITS.runsPerVisitor - visitor.runs });
}

/* ===================== CHECK ===================== */
// One Google request for a page that belongs to a started run
async function check(request, env) {
  const body = await readBody(request);
  const { run, url, api, device } = body || {};
  if (typeof run !== "string" || run.length > 64 || !isPageUrl(url) || !["lab", "field"].includes(api) || !Object.hasOwn(DEVICES, device)) {
    return fail(400, "bad_request", "That request isn't valid.");
  }
  const column = api === "lab" ? "lab_left" : "field_left";
  const row = await env.DB.prepare(
    `UPDATE free_runs SET ${column} = ${column} - 1 WHERE id = ? AND created > ? AND ${column} > 0 ` +
    "AND instr(urls, ?) > 0 RETURNING id"
  ).bind(run, Date.now() - RUN_LIFETIME_MS, '"' + await urlId(env, run, url) + '"').first();
  if (!row) return fail(403, "run_over", "This free run has ended. Start a new one.");

  const key = env.GOOGLE_API_KEY;
  const res = api === "lab"
    ? await fetch(PSI_URL + "?" + new URLSearchParams({ url, strategy: device, category: "performance", key }))
    : await fetch(CRUX_URL + "?key=" + encodeURIComponent(key), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url, formFactor: DEVICES[device], metrics: METRICS })
      });

  if (res.ok) {
    return new Response(res.body, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
  }
  if (res.status === 404 && api === "field") return fail(404, "no_data", "No field data.");
  let text = "";
  try { text = String((await res.json()).error?.message || ""); } catch { /* not JSON */ }
  if (res.status === 401 || res.status === 403 || (res.status === 400 && /api.?key/i.test(text))) {
    console.error("Google refused the site's key:", res.status, text);   // Cloudflare log only
    return fail(403, "site_key", "Free runs have a setup problem right now. Add your own free Google API key to keep testing.");
  }
  if (res.status === 429) return fail(429, "busy", /per day|daily/i.test(text) ? "Google's daily limit was reached. Try again tomorrow." : "Google's limit was reached. Try again in a minute.");
  // Lighthouse's own message explains why a page failed; never pass on anything holding the key
  const safe = text && !text.includes(key) ? text.slice(0, 300) : "Google returned an error (HTTP " + res.status + ").";
  return fail(res.status >= 500 ? 502 : 400, "google", safe);
}

/* ===================== ROUTER ===================== */
export async function handleFreeRuns(request, env, action) {
  const post = action === "start" || action === "check";
  if (!post && action !== "status") return fail(404, "not_found", "Not found.");
  if (request.method !== (post ? "POST" : "GET")) return fail(405, "method", "Method not allowed.");

  // A half-configured bot check turns free runs off rather than leaving them open
  const ready = env.GOOGLE_API_KEY && env.DB && !env.TURNSTILE_SITE_KEY === !env.TURNSTILE_SECRET_KEY;
  if (!ready) return post ? fail(503, "off", "Free runs aren't available. Add your own free Google API key.") : json(200, { enabled: false });

  // Only this site's own pages may use the endpoints from a browser
  if (post && request.headers.get("origin") !== new URL(request.url).origin) return fail(403, "origin", "Not allowed.");

  try {
    await ensureSchema(env.DB);
    return await ({ status, start, check })[action](request, env);
  } catch (e) {
    console.error("free runs:", e?.message);
    return post ? fail(502, "server", "Free runs hit a problem. Try again, or add your own free Google API key.") : json(200, { enabled: false });
  }
}
