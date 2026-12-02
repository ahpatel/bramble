// One holder of a named lock at a time, across every context an app runs: an extension's popup,
// options page, offscreen document and background share Web Locks, being one origin. Where Web
// Locks are missing, a promise chain does the same within this context. Not reentrant: never take
// a lock again inside its own `run`.

/** A lock by this name: `run` waits for every earlier holder to finish. */
export function namedLock(name: string): <T>(run: () => Promise<T>) => Promise<T> {
	let chain: Promise<unknown> = Promise.resolve();
	return <T>(run: () => Promise<T>): Promise<T> => {
		const locks = (globalThis.navigator as { locks?: LockManager } | undefined)?.locks;
		if (locks) return locks.request(name, run) as Promise<T>;
		const next = chain.then(run);
		chain = next.catch(() => {});
		return next;
	};
}

/** One vault writer at a time. */
export const withVaultWriteLock = namedLock("bramble:vault-write");
