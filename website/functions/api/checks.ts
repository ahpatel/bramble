// GET /api/checks: the latest result of each public check, for bramble.sh/transparency. Read here
// rather than in the browser, so a visitor's address reaches no one but this site.
import { edgeCached } from "./_cache";
import { readChecks } from "./_checks";
import { githubHeaders, json, type PagesContext, REPO } from "./_github";

/** Hourly checks are worth showing within a quarter hour; four calls a refresh keeps an
 * unauthenticated client well inside GitHub's limit. */
const FRESH_MS = 15 * 60 * 1000;

export const onRequest = async (context: PagesContext): Promise<Response> => {
	const headers = githubHeaders(context.env);
	const get = async (path: string): Promise<unknown> => {
		const response = await fetch(`https://api.github.com/repos/${REPO}${path}`, { headers });
		if (response.status === 404) return null;
		if (!response.ok) throw new Error(`github ${response.status}`);
		return response.json();
	};
	const checks = await edgeCached(context.env, "checks-v1", () => readChecks(get), FRESH_MS);
	if (!checks) return json({ error: "unavailable" }, 503, "no-store");
	return json({ checks }, 200, "public, max-age=300");
};
