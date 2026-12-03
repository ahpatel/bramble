import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { dispatch, SCHEDULE } from "./index.ts";

describe("check clock", () => {
	it("has a workflow for every Cron Trigger in wrangler.jsonc, and no other", () => {
		const config = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
		const crons = JSON.parse(/"crons":\s*(\[[^\]]*\])/.exec(config)?.[1] ?? "[]") as string[];
		assert.deepEqual(crons.toSorted(), Object.keys(SCHEDULE).toSorted());
	});

	it("starts the workflows on main, and fails when GitHub refuses one", async () => {
		const calls: { url: string; init: RequestInit }[] = [];
		const answer = (status: number) => async (url: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(url), init: init ?? {} });
			return new Response(null, { status });
		};
		await dispatch("41 * * * *", "t0ken", answer(204));
		assert.equal(
			calls[0]?.url,
			"https://api.github.com/repos/bramble-sh/bramble/actions/workflows/service-watch.yml/dispatches",
		);
		assert.equal(calls[0]?.init.body, JSON.stringify({ ref: "main" }));
		assert.equal(
			(calls[0]?.init.headers as Record<string, string> | undefined)?.Authorization,
			"Bearer t0ken",
		);
		await assert.rejects(
			dispatch("17 6 * * *", "t0ken", answer(403)),
			/verify-releases\.yml: GitHub 403/,
		);
	});
});
