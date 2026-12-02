// The public checks bramble.sh/transparency shows, read from the runs of two workflows: the daily
// rebuild of every release (verify-releases.yml) and the hourly check of the hosted services
// (service-watch.yml). Underscore-prefixed, so Pages treats this as a module rather than a route.

export type CheckId =
	| "chromium"
	| "firefox"
	| "android"
	| "desktop-amd64"
	| "desktop-arm64"
	| "sigsum"
	| "mailbox"
	| "relay";

/** Each check is one job of a workflow, known by the job's name. */
export const CHECKS: { id: CheckId; workflow: string; job: string }[] = [
	{ id: "chromium", workflow: "verify-releases.yml", job: "Rebuild chromium" },
	{ id: "firefox", workflow: "verify-releases.yml", job: "Rebuild firefox" },
	{ id: "android", workflow: "verify-releases.yml", job: "Rebuild android" },
	{ id: "desktop-amd64", workflow: "verify-releases.yml", job: "Rebuild desktop (Linux amd64)" },
	{ id: "desktop-arm64", workflow: "verify-releases.yml", job: "Rebuild desktop (Linux arm64)" },
	{ id: "sigsum", workflow: "verify-releases.yml", job: "Monitor the Sigsum logs" },
	{ id: "mailbox", workflow: "service-watch.yml", job: "Check the hosted mailbox" },
	{ id: "relay", workflow: "service-watch.yml", job: "Check the hosted relay" },
];

/** `none`: the check has no finished run yet. */
export type Check = { id: CheckId; status: "pass" | "fail" | "none"; at?: string; url?: string };

type Job = {
	name?: string;
	conclusion?: string | null;
	completed_at?: string | null;
	html_url?: string;
};

/** Runs read per workflow before giving up on a check, newest first. A cancelled or skipped job
 * says nothing, so an older run answers for it. */
const RUNS = 5;

/** `get` answers a path under the repository's API with its JSON, or null for a 404 (a workflow
 * that isn't on main yet). */
export async function readChecks(get: (path: string) => Promise<unknown>): Promise<Check[]> {
	const found = new Map<CheckId, Check>();
	for (const workflow of new Set(CHECKS.map((c) => c.workflow))) {
		const wanted = CHECKS.filter((c) => c.workflow === workflow);
		const runs = (await get(
			`/actions/workflows/${workflow}/runs?branch=main&status=completed&per_page=${RUNS}`,
		)) as { workflow_runs?: { id: number }[] } | null;
		for (const run of runs?.workflow_runs ?? []) {
			if (wanted.every((c) => found.has(c.id))) break;
			const { jobs = [] } = ((await get(`/actions/runs/${run.id}/jobs?per_page=100`)) ?? {}) as {
				jobs?: Job[];
			};
			for (const check of wanted) {
				if (found.has(check.id)) continue;
				const job = jobs.find(
					(j) =>
						j.name === check.job &&
						(j.conclusion === "success" ||
							j.conclusion === "failure" ||
							j.conclusion === "timed_out"),
				);
				if (job)
					found.set(check.id, {
						id: check.id,
						status: job.conclusion === "success" ? "pass" : "fail",
						at: job.completed_at ?? undefined,
						url: job.html_url,
					});
			}
		}
	}
	return CHECKS.map((c) => found.get(c.id) ?? { id: c.id, status: "none" });
}
