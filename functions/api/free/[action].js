// Cloudflare Pages Function for free runs: /api/free/status, /start and /check.
// The logic lives in shared/free-runs.mjs.
import { handleFreeRuns } from "../../../shared/free-runs.mjs";

export const onRequest = ({ request, env, params }) => handleFreeRuns(request, env, params.action);
