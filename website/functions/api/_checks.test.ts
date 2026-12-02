// node --test website/functions/api/_checks.test.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { readChecks } from "./_checks.ts";

const job = (name: string, conclusion: string, at = "2026-12-01T10:00:00Z") => ({
	name,
	conclusion,
	completed_at: at,
	html_url: `https://github.com/x/job/${encodeURIComponent(name)}-${at}`,
});

/** A repository whose newest daily run passed everything but a cancelled Android rebuild. */
const answers = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	"/actions/workflows/verify-releases.yml/runs?branch=main&status=completed&per_page=5": {
		workflow_runs: [{ id: 2 }, { id: 1 }],
	},
	"/actions/runs/2/jobs?per_page=100": {
		jobs: [
			job("Rebuild chromium", "success"),
			job("Rebuild firefox", "failure"),
			job("Rebuild android", "cancelled"),
			job("Rebuild desktop (Linux amd64)", "success"),
			job("Rebuild desktop (Linux arm64)", "timed_out"),
			job("Monitor the Sigsum logs", "success"),
			job("Rebuild 1.37.0-firefox", "skipped"),
		],
	},
	"/actions/runs/1/jobs?per_page=100": {
		jobs: [job("Rebuild android", "success", "2026-11-30T10:00:00Z")],
	},
	"/actions/workflows/service-watch.yml/runs?branch=main&status=completed&per_page=5": null,
	...overrides,
});

const reader = (table: Record<string, unknown>) => {
	const asked: string[] = [];
	const get = async (path: string) => {
		asked.push(path);
		if (!(path in table)) throw new Error(`unexpected ${path}`);
		return table[path];
	};
	return { get, asked };
};

describe("readChecks", () => {
	it("takes each job's newest finished result, skipping cancelled and skipped ones", async () => {
		const { get } = reader(answers());
		const checks = await readChecks(get);
		assert.deepEqual(
			checks.map((c) => [c.id, c.status, c.at]),
			[
				["chromium", "pass", "2026-12-01T10:00:00Z"],
				["firefox", "fail", "2026-12-01T10:00:00Z"],
				["android", "pass", "2026-11-30T10:00:00Z"],
				["desktop-amd64", "pass", "2026-12-01T10:00:00Z"],
				["desktop-arm64", "fail", "2026-12-01T10:00:00Z"],
				["sigsum", "pass", "2026-12-01T10:00:00Z"],
				["mailbox", "none", undefined],
				["relay", "none", undefined],
			],
		);
		assert.match(checks[0]?.url ?? "", /^https:\/\/github\.com\//);
	});

	it("stops reading runs once every check of a workflow is answered", async () => {
		const { get, asked } = reader(
			answers({
				"/actions/workflows/service-watch.yml/runs?branch=main&status=completed&per_page=5": {
					workflow_runs: [{ id: 9 }, { id: 8 }],
				},
				"/actions/runs/9/jobs?per_page=100": {
					jobs: [
						job("Check the hosted mailbox", "success"),
						job("Check the hosted relay", "failure"),
					],
				},
			}),
		);
		const checks = await readChecks(get);
		assert.deepEqual(
			checks.filter((c) => c.id === "mailbox" || c.id === "relay").map((c) => c.status),
			["pass", "fail"],
		);
		assert.ok(!asked.includes("/actions/runs/8/jobs?per_page=100"));
	});

	it("throws on a failed GitHub call, so the cache serves its last good copy", async () => {
		await assert.rejects(
			readChecks(async () => {
				throw new Error("github 403");
			}),
			/github 403/,
		);
	});
});
