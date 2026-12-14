# Core Web Vitals Test (web app)

Tests Core Web Vitals for many pages at once, in the browser:

- Real-user LCP, INP and CLS from the Chrome UX Report API (when a page has enough traffic)
- A Lighthouse lab test on every page for TBT and the Performance Score (PageSpeed Insights API)
- Lab LCP and CLS for pages without real-user data
- URLs from a list or an XML sitemap (index files and .xml.gz supported)
- Last 10 runs saved in the browser, CSV export and "Copy for Sheets" (with colours)

Each user pastes their own Google API key. It stays in their browser and is sent only to Google's APIs.

The same code runs on **Netlify** and **Cloudflare Pages**. One `git push` to `main` updates both.

| Host | Live address |
| --- | --- |
| Netlify | https://core-web-vitals-test.netlify.app |
| Cloudflare Pages | https://core-web-vitals-test.pages.dev (once connected) |

## Files

| Path | What it is |
| --- | --- |
| `public/` | The site: `index.html`, `styles.css`, `app.js`, logo, favicon |
| `public/_headers` | Security headers, read by both Netlify and Cloudflare |
| `shared/sitemap-core.mjs` | The sitemap reader logic (browsers can't read most sitemaps because of CORS), shared by both hosts |
| `netlify/functions/sitemap.mjs` | Netlify wrapper: serves the reader at `/api/sitemap` |
| `functions/api/sitemap.js` | Cloudflare Pages wrapper: serves the reader at `/api/sitemap` |
| `netlify.toml` | Netlify settings: publish folder and functions folder |

## Deploy

### Netlify (connected to GitHub)

Every push to `main` deploys automatically. On the Free plan each production deploy uses 15 of the 300 monthly credits, so bundle changes into fewer pushes.

Manual deploy, if ever needed (Node.js 18+, from this folder):

```
npx netlify-cli deploy --prod
```

### Cloudflare Pages (first-time setup)

1. Sign in at https://dash.cloudflare.com (free account).
2. **Workers & Pages > Create > Pages > Connect to Git**, authorize GitHub (choose only this repository) and pick `core-web-vitals-test`.
3. Build settings: **Framework preset** None, **Build command** empty, **Build output directory** `public`. Leave the root directory empty.
4. **Save and Deploy**. Cloudflare picks up `functions/` automatically for the sitemap reader.

After that, every push to `main` deploys to Cloudflare too.

## API key

Users need a Google API key with **Chrome UX Report API** and **PageSpeed Insights API** enabled. The "How to get a free key" box on the page walks through it and shows the address of whichever copy is open.

For a key used only with this tool, set its Application restrictions to **Websites** and add the address you use, e.g. `https://core-web-vitals-test.netlify.app/*` and/or `https://core-web-vitals-test.pages.dev/*`. Keys used by the Google Sheets version must stay on **None**, because Apps Script has no website address, so use a separate key for each.

## Limits

- About 8 lab tests run at once, roughly 20 to 30 seconds each: about 100 pages (200 checks) in 10 to 12 minutes.
- The tab must stay open while a run is going. Stop keeps the results collected so far.
- Up to 500 pages from sitemaps per run, and 25,000 PageSpeed tests a day per Google Cloud project.
- Results are stored in that browser only. Use Export CSV or Copy for Sheets to share them.
