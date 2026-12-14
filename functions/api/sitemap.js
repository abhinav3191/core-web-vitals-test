// Cloudflare Pages Function: serves the sitemap reader at /api/sitemap
// (the file path functions/api/sitemap.js sets the route).
// The logic lives in shared/sitemap-core.mjs (also used by Netlify).
import { handleSitemapRequest } from "../../shared/sitemap-core.mjs";

export const onRequestGet = ({ request }) => handleSitemapRequest(request);
