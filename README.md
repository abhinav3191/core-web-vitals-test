# Core Web Vitals Test (web app)

Tests Core Web Vitals for many pages at once, in the browser:

- Real-user LCP, INP and CLS from the Chrome UX Report API (when a page has enough traffic)
- A Lighthouse lab test on every page for TBT and the Performance Score (PageSpeed Insights API)
- Lab LCP and CLS for pages without real-user data
- URLs from a list or an XML sitemap (index files and .xml.gz supported)
- Last 10 runs saved in the browser, CSV export and "Copy for Sheets"

Each user pastes their own Google API key. It stays in their browser and is sent only to Google's APIs.

## Files

| Path | What it is |
| --- | --- |
| `public/` | The site: `index.html`, `styles.css`, `app.js`, `favicon.svg` |
| `netlify/functions/sitemap.mjs` | Reads sitemaps server-side (browsers can't, because of CORS). Served at `/api/sitemap`. |
| `netlify.toml` | Publish folder, functions folder and security headers |

## Deploy

The sitemap reader is a Netlify Function, so deploy with the **Netlify CLI** or **Git**. Netlify Drop (drag-and-drop) publishes only the static files: the tool works, but sitemaps won't.

### Option A: Netlify CLI (quickest)

Needs Node.js 18 or newer. In a terminal, from this folder:

```
npx netlify-cli login
npx netlify-cli deploy --prod
```

`login` opens Netlify in your browser to sign in. On the first `deploy`, choose **Create & configure a new site**, pick your team, and give it a name (e.g. `pagespeed-test`). The publish directory comes from `netlify.toml`. The command prints the live URL.

To redeploy after changes, run `npx netlify-cli deploy --prod` again.

### Option B: Git

Push this folder to a GitHub repository, then in Netlify: **Add new site > Import an existing project**, pick the repo, and deploy. Netlify reads `netlify.toml`, so there are no build settings to fill in.

## API key

Users need a Google API key with **Chrome UX Report API** and **PageSpeed Insights API** enabled. The "How to get a free key" box on the page walks through it.

For a key used only with this site, set its Application restrictions to **Websites** and add the site address (e.g. `https://pagespeed-test.netlify.app/*`). Keys used by the Google Sheets version must stay on **None**, because Apps Script has no website address, so use a separate key for each.

## Limits

- About 8 lab tests run at once, roughly 20 to 30 seconds each: about 100 pages (200 checks) in 10 to 12 minutes.
- The tab must stay open while a run is going. Stop keeps the results collected so far.
- Up to 500 pages from sitemaps per run, and 25,000 PageSpeed tests a day per Google Cloud project.
- Results are stored in that browser only. Use Export CSV or Copy for Sheets to share them.
