// Hearing out a device the roster doesn't hold. The handshake proves the key it claims, and the
// first message every version sends after one carries its roster, which is all that is read of it:
// its own entry and the records naming it go on the waiting list, and it is sent nothing. Anyone
// holding the group key can knock, so every step is bounded. See
// docs/p2p-sync-revocation-hardening.md, "A device the roster doesn't hold".

import { z } from "zod";
import { withTimeout } from "../../util/with-timeout";
import type { RosterPayload } from "..";
import type { WaitingResult } from "../admission-store";
import { eachValid, RosterKeySchema } from "../roster-limits";
import { currentRoster, type HearingGate, type Stranger } from "./peer-auth";
import { type JudgeOptions, judgeIntroduction } from "./roster-judge";
import { parseFrame } from "./secure-channel";

/** How many devices hearings keep waiting in ten minutes. Refusals and failures don't count, so junk
 * can't use them up, nor do devices with no record, which take two places on the list at most. */
const HEARINGS = 8;
const HEARING_WINDOW_MS = 10 * 60_000;
/** When one is heard again: hours after it was kept waiting, for records it gains later; half an
 * hour after one with none, kept or not, for the one its master password signs once typed there; a
 * day after a refusal, or as soon as this device's roster changes, which may change the answer; and
 * ten minutes after a hearing that failed on the way or found no room, doubling each time, up to six
 * hours. */
const KEPT_AGAIN_MS = 6 * 3_600_000;
const UNVOUCHED_AGAIN_MS = 30 * 60_000;
const REFUSED_AGAIN_MS = 24 * 3_600_000;
const FAILED_AGAIN_MS = 10 * 60_000;
/** How long a stranger has after its handshake to send its first frame, and how fast it must send
 * after that, in characters a millisecond (16 KiB a second): every version sends at once, and a
 * released one, its whole vault first, far faster. Two minutes at most whatever it sends. */
const FIRST_FRAME_MS = 10_000;
const MIN_CHARS_PER_MS = 16;
const HEARING_MS = 120_000;
/** How long reading the hearing log, and whether the user declined a stranger, may take before the
 * handshake: a read that never answers would hold that stranger's connection open for good. */
const GATE_READ_MS = 5_000;
/** How long judging the roster it sent, and keeping its device, may take. */
const JUDGE_MS = 30_000;
const KEEP_MS = 30_000;
/** The most of that first message read, a frame at a time: a released build sends its vault first. */
export const HEARING_CHARS = 16 * 1024 * 1024;
/** The longest roster kept from it; no group's comes near. */
export const ROSTER_CHARS = 1024 * 1024;
/** The longest frame (a Noise frame's ciphertext in base64, in its wrapper) and the most frames. */
const FRAME_CHARS = 96 * 1024;
const FRAMES = 1024;
/** After a hearing the peer may still be sending, and over the relay nothing tells it this end has
 * closed, so its next frame would open another connection. Read and drop what it sends until it has
 * been quiet this long (it gives up on a silent peer after 20 s), or a minute has passed. */
const QUIET_MS = 20_000;
const DRAIN_MS = 60_000;
/** A turn that never got past its handshake is given up after this, and any turn after this, so
 * one stuck anywhere can't stop the hearings. */
const HANDSHAKE_TURN_MS = 30_000;
const TURN_MS = HANDSHAKE_TURN_MS + HEARING_MS + JUDGE_MS + KEEP_MS;
/** Devices that knock while another is heard wait in line, eight at most, and are heard next in the
 * order they came, while they keep coming back: a released build knocks every 30 s. */
const LINE = 8;
const LINE_LIVE_MS = 45_000;
/** How many devices' next hearings a vault remembers. */
const REMEMBERED = 256;

export type HearingOutcome = "kept" | "unvouched" | "refused" | "failed" | "full";

/** When one device may be heard again, as a vault remembers it: `roster` is the fingerprint of the
 * roster a refusal was judged against. */
const WaitSchema = z.object({
	key: RosterKeySchema,
	until: z.number(),
	failures: z.number().int().min(0).max(64),
	roster: z.number().optional(),
});
type Wait = z.infer<typeof WaitSchema>;
const HearingLogSchema = z.object({ v: z.literal(1), after: eachValid(WaitSchema) });

/** Where a vault keeps when each device may be heard again, so a new session doesn't forget it. */
export interface HearingLog {
	load(): Promise<unknown>;
	save(log: unknown): Promise<void>;
}

export interface Hearings extends HearingGate {
	/** After the handshake: start the hearing of the stranger whose turn it is. Null when it isn't its
	 * turn any more, or the session stopped. Run the returned function when done. */
	begin(peerPub: string): (() => void) | null;
	/** How it went, and the roster it was judged against. */
	heard(peerPub: string, outcome: HearingOutcome, roster: RosterPayload): void;
	/** The session stopped: no more turns. */
	stop(): void;
}

/** A roster's fingerprint, to tell whether it changed since a refusal. */
function fingerprint(roster: RosterPayload): number {
	const s = JSON.stringify(roster);
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
	return h >>> 0;
}

/** Who a session hears out, and when: one at a time, from the handshake to the end of its hearing,
 * the ones that knock meanwhile in line behind it. `isDeclined` is the user's own word, asked before
 * any handshake; `log` keeps when each may be heard again across sessions. */
export function hearings(
	opts: { isDeclined?: (publicKey: string) => Promise<boolean>; log?: HearingLog } = {},
): Hearings {
	const { isDeclined, log } = opts;
	const recent: number[] = [];
	const after = new Map<string, Omit<Wait, "key">>();
	const line: { key: string; seen: number }[] = [];
	let turn: { peerPub: string; at: number; heard: boolean } | null = null;
	let stopped = false;
	// A log that can't be read, or isn't read in time, is an empty one.
	const loaded = (async () => {
		const read = log ? withTimeout(log.load(), GATE_READ_MS, "hearing log") : undefined;
		const parsed = HearingLogSchema.safeParse(await read?.catch(() => undefined));
		if (!parsed.success) return;
		for (const { key, ...wait } of parsed.data.after) if (!after.has(key)) after.set(key, wait);
	})();
	let saving: Promise<void> = Promise.resolve();
	const save = () => {
		if (!log) return;
		const kept = [...after]
			.sort(([, x], [, y]) => y.until - x.until)
			.slice(0, REMEMBERED)
			.map(([key, wait]) => ({ key, ...wait }));
		saving = saving.then(() => log.save({ v: 1, after: kept }).catch(() => {}));
	};
	const window = (now: number) => {
		while (recent.length > 0 && now - (recent[0] as number) >= HEARING_WINDOW_MS) recent.shift();
		return recent.length < HEARINGS;
	};
	const free = (now: number) => {
		if (turn && now - turn.at > (turn.heard ? TURN_MS : HANDSHAKE_TURN_MS)) turn = null;
		while (line.length > 0 && now - (line[0] as { seen: number }).seen > LINE_LIVE_MS) line.shift();
		return turn === null;
	};
	const waits = (peerPub: string, roster: RosterPayload, now: number) => {
		const was = after.get(peerPub);
		const changed = was?.roster !== undefined && was.roster !== fingerprint(roster);
		return was !== undefined && was.until > now && !changed;
	};
	return {
		async mayHear(peerPub, roster) {
			await loaded;
			if (stopped || roster.revokedKeys?.includes(peerPub) || waits(peerPub, roster, Date.now()))
				return false;
			// The user's own word, unread or not read in time: not heard this time, asked again next.
			const declined = isDeclined
				? await withTimeout(isDeclined(peerPub), GATE_READ_MS, "declined").catch(() => true)
				: false;
			if (declined) return false;
			const now = Date.now();
			if (stopped || !window(now)) return false;
			// Busy, or kept for the one first in line: wait in line, while there's room.
			const head = free(now) ? line[0] : undefined;
			if (turn === null && (head === undefined || head.key === peerPub)) {
				if (head) line.shift();
				turn = { peerPub, at: now, heard: false };
				return true;
			}
			const queued = line.find((q) => q.key === peerPub);
			if (queued) queued.seen = now;
			else if (line.length < LINE) line.push({ key: peerPub, seen: now });
			return false;
		},
		abandon(peerPub) {
			if (turn?.peerPub === peerPub && !turn.heard) turn = null;
		},
		begin(peerPub) {
			if (stopped || turn?.peerPub !== peerPub || turn.heard) return null;
			const mine = { peerPub, at: Date.now(), heard: true };
			turn = mine;
			return () => {
				if (turn === mine) turn = null;
			};
		},
		heard(peerPub, outcome, roster) {
			const now = Date.now();
			if (outcome === "kept" || outcome === "full") recent.push(now);
			// Forgotten only long after its wait ran out: failures in a row count up until then.
			for (const [key, was] of after) if (was.until + KEPT_AGAIN_MS <= now) after.delete(key);
			const failures =
				outcome === "failed" || outcome === "full"
					? Math.min((after.get(peerPub)?.failures ?? 0) + 1, 64)
					: 0;
			after.delete(peerPub);
			if (outcome === "kept") after.set(peerPub, { until: now + KEPT_AGAIN_MS, failures });
			else if (outcome === "unvouched")
				after.set(peerPub, { until: now + UNVOUCHED_AGAIN_MS, failures });
			else if (outcome === "refused")
				after.set(peerPub, {
					until: now + REFUSED_AGAIN_MS,
					failures,
					roster: fingerprint(roster),
				});
			else
				after.set(peerPub, {
					until: now + Math.min(FAILED_AGAIN_MS * 2 ** (failures - 1), KEPT_AGAIN_MS),
					failures,
				});
			// The oldest waits go first, past what a vault remembers.
			while (after.size > REMEMBERED) after.delete(after.keys().next().value as string);
			save();
		},
		stop() {
			stopped = true;
			turn = null;
			line.length = 0;
		},
	};
}

const SPECIAL = /["\\]/g;

/**
 * Reads a sync envelope as it arrives and keeps only its roster, so a whole vault is never parsed
 * or kept. Every version's first message is one: `{"entries":"…","roster":"…"}` from released ones,
 * `{"roster":"…","entries":"…"}` from this one, a flat object of strings (and `resend`'s boolean),
 * as JSON.stringify writes it. Anything else is refused.
 */
export class EnvelopeScanner {
	private state:
		| "start"
		| "first"
		| "next"
		| "key"
		| "colon"
		| "value"
		| "string"
		| "escape"
		| "literal"
		| "after"
		| "end"
		| "bad" = "start";
	private key = "";
	private literal = 0;
	private capture: string[] | null = null;
	private captured = 0;
	private found: string | null = null;

	constructor(private readonly limit: number) {}

	/** The roster's JSON, once found; null too when it isn't a valid JSON string. */
	roster(): string | null {
		if (this.found === null) return null;
		try {
			return JSON.parse(`"${this.found}"`) as string;
		} catch {
			return null;
		}
	}

	/** Read the next piece: "found" once the roster is whole, "bad" when this isn't an envelope or
	 * its roster is too long, "more" otherwise. */
	feed(piece: string): "more" | "found" | "bad" {
		if (this.found !== null) return "found";
		let i = 0;
		while (i < piece.length) {
			const c = piece[i] as string;
			switch (this.state) {
				case "start":
					this.state = c === "{" ? "first" : "bad";
					i++;
					break;
				case "first":
				case "next":
					if (c === "}" && this.state === "first") this.state = "end";
					else if (c === '"') {
						this.key = "";
						this.state = "key";
					} else this.state = "bad";
					i++;
					break;
				case "key":
					if (c === '"') this.state = "colon";
					else if (c === "\\" || this.key.length >= 16) this.state = "bad";
					else this.key += c;
					i++;
					break;
				case "colon":
					this.state = c === ":" ? "value" : "bad";
					i++;
					break;
				case "value":
					if (c === '"') {
						this.capture = this.key === "roster" ? [] : null;
						this.state = "string";
					} else if (/[-0-9tfn]/.test(c)) {
						this.literal = 1;
						this.state = "literal";
					} else this.state = "bad";
					i++;
					break;
				case "string": {
					SPECIAL.lastIndex = i;
					const stop = SPECIAL.exec(piece)?.index ?? piece.length;
					if (!this.take(piece.slice(i, stop))) return "bad";
					if (stop === piece.length) {
						i = stop;
						break;
					}
					i = stop + 1;
					if (piece[stop] === "\\") {
						if (!this.take("\\")) return "bad";
						this.state = "escape";
					} else if (this.capture) {
						this.found = this.capture.join("");
						return "found";
					} else this.state = "after";
					break;
				}
				case "escape":
					if (!this.take(c)) return "bad";
					this.state = "string";
					i++;
					break;
				case "literal":
					if (c === ",") this.state = "next";
					else if (c === "}") this.state = "end";
					else if (!/[-+.0-9a-zA-Z]/.test(c) || ++this.literal > 32) this.state = "bad";
					i++;
					break;
				case "after":
					this.state = c === "," ? "next" : c === "}" ? "end" : "bad";
					i++;
					break;
				case "end":
				case "bad":
					return "bad";
			}
			if (this.state === "bad") return "bad";
		}
		return "more";
	}

	private take(text: string): boolean {
		if (!this.capture) return true;
		this.captured += text.length;
		if (this.captured > this.limit) return false;
		this.capture.push(text);
		return true;
	}
}

const SLOW = Symbol("slow");

/** Its next frame, or SLOW when it hasn't come by `by` (a time); null once it's closed. */
async function recvBy(
	s: Pick<Stranger, "recv">,
	by: number | undefined,
): Promise<string | null | typeof SLOW> {
	if (by === undefined) return s.recv();
	const left = by - Date.now();
	if (left <= 0) return SLOW;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const slow = new Promise<typeof SLOW>((resolve) => {
		timer = setTimeout(() => resolve(SLOW), left);
	});
	try {
		return await Promise.race([s.recv(), slow]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The roster in a stranger's first message, read a frame at a time and no more of it than needed:
 * "refused" when it isn't a sync envelope or is too large, "failed" when the stranger went before its
 * roster was across, or was too slow: `by` gives, for the characters it has sent so far, when its
 * next frame must have come. Decryption errors throw.
 */
export async function readIntroduction(
	s: Pick<Stranger, "recv" | "decrypt">,
	by?: (sent: number) => number,
): Promise<string | "refused" | "failed"> {
	const scan = new EnvelopeScanner(ROSTER_CHARS);
	let read = 0;
	let sent = 0;
	const next = async () => {
		const raw = await recvBy(s, by?.(sent));
		if (typeof raw === "string") sent += raw.length;
		return raw;
	};
	const take = async (ciphertext: string) => {
		const plain = await s.decrypt(ciphertext);
		read += plain.length;
		return read > HEARING_CHARS ? "bad" : scan.feed(plain);
	};
	const roster = () => scan.roster() ?? "refused";
	const first = await next();
	if (first === null || first === SLOW) return "failed";
	if (first.length > FRAME_CHARS) return "refused";
	const head = parseFrame(first);
	if (!head) return (await take(first)) === "found" ? roster() : "refused";
	if (head.i !== 0 || head.n < 1 || head.n > FRAMES) return "refused";
	for (let i = 0; i < head.n; i++) {
		let frame = head;
		if (i > 0) {
			const raw = await next();
			if (raw === null || raw === SLOW) return "failed";
			if (raw.length > FRAME_CHARS) return "refused";
			const parsed = parseFrame(raw);
			if (!parsed || parsed.i !== i) return "failed";
			frame = parsed;
		}
		const r = await take(frame.c);
		if (r === "found") return roster();
		if (r === "bad") return "refused";
	}
	return "refused";
}

export interface HearOptions extends JudgeOptions {
	report: (status: string) => void;
	/** Keep the device that introduced itself: which it kept, if the host says. */
	pushWaiting: (json: string) => Promise<WaitingResult | undefined>;
	/** Whether the session this hearing belongs to has stopped: then nothing it heard is kept. */
	stopped: () => boolean;
}

const QUIET = Symbol("quiet");

/** Read and drop what the stranger still sends, until it goes quiet, then close it. */
async function drain(s: Stranger, stopped: () => boolean): Promise<void> {
	const until = Date.now() + DRAIN_MS;
	for (;;) {
		const left = until - Date.now();
		if (left <= 0 || stopped()) break;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const quiet = new Promise<typeof QUIET>((resolve) => {
			timer = setTimeout(() => resolve(QUIET), Math.min(QUIET_MS, left));
		});
		const frame = await Promise.race([s.recv(), quiet]);
		clearTimeout(timer);
		if (frame === null || frame === QUIET) break;
	}
	s.close();
}

/** Hear out one stranger, as the policy allows: judge the roster it sends, keep it waiting if it
 * checks out, and send it nothing. Every step has a deadline, so no stranger and no hung call can
 * hold the turn. */
export async function hear(opts: HearOptions, s: Stranger, policy: Hearings): Promise<void> {
	const short = s.peerPub.slice(0, 8);
	const turn = policy.begin(s.peerPub);
	if (!turn) {
		await s.forget();
		s.close();
		opts.report(`⚠ ${short} not in roster, ignoring`);
		return;
	}
	let outcome: HearingOutcome = "failed";
	let listed = false;
	const start = Date.now();
	const by = (sent: number) =>
		Math.min(start + FIRST_FRAME_MS + sent / MIN_CHARS_PER_MS, start + HEARING_MS);
	try {
		const roster = await withTimeout(readIntroduction(s, by), HEARING_MS, "introduction");
		if (roster === "refused" || roster === "failed") outcome = roster;
		else {
			const device = await withTimeout(
				judgeIntroduction(opts, roster, s.peerPub),
				JUDGE_MS,
				"judging",
			);
			if (!device) outcome = "refused";
			else if (!opts.stopped()) {
				const result = await withTimeout(
					opts.pushWaiting(JSON.stringify([device])),
					KEEP_MS,
					"keeping",
				);
				const id = device.entry.id;
				listed = !result || result.kept.includes(id);
				const full = result?.full.includes(id) === true && !listed;
				// One with no record takes two places at most, so it never counts against the window,
				// kept or not.
				outcome =
					device.records.length === 0
						? listed || full
							? "unvouched"
							: "refused"
						: listed
							? "kept"
							: full
								? "full"
								: "refused";
			}
		}
	} catch {
		outcome = "failed";
	} finally {
		turn();
		void s.forget();
	}
	if (opts.stopped()) {
		s.close();
		return;
	}
	policy.heard(s.peerPub, outcome, await currentRoster(opts));
	opts.report(
		outcome === "kept"
			? `⚠ ${short} not in roster, waiting to be let in`
			: outcome === "unvouched" && listed
				? `⚠ ${short} not in roster, and no record names it`
				: `⚠ ${short} not in roster, ignoring`,
	);
	await drain(s, opts.stopped);
}
