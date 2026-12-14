// Netlify Function: serves the sitemap reader at /api/sitemap.
// The logic lives in shared/sitemap-core.mjs (also used by Cloudflare Pages).
import { handleSitemapRequest } from "../../shared/sitemap-core.mjs";

export default (request) => handleSitemapRequest(request);

export const config = { path: "/api/sitemap" };
