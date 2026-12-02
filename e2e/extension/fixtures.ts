import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type BrowserContext, test as base, chromium } from "@playwright/test";

const dir = path.dirname(fileURLToPath(import.meta.url));
/** The built, unpacked Chromium extension. Build it first: `pnpm --filter @vault/platform-extension build:chromium`.
 * EXTENSION_DIR picks another build (the combining e2e's). */
const EXTENSION_PATH = path.resolve(
	dir,
	"../../clients/extension",
	process.env.EXTENSION_DIR ?? "dist-chromium",
);

/** "1.44.0" before "1.45.0": released versions compared part by part. */
function versionBefore(a: string, b: string): boolean {
	const x = a.split(".").map(Number);
	const y = b.split(".").map(Number);
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
	}
	return false;
}

const keyed = new Map<string, string>();

/** A build whose manifest lacks the dev `key` (a release zip, unpacked) gets it in a copy, so it loads
 * under this build's id and relaunching a profile on either is an update in place. */
function withDevKey(build: string): string {
	const manifest = JSON.parse(readFileSync(path.join(build, "manifest.json"), "utf8"));
	if (manifest.key !== undefined) return build;
	const cached = keyed.get(build);
	if (cached && existsSync(cached)) return cached;
	const source = path.resolve(dir, "../../packages/manifests/chromium/manifest.json");
	const copy = mkdtempSync(path.join(tmpdir(), "bramble-old-build-"));
	cpSync(build, copy, { recursive: true });
	manifest.key = JSON.parse(readFileSync(source, "utf8")).key;
	writeFileSync(path.join(copy, "manifest.json"), JSON.stringify(manifest, null, "\t"));
	keyed.set(build, copy);
	return copy;
}

/**
 * A released extension build to run a spec against, from BRAMBLE_OLD_EXTENSION: one build's
 * dist-chromium (or its release zip, unpacked), or several joined with the path delimiter. Each spec
 * names the versions it needs, so none passes with a build it says nothing about: `path` is null,
 * and `why` says what was wanted and what was given, when none fits.
 */
export function olderExtension(want: { before?: string; atLeast?: string } = {}): {
	path: string | null;
	why: string;
} {
	const given = (process.env.BRAMBLE_OLD_EXTENSION ?? "").split(path.delimiter).filter(Boolean);
	const builds = given.map((build) => ({
		build,
		version: JSON.parse(readFileSync(path.join(build, "manifest.json"), "utf8")).version as string,
	}));
	const fits = builds.find(
		({ version }) =>
			(want.before === undefined || versionBefore(version, want.before)) &&
			(want.atLeast === undefined || !versionBefore(version, want.atLeast)),
	);
	const needs = [want.before && `before ${want.before}`, want.atLeast && `${want.atLeast} or later`]
		.filter(Boolean)
		.join(" and ");
	const had = builds.length > 0 ? builds.map((b) => b.version).join(", ") : "none";
	return {
		path: fits ? withDevKey(fits.build) : null,
		why: `needs BRAMBLE_OLD_EXTENSION with a released extension build${needs ? ` ${needs}` : ""} (given: ${had})`,
	};
}

/**
 * Launch a persistent Chromium with the extension loaded and resolve its id from the MV3
 * background service worker. Each call gets its own throwaway profile, so two calls are two
 * independent "devices" (used by the sync test). Headless by default (Chromium's new headless
 * loads MV3 extensions); set HEADED=1 to watch it.
 */
export async function launchExtensionContext(
	reuseProfileDir?: string,
	extensionPath = EXTENSION_PATH,
): Promise<{
	context: BrowserContext;
	extensionId: string;
	profileDir: string;
}> {
	// Pass an existing dir to relaunch the SAME profile - a real browser restart (persisted
	// chrome.storage.local carries over). Omit it for a fresh throwaway "device". The manifest
	// pins the id, so relaunching with another build's path is an update in place.
	const profileDir = reuseProfileDir ?? mkdtempSync(path.join(tmpdir(), "bramble-e2e-"));
	const context = await chromium.launchPersistentContext(profileDir, {
		// `channel: "chromium"` runs Chromium's NEW headless, which (unlike the default/old headless)
		// actually loads MV3 extensions and starts their service worker. HEADED=1 shows the window.
		channel: "chromium",
		// The specs match English UI strings; a host in another locale would translate them.
		locale: "en-US",
		...(process.env.HEADED ? { headless: false } : {}),
		args: [
			`--disable-extensions-except=${extensionPath}`,
			`--load-extension=${extensionPath}`,
			"--no-sandbox",
			// For launch-fill.spec.ts, which needs real navigations to several sites.
			"--host-resolver-rules=MAP launch.test 127.0.0.1, MAP *.launch.test 127.0.0.1, MAP other-site.test 127.0.0.1",
		],
	});
	let [sw] = context.serviceWorkers();
	if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 30_000 });
	const extensionId = new URL(sw.url()).host;
	// No barrier against the SW's one-time migration on purpose. It used to poll for
	// `vault.registry`, which migrateNamespacing publishes BEFORE the ghost-record reap it was
	// meant to wait out, and which already exists on a reused profile — so it never held anything
	// back. The reap now spares records too young to distinguish from a create in progress and
	// re-reads before writing, so racing it is safe (see clients/extension/src/storage.ts).
	return { context, extensionId, profileDir };
}

/** Single-device fixture: `context` + `extensionId` for tests that only need one browser. */
export const test = base.extend<{ context: BrowserContext; extensionId: string }>({
	// biome-ignore lint/correctness/noEmptyPattern: Playwright requires the fixtures destructuring param.
	context: async ({}, use, testInfo) => {
		const { context, profileDir } = await launchExtensionContext();
		// Most specs drive the panel policy, which is what "focus" mode means. The quiet default
		// is a product choice with its own spec (autofill-inline.spec.ts), and that spec sets the
		// pref back to "icon" explicitly, so neither mode is tested by accident. Rows start at the
		// product default too; the specs that assert compact rows set them explicitly.
		const [sw] = context.serviceWorkers();
		if (sw) {
			await sw
				.evaluate(() =>
					chrome.storage.local.set({
						"pref.autofillTrigger": "focus",
						"pref.autofillDensity": "comfortable",
					}),
				)
				.catch(() => {});
		}
		// A CI retry is traced here because `use.trace` never reaches a launchPersistentContext.
		const trace = !!process.env.CI && testInfo.retry > 0;
		if (trace) await context.tracing.start({ screenshots: true, snapshots: true });
		await use(context);
		if (trace) {
			const failed = testInfo.status !== testInfo.expectedStatus;
			await context.tracing.stop(failed ? { path: testInfo.outputPath("trace.zip") } : undefined);
		}
		await context.close();
		rmSync(profileDir, { recursive: true, force: true });
	},
	extensionId: async ({ context }, use) => {
		let [sw] = context.serviceWorkers();
		if (!sw) sw = await context.waitForEvent("serviceworker");
		await use(new URL(sw.url()).host);
	},
});

export const expect = test.expect;
