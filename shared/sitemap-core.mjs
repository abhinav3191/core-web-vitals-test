// Sitemap reader shared by the Netlify Function and the Cloudflare Pages Function.
// Uses only web-standard APIs (fetch, DecompressionStream, TextDecoder) so it runs
// on both platforms. It reads an XML sitemap or sitemap index (plain or .gz) and
// returns only the list of <loc> URLs, never the raw page, so it can't be used as
// a general-purpose proxy.

const MAX_BYTES = 30 * 1024 * 1024;        // compressed or plain download
const MAX_UNZIPPED = 100 * 1024 * 1024;
const MAX_LOCS = 50000;                     // sitemap protocol limit per file
const MAX_REDIRECTS = 3;
const BLOCKED_HOSTS = [
  /^localhost$/i, /\.localhost$/i, /\.local$/i, /\.internal$/i,
  /^127\./, /^10\./, /^192\.168\./, /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./, /^0\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./
];

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

function checkTarget(raw) {
  let u;
  try { u = new URL(raw); } catch { return { error: "That isn't a valid URL." }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { error: "Only http and https sitemap URLs are allowed." };
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host.includes(":") || BLOCKED_HOSTS.some(re => re.test(host))) return { error: "That address isn't allowed." };
  return { url: u };
}

function decode(s) {
  return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim();
}

export function extractLocs(text) {
  const locs = [];
  const re = /<loc>\s*(?:<!\[CDATA\[)?\s*([\s\S]*?)\s*(?:\]\]>)?\s*<\/loc>/gi;
  let m;
  while ((m = re.exec(text)) && locs.length < MAX_LOCS) locs.push(decode(m[1]));
  return locs;
}

// Unzips a .gz body, stopping if it grows past MAX_UNZIPPED
async function gunzip(bytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_UNZIPPED) { await reader.cancel(); throw new Error("too large"); }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.length; }
  return out;
}

export async function handleSitemapRequest(request) {
  const raw = new URL(request.url).searchParams.get("url") || "";
  let target = checkTarget(raw);
  if (target.error) return json(400, { error: target.error });

  // Follow redirects by hand so every hop is checked
  let res;
  for (let hop = 0; ; hop++) {
    try {
      res = await fetch(target.url, {
        redirect: "manual",
        signal: AbortSignal.timeout(20000),
        headers: { "user-agent": "PageSpeedTest-SitemapReader/1.0", accept: "application/xml,text/xml;q=0.9,*/*;q=0.5" }
      });
    } catch (e) {
      return json(502, { error: "Couldn't reach the sitemap (" + (e.name === "TimeoutError" ? "timed out" : e.message) + ")." });
    }
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      if (hop >= MAX_REDIRECTS) return json(502, { error: "Too many redirects." });
      target = checkTarget(new URL(location, target.url).href);
      if (target.error) return json(400, { error: "Redirected to an address that isn't allowed." });
      continue;
    }
    break;
  }
  if (!res.ok) return json(502, { error: "The site answered HTTP " + res.status + "." });

  const len = Number(res.headers.get("content-length") || 0);
  if (len > MAX_BYTES) return json(413, { error: "The sitemap file is too large." });
  let bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_BYTES) return json(413, { error: "The sitemap file is too large." });

  try {
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = await gunzip(bytes);
  } catch {
    return json(422, { error: "Couldn't unpack the .gz file." });
  }
  const text = new TextDecoder("utf-8").decode(bytes);

  const isIndex = /<sitemapindex[\s>]/i.test(text);
  const isUrlset = /<urlset[\s>]/i.test(text);
  if (!isIndex && !isUrlset) return json(422, { error: "That URL doesn't look like an XML sitemap." });

  return json(200, { type: isIndex ? "index" : "urlset", locs: extractLocs(text) });
}
