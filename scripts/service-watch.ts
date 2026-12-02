// Checks that a hosted service is a build of this repository's main branch, set up as its
// wrangler.jsonc says, and that nothing else on Cloudflare sees its requests.
// docs/hosted-service-transparency.md.
//
//   node scripts/service-watch.ts <service>                  every check (read-only token)
//   node scripts/service-watch.ts <service> --build <dir>    build this checkout's Worker into <dir>
//   node scripts/service-watch.ts <service> --deployed <dir> after a deploy: it serves <dir>'s build
//   node scripts/service-watch.ts <service> --describe       its project, package and D1, as outputs
//   node scripts/service-watch.ts --token-id                 the token's id; 0 if the deploy token
//
// <service> is mailbox or relay. CLOUDFLARE_API_TOKEN holds the token.
// Exits 1 on any finding. The report names no person, address or account id.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = process.env.GITHUB_REPOSITORY ?? "bramble-sh/bramble";
const ZONE = "bramble.sh";
const DEPLOY_WORKFLOW = "service-deploy.yml";
const API = "https://api.cloudflare.com/client/v4";

export interface Service {
	script: string;
	project: string;
	package: string;
	/** Its public address, a custom domain on this Worker alone. */
	host: string;
	/** Secret names wrangler.jsonc can't require: self-hosters deploy the same file without them. */
	secrets?: string[];
}

export const SERVICES: Record<string, Service> = {
	mailbox: {
		script: "bramble-mailbox",
		project: "services/mailbox",
		package: "bramble-mailbox-server",
		host: "mailbox.bramble.sh",
	},
	relay: {
		script: "bramble-relay",
		project: "services/nostr-relay/cf-worker",
		package: "@vault/signaling-relay",
		host: "relay.bramble.sh",
		secrets: ["CF_ACCOUNT_ID", "TURN_ANALYTICS_TOKEN", "TURN_KEY_API_TOKEN", "TURN_KEY_TOKEN_ID"],
	},
};

/** The account-owned API token service-deploy.yml deploys with. Any other change is reported. */
export const DEPLOY_TOKEN_ID = "59f9cfd65792f4e24330ec133e413599";
/** Runs are hourly; each looks back a day and an hour, so a skipped run misses nothing. */
const AUDIT_HOURS = 25;

export type Line = { ok: boolean; text: string };

export interface WranglerConfig {
	name?: string;
	compatibility_date?: string;
	compatibility_flags?: string[];
	routes?: { pattern: string; custom_domain?: boolean }[];
	workers_dev?: boolean;
	preview_urls?: boolean;
	d1_databases?: { binding: string; database_name?: string; database_id: string }[];
	r2_buckets?: { binding: string; bucket_name: string; jurisdiction?: string }[];
	ratelimits?: { name: string; namespace_id: string; simple: unknown }[];
	durable_objects?: { bindings: { name: string; class_name: string; script_name?: string }[] };
	migrations?: { tag: string }[];
	triggers?: { crons?: string[] };
	secrets?: { required?: string[] };
	vars?: Record<string, string>;
	observability?: {
		enabled?: boolean;
		logs?: { invocation_logs?: boolean };
		traces?: { enabled?: boolean };
	};
}

/** The wrangler.jsonc keys compared below. Any other key is a finding until it is compared. */
const KNOWN_KEYS = new Set([
	"$schema",
	"name",
	"main",
	"compatibility_date",
	"compatibility_flags",
	"routes",
	"workers_dev",
	"preview_urls",
	"d1_databases",
	"r2_buckets",
	"ratelimits",
	"durable_objects",
	"migrations",
	"triggers",
	"secrets",
	"vars",
	"observability",
	"upload_source_maps",
	"env",
]);

/** JSON with comments and trailing commas, as wrangler.jsonc is written. */
export function parseJsonc(text: string): unknown {
	const scan = (src: string, other: (i: number) => [string, number]): string => {
		let out = "";
		for (let i = 0; i < src.length; ) {
			if (src[i] === '"') {
				let j = i + 1;
				while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
				out += src.slice(i, j + 1);
				i = j + 1;
			} else {
				const [s, next] = other(i);
				out += s;
				i = next;
			}
		}
		return out;
	};
	const noComments = scan(text, (i) => {
		if (text.startsWith("//", i)) {
			const end = text.indexOf("\n", i);
			return ["", end < 0 ? text.length : end];
		}
		if (text.startsWith("/*", i)) {
			const end = text.indexOf("*/", i + 2);
			if (end < 0) throw new Error("unclosed comment in JSONC");
			return [" ", end + 2];
		}
		return [text[i] ?? "", i + 1];
	});
	const noTrailing = scan(noComments, (i) => {
		if (noComments[i] === "," && /^\s*[}\]]/.test(noComments.slice(i + 1))) return ["", i + 1];
		return [noComments[i] ?? "", i + 1];
	});
	return JSON.parse(noTrailing);
}

export type Binding = { name: string; type: string; [key: string]: unknown };

export function expectedBindings(c: WranglerConfig, service: Service): Binding[] {
	return [
		...(c.d1_databases ?? []).map((d) => ({ name: d.binding, type: "d1", id: d.database_id })),
		...(c.r2_buckets ?? []).map((r) => ({
			name: r.binding,
			type: "r2_bucket",
			bucket_name: r.bucket_name,
			jurisdiction: r.jurisdiction ?? "",
		})),
		...(c.ratelimits ?? []).map((r) => ({
			name: r.name,
			type: "ratelimit",
			namespace_id: r.namespace_id,
			simple: r.simple,
		})),
		...(c.durable_objects?.bindings ?? []).map((d) => ({
			name: d.name,
			type: "durable_object_namespace",
			class_name: d.class_name,
			...(d.script_name ? { script_name: d.script_name } : {}),
		})),
		...Object.entries(c.vars ?? {}).map(([name, text]) => ({ name, type: "plain_text", text })),
		...[...(c.secrets?.required ?? []), ...(service.secrets ?? [])].map((name) => ({
			name,
			type: "secret_text",
		})),
	];
}

/** A binding as the versions API reports it, cut to the fields wrangler.jsonc sets. */
export function liveBinding(b: Binding): Binding {
	const { name, type } = b;
	switch (type) {
		case "d1":
			return { name, type, id: b.id ?? b.database_id };
		case "r2_bucket":
			return { name, type, bucket_name: b.bucket_name, jurisdiction: b.jurisdiction ?? "" };
		case "ratelimit":
			return { name, type, namespace_id: b.namespace_id, simple: b.simple };
		case "durable_object_namespace":
			return {
				name,
				type,
				class_name: b.class_name,
				...(b.script_name ? { script_name: b.script_name } : {}),
			};
		case "plain_text":
			return { name, type, text: b.text };
		case "secret_text":
			return { name, type };
		default:
			return b;
	}
}

export function bindingDifferences(expected: Binding[], live: Binding[]): string[] {
	const want = new Map(expected.map((b) => [b.name, b]));
	const got = new Map(live.map((b) => [b.name, liveBinding(b)]));
	const out: string[] = [];
	for (const name of new Set([...want.keys(), ...got.keys()])) {
		const w = want.get(name);
		const g = got.get(name);
		if (!g) out.push(`binding ${name} is in wrangler.jsonc but not live`);
		else if (!w) out.push(`binding ${name} (${g.type}) is live but not in wrangler.jsonc`);
		else if (!isDeepStrictEqual(w, g)) out.push(`binding ${name} differs from wrangler.jsonc`);
	}
	return out;
}

/** Whether a Workers route pattern can match a request for `host`. */
export function routeCovers(pattern: string, host: string): boolean {
	const h = pattern.replace(/^https?:\/\//, "").split("/")[0] ?? "";
	return h === host || (h.startsWith("*") && host.endsWith(h.slice(1)));
}

export interface Live {
	runtime: { compatibility_date?: string; compatibility_flags?: string[]; migration_tag?: string };
	bindings: Binding[];
	settings: {
		logpush?: boolean;
		tail_consumers?: unknown[] | null;
		placement?: Record<string, unknown>;
		observability?: {
			enabled?: boolean;
			logs?: { invocation_logs?: boolean };
			traces?: { enabled?: boolean };
		};
	};
	crons: string[];
	domains: { hostname: string; service: string; environment: string; enabled?: boolean }[];
	routes: { pattern: string; script?: string }[];
	subdomain: { enabled: boolean; previews_enabled: boolean };
}

/** The Worker's settings and address against wrangler.jsonc, and against what the doc promises. */
export function configFindings(c: WranglerConfig, live: Live, service: Service): Line[] {
	const lines: Line[] = [];
	const group = (problems: string[], ok: string) => {
		if (problems.length) for (const p of problems) lines.push({ ok: false, text: p });
		else lines.push({ ok: true, text: ok });
	};

	const unknown = Object.keys(c).filter((k) => !KNOWN_KEYS.has(k));
	const settings = [
		...unknown.map((k) => `wrangler.jsonc sets ${k}, which this check doesn't compare`),
		...(c.name === service.script
			? []
			: [`wrangler.jsonc names the Worker ${c.name}, not ${service.script}`]),
		...(live.runtime.compatibility_date === c.compatibility_date
			? []
			: [`compatibility date is ${live.runtime.compatibility_date}, not ${c.compatibility_date}`]),
		...(isDeepStrictEqual(live.runtime.compatibility_flags ?? [], c.compatibility_flags ?? [])
			? []
			: ["compatibility flags differ from wrangler.jsonc"]),
		...bindingDifferences(expectedBindings(c, service), live.bindings),
		...(live.runtime.migration_tag === c.migrations?.at(-1)?.tag
			? []
			: [
					`Durable Object migration is ${live.runtime.migration_tag}, not ${c.migrations?.at(-1)?.tag}`,
				]),
		...(isDeepStrictEqual([...live.crons].sort(), [...(c.triggers?.crons ?? [])].sort())
			? []
			: [`cron is ${live.crons.join(", ") || "none"}, not ${c.triggers?.crons?.join(", ")}`]),
		...(Object.keys(live.settings.placement ?? {}).length ? ["Smart Placement is on"] : []),
	];
	group(
		settings,
		"Settings: bindings, variables, compatibility date and cron are wrangler.jsonc's",
	);

	const obs = live.settings.observability;
	const reading = [
		...(live.settings.tail_consumers?.length ? ["a Tail Worker receives its events"] : []),
		...(live.settings.logpush ? ["Logpush is on for the Worker"] : []),
		...(obs?.logs?.invocation_logs !== false ? ["invocation logs are on (they hold the URL)"] : []),
		...(obs?.traces?.enabled ? ["traces are on (they hold the URL)"] : []),
		...((obs?.enabled ?? false) === (c.observability?.enabled ?? false)
			? []
			: ["Workers Logs is not as wrangler.jsonc sets it"]),
	];
	group(
		reading,
		"Nothing reads its requests: no Tail Worker, no Logpush, no invocation logs or traces",
	);

	const hosts = [
		...new Set([
			service.host,
			...(c.routes ?? []).filter((r) => r.custom_domain).map((r) => r.pattern),
		]),
	];
	// Wrangler's own default: workers.dev stays on only for a Worker without routes.
	const workersDev = c.workers_dev ?? !c.routes?.length;
	const address: string[] = [];
	for (const host of hosts) {
		const on = live.domains.filter((d) => d.hostname === host);
		if (
			on.length !== 1 ||
			on[0]?.service !== service.script ||
			on[0]?.environment !== "production" ||
			on[0]?.enabled === false
		)
			address.push(`${host} is not this Worker's custom domain alone`);
		for (const r of live.routes)
			if (routeCovers(r.pattern, host))
				address.push(`route ${r.pattern} covers ${host}${r.script ? ` (to ${r.script})` : ""}`);
	}
	for (const d of live.domains)
		if (d.service === service.script && !hosts.includes(d.hostname))
			address.push(`this Worker also answers at ${d.hostname}`);
	if (live.subdomain.enabled !== workersDev)
		address.push("its workers.dev address is not as wrangler.jsonc sets it");
	if (live.subdomain.previews_enabled !== (c.preview_urls === true))
		address.push("preview URLs are not as wrangler.jsonc sets them");
	const where = [...hosts, ...(workersDev ? ["its workers.dev address"] : [])];
	group(
		address,
		`Address: ${where.join(" and ")} ${where.length > 1 ? "reach" : "reaches"} this Worker and nothing else, by no route`,
	);

	return lines;
}

export interface SourceMap {
	version: number;
	file?: string;
	sourceRoot?: string;
	sources: string[];
	sourcesContent?: (string | null)[];
	names: string[];
	mappings: string;
}

/** The map `wrangler deploy` uploads for a bundle `--dry-run --outdir` wrote: sources relative to
 * the project, no root. Only paths differ between builds on different machines. */
export function uploadedMap(built: SourceMap, outDir: string, projectDir: string): SourceMap {
	const { sourceRoot, ...rest } = built;
	const root = resolve(outDir, sourceRoot ?? "");
	return {
		...rest,
		file: "index.js",
		sources: built.sources.map((s) => relative(projectDir, resolve(root, s))),
	};
}

const sha256 = (b: Uint8Array | undefined) =>
	b ? createHash("sha256").update(b).digest("hex") : "missing";

/** The live modules against a build: the same code, and the same map but for its paths. */
export function bundleDifferences(
	live: Map<string, Buffer>,
	outDir: string,
	projectDir: string,
): string[] {
	const out: string[] = [];
	const names = [...live.keys()].sort();
	if (names.join() !== "index.js,index.js.map")
		out.push(`the live version is made of ${names.join(", ")}, not index.js and its map`);
	const built = readFileSync(join(outDir, "index.js"));
	const js = live.get("index.js");
	if (!js?.equals(built))
		out.push(`index.js is not the build: live ${sha256(js)}, built ${sha256(built)}`);
	const map = live.get("index.js.map");
	// Real paths: esbuild records them, and a temp folder can sit behind a symlink (macOS /var).
	const want = uploadedMap(
		JSON.parse(readFileSync(join(outDir, "index.js.map"), "utf8")),
		realpathSync(outDir),
		realpathSync(projectDir),
	);
	if (!map || !isDeepStrictEqual(JSON.parse(map.toString("utf8")), want))
		out.push("index.js.map is not the build's");
	return out;
}

export interface AuditEntry {
	action: { type: string; result?: string; time: string };
	actor: { type: string; context?: string; token_id?: string; token_name?: string };
	raw?: { method?: string; uri?: string };
	resource?: unknown;
}

/** Matches any name of the service's own resources (`ids`: its Durable Object namespaces), but not
 * the mailbox sandbox's. */
export function watchedPattern(c: WranglerConfig, service: Service, ids: string[] = []): RegExp {
	const names = [
		service.script,
		service.host,
		...ids,
		...(c.d1_databases ?? []).flatMap((d) => [d.database_id, d.database_name ?? ""]),
		...(c.r2_buckets ?? []).map((r) => r.bucket_name),
		...(c.routes ?? []).map((r) => r.pattern),
	].filter(Boolean);
	const alt = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
	return new RegExp(`(?<![\\w.-])(${alt})(?![\\w-])`);
}

const DATA_READ =
	/\/d1\/database\/[^/]+\/(query|raw|export)|\/r2\/buckets\/[^/]+\/objects|\/durable_objects\/namespaces\/[^/]+\/objects/;
/** Starting a live log of the Worker's requests; a GET only lists the ones open. */
const TAIL = /\/tails(\/|$)/;

function who(a: AuditEntry["actor"]): string {
	const token = a.token_name ? ` "${a.token_name}"` : "";
	switch (a.type) {
		case "cloudflare_admin":
			return "Cloudflare staff";
		case "account":
			return `account token${token}`;
		case "delegated_service":
			return "a Cloudflare service for a person";
		default:
			return a.context === "api_token" ? `a person's token${token}` : `a person (${a.context})`;
	}
}

/** The successful changes in `entries` that reach the mailbox, made by anything but the deploy
 * token inside a deploy run; each described without who the person was. */
export function auditFindings(
	entries: AuditEntry[],
	opts: {
		watched: RegExp;
		zoneId: string;
		deployTokenId: string;
		deployRuns: { from: number; to: number }[];
		redact: (s: string) => string;
	},
): string[] {
	const out: string[] = [];
	for (const e of entries) {
		if (e.actor.type === "system" || (e.action.result && e.action.result !== "success")) continue;
		const path = (e.raw?.uri ?? "").split("?")[0] ?? "";
		const mentions = opts.watched.test(JSON.stringify([path, e.resource ?? null]));
		const zoneWide =
			path.includes(`/zones/${opts.zoneId}/`) &&
			/\/(rulesets|snippets|workers\/routes)(\/|$)/.test(path);
		if (!mentions && !zoneWide && !path.includes("/logpush/")) continue;
		const readsData = DATA_READ.test(path) || (TAIL.test(path) && e.raw?.method !== "GET");
		if (e.action.type === "view" && !(mentions && readsData)) continue;
		const at = Date.parse(e.action.time);
		// Cloudflare logs an account-owned token's change as the account's and names no token, so
		// any of them inside a deploy run counts as the deploy.
		const deployToken =
			e.actor.type === "account" && (!e.actor.token_id || e.actor.token_id === opts.deployTokenId);
		if (deployToken && opts.deployRuns.some((r) => at >= r.from && at <= r.to)) continue;
		const by = deployToken ? "an account token, outside a deploy run" : who(e.actor);
		const what = [e.action.type, e.raw?.method, opts.redact(path)].filter(Boolean).join(" ");
		out.push(`${e.action.time} ${by}: ${what}`);
	}
	return out;
}

const hidden = new Map<string, string>();
const redact = (s: string) => {
	let out = s;
	for (const [value, label] of hidden) out = out.replaceAll(value, label);
	return out;
};

type Envelope<T> = {
	success: boolean;
	errors?: { code: number; message: string }[];
	result: T;
	result_info?: { cursor?: string };
};

const errorText = (errors: Envelope<unknown>["errors"]) =>
	(errors ?? []).map((e) => `${e.code} ${e.message}`).join("; ");

function cloudflare(token: string) {
	const get = (path: string) =>
		fetch(`${API}${path}`, { headers: { authorization: `Bearer ${token}` } });
	const api = async <T>(path: string): Promise<Envelope<T>> => {
		const res = await get(path);
		const body = (await res.json().catch(() => ({}))) as Partial<Envelope<T>>;
		if (!res.ok || !body.success)
			throw new Error(
				redact(`${path.split("?")[0]}: ${errorText(body.errors) || `HTTP ${res.status}`}`),
			);
		return body as Envelope<T>;
	};
	return { api, get };
}

async function github<T>(path: string): Promise<T> {
	const headers: Record<string, string> = { accept: "application/vnd.github+json" };
	if (process.env.GH_TOKEN) headers.authorization = `Bearer ${process.env.GH_TOKEN}`;
	const res = await fetch(`https://api.github.com/repos/${REPO}${path}`, { headers });
	if (!res.ok)
		throw Object.assign(new Error(`GitHub ${path}: HTTP ${res.status}`), { status: res.status });
	return (await res.json()) as T;
}

async function onMain(sha: string): Promise<boolean> {
	try {
		const { status } = await github<{ status: string }>(`/compare/main...${sha}`);
		return status === "behind" || status === "identical";
	} catch (e) {
		if ((e as { status?: number }).status === 404) return false;
		throw e;
	}
}

/** When each recent service-deploy.yml run was running, padded by a minute each side. A run can
 * wait days for its approval, so this looks back further than the audit window. */
async function deployRuns(since: Date): Promise<{ from: number; to: number }[]> {
	const day = new Date(since.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
	const { workflow_runs } = await github<{
		workflow_runs: { run_started_at: string; updated_at: string; status: string }[];
	}>(`/actions/workflows/${DEPLOY_WORKFLOW}/runs?created=>=${day}&per_page=100`);
	return workflow_runs.map((r) => ({
		from: Date.parse(r.run_started_at) - 60_000,
		to: (r.status === "completed" ? Date.parse(r.updated_at) : Date.now()) + 60_000,
	}));
}

/** Builds run dependencies' install scripts, which have no business with either token. */
export function childEnv(): NodeJS.ProcessEnv {
	const { CLOUDFLARE_API_TOKEN: _cf, GH_TOKEN: _gh, ...rest } = process.env;
	return { ...rest, CI: "true" };
}

function run(cmd: string, args: string[], cwd: string): string {
	try {
		return execFileSync(cmd, args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			env: childEnv(),
			maxBuffer: 64 << 20,
		});
	} catch (e) {
		const err = e as { stdout?: string; stderr?: string };
		const tail = `${err.stdout ?? ""}${err.stderr ?? ""}`.trim().split("\n").slice(-20).join("\n");
		throw new Error(`${cmd} ${args.join(" ")} failed:\n${tail}`);
	}
}

/** The Worker of the checkout at `root`, built as `wrangler deploy` builds it, into `outDir`. */
export function build(root: string, outDir: string, service: Service): void {
	run(
		"pnpm",
		["exec", "wrangler", "deploy", "--dry-run", "--env=", "--outdir", outDir],
		join(root, service.project),
	);
}

/** `sha`'s tree in `dir`/src with the service's dependencies installed from its lockfile. */
export function checkout(sha: string, dir: string, service: Service): string {
	try {
		run("git", ["cat-file", "-e", `${sha}^{commit}`], ROOT);
	} catch {
		run(
			"git",
			["fetch", "--quiet", "--no-tags", "--depth=1", `https://github.com/${REPO}.git`, sha],
			ROOT,
		);
	}
	const src = join(dir, "src");
	mkdirSync(src);
	run("git", ["archive", "--format=tar", "-o", join(dir, "src.tar"), sha], ROOT);
	run("tar", ["-xf", join(dir, "src.tar"), "-C", src], dir);
	run("pnpm", ["install", "--frozen-lockfile", "--filter", `${service.package}...`], src);
	return src;
}

async function liveModules(res: Response): Promise<Map<string, Buffer>> {
	const out = new Map<string, Buffer>();
	for (const [name, value] of await res.formData())
		out.set(
			name,
			typeof value === "string" ? Buffer.from(value) : Buffer.from(await value.arrayBuffer()),
		);
	return out;
}

interface Deployment {
	created_on: string;
	versions: { version_id: string; percentage: number }[];
}
interface Version {
	id: string;
	annotations?: Record<string, string>;
	resources: {
		script: { etag: string };
		script_runtime: Live["runtime"];
		bindings: Binding[];
	};
}

const short = (s: string) => s.slice(0, 8);

async function watch(service: Service, mode: { deployed?: string }): Promise<Line[]> {
	const token = process.env.CLOUDFLARE_API_TOKEN;
	if (!token) throw new Error("CLOUDFLARE_API_TOKEN is not set");
	const cf = cloudflare(token);
	const { api } = cf;
	const lines: Line[] = [];
	const ok = (text: string) => {
		lines.push({ ok: true, text });
	};
	const fail = (text: string) => {
		lines.push({ ok: false, text });
	};
	const attempt = async (what: string, fn: () => Promise<void>) => {
		try {
			await fn();
		} catch (e) {
			fail(`couldn't check ${what}: ${(e as Error).message}`);
		}
	};

	let account = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
	if (!account) {
		const accounts = (await api<{ id: string }[]>("/accounts")).result;
		if (accounts.length !== 1)
			throw new Error(`the token reaches ${accounts.length} accounts, not 1`);
		account = accounts[0]?.id ?? "";
	}
	hidden.set(account, "<account>");
	const zoneInfo = (
		await api<{ id: string; plan?: { legacy_id?: string; name?: string } }[]>(`/zones?name=${ZONE}`)
	).result[0];
	const zone = zoneInfo?.id;
	if (!zone) throw new Error(`the token can't see ${ZONE}`);
	hidden.set(zone, "<zone>");
	const script = `/accounts/${account}/workers/scripts/${service.script}`;

	const deployments = (await api<{ deployments: Deployment[] }>(`${script}/deployments`)).result
		.deployments;
	const current = deployments.sort((a, b) => b.created_on.localeCompare(a.created_on))[0];
	if (!current) throw new Error(`${service.script} has no deployment`);
	const [first, ...more] = current.versions;
	if (!first || more.length || first.percentage !== 100)
		fail(`the deployment splits requests between ${current.versions.length} versions`);
	const version = (await api<Version>(`${script}/versions/${first?.version_id}`)).result;
	const sha = version.annotations?.["workers/tag"] ?? "";
	const deployedAt = current.created_on.replace(/\.\d+Z$/, "Z");
	if (!/^[0-9a-f]{40}$/.test(sha))
		fail(
			`version ${short(version.id)}, live since ${deployedAt}, names no commit: it wasn't deployed by ${DEPLOY_WORKFLOW}`,
		);
	else if (
		mode.deployed &&
		sha !== (process.env.GITHUB_SHA ?? run("git", ["rev-parse", "HEAD"], ROOT).trim())
	)
		fail(`version ${short(version.id)} names ${short(sha)}, not this checkout`);
	else if (!(await onMain(sha)))
		fail(`version ${short(version.id)} names ${sha}, which isn't on main`);
	else
		ok(`Live: version ${short(version.id)}, all requests, since ${deployedAt}, from commit ${sha}`);

	const work = mkdtempSync(join(tmpdir(), "service-watch-"));
	try {
		let root = ROOT;
		let outDir = mode.deployed ? resolve(mode.deployed) : "";
		if (!mode.deployed && /^[0-9a-f]{40}$/.test(sha)) {
			root = checkout(sha, work, service);
			outDir = join(work, "out");
			build(root, outDir, service);
		}
		const projectDir = join(root, service.project);
		const config = readConfig(root, service);

		await attempt("the code", async () => {
			const res = await cf.get(`${script}/content/v2`);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const etag = (res.headers.get("etag") ?? "").replaceAll('"', "");
			if (etag !== version.resources.script.etag) {
				fail(
					"the code Cloudflare returns is not the deployed version's (a newer one was uploaded)",
				);
				return;
			}
			const modules = await liveModules(res);
			if (!outDir) return;
			const problems = bundleDifferences(modules, outDir, projectDir);
			for (const p of problems) fail(p);
			if (!problems.length)
				ok(
					`Code: the build of that commit, byte for byte (index.js sha256 ${sha256(modules.get("index.js"))})`,
				);
		});

		await attempt("the settings", async () => {
			const [settings, schedules, domains, routes, subdomain] = await Promise.all([
				api<Live["settings"]>(`${script}/settings`),
				api<{ schedules: { cron: string }[] }>(`${script}/schedules`),
				api<Live["domains"]>(`/accounts/${account}/workers/domains`),
				api<Live["routes"]>(`/zones/${zone}/workers/routes`),
				api<Live["subdomain"]>(`${script}/subdomain`),
			]);
			lines.push(
				...configFindings(
					config,
					{
						runtime: version.resources.script_runtime,
						bindings: version.resources.bindings,
						settings: settings.result,
						crons: schedules.result.schedules.map((s) => s.cron),
						domains: domains.result,
						routes: routes.result,
						subdomain: subdomain.result,
					},
					service,
				),
			);
		});

		if (mode.deployed) return lines;

		// Off the Worker, a request to the zone can be logged or rewritten only by features the Free
		// plan lacks: Snippets (Pro), Instant Logs (Business), Logpush of its requests (Enterprise).
		// Listing Logpush jobs takes a token that can also create them.
		if (zoneInfo?.plan?.legacy_id === "free")
			ok(
				`Zone: ${ZONE} is on the Free plan, so no Snippet, Instant Logs or Logpush sees its requests`,
			);
		else
			fail(
				`${ZONE} is on the ${zoneInfo?.plan?.name} plan: its Snippets, Instant Logs and Logpush aren't checked`,
			);

		await attempt("the audit log", async () => {
			const before = new Date();
			const since = new Date(before.getTime() - AUDIT_HOURS * 3_600_000);
			const entries: AuditEntry[] = [];
			let cursor = "";
			for (let page = 0; page < 50; page++) {
				const q = new URLSearchParams({
					since: since.toISOString(),
					before: before.toISOString(),
					limit: "1000",
					...(cursor ? { cursor } : {}),
				});
				const res = await api<AuditEntry[]>(`/accounts/${account}/logs/audit?${q}`);
				entries.push(...res.result);
				cursor = res.result.length ? (res.result_info?.cursor ?? "") : "";
				if (!cursor) break;
			}
			if (!DEPLOY_TOKEN_ID) fail("DEPLOY_TOKEN_ID is not set, so no change can count as a deploy");
			const found = auditFindings(entries, {
				watched: watchedPattern(
					config,
					service,
					version.resources.bindings.flatMap((b) =>
						typeof b.namespace_id === "string" ? [b.namespace_id] : [],
					),
				),
				zoneId: zone,
				deployTokenId: DEPLOY_TOKEN_ID,
				deployRuns: await deployRuns(since),
				redact,
			});
			for (const f of found) fail(`Changed outside ${DEPLOY_WORKFLOW}: ${f}`);
			if (!found.length)
				ok(`Audit log, last ${AUDIT_HOURS} hours: every change came from a ${DEPLOY_WORKFLOW} run`);
		});
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
	return lines;
}

function report(name: string, lines: Line[]): boolean {
	const text = [
		`Hosted ${name}, checked ${new Date().toISOString().replace(/\.\d+Z$/, "Z")}`,
		"",
		...lines.map((l) => `${l.ok ? "ok  " : "FAIL"}  ${l.text}`),
	].join("\n");
	console.log(text);
	if (process.env.GITHUB_STEP_SUMMARY)
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\`\`\`\n${text}\n\`\`\`\n`);
	return lines.every((l) => l.ok);
}

const readConfig = (root: string, service: Service) =>
	parseJsonc(readFileSync(join(root, service.project, "wrangler.jsonc"), "utf8")) as WranglerConfig;

async function main(args: string[]): Promise<boolean> {
	if (args[0] === "--token-id") {
		const token = process.env.CLOUDFLARE_API_TOKEN ?? "";
		const account = process.env.CLOUDFLARE_ACCOUNT_ID;
		const path = account ? `/accounts/${account}/tokens/verify` : "/user/tokens/verify";
		const { id } = (await cloudflare(token).api<{ id: string }>(path)).result;
		console.log(id);
		if (id !== DEPLOY_TOKEN_ID)
			console.error(`not DEPLOY_TOKEN_ID (${DEPLOY_TOKEN_ID || "unset"})`);
		return id === DEPLOY_TOKEN_ID;
	}
	const [name = "", flag, dir] = args;
	const service = SERVICES[name];
	if (service && flag === "--build" && dir) {
		build(ROOT, resolve(dir), service);
		console.log(`index.js sha256 ${sha256(readFileSync(join(resolve(dir), "index.js")))}`);
		return true;
	}
	if (service && flag === "--describe") {
		const d1 = readConfig(ROOT, service).d1_databases?.[0]?.database_name ?? "";
		console.log(`project=${service.project}\npackage=${service.package}\nd1=${d1}`);
		return true;
	}
	if (service && flag === "--deployed" && dir)
		return report(name, await watch(service, { deployed: dir }));
	if (service && flag === undefined) return report(name, await watch(service, {}));
	throw new Error(
		`usage: service-watch.ts <${Object.keys(SERVICES).join("|")}> [--build <dir> | --deployed <dir> | --describe] | --token-id`,
	);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).then(
		(passed) => process.exit(passed ? 0 : 1),
		(e: Error) => {
			console.error(redact(e.message));
			process.exit(1);
		},
	);
}
