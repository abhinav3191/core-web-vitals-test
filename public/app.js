"use strict";

/* ===================== CONFIG ===================== */
const METRICS = ["largest_contentful_paint", "interaction_to_next_paint", "cumulative_layout_shift"];
const DEVICES = [
  { crux: "PHONE", psi: "mobile" },
  { crux: "DESKTOP", psi: "desktop" }
];
const CRUX_URL = "https://chromeuxreport.googleapis.com/v1/records:queryRecord";
const PSI_URL = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
const SITEMAP_API = "/api/sitemap";
const FREE_API = "/api/free/";     // free runs on the site's own key (Cloudflare only)
const CRUX_GAP_MS = 450;          // CrUX allows 150 requests/minute
const PSI_PARALLEL = 8;           // lab tests running at the same time
const PSI_TIMEOUT_MS = 120000;
const MAX_SITEMAP_PAGES = 500;
const MAX_SITEMAP_FILES = 50;
const MAX_RUNS_SAVED = 10;

/* ===================== HELPERS ===================== */
const $ = sel => document.querySelector(sel);
// Waits ms; rejects straight away if the run is stopped
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new DOMException("Stopped", "AbortError"));
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(new DOMException("Stopped", "AbortError")); }, { once: true });
});
const store = {
  get(k, fallback) {
    try { const v = localStorage.getItem(k); return v === null ? fallback : JSON.parse(v); }
    catch { return fallback; }
  },
  set(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; }
  },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } }
};

function msg(el, text, kind) {
  el.textContent = text;
  el.classList.toggle("error", kind === "error");
  el.classList.toggle("ok", kind === "ok");
}

function status(value, good, poor) {
  if (value === null || value === undefined || !Number.isFinite(value)) return "n";
  return value <= good ? "g" : "r";   // "needs improvement" and "poor" both show red
}
function scoreStatus(score) {
  if (score === null || score === undefined || !Number.isFinite(score)) return "n";
  return score >= 90 ? "g" : "r";
}

function fmtDate(iso) {
  return new Date(iso).toLocaleString(undefined, { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

function getKey() { return $("#apiKey").value.trim(); }

// "Failed to fetch" means the browser never got a reply (blocked or offline)
const BLOCKED_MSG = "Couldn't reach Google's API (googleapis.com). A browser extension such as an ad or privacy blocker, " +
  "a VPN, or a firewall is probably blocking it. Try an incognito window, or allow googleapis.com in your blocker.";
function friendlyError(e) {
  return e instanceof TypeError && /failed to fetch|networkerror|load failed/i.test(e.message) ? BLOCKED_MSG : e.message;
}

// In-page confirmation box (works in every browser, including in-app browsers
// that block window.confirm). Resolves true for OK, false for Cancel/Escape.
// cancel: null leaves a single button.
function askConfirm({ title, text, ok = "OK", cancel = "Cancel", danger = false }) {
  const modal = $("#confirmModal"), box = modal.querySelector(".modal-box");
  const okBtn = $("#confirmOk"), cancelBtn = $("#confirmCancel");
  const lastFocus = document.activeElement;
  $("#confirmTitle").textContent = title;
  $("#confirmText").textContent = text;
  okBtn.textContent = ok;
  cancelBtn.textContent = cancel || "";
  cancelBtn.hidden = !cancel;
  box.classList.toggle("danger", danger);
  okBtn.classList.toggle("primary", !danger);
  okBtn.classList.toggle("danger-solid", danger);
  modal.hidden = false;
  okBtn.focus();

  return new Promise(resolve => {
    const done = answer => {
      modal.hidden = true;
      okBtn.removeEventListener("click", onOk);
      cancelBtn.removeEventListener("click", onCancel);
      modal.removeEventListener("click", onBackdrop);
      document.removeEventListener("keydown", onKey);
      if (lastFocus && lastFocus.focus) lastFocus.focus();
      resolve(answer);
    };
    const onOk = () => done(true);
    const onCancel = () => done(false);
    const onBackdrop = e => { if (e.target === modal) done(false); };
    const onKey = e => {
      if (e.key === "Escape") { e.preventDefault(); done(false); }
      if (e.key === "Tab") {   // keep focus inside the box
        e.preventDefault();
        (cancel && document.activeElement === okBtn ? cancelBtn : okBtn).focus();
      }
    };
    okBtn.addEventListener("click", onOk);
    cancelBtn.addEventListener("click", onCancel);
    modal.addEventListener("click", onBackdrop);
    document.addEventListener("keydown", onKey);
  });
}

class KeyError extends Error {}
class LimitError extends Error {}   // Google's own limit; the message is Google's
const isDailyLimit = text => /per day|daily/i.test(text);

// Pop-up for a limit that stopped the visitor. offerKey adds a button that leads to the key box.
async function showLimit(title, text, offerKey) {
  const yes = await askConfirm({ title, text, ok: offerKey ? "Add my key" : "OK", cancel: offerKey ? "Close" : null });
  if (!yes || !offerKey) return;
  $("#apiKey").scrollIntoView({ block: "center" });
  $("#apiKey").focus({ preventScroll: true });
}
function showUsedUp() {
  return showLimit("Free runs used up", "You've used your " + free.limit + " free runs.\n\nAdd your own Google API key to keep testing. It's free too.", true);
}
function showGoogleLimit(text, useFree) {
  const daily = isDailyLimit(text);
  return showLimit("Google's limit was reached",
    (daily ? (useFree ? "This site's Google key" : "Your Google API key") + " has used up today's tests. Google resets them at midnight US Pacific time."
      : "Google is getting too many tests right now. Wait a few minutes and try again. If it keeps happening, try again tomorrow.") +
    "\n\nThe test has stopped. Results so far are kept." + (useFree ? " You can also add your own free Google API key." : ""), useFree);
}

async function readError(res) {
  try {
    const j = await res.json();
    return (j.error && j.error.message) || ("HTTP " + res.status);
  } catch { return "HTTP " + res.status; }
}
function isKeyProblem(code, text) {
  return (code === 400 || code === 403) && /api key|api_key|permission|not been used|disabled|blocked|referer/i.test(text);
}

/* ===================== FREE RUNS ===================== */
// {left, limit, resetDays, maxPages, siteKey}, or null when free runs are off
let free = null, freeReady = Promise.resolve();

async function loadFree() {
  try {
    const res = await fetch(FREE_API + "status", { signal: AbortSignal.timeout(8000) });
    const s = res.ok ? await res.json() : null;
    free = s?.enabled ? s : null;
  } catch { free = null; }
  renderFree();
}

function renderFree() {
  const on = !!free, left = free?.left || 0;
  $("#keyOptional").hidden = !left;
  $("#freeNote").hidden = !on;
  if (!on) return;
  $("#freeNote").classList.remove("pending");
  $("#freeText").textContent = left
    ? "No API key? You have " + left + " free " + (left === 1 ? "run" : "runs") + " left, up to " + free.maxPages + " pages each. Leave the key box empty to use one."
    : "You've used your " + free.limit + " free runs. Add your own Google API key to keep testing. It's free too.";
}

function freeCall(action, body, signal) {
  return fetch(FREE_API + action, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
}

// Cloudflare's bot check. Usually invisible; loaded only when a free run starts.
let botWidget = null, botDone = null;
async function botToken(siteKey) {
  if (!window.turnstile) {
    await new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      s.onload = resolve;
      s.onerror = () => { s.remove(); reject(new Error("The bot check couldn't load. Turn off your ad or script blocker for this site, or add your own API key.")); };
      document.head.appendChild(s);
    });
  }
  return new Promise((resolve, reject) => {
    const bad = () => reject(new Error("The bot check didn't finish. Reload the page and try again."));
    botDone = { resolve, bad };
    if (botWidget === null) {
      botWidget = turnstile.render("#botCheck", {
        sitekey: siteKey, execution: "execute", appearance: "interaction-only",
        callback: t => botDone.resolve(t),
        "error-callback": () => { botDone.bad(); return true; },
        "timeout-callback": () => botDone.bad()
      });
    } else turnstile.reset(botWidget);
    turnstile.execute(botWidget);
  });
}

// Uses up one free run; returns the access object the checks run with
async function startFreeRun(urls) {
  const token = free.siteKey ? await botToken(free.siteKey) : null;
  const res = await freeCall("start", { urls, token }, AbortSignal.timeout(30000));
  if (!res.ok) {
    const { code, message } = (await res.json().catch(() => null))?.error || {};
    await loadFree();
    throw Object.assign(new Error(message || "HTTP " + res.status), { code });
  }
  const { run, left } = await res.json();
  free.left = left;
  renderFree();
  return { run };
}

/* ===================== API CALLS ===================== */
// access is {key} for the visitor's own key, or {run} for a free run
let cruxNext = 0;
async function cruxSlot(signal) {
  const now = Date.now();
  const at = Math.max(now, cruxNext);
  cruxNext = at + CRUX_GAP_MS;
  if (at > now) await sleep(at - now, signal);
}

// Real-user data. Returns {kind:"field", lcp, inp, cls} | {kind:"none"} | {kind:"error", message}
async function fetchCrux(url, device, access, signal) {
  let limitText = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    await cruxSlot(signal);
    const res = access.run
      ? await freeCall("check", { run: access.run, url, api: "field", device: device.psi }, signal)
      : await fetch(CRUX_URL + "?key=" + encodeURIComponent(access.key), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url, formFactor: device.crux, metrics: METRICS }),
          signal
        });
    if (res.status === 404) return { kind: "none" };
    if (res.status === 429) {
      limitText = await readError(res);
      if (isDailyLimit(limitText)) break;
      if (attempt < 3) await sleep(10000 * (attempt + 1), signal);
      continue;
    }
    if (!res.ok) {
      const text = await readError(res);
      if (access.run ? res.status === 403 : isKeyProblem(res.status, text)) throw new KeyError(access.run ? text : "Chrome UX Report API: " + text);
      return { kind: "error", message: text };
    }
    const m = (await res.json()).record?.metrics || {};
    const p75 = k => {
      const v = m[k]?.percentiles?.p75;
      const n = v === undefined || v === null ? NaN : Number(v);
      return Number.isFinite(n) ? n : null;
    };
    return { kind: "field", lcp: p75("largest_contentful_paint"), inp: p75("interaction_to_next_paint"), cls: p75("cumulative_layout_shift") };
  }
  throw new LimitError(limitText);
}

// Lighthouse lab test. Returns {lcp, cls, tbt, score} or throws.
async function fetchPsi(url, device, access, signal) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const timeout = AbortSignal.timeout(PSI_TIMEOUT_MS);
    const combined = AbortSignal.any ? AbortSignal.any([signal, timeout]) : signal;
    const res = access.run
      ? await freeCall("check", { run: access.run, url, api: "lab", device: device.psi }, combined)
      : await fetch(PSI_URL + "?" + new URLSearchParams({ url, strategy: device.psi, category: "performance", key: access.key }), { signal: combined });
    if (res.ok) {
      const lh = (await res.json()).lighthouseResult || {};
      const a = lh.audits || {};
      const val = id => (Number.isFinite(a[id]?.numericValue) ? a[id].numericValue : null);
      const perf = lh.categories?.performance?.score;
      return {
        lcp: val("largest-contentful-paint"),
        cls: val("cumulative-layout-shift"),
        tbt: val("total-blocking-time"),
        score: Number.isFinite(perf) ? Math.round(perf * 100) : null
      };
    }
    const text = await readError(res);
    if (access.run ? res.status === 403 : isKeyProblem(res.status, text)) throw new KeyError(access.run ? text : "PageSpeed Insights API: " + text);
    if (res.status === 429 && (attempt > 0 || isDailyLimit(text))) throw new LimitError(text);
    if ((res.status === 429 || res.status >= 500) && attempt === 0) { await sleep(res.status === 429 ? 30000 : 8000, signal); continue; }
    throw new Error(text);
  }
}

// One URL on one device: field data where it exists, lab data for TBT, score and as fallback.
// labOnly skips the field data request, so every metric comes from the lab test.
async function checkOne(url, device, access, signal, labOnly) {
  const field = labOnly ? { kind: "skipped" } : await fetchCrux(url, device, access, signal);
  let lab = null, labError = null;
  try { lab = await fetchPsi(url, device, access, signal); }
  catch (e) {
    if (e instanceof KeyError || e instanceof LimitError || e.name === "AbortError" && signal.aborted) throw e;
    labError = e.name === "TimeoutError" ? "Lab test timed out" : friendlyError(e);
  }

  const r = { source: "none", lcp: null, inp: null, cls: null, tbt: lab?.tbt ?? null, score: lab?.score ?? null, note: "" };
  if (field.kind === "field") {
    Object.assign(r, { source: "field", lcp: field.lcp, inp: field.inp, cls: field.cls });
    if (labError) r.note = "Lab test failed: " + labError;
  } else if (lab) {
    Object.assign(r, { source: "lab", lcp: lab.lcp, cls: lab.cls });
    if (field.kind === "error") r.note = "Real-user data failed: " + field.message;
  } else {
    r.note = (field.kind === "error" ? "Real-user data failed: " + field.message + ". " : field.kind === "none" ? "No real-user data. " : "") +
      "Lab test failed: " + labError;
  }
  return r;
}

/* ===================== SITEMAPS ===================== */
async function readSitemapFile(url) {
  let res;
  try { res = await fetch(SITEMAP_API + "?url=" + encodeURIComponent(url)); }
  catch { throw new Error("Couldn't reach the sitemap reader. Check your connection and try again."); }
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!body) throw new Error("The sitemap reader isn't available here. Paste the page URLs instead.");
  if (!res.ok) throw new Error(body.error || "HTTP " + res.status);
  return body;   // {type: "index"|"urlset", locs: [...]}
}

async function urlsFromSitemaps(text, limit) {
  const queue = text.split(/[\s,]+/).filter(u => /^https?:\/\//i.test(u));
  const urls = [], errors = [];
  let files = 0;
  while (queue.length && urls.length < limit && files < MAX_SITEMAP_FILES) {
    const sm = queue.shift();
    files++;
    try {
      const { type, locs } = await readSitemapFile(sm);
      if (type === "index") queue.push(...locs);
      else for (const l of locs) { if (urls.length >= limit) break; urls.push(l); }
    } catch (e) { errors.push(sm + ": " + e.message); }
  }
  return { urls, errors };
}

function clampLimit() {
  const n = Math.round(Number($("#sitemapLimit").value));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_SITEMAP_PAGES) : 100;
}

function manualUrls() {
  return $("#urlList").value.split(/\s+/).map(s => s.trim()).filter(u => /^https?:\/\/\S+$/i.test(u));
}

/* ===================== RUN HISTORY ===================== */
let runs = store.get("pst_runs", []);
let shownRunId = runs[0]?.id || null;

function saveRuns() {
  // Keep the newest runs; drop older ones if the browser's storage is full
  runs = runs.slice(0, MAX_RUNS_SAVED);
  while (runs.length && !store.set("pst_runs", runs)) runs.pop();
}

function renderRunSelect() {
  const sel = $("#runSelect");
  sel.innerHTML = "";
  if (!runs.length) {
    const o = document.createElement("option");
    o.textContent = "No runs yet";
    sel.appendChild(o);
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  for (const run of runs) {
    const o = document.createElement("option");
    o.value = run.id;
    const tag = !run.finishedAt ? " (running)" : run.stopped ? " (stopped)" : "";
    o.textContent = fmtDate(run.startedAt) + " · " + run.urls.length + " pages" + (run.labOnly ? " · lab only" : "") + tag;
    if (run.id === shownRunId) o.selected = true;
    sel.appendChild(o);
  }
}

/* ===================== RESULTS TABLE ===================== */
function cell(text, cls, extra) {
  const td = document.createElement("td");
  td.textContent = text;
  td.className = cls + (extra ? " " + extra : "");
  return td;
}

// Field / Lab label: where this row's LCP, INP and CLS come from
function sourceCell(r, title) {
  if (r.source === "none") return cell("–", "n");
  const td = cell(SOURCE_LABEL[r.source], "src");
  td.title = title;
  return td;
}

function deviceCells(r, labOnly) {
  if (!r) return ["n", "n", "n", "n", "n", "n"].map(c => cell("–", c));
  const none = r.source === "none";
  const lcp = none ? null : r.lcp, inp = r.source === "field" ? r.inp : null, cls = none ? null : r.cls;
  const title = r.source === "lab" ? (labOnly ? "Lab data (lab data only run)" : "Lab data (no real-user data for this page)") : r.source === "field" ? "Real-user data (CrUX, 28 days)" : "";
  const tds = [
    cell(lcp === null ? "–" : (Math.round(lcp / 100) / 10).toString(), status(lcp, 2500, 4000)),
    cell(inp === null ? "–" : Math.round(inp).toString(), status(inp, 200, 500)),
    cell(cls === null ? "–" : (Math.round(cls * 100) / 100).toString(), status(cls, 0.1, 0.25)),
    cell(r.tbt === null ? "–" : Math.round(r.tbt).toString(), status(r.tbt, 200, 600)),
    cell(r.score === null ? "–" : String(r.score), scoreStatus(r.score), "score")
  ];
  tds.slice(0, 3).forEach(td => { if (title) td.title = title; });
  return [sourceCell(r, title), ...tds];
}

function currentRun() { return runs.find(r => r.id === shownRunId) || null; }

function visibleUrls(run) {
  const q = $("#filter").value.trim().toLowerCase();
  return run.urls.filter(u => run.results[u] && (!q || u.toLowerCase().includes(q)));
}

function renderTable() {
  const tbody = $("#results tbody");
  tbody.innerHTML = "";
  const run = currentRun();
  if (!run) {
    tbody.appendChild(emptyRow("Run a test to see results here."));
    msg($("#resMsg"), "");
    return;
  }
  const urls = visibleUrls(run);
  const tested = run.urls.filter(u => run.results[u]).length;
  for (const u of urls) {
    const tr = document.createElement("tr");
    const td = document.createElement("td");
    td.className = "url";
    const a = document.createElement("a");
    a.href = u; a.textContent = u; a.target = "_blank"; a.rel = "noopener";
    td.appendChild(a);
    const notes = DEVICES.map(d => run.results[u][d.crux]?.note && (d.psi === "mobile" ? "Mobile: " : "Desktop: ") + run.results[u][d.crux].note).filter(Boolean);
    if (notes.length) { const s = document.createElement("span"); s.className = "err"; s.textContent = notes.join(" · "); td.appendChild(s); }
    tr.appendChild(td);
    for (const d of DEVICES) deviceCells(run.results[u][d.crux], run.labOnly).forEach(c => tr.appendChild(c));
    tbody.appendChild(tr);
  }
  if (!urls.length) tbody.appendChild(emptyRow(tested ? "No URLs match the filter." : "Waiting for the first results…"));
  const state = !run.finishedAt ? "Running" : run.stopped ? "Stopped" : "Finished";
  msg($("#resMsg"), state + " · started " + fmtDate(run.startedAt) + " · " + tested + " of " + run.urls.length + " pages tested" +
    (urls.length !== tested ? " · showing " + urls.length : ""));
}

function emptyRow(text) {
  const tr = document.createElement("tr");
  const td = document.createElement("td");
  td.colSpan = 13; td.className = "empty"; td.textContent = text;
  tr.appendChild(td);
  return tr;
}

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; renderTable(); });
}

/* ===================== EXPORT ===================== */
const SOURCE_LABEL = { field: "Field Data", lab: "Lab Data", none: "No data" };

// "2026-12-14 21:30": Excel and Google Sheets read this as a date and time
function exportDate(iso) {
  const d = new Date(iso), p = n => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

// Rows of cells {v: value, c: colour class g/r/n or ""}; first row is the header
function buildExport(run) {
  const head = ["Date & Time", "URL"];
  for (const dev of ["Mobile", "Desktop"]) {
    head.push(dev + " data source", dev + " LCP (s)", dev + " INP (ms)", dev + " CLS", dev + " TBT (ms)", dev + " Performance Score");
  }
  const rows = [head.map(v => ({ v, c: "" }))];
  for (const u of visibleUrls(run)) {
    const row = [{ v: exportDate(run.startedAt), c: "" }, { v: u, c: "" }];
    for (const d of DEVICES) {
      const r = run.results[u][d.crux];
      if (!r) {
        row.push({ v: "Not tested", c: "" }, ...["", "", "", "", ""].map(v => ({ v, c: "n" })));
        continue;
      }
      const none = r.source === "none";
      const lcp = none ? null : r.lcp, inp = r.source === "field" ? r.inp : null, cls = none ? null : r.cls;
      row.push(
        { v: SOURCE_LABEL[r.source] || "No data", c: "" },
        { v: lcp === null ? "" : Math.round(lcp / 100) / 10, c: status(lcp, 2500, 4000) },
        { v: inp === null ? "" : Math.round(inp), c: status(inp, 200, 500) },
        { v: cls === null ? "" : Math.round(cls * 1000) / 1000, c: status(cls, 0.1, 0.25) },
        { v: r.tbt === null ? "" : Math.round(r.tbt), c: status(r.tbt, 200, 600) },
        { v: r.score === null ? "" : r.score, c: scoreStatus(r.score) }
      );
    }
    rows.push(row);
  }
  return rows;
}

function exportRows(run) {
  return buildExport(run).map(row => row.map(cell => cell.v));
}

// HTML table for pasting into Google Sheets / Excel with colours kept
function exportHtml(run) {
  const fill = { g: "#D9EAD3", r: "#F4CCCC", n: "#EFEFEF" };
  const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const [head, ...body] = buildExport(run);
  const th = head.map(c => '<th style="background:#5509F8;color:#FFFFFF;font-weight:bold;font-family:Barlow,Arial,sans-serif;' +
    'border:1px solid #D9D9D9;padding:4px 8px;text-align:center">' + esc(c.v) + "</th>").join("");
  const trs = body.map(row => "<tr>" + row.map((c, i) => {
    const bg = fill[c.c] ? "background:" + fill[c.c] + ";" : "";
    const align = i < 2 ? "left" : "center";
    const bold = i === 7 || i === 13 ? "font-weight:bold;" : "";
    return '<td style="' + bg + bold + "font-family:Barlow,Arial,sans-serif;border:1px solid #D9D9D9;padding:4px 8px;text-align:" +
      align + '">' + esc(c.v) + "</td>";
  }).join("") + "</tr>").join("");
  return "<table><thead><tr>" + th + "</tr></thead><tbody>" + trs + "</tbody></table>";
}

function toCsv(rows) {
  return rows.map(r => r.map(v => {
    const s = String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }).join(",")).join("\r\n");
}

/* ===================== CASE-STUDY POPUP ===================== */
// Shows once per run: only after 6 s, and only while more than 45 s are left.
const TOAST_DELAY_MS = 6000;
const TOAST_MIN_LEFT_MS = 45000;
const toast = { runId: null, dismissed: false, shown: false };

function toastReset(runId) { Object.assign(toast, { runId, dismissed: false, shown: false }); hideToast(); }
function showToast() { $("#caseToast").hidden = false; toast.shown = true; }
function hideToast() { $("#caseToast").hidden = true; }
function maybeShowToast(elapsedMs, leftMs) {
  if (toast.shown || toast.dismissed) return;
  if (elapsedMs >= TOAST_DELAY_MS && leftMs > TOAST_MIN_LEFT_MS) showToast();
}

/* ===================== RUN CONTROL ===================== */
let stopController = null;

function setBusy(busy) {
  $("#runBtn").disabled = busy;
  $("#stopBtn").disabled = !busy;
  $("#checkSitemap").disabled = busy;
  $("#labOnly").disabled = busy;
  $("#deleteRun").disabled = busy;
}

function estimateMinutes(checks) {
  return Math.max(1, Math.round((checks * 25 / PSI_PARALLEL) / 60));
}

async function startRun() {
  const key = getKey();
  const runMsg = $("#runMsg");
  if (!key) await freeReady;
  const useFree = !key && free?.left > 0;
  if (!key && !useFree) {
    msg(runMsg, free ? "You've used your free runs. Add your own Google API key in step 1 to keep testing." : "Add your Google API key in step 1 first.", "error");
    if (free) await showUsedUp();
    else $("#apiKey").focus();
    return;
  }
  persistInputs();
  const labOnly = $("#labOnly").checked;

  setBusy(true);
  msg(runMsg, "Collecting URLs…");
  let urls = manualUrls();
  const maps = $("#sitemapList").value.trim();
  if (maps) {
    const found = await urlsFromSitemaps(maps, clampLimit());
    urls = urls.concat(found.urls);
    if (found.errors.length) msg($("#sitemapMsg"), "Couldn't read: " + found.errors.join(" | "), "error");
  }
  urls = [...new Set(urls)];
  if (!urls.length) {
    msg(runMsg, "No URLs to test. Add URLs in step 2, or a sitemap that can be read.", "error");
    setBusy(false);
    return;
  }

  const total = urls.length;
  if (useFree) urls = urls.slice(0, free.maxPages);
  const checks = urls.length * 2;
  const go = await askConfirm({
    title: "Run speed test?",
    text: urls.length + " pages will be tested on mobile and desktop (" + checks + " checks)" +
      (labOnly ? ", using lab data only" : "") + ".\n\n" +
      "This takes about " + estimateMinutes(checks) + (estimateMinutes(checks) === 1 ? " minute" : " minutes") +
      ". Keep this tab open while it runs." +
      (useFree ? "\n\nThis uses 1 of your " + free.left + " free " + (free.left === 1 ? "run" : "runs") + "." : "") +
      (total > urls.length ? " Free runs cover " + free.maxPages + " pages, so only the first " + free.maxPages + " of your " + total +
        " will be tested. Add your own API key to test them all." : ""),
    ok: "Start test"
  });
  if (!go) {
    msg(runMsg, "Cancelled.");
    setBusy(false);
    return;
  }

  let access = { key };
  if (useFree) {
    msg(runMsg, "Starting your free run…");
    try { access = await startFreeRun(urls); }
    catch (e) {
      msg(runMsg, e.name === "TimeoutError" || e instanceof TypeError ? "Couldn't start the free run. Check your connection and try again." : e.message, "error");
      setBusy(false);
      if (e.code === "used_up" && free) await showUsedUp();
      if (e.code === "site_busy") await showLimit("Today's free tests are all used", "Every free test for today has been used by visitors to this site. This didn't use one of your free runs.\n\nTry again tomorrow, or add your own Google API key to test now. It's free too.", true);
      return;
    }
  }

  const run = { id: Date.now().toString(36), startedAt: new Date().toISOString(), finishedAt: null, stopped: false, labOnly, urls, results: {} };
  runs.unshift(run);
  shownRunId = run.id;
  saveRuns();
  renderRunSelect();
  renderTable();

  stopController = new AbortController();
  const signal = stopController.signal;
  const items = urls.flatMap(u => DEVICES.map(d => ({ u, d })));
  let next = 0, done = 0, keyProblem = null, googleLimit = null;
  const t0 = Date.now();

  // Time left in ms: a first estimate until checks finish, then measured speed
  const leftMs = () => done
    ? (Date.now() - t0) / done * (items.length - done)
    : items.length * 25000 / PSI_PARALLEL;

  const progress = () => {
    $("#bar").style.width = (100 * done / items.length).toFixed(1) + "%";
    const left = Math.max(1, Math.round(leftMs() / 60000));
    msg(runMsg, done + " of " + items.length + " checks done · about " + left + " min left");
    maybeShowToast(Date.now() - t0, leftMs());
  };
  toastReset(run.id);
  const toastTimer = setTimeout(() => maybeShowToast(Date.now() - t0, leftMs()), TOAST_DELAY_MS);
  progress();

  async function worker() {
    while (!signal.aborted && next < items.length) {
      const { u, d } = items[next++];
      try {
        const r = await checkOne(u, d, access, signal, labOnly);
        if (signal.aborted) return;          // stopped while this check ran: discard it
        (run.results[u] ||= {})[d.crux] = r;
        done++;
        saveRuns();
        progress();
        scheduleRender();
      } catch (e) {
        if (e instanceof KeyError) { keyProblem = e.message; stopController.abort(); return; }
        if (e instanceof LimitError && !signal.aborted) { googleLimit = e.message || "Limit reached"; stopController.abort(); return; }
        if (signal.aborted) return;
        (run.results[u] ||= {})[d.crux] = { source: "none", lcp: null, inp: null, cls: null, tbt: null, score: null, note: friendlyError(e) };
        done++;
        progress();
        scheduleRender();
      }
    }
  }

  await Promise.all(Array.from({ length: PSI_PARALLEL }, worker));
  clearTimeout(toastTimer);
  hideToast();

  run.finishedAt = new Date().toISOString();
  run.stopped = done < items.length;
  saveRuns();
  renderRunSelect();
  renderTable();
  setBusy(false);
  stopController = null;

  if (keyProblem) msg(runMsg, (useFree ? "Stopped. " : "Stopped: there's a problem with the API key. ") + keyProblem, "error");
  else if (googleLimit) {
    msg(runMsg, "Stopped after " + done + " of " + items.length + " checks: Google's limit was reached. Results so far are kept.", "error");
    await showGoogleLimit(googleLimit, useFree);
  }
  else if (run.stopped) msg(runMsg, "Stopped after " + done + " of " + items.length + " checks. Results so far are kept.");
  else msg(runMsg, "Finished: " + items.length + " checks in " + Math.max(1, Math.round((Date.now() - t0) / 60000)) + " min.", "ok");
}

function stopRun() {
  if (stopController) {
    stopController.abort();
    msg($("#runMsg"), "Stopping… checks already running are discarded.");
  }
}

/* ===================== INPUTS ===================== */
function persistInputs() {
  store.set("pst_inputs", { urls: $("#urlList").value, maps: $("#sitemapList").value, limit: $("#sitemapLimit").value });
  if ($("#rememberKey").checked) store.set("pst_key", getKey()); else store.del("pst_key");
}

function restoreInputs() {
  const inp = store.get("pst_inputs", null);
  if (inp) { $("#urlList").value = inp.urls || ""; $("#sitemapList").value = inp.maps || ""; $("#sitemapLimit").value = inp.limit || 100; }
  const key = store.get("pst_key", "");
  $("#apiKey").value = key || "";
  $("#rememberKey").checked = store.get("pst_remember", true);
  $("#labOnly").checked = false;   // every visit starts with field + lab data
}

/* ===================== WIRING ===================== */
function init() {
  // Key setup steps show the address this copy of the site is served from
  // (Cloudflare Pages), for the key's Websites restriction.
  if (/^https?:$/.test(location.protocol)) $("#siteAddress").textContent = location.origin + "/*";
  restoreInputs();
  freeReady = loadFree();
  renderRunSelect();
  renderTable();

  $("#toggleKey").addEventListener("click", () => {
    const k = $("#apiKey");
    const show = k.type === "password";
    k.type = show ? "text" : "password";
    $("#toggleKey").textContent = show ? "Hide" : "Show";
  });
  $("#apiKey").addEventListener("change", persistInputs);
  $("#rememberKey").addEventListener("change", () => { store.set("pst_remember", $("#rememberKey").checked); persistInputs(); });
  ["#urlList", "#sitemapList", "#sitemapLimit"].forEach(s => $(s).addEventListener("change", persistInputs));

  $("#testKey").addEventListener("click", async () => {
    const key = getKey(), out = $("#keyMsg");
    if (!key) { msg(out, "Paste a key first.", "error"); return; }
    persistInputs();
    msg(out, "Testing…");
    try {
      const sig = new AbortController().signal;
      await fetchCrux("https://www.google.com/", DEVICES[0], { key }, sig);
      msg(out, "Chrome UX Report API works. Checking PageSpeed Insights…");
      await fetchPsi("https://www.google.com/", DEVICES[0], { key }, sig);
      msg(out, "Key works with both APIs.", "ok");
    } catch (e) {
      msg(out, (e instanceof KeyError ? "" : "Test failed: ") + friendlyError(e), "error");
    }
  });

  $("#checkSitemap").addEventListener("click", async () => {
    const text = $("#sitemapList").value.trim(), out = $("#sitemapMsg");
    if (!text) { msg(out, "Paste a sitemap URL first.", "error"); return; }
    persistInputs();
    msg(out, "Reading sitemap…");
    const { urls, errors } = await urlsFromSitemaps(text, clampLimit());
    if (!urls.length) { msg(out, "No page URLs found. " + errors.join(" | "), "error"); return; }
    msg(out, "Found " + urls.length + " pages (limit " + clampLimit() + "). First: " + urls.slice(0, 3).join(", ") +
      (errors.length ? " | Problems: " + errors.join(" | ") : ""), errors.length ? "error" : "ok");
  });

  $("#runBtn").addEventListener("click", startRun);
  $("#caseClose").addEventListener("click", () => { toast.dismissed = true; hideToast(); });
  $("#caseLink").addEventListener("click", () => { toast.dismissed = true; setTimeout(hideToast, 300); });
  $("#stopBtn").addEventListener("click", stopRun);

  $("#runSelect").addEventListener("change", e => { shownRunId = e.target.value; renderTable(); });
  $("#filter").addEventListener("input", scheduleRender);

  $("#csvBtn").addEventListener("click", () => {
    const run = currentRun();
    if (!run) return;
    const blob = new Blob(["﻿" + toCsv(exportRows(run))], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    const stamp = run.startedAt.slice(0, 16).replace(/[-:T]/g, "");
    a.href = URL.createObjectURL(blob);
    a.download = "pagespeed-" + stamp + ".csv";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });

  $("#copyBtn").addEventListener("click", async () => {
    const run = currentRun();
    if (!run) return;
    const tsv = exportRows(run).map(r => r.join("\t")).join("\n");
    try {
      // Rich copy: Google Sheets and Excel keep the header and cell colours
      if (window.ClipboardItem && navigator.clipboard.write) {
        await navigator.clipboard.write([new ClipboardItem({
          "text/html": new Blob([exportHtml(run)], { type: "text/html" }),
          "text/plain": new Blob([tsv], { type: "text/plain" })
        })]);
      } else {
        await navigator.clipboard.writeText(tsv);
      }
      msg($("#resMsg"), "Copied with colours. Paste into Google Sheets or Excel with Ctrl + V.", "ok");
    } catch {
      try { await navigator.clipboard.writeText(tsv); msg($("#resMsg"), "Copied. Paste into Google Sheets with Ctrl + V.", "ok"); }
      catch { msg($("#resMsg"), "Couldn't copy. Use Export CSV instead.", "error"); }
    }
  });

  $("#deleteRun").addEventListener("click", async () => {
    const run = currentRun();
    if (!run) return;
    const yes = await askConfirm({
      title: "Delete this run?",
      text: "The run from " + fmtDate(run.startedAt) + " (" + run.urls.length + " pages) will be removed from this device. This can't be undone.",
      ok: "Delete run",
      danger: true
    });
    if (!yes) return;
    runs = runs.filter(r => r.id !== run.id);
    shownRunId = runs[0]?.id || null;
    saveRuns();
    renderRunSelect();
    renderTable();
  });

  window.addEventListener("beforeunload", e => {
    if (stopController) { e.preventDefault(); e.returnValue = ""; }
  });

  // A run left "running" from a closed tab is marked as stopped
  let fixed = false;
  for (const r of runs) if (!r.finishedAt) { r.finishedAt = r.startedAt; r.stopped = true; fixed = true; }
  if (fixed) { saveRuns(); renderRunSelect(); renderTable(); }
}

init();
