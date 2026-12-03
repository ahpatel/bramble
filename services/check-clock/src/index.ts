// Starts bramble.sh/transparency's checks on time. GitHub runs this repository's scheduled
// workflows hours late, and the hourly one not at all, so a Cron Trigger starts them instead.

export const REPO = "bramble-sh/bramble";

/** Each Cron Trigger in wrangler.jsonc, and the workflows it starts. */
export const SCHEDULE: Record<string, string[]> = {
	"41 * * * *": ["service-watch.yml"],
	"17 6 * * *": ["verify-releases.yml"],
};

type Env = { GITHUB_TOKEN: string };

export async function dispatch(cron: string, token: string, get = fetch): Promise<void> {
	const failed: string[] = [];
	for (const workflow of SCHEDULE[cron] ?? []) {
		const response = await get(
			`https://api.github.com/repos/${REPO}/actions/workflows/${workflow}/dispatches`,
			{
				method: "POST",
				headers: {
					Accept: "application/vnd.github+json",
					Authorization: `Bearer ${token}`,
					"User-Agent": "bramble-check-clock",
					"X-GitHub-Api-Version": "2022-11-28",
				},
				body: JSON.stringify({ ref: "main" }),
			},
		);
		if (!response.ok) failed.push(`${workflow}: GitHub ${response.status}`);
	}
	if (failed.length) throw new Error(failed.join("; "));
}

export default {
	async scheduled(controller: { cron: string }, env: Env): Promise<void> {
		await dispatch(controller.cron, env.GITHUB_TOKEN);
	},
};
