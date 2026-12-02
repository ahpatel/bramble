// node --test scripts/service-watch.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
	type AuditEntry,
	auditFindings,
	type Binding,
	childEnv,
	configFindings,
	type Live,
	parseJsonc,
	routeCovers,
	SERVICES,
	type Service,
	uploadedMap,
	type WranglerConfig,
	watchedPattern,
} from "./service-watch.ts";

const mailbox = SERVICES.mailbox as Service;
const relay = SERVICES.relay as Service;

const D1 = "3621c1aa-3235-49e2-9b4b-038e437bd486";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ZONE = "fedcba9876543210fedcba9876543210";

const config: WranglerConfig = {
	name: "bramble-mailbox",
	compatibility_date: "2026-10-26",
	routes: [{ pattern: "mailbox.bramble.sh", custom_domain: true }],
	workers_dev: false,
	preview_urls: false,
	d1_databases: [{ binding: "DB", database_name: "bramble-mailbox", database_id: D1 }],
	r2_buckets: [{ binding: "BODIES", bucket_name: "bramble-mailbox-bodies", jurisdiction: "eu" }],
	ratelimits: [{ name: "MAILBOX_LIMIT", namespace_id: "1001", simple: { limit: 600, period: 60 } }],
	triggers: { crons: ["17 * * * *"] },
	secrets: { required: ["ACCOUNT_KEY"] },
	vars: { RETENTION_MAX_DAYS: "365" },
	observability: { enabled: true, logs: { invocation_logs: false }, traces: { enabled: false } },
};

/** As the versions, settings, domains, routes and subdomain endpoints answered on 2026-12-01. */
const live = (): Live => ({
	runtime: { compatibility_date: "2026-10-26" },
	bindings: [
		{ name: "ACCOUNT_KEY", type: "secret_text" },
		{ name: "RETENTION_MAX_DAYS", text: "365", type: "plain_text" },
		{
			bucket_name: "bramble-mailbox-bodies",
			jurisdiction: "eu",
			name: "BODIES",
			type: "r2_bucket",
		},
		{ database_id: D1, id: D1, name: "DB", type: "d1" },
		{
			name: "MAILBOX_LIMIT",
			namespace_id: "1001",
			simple: { limit: 600, period: 60 },
			type: "ratelimit",
		},
	],
	settings: {
		logpush: false,
		tail_consumers: [],
		placement: {},
		observability: {
			enabled: true,
			logs: { invocation_logs: false },
			traces: { enabled: false },
		},
	},
	crons: ["17 * * * *"],
	domains: [
		{
			hostname: "example.org",
			service: "another-project",
			environment: "production",
			enabled: true,
		},
		{
			hostname: "mailbox.bramble.sh",
			service: "bramble-mailbox",
			environment: "production",
			enabled: true,
		},
		{
			hostname: "mailbox-sandbox.bramble.sh",
			service: "bramble-mailbox-sandbox",
			environment: "production",
		},
	],
	routes: [],
	subdomain: { enabled: false, previews_enabled: false },
});

const failures = (l: Live, c = config) =>
	configFindings(c, l, mailbox)
		.filter((x) => !x.ok)
		.map((x) => x.text);

describe("parseJsonc", () => {
	it("drops comments and trailing commas, not text inside strings", () => {
		const text = `{
			// a comment
			"url": "https://example.org/a//b", /* block */ "glob": "a/*b*/c",
			"quote": "say \\"hi\\" // still a string",
			"list": [1, 2,],
		}`;
		assert.deepEqual(parseJsonc(text), {
			url: "https://example.org/a//b",
			glob: "a/*b*/c",
			quote: 'say "hi" // still a string',
			list: [1, 2],
		});
	});

	it("reads the mailbox's wrangler.jsonc", () => {
		const c = parseJsonc(
			readFileSync(new URL("../services/mailbox/wrangler.jsonc", import.meta.url), "utf8"),
		) as WranglerConfig;
		assert.equal(c.name, "bramble-mailbox");
		assert.ok(c.d1_databases?.length);
	});
});

describe("configFindings", () => {
	it("passes the Worker as deployed", () => {
		assert.deepEqual(failures(live()), []);
		assert.equal(configFindings(config, live(), mailbox).length, 3);
	});

	it("names each binding that differs, appears or goes missing", () => {
		const l = live();
		l.bindings = l.bindings
			.filter((b) => b.name !== "ACCOUNT_KEY")
			.map((b) => (b.name === "RETENTION_MAX_DAYS" ? { ...b, text: "3650" } : b));
		l.bindings.push({ name: "BILLING", type: "service", service: "elsewhere" } as Binding);
		assert.deepEqual(failures(l), [
			"binding RETENTION_MAX_DAYS differs from wrangler.jsonc",
			"binding ACCOUNT_KEY is in wrangler.jsonc but not live",
			"binding BILLING (service) is live but not in wrangler.jsonc",
		]);
	});

	it("fails anything that would read its requests", () => {
		const l = live();
		l.settings = {
			...l.settings,
			tail_consumers: [{ service: "tail" }],
			logpush: true,
			observability: { enabled: true, logs: { invocation_logs: true }, traces: { enabled: true } },
		};
		assert.deepEqual(failures(l), [
			"a Tail Worker receives its events",
			"Logpush is on for the Worker",
			"invocation logs are on (they hold the URL)",
			"traces are on (they hold the URL)",
		]);
	});

	it("fails a route over its address, a second address, or the address given away", () => {
		const l = live();
		l.routes = [{ pattern: "*.bramble.sh/*", script: "interceptor" }];
		l.domains.push({
			hostname: "mb.example.org",
			service: "bramble-mailbox",
			environment: "production",
		});
		assert.deepEqual(failures(l), [
			"route *.bramble.sh/* covers mailbox.bramble.sh (to interceptor)",
			"this Worker also answers at mb.example.org",
		]);
		const moved = live();
		const domain = moved.domains[1];
		if (domain) domain.service = "interceptor";
		assert.deepEqual(failures(moved), [
			"mailbox.bramble.sh is not this Worker's custom domain alone",
		]);
	});

	it("fails a setting it doesn't compare, a changed cron and a workers.dev address", () => {
		const l = live();
		l.crons = [];
		l.subdomain = { enabled: true, previews_enabled: false };
		const c = { ...config, kv_namespaces: [] } as WranglerConfig;
		assert.deepEqual(failures(l, c), [
			"wrangler.jsonc sets kv_namespaces, which this check doesn't compare",
			"cron is none, not 17 * * * *",
			"its workers.dev address is not as wrangler.jsonc sets it",
		]);
	});
});

describe("configFindings for the relay", () => {
	const relayConfig = parseJsonc(
		readFileSync(
			new URL("../services/nostr-relay/cf-worker/wrangler.jsonc", import.meta.url),
			"utf8",
		),
	) as WranglerConfig;
	const vars = Object.entries(relayConfig.vars ?? {}).map(([name, text]) => ({
		name,
		type: "plain_text",
		text,
	}));
	/** As the API answered for bramble-relay on 2026-12-01, with preview URLs already off. */
	const relayLive = (): Live => ({
		runtime: { compatibility_date: relayConfig.compatibility_date, migration_tag: "v2" },
		bindings: [
			...vars,
			...(relay.secrets ?? []).map((name) => ({ name, type: "secret_text" })),
			{
				class_name: "Relay",
				name: "RELAY",
				namespace_id: "8944f851",
				type: "durable_object_namespace",
			},
			{
				class_name: "IceGuard",
				name: "ICE_GUARD",
				namespace_id: "3bf7033c",
				type: "durable_object_namespace",
			},
		],
		settings: {
			logpush: false,
			tail_consumers: [],
			placement: {},
			observability: {
				enabled: true,
				logs: { invocation_logs: false },
				traces: { enabled: false },
			},
		},
		crons: ["*/10 * * * *"],
		domains: [
			{
				hostname: "relay.bramble.sh",
				service: "bramble-relay",
				environment: "production",
				enabled: true,
			},
		],
		routes: [],
		subdomain: { enabled: true, previews_enabled: false },
	});
	const relayFailures = (l: Live) =>
		configFindings(relayConfig, l, relay)
			.filter((x) => !x.ok)
			.map((x) => x.text);

	it("passes the relay with its dashboard domain, hosted secrets and workers.dev", () => {
		assert.deepEqual(relayFailures(relayLive()), []);
	});

	it("fails a private-mode token, a lost secret, a moved class or an older migration", () => {
		const l = relayLive();
		l.bindings = l.bindings
			.filter((b) => b.name !== "TURN_KEY_API_TOKEN")
			.map((b) => (b.name === "RELAY" ? { ...b, class_name: "Elsewhere" } : b));
		l.bindings.push({ name: "RELAY_TOKEN", type: "secret_text" });
		l.runtime.migration_tag = "v1";
		assert.deepEqual(relayFailures(l), [
			"binding RELAY differs from wrangler.jsonc",
			"binding TURN_KEY_API_TOKEN is in wrangler.jsonc but not live",
			"binding RELAY_TOKEN (secret_text) is live but not in wrangler.jsonc",
			"Durable Object migration is v1, not v2",
		]);
	});

	it("fails preview URLs left on, and workers.dev switched off", () => {
		const l = relayLive();
		l.subdomain = { enabled: false, previews_enabled: true };
		assert.deepEqual(relayFailures(l), [
			"its workers.dev address is not as wrangler.jsonc sets it",
			"preview URLs are not as wrangler.jsonc sets them",
		]);
	});

	it("watches its Durable Object namespaces and its workers.dev address", () => {
		const re = watchedPattern(relayConfig, relay, ["8944f8515d004491b89ea478b5c3ed4e"]);
		assert.ok(
			re.test(
				"/accounts/x/workers/durable_objects/namespaces/8944f8515d004491b89ea478b5c3ed4e/objects",
			),
		);
		assert.ok(re.test(`{"hostname":"bramble-relay.example.workers.dev"}`));
		assert.ok(re.test("/accounts/x/workers/scripts/bramble-relay/secrets"));
		assert.ok(!re.test("/accounts/x/workers/scripts/bramble-mailbox"));
	});
});

describe("routeCovers", () => {
	it("matches exact and wildcard hosts, on any path", () => {
		assert.ok(routeCovers("mailbox.bramble.sh/*", "mailbox.bramble.sh"));
		assert.ok(routeCovers("*.bramble.sh/v1/*", "mailbox.bramble.sh"));
		assert.ok(routeCovers("*bramble.sh/*", "mailbox.bramble.sh"));
		assert.ok(routeCovers("https://mailbox.bramble.sh/x", "mailbox.bramble.sh"));
		assert.ok(!routeCovers("relay.bramble.sh/*", "mailbox.bramble.sh"));
		assert.ok(!routeCovers("bramble.sh/*", "mailbox.bramble.sh"));
	});
});

describe("uploadedMap", () => {
	it("rewrites sources from the output folder to the project, as wrangler uploads them", () => {
		const built = {
			version: 3,
			sourceRoot: "/tmp/out",
			sources: [
				"../work/node_modules/zod/index.js",
				"../work/services/mailbox/src/worker/index.ts",
			],
			sourcesContent: ["a", "b"],
			names: [],
			mappings: "AAAA",
		};
		assert.deepEqual(uploadedMap(built, "/tmp/out", "/tmp/work/services/mailbox"), {
			version: 3,
			file: "index.js",
			sources: ["../../node_modules/zod/index.js", "src/worker/index.ts"],
			sourcesContent: ["a", "b"],
			names: [],
			mappings: "AAAA",
		});
	});
});

describe("watchedPattern", () => {
	const re = watchedPattern(config, mailbox);
	it("matches the mailbox's script, database, bucket and address", () => {
		for (const s of [
			`/accounts/x/workers/scripts/bramble-mailbox/deployments`,
			`/accounts/x/d1/database/${D1}/query`,
			`/accounts/x/r2/buckets/bramble-mailbox-bodies`,
			`{"hostname":"mailbox.bramble.sh"}`,
		])
			assert.ok(re.test(s), s);
	});
	it("does not match the sandbox's", () => {
		for (const s of [
			"/accounts/x/workers/scripts/bramble-mailbox-sandbox",
			"/accounts/x/r2/buckets/bramble-mailbox-sandbox-bodies",
			`{"hostname":"mailbox-sandbox.bramble.sh"}`,
		])
			assert.ok(!re.test(s), s);
	});
});

describe("auditFindings", () => {
	const DEPLOY = "deploy-token-id";
	const at = (time: string) => Date.parse(time);
	const entry = (
		uri: string,
		over: {
			type?: string;
			method?: string;
			result?: string;
			time?: string;
			actor?: AuditEntry["actor"];
		} = {},
	): AuditEntry & { actor: { email?: string; ip_address?: string } } => ({
		action: {
			type: over.type ?? "update",
			result: over.result ?? "success",
			time: over.time ?? "2026-12-01T10:00:00Z",
		},
		actor: over.actor ?? { type: "user", context: "dash" },
		raw: {
			method: over.method ?? (over.type === "view" ? "GET" : "PUT"),
			uri: `${uri}?token=hidden`,
		},
	});
	const person = {
		type: "user",
		context: "oauth",
		email: "someone@example.org",
		ip_address: "192.0.2.1",
	};
	const find = (entries: AuditEntry[]) =>
		auditFindings(entries, {
			watched: watchedPattern(config, mailbox),
			zoneId: ZONE,
			deployTokenId: DEPLOY,
			deployRuns: [{ from: at("2026-12-01T09:00:00Z"), to: at("2026-12-01T09:30:00Z") }],
			redact: (s) => s.replaceAll(ACCOUNT, "<account>").replaceAll(ZONE, "<zone>"),
		});
	const script = `/accounts/${ACCOUNT}/workers/scripts/bramble-mailbox`;

	it("lets an account token through inside a deploy run, and only there", () => {
		const account = { type: "account", context: "api_token" };
		const other = { ...account, token_id: "another-token", token_name: "other" };
		const inRun = "2026-12-01T09:10:00Z";
		assert.deepEqual(
			find([
				entry(`${script}/deployments`, { actor: account, time: inRun }),
				entry(`${script}/deployments`, { actor: { ...account, token_id: DEPLOY }, time: inRun }),
			]),
			[],
		);
		assert.deepEqual(
			find([
				entry(`${script}/deployments`, { actor: account, time: "2026-12-01T11:00:00Z" }),
				entry(`${script}/deployments`, { actor: other, time: inRun }),
			]),
			[
				"2026-12-01T11:00:00Z an account token, outside a deploy run: update PUT /accounts/<account>/workers/scripts/bramble-mailbox/deployments",
				`${inRun} account token "other": update PUT /accounts/<account>/workers/scripts/bramble-mailbox/deployments`,
			],
		);
	});

	it("reports a person's change without who they are", () => {
		const [line, ...rest] = find([entry(`${script}/content`, { actor: person })]);
		assert.equal(rest.length, 0);
		assert.equal(
			line,
			"2026-12-01T10:00:00Z a person (oauth): update PUT /accounts/<account>/workers/scripts/bramble-mailbox/content",
		);
		assert.ok(
			!line?.includes("someone") && !line?.includes("192.0.2.1") && !line?.includes("hidden"),
		);
	});

	it("reports reads of the stored data and started tails, not views of the Worker", () => {
		assert.deepEqual(
			find([
				entry(`${script}/settings`, { type: "view" }),
				entry(`/accounts/${ACCOUNT}/d1/database/${D1}/query`, { type: "view" }),
				entry(`${script}/tails`, { type: "view" }),
				entry(`${script}/tails`, { type: "view", method: "POST" }),
			]),
			[
				`2026-12-01T10:00:00Z a person (dash): view GET /accounts/<account>/d1/database/${D1}/query`,
				"2026-12-01T10:00:00Z a person (dash): view POST /accounts/<account>/workers/scripts/bramble-mailbox/tails",
			],
		);
	});

	it("reports zone rules, Logpush and Cloudflare staff; skips other Workers, the system and failures", () => {
		assert.deepEqual(
			find([
				entry(`/zones/${ZONE}/rulesets/abc/rules`),
				entry(`/accounts/${ACCOUNT}/logpush/jobs`, { type: "create" }),
				entry(`${script}/settings`, { actor: { type: "cloudflare_admin" } }),
				entry(`/zones/other-zone/rulesets/abc`),
				entry(`/accounts/${ACCOUNT}/workers/scripts/bramble-mailbox-sandbox`),
				entry(`/accounts/${ACCOUNT}/workers/scripts/another-project`),
				entry(`${script}/settings`, { actor: { type: "system" } }),
				entry(`${script}/settings`, { result: "failure" }),
			]),
			[
				"2026-12-01T10:00:00Z a person (dash): update PUT /zones/<zone>/rulesets/abc/rules",
				"2026-12-01T10:00:00Z a person (dash): create PUT /accounts/<account>/logpush/jobs",
				"2026-12-01T10:00:00Z Cloudflare staff: update PUT /accounts/<account>/workers/scripts/bramble-mailbox/settings",
			],
		);
	});
});

describe("childEnv", () => {
	it("keeps both tokens from the build's install scripts", () => {
		process.env.CLOUDFLARE_API_TOKEN = "cf-secret";
		process.env.GH_TOKEN = "gh-secret";
		const env = childEnv();
		assert.equal(env.CLOUDFLARE_API_TOKEN, undefined);
		assert.equal(env.GH_TOKEN, undefined);
		assert.equal(env.CI, "true");
		assert.equal(env.PATH, process.env.PATH);
	});
});
