import { describe, expect, it } from "vitest";
import {
	admissionStore,
	admitWaiting,
	cardDevice,
	liveWaiting,
	mergeWaiting,
	shownName,
	unproven,
	type WaitingDevice,
	waitingName,
	waitingReason,
	waitingSigKeys,
} from "./admission-store";
import { activeDevices, type RosterEntry, type RosterPayload } from "./roster";

const entry = (id: string): RosterEntry => ({
	id,
	publicKey: `pk-${id}`,
	label: id,
	addedAt: 1,
	hlc: { wall: 1, counter: 0, node: id },
});
// Timestamps relative to now: a waiting device is forgotten after thirty days.
const T0 = Date.now();
const waiting = (id: string, at: number): WaitingDevice => ({
	entry: entry(id),
	records: [],
	at: T0 + at,
});

function meta() {
	const values = new Map<string, unknown>();
	return {
		values,
		getMeta: async <T>(key: string) => values.get(key) as T | undefined,
		setMeta: async <T>(key: string, value: T) => {
			values.set(key, value);
		},
		removeMeta: async (key: string) => {
			values.delete(key);
		},
	};
}

describe("the waiting list", () => {
	it("holds eight devices, the ones it saw first", () => {
		const list = Array.from({ length: 10 }, (_, i) => waiting(`d${i}`, i));
		expect(mergeWaiting([], list, T0 + 10).map((w) => w.entry.id)).toEqual([
			"d0",
			"d1",
			"d2",
			"d3",
			"d4",
			"d5",
			"d6",
			"d7",
		]);
	});

	it("newcomers can't push a device already waiting out", () => {
		const flood = Array.from({ length: 8 }, (_, i) => waiting(`junk${i}`, 2 + i));
		const merged = mergeWaiting([waiting("real", 1)], flood, T0 + 20);
		expect(merged.map((w) => w.entry.id)).toContain("real");
		expect(merged).toHaveLength(8);
	});

	it("keeps one per device: where it was first seen, with what it sent last", () => {
		const later = {
			...waiting("phone", 5),
			entry: { ...entry("phone"), label: "Phone (renamed)" },
		};
		expect(mergeWaiting([waiting("phone", 1)], [later], T0 + 6)).toEqual([
			{ ...later, at: T0 + 1 },
		]);
	});

	it("drops a device that has waited thirty days", () => {
		const DAY = 86_400_000;
		expect(mergeWaiting([waiting("old", 0)], [], T0 + 31 * DAY)).toEqual([]);
		expect(mergeWaiting([waiting("old", 0)], [], T0 + 29 * DAY)).toHaveLength(1);
		const none = { devices: [], revoked: [] };
		expect(liveWaiting([waiting("old", 0)], none, T0 + 31 * DAY)).toEqual([]);
	});

	it("shows a waiting device's name without hidden characters, and not too long", () => {
		expect(waitingName("Phone\u202e enohp ruoY\u200b")).toBe("Phone enohp ruoY");
		expect(waitingName("  Two   spaces\n")).toBe("Two spaces");
		const long = waitingName("x".repeat(80));
		expect(long.length).toBeLessThanOrEqual(32);
		expect(long.endsWith("…")).toBe(true);
	});

	it("drops a waiting device far past what any build writes, and keeps the rest", async () => {
		const m = meta();
		const store = admissionStore(m, (k) => `${k}:v1`);
		const huge = { ...waiting("x".repeat(2 * 1024 * 1024), 1) };
		m.values.set("sync.waiting:v1", [huge, waiting("phone", 2)]);
		expect((await store.waiting()).map((w) => w.entry.id)).toEqual(["phone"]);
	});

	it("is stored per vault, and a broken stored value reads as empty", async () => {
		const m = meta();
		m.values.set("sync.group:v1", { groupKey: "g", roster: { devices: [], revoked: [] } });
		const store = admissionStore(m, (k) => `${k}:v1`);
		await store.addWaiting([waiting("phone", 1)]);
		expect(await store.waiting()).toEqual([waiting("phone", 1)]);
		expect(m.values.has("sync.waiting:v1")).toBe(true);
		m.values.set("sync.waiting:v1", "junk");
		expect(await store.waiting()).toEqual([]);
		expect(await store.state()).toBeNull();
	});
});

describe("what still waits", () => {
	const roster = (devices: RosterEntry[], revoked: string[] = []) => ({
		devices,
		revoked: revoked.map((id) => ({ id, hlc: { wall: 1, counter: 0, node: id } })),
	});

	it("a device the roster now holds, or removed, is no longer waiting", () => {
		const list = [waiting("in", 1), waiting("gone", 2), waiting("still", 3)];
		expect(liveWaiting(list, roster([entry("in")], ["gone"])).map((w) => w.entry.id)).toEqual([
			"still",
		]);
	});

	const recordFor = (e: RosterEntry, key = "K") => ({
		kind: "admit" as const,
		key,
		devices: [{ id: e.id, publicKey: e.publicKey, addedAt: e.addedAt }],
		sig: "s",
	});

	it("only canonical signing keys are listed with the mailbox", () => {
		const good = btoa(String.fromCharCode(...new Uint8Array(32).fill(3)));
		const list = [
			{
				...waiting("a", 1),
				entry: { ...entry("a"), sigKey: good },
				records: [recordFor(entry("a"))],
			},
			{ ...waiting("b", 2), entry: { ...entry("b"), sigKey: "not-a-key" } },
			waiting("c", 3),
		];
		expect(waitingSigKeys(list)).toEqual([good]);
	});

	it("a device a member named with no record isn't listed with the mailbox", () => {
		// The review's proof: desktop 0.23.0 names a device with no record. Listed, it could post to the
		// mailbox, and a released build takes a listed sender's own record from its post and lets it in.
		const good = btoa(String.fromCharCode(...new Uint8Array(32).fill(3)));
		const named = { ...waiting("a", 1), entry: { ...entry("a"), sigKey: good } };
		expect(waitingSigKeys([named])).toEqual([]);
		expect(waitingSigKeys([{ ...named, records: [recordFor(named.entry, "J")] }])).toEqual([good]);
	});

	it("the card names a waiting device only while this device has no key", () => {
		const list = [waiting("phone", 1)];
		expect(cardDevice(list, roster([]), null)?.entry.id).toBe("phone");
		expect(cardDevice(list, roster([]), { slotId: "s", key: "K", previous: [] })).toBeNull();
		expect(cardDevice(list, roster([entry("phone")]), null)).toBeNull();
	});

	it("a device its records already admit isn't said to have none", () => {
		const record = {
			kind: "admit" as const,
			key: "K",
			devices: [{ id: "phone", publicKey: "pk-phone", addedAt: 1 }],
			sig: "s",
		};
		expect(waitingReason({ ...waiting("phone", 1), records: [record] }, "K", [])).toBe("ready");
	});
});

describe("a device that introduced itself", () => {
	const KEYED = { slotId: "s", key: "K", previous: [] };
	const recordFor = (e: RosterEntry, key = "K") => ({
		kind: "admit" as const,
		key,
		devices: [{ id: e.id, publicKey: e.publicKey, addedAt: e.addedAt }],
		sig: "s",
	});
	const introduced = (id: string, at: number, key: string | null = "K"): WaitingDevice => ({
		...waiting(id, at),
		records: key === null ? [] : [recordFor(entry(id), key)],
		introduced: true,
	});
	const empty = { devices: [], revoked: [] };

	it("never overrides what a member's roster said about that device", () => {
		const fromMember = { ...waiting("phone", 1), records: [recordFor(entry("phone"), "J")] };
		const impostor = { ...introduced("phone", 2), entry: { ...entry("phone"), publicKey: "pk-x" } };
		expect(mergeWaiting([fromMember], [impostor], T0 + 3)).toEqual([fromMember]);
		// With a record of its own from a member's roster, the member's word stands.
		expect(mergeWaiting([fromMember], [introduced("phone", 2)], T0 + 3)).toEqual([fromMember]);
	});

	it("never lends a device's own records to what a member's roster said of it", () => {
		// A member that names it with no record (desktop 0.23.0, or any build before admission) adds
		// nothing: the device still rests on its own word, and waits for the user's tap.
		const fromMember = waiting("phone", 1);
		const itself = introduced("phone", 2);
		for (const [held, added] of [
			[fromMember, itself],
			[itself, fromMember],
		] as const) {
			const [merged] = mergeWaiting([held], [added], T0 + 3);
			expect(merged?.introduced).toBe(true);
			expect(merged?.records).toEqual(itself.records);
		}
	});

	it("gives a member's entry no records of another device under its id", () => {
		// The re-review's proof: an introduction under one key, then a member naming that id with
		// another key. The member's entry wins, and keeps only what was said of it.
		const X1 = { ...introduced("xxx", 1), entry: { ...entry("xxx"), publicKey: "XKeyOne1" } };
		X1.records = [recordFor(X1.entry)];
		const X2 = { ...waiting("xxx", 2), entry: { ...entry("xxx"), publicKey: "XKeyTwo2" } };
		const [merged] = mergeWaiting([X1], [X2], T0 + 3);
		expect(merged?.entry.publicKey).toBe("XKeyTwo2");
		expect(merged?.records).toEqual([]);
		expect(waitingReason(merged as WaitingDevice, "K", [])).toBe("no_record");
	});

	it("nor another claim to the same id under another key", () => {
		const first = introduced("phone", 1);
		const second = { ...introduced("phone", 2), entry: { ...entry("phone"), publicKey: "pk-x" } };
		expect(mergeWaiting([first], [second], T0 + 3)).toEqual([first]);
	});

	it("stops being only its own word once a member's roster names it with a record", () => {
		const fromMember = { ...waiting("phone", 2), records: [recordFor(entry("phone"), "J")] };
		const merged = mergeWaiting([introduced("phone", 1)], [fromMember], T0 + 3);
		expect(merged).toEqual([{ ...fromMember, at: T0 + 1 }]);
	});

	it("can't crowd out a device a member named", () => {
		const flood = Array.from({ length: 8 }, (_, i) => introduced(`junk${i}`, i));
		const merged = mergeWaiting(flood, [waiting("real", 20)], T0 + 30);
		expect(merged).toHaveLength(8);
		expect(merged.map((w) => w.entry.id)).toContain("real");
	});

	it("isn't listed with the mailbox: only a member's roster can do that", () => {
		const good = btoa(String.fromCharCode(...new Uint8Array(32).fill(3)));
		const list = [{ ...introduced("a", 1), entry: { ...entry("a"), sigKey: good } }];
		expect(waitingSigKeys(list)).toEqual([]);
	});

	it("gets the card on a device with a key once a record it trusts names it", () => {
		const list = [waiting("member-named", 1), introduced("other-password", 2, "J")];
		expect(cardDevice(list, empty, KEYED)).toBeNull();
		const ready = introduced("phone", 3);
		expect(cardDevice([...list, ready], empty, KEYED)?.entry.id).toBe("phone");
		expect(cardDevice([ready, waiting("newer", 9)], empty, null)?.entry.id).toBe("newer");
	});

	it("comes in only when chosen, while a member-named device a record admits comes in anyway", () => {
		const list = [{ ...waiting("tablet", 1), records: [recordFor(entry("tablet"))] }];
		const own = introduced("phone", 2);
		const auto = admitWaiting(empty, [...list, own], KEYED);
		expect(auto.letIn.map((w) => w.entry.id)).toEqual(["tablet"]);
		expect(auto.waiting).toEqual([own]);
		expect(auto.roster.devices.map((d) => d.id)).toEqual(["tablet"]);

		const chosen = admitWaiting(auto.roster, auto.waiting, KEYED, new Set(["phone"]));
		expect(chosen.letIn.map((w) => w.entry.id)).toEqual(["phone"]);
		expect(chosen.waiting).toEqual([]);
		expect(chosen.roster.devices.map((d) => d.id).sort()).toEqual(["phone", "tablet"]);
		expect(chosen.roster.records).toEqual([recordFor(entry("phone")), recordFor(entry("tablet"))]);
	});

	it("isn't let in, even when chosen, without a record this device trusts", () => {
		const other = introduced("phone", 1, "J");
		const out = admitWaiting(empty, [other], KEYED, new Set(["phone"]));
		expect(out.letIn).toEqual([]);
		expect(out.waiting).toEqual([other]);
	});
});

describe("a device that can't show it was added", () => {
	const KEYED = { slotId: "s", key: "K", previous: [] };
	const recordFor = (e: RosterEntry, key = "K") => ({
		kind: "admit" as const,
		key,
		devices: [{ id: e.id, publicKey: e.publicKey, addedAt: e.addedAt }],
		sig: "s",
	});
	const bare = (id: string, at: number): WaitingDevice => ({
		...waiting(id, at),
		introduced: true,
	});
	const empty = { devices: [], revoked: [] };

	it("is one that introduced itself with no record, or none this device trusts", () => {
		expect(waitingReason(bare("p", 1), "K", [])).toBe("unvouched");
		expect(waitingReason(bare("p", 1), null, [])).toBe("unvouched");
		const other = { ...bare("p", 1), records: [recordFor(entry("p"), "J")] };
		expect(waitingReason(other, "K", [])).toBe("unvouched");
		// Before the password is typed its records can't be checked: they may still let it in.
		expect(waitingReason(other, null, [])).toBe("no_key");
		// What a member's roster said is told apart.
		expect(waitingReason(waiting("p", 1), "K", [])).toBe("no_record");
	});

	it("takes two places at most, the ones heard last, and never another's", () => {
		const list = mergeWaiting(
			[],
			[1, 2, 3].map((n) => bare(`p${n}`, n)),
			T0 + 4,
		);
		expect(list.map((w) => w.entry.id)).toEqual(["p2", "p3"]);
		const full = Array.from({ length: 8 }, (_, i) => waiting(`d${i}`, 10 + i));
		expect(mergeWaiting(full, [bare("p", 30)], T0 + 31).map((w) => w.entry.id)).not.toContain("p");
		const seven = full.slice(0, 7);
		const merged = mergeWaiting(seven, [bare("p", 30), bare("q", 31)], T0 + 32);
		expect(merged.map((w) => w.entry.id)).toEqual([...seven.map((w) => w.entry.id), "q"]);
	});

	it("is shown from when it was last heard, for a day", () => {
		const again = mergeWaiting([bare("p", 1)], [bare("p", 50)], T0 + 60);
		expect(again).toEqual([bare("p", 50)]);
		const DAY = 86_400_000;
		expect(liveWaiting([bare("p", 0)], empty, T0 + DAY - 1)).toHaveLength(1);
		expect(liveWaiting([bare("p", 0)], empty, T0 + DAY)).toHaveLength(0);
	});

	it("never stands in for what a member's roster said of that device, in either order", () => {
		// Desktop 0.23.0 names it with no record, and it has none of its own either: the member's word
		// says more (its name, a date, and Remove for the group), so it stays.
		const named = waiting("p", 1);
		const own = bare("p", 2);
		expect(mergeWaiting([named], [own], T0 + 3)).toEqual([named]);
		expect(mergeWaiting([own], [named], T0 + 3)).toEqual([{ ...named, at: T0 + 1 }]);
	});

	it("is shown with records once it has them", () => {
		const vouched = { ...bare("p", 5), records: [recordFor(entry("p"))] };
		expect(mergeWaiting([vouched], [bare("p", 9)], T0 + 10)).toEqual([vouched]);
		expect(mergeWaiting([bare("p", 1)], [vouched], T0 + 10)).toEqual([{ ...vouched, at: T0 + 1 }]);
	});

	it("never gets the card, nor in", () => {
		expect(cardDevice([bare("p", 1)], empty, null)).toBeNull();
		expect(cardDevice([bare("p", 1)], empty, KEYED)).toBeNull();
		const out = admitWaiting(empty, [bare("p", 1)], KEYED, new Set(["p"]));
		expect(out.letIn).toEqual([]);
	});
});

describe("a device the others can't tell was added", () => {
	const record = {
		kind: "admit" as const,
		key: "K",
		devices: [{ id: "me", publicKey: "pk-me", addedAt: 1 }],
		sig: "s",
	};
	const group = (records?: (typeof record)[]) => ({
		devices: [entry("me"), entry("laptop")],
		revoked: [],
		...(records ? { records } : {}),
	});

	it("is this one, with no key and no record naming it", () => {
		expect(unproven(group(), null, "pk-me")).toBe(true);
		expect(unproven(group([record]), null, "pk-me")).toBe(false);
		expect(unproven(group(), { slotId: "s", key: "K", previous: [] }, "pk-me")).toBe(false);
		// Not in its own roster: Settings says so, and a password wouldn't help.
		expect(unproven(group(), null, "pk-gone")).toBe(false);
	});
});

describe("a waiting device's name", () => {
	it("is what a member's roster called it, never what a device says of itself", () => {
		const named = { ...waiting("p", 1), entry: { ...entry("p"), label: "Pixel 9" } };
		expect(shownName(named)).toBe("Pixel 9");
		expect(shownName({ ...named, introduced: true })).toBe("");
	});
});

describe("a key the group removed", () => {
	const KEYED = { slotId: "s", key: "K", previous: [] };
	const laptop = entry("laptop");
	const phone = entry("phone");
	const recordFor = (e: RosterEntry) => ({
		kind: "admit" as const,
		key: "K",
		devices: [{ id: e.id, publicKey: e.publicKey, addedAt: e.addedAt }],
		sig: "s",
	});
	// The hearing kept it: its key wasn't removed then.
	const heard: WaitingDevice = {
		entry: phone,
		records: [recordFor(phone)],
		at: T0,
		introduced: true,
	};
	// Then another device removed that key (the user removed the same device there).
	const removedThere = {
		devices: [laptop],
		revoked: [],
		revokedKeys: [phone.publicKey],
		records: [recordFor(laptop)],
	};

	it("isn't let back in by the tap", () => {
		// The doc: "Only a member's roster brings a removed key back."
		const out = admitWaiting(removedThere, [heard], KEYED, new Set(["phone"]));
		expect(activeDevices(out.roster).map((d) => d.id)).not.toContain("phone");
		expect(out.letIn).toEqual([]);
	});

	it("isn't offered any more: no row, and no card", () => {
		expect(liveWaiting([heard], removedThere, T0)).toEqual([]);
		expect(cardDevice([heard], removedThere, KEYED)).toBeNull();
		expect(cardDevice([heard], removedThere, null)).toBeNull();
	});

	it("nor is one whose key a member now holds, under another id", () => {
		const roster = { devices: [laptop, { ...phone, id: "phone-2" }], revoked: [] };
		expect(liveWaiting([heard], roster, T0)).toEqual([]);
		expect(admitWaiting(roster, [heard], KEYED, new Set(["phone"])).letIn).toEqual([]);
		const bySigKey = { devices: [laptop, { ...entry("tablet"), sigKey: "sk" }], revoked: [] };
		const signedHeard = { ...heard, entry: { ...phone, sigKey: "sk" } };
		expect(liveWaiting([signedHeard], bySigKey, T0)).toEqual([]);
	});

	it("still comes back when a member's roster named it, as a re-added device does", () => {
		// The desktop app paired again on its old key: a record names it, and a member brought it.
		const named = { ...heard, introduced: undefined };
		const out = admitWaiting(removedThere, [named], KEYED);
		expect(out.letIn.map((w) => w.entry.id)).toEqual(["phone"]);
		expect(activeDevices(out.roster).map((d) => d.id)).toContain("phone");
	});
});

describe("who comes in", () => {
	const KEYED = { slotId: "s", key: "K", previous: [] };

	it("is only who the roster then holds: a stamp from the future keeps it out, and says so", () => {
		const later = Date.now() + 86_400_000;
		const phone = { ...entry("phone"), hlc: { wall: later, counter: 0, node: "phone" } };
		const record = {
			kind: "admit" as const,
			key: "K",
			devices: [{ id: "phone", publicKey: phone.publicKey, addedAt: phone.addedAt }],
			sig: "s",
		};
		const w: WaitingDevice = { entry: phone, records: [record], at: T0, introduced: true };
		const out = admitWaiting({ devices: [], revoked: [] }, [w], KEYED, new Set(["phone"]));
		expect(activeDevices(out.roster)).toEqual([]);
		expect(out.letIn).toEqual([]);
		expect(out.waiting).toEqual([w]);
	});
});

describe("the heal doesn't depend on which device spoke first", () => {
	// The 2026-12-01 report: the Windows desktop (0.23.0, a build whose roster has no `records`)
	// comes back and names the Android to the Firefox; the Android introduces itself too.
	const K = "K";
	const keyed = { slotId: "s", key: K, previous: [] };
	const firefox = entry("ywk");
	const android = entry("i2u");
	const admitBy = (e: RosterEntry) => ({
		kind: "admit" as const,
		key: K,
		devices: [{ id: e.id, publicKey: e.publicKey, addedAt: e.addedAt }],
		sig: "s",
	});
	const roster = { devices: [firefox, entry("ls9")], revoked: [], records: [admitBy(firefox)] };
	// judgeRosterEnvelope on the Windows roster: Android is new, and no record came with it.
	const named: WaitingDevice = { entry: android, records: [], at: T0 };
	// judgeIntroduction on the Android's own roster: its own record, under the group's key.
	const itself: WaitingDevice = {
		...named,
		records: [admitBy(android)],
		at: T0 + 1,
		introduced: true,
	};
	const comesIn = (list: WaitingDevice[], chosen?: Set<string>) =>
		admitWaiting(roster, list, keyed, chosen).letIn.map((w) => w.entry.id);

	it("in either order, it waits for the user's tap, and comes in with it", () => {
		// Desktop 0.23.0 names it without a record, so all it has is its own: the user decides.
		for (const list of [
			mergeWaiting([itself], [named], T0 + 2),
			mergeWaiting([named], [itself], T0 + 2),
		]) {
			const w = list[0] as WaitingDevice;
			expect(w.introduced).toBe(true);
			expect(waitingReason(w, K, roster.records ?? [])).toBe("ready");
			expect(comesIn(list)).toEqual([]);
			expect(comesIn(list, new Set([android.id]))).toEqual([android.id]);
		}
	});

	it("the card names it, so the user has a way to let it in", () => {
		const list = mergeWaiting([itself], [named], T0 + 2);
		expect(cardDevice(list, roster, keyed)?.entry.id).toBe(android.id);
	});
});

describe("where waiting devices are kept", () => {
	const KEYED = { slotId: "s", key: "K", previous: [] };
	const recordFor = (e: RosterEntry, key = "K") => ({
		kind: "admit" as const,
		key,
		devices: [{ id: e.id, publicKey: e.publicKey, addedAt: e.addedAt }],
		sig: "s",
	});
	const introduced = (id: string, at: number, key = "K"): WaitingDevice => ({
		...waiting(id, at),
		records: [recordFor(entry(id), key)],
		introduced: true,
	});
	/** A vault in a group whose roster holds `devices`, with this device's key when `keyed`. */
	function inGroup(devices: RosterEntry[] = [entry("laptop")], keyed = false) {
		const m = meta();
		m.values.set("sync.group:v1", { groupKey: "g", roster: { devices, revoked: [] } });
		if (keyed) m.values.set("sync.admission:v1", KEYED);
		return { m, store: admissionStore(m, (k) => `${k}:v1`) };
	}
	const roster = (m: ReturnType<typeof meta>) =>
		(m.values.get("sync.group:v1") as { roster: RosterPayload }).roster;

	it("keeps a device that only introduced itself where older versions never read", async () => {
		const { m, store } = inGroup();
		expect(await store.addWaiting([introduced("phone", 1), waiting("tablet", 2)])).toEqual({
			kept: ["phone", "tablet"],
			full: [],
		});
		// An older version reads sync.waiting, drops what it doesn't know, lets in at the next
		// password every device a trusted record names and lists them all with the mailbox.
		expect((m.values.get("sync.waiting:v1") as WaitingDevice[]).map((w) => w.entry.id)).toEqual([
			"tablet",
		]);
		expect((await store.waiting()).map((w) => [w.entry.id, w.introduced])).toEqual([
			["phone", true],
			["tablet", undefined],
		]);
	});

	it("moves one an earlier build kept on the waiting list there too", async () => {
		const { m, store } = inGroup();
		m.values.set("sync.waiting:v1", [introduced("phone", 1)]);
		expect((await store.waiting()).map((w) => w.entry.id)).toEqual(["phone"]);
		await store.addWaiting([waiting("tablet", 2)]);
		expect((m.values.get("sync.waiting:v1") as WaitingDevice[]).map((w) => w.entry.id)).toEqual([
			"tablet",
		]);
		expect((await store.waiting()).map((w) => w.entry.id)).toEqual(["phone", "tablet"]);
	});

	it("keeps nothing for a vault no longer in a group", async () => {
		const m = meta();
		const store = admissionStore(m, (k) => `${k}:v1`);
		expect(await store.addWaiting([introduced("phone", 1)])).toEqual({ kept: [], full: [] });
		expect(m.values.has("sync.introduced:v1")).toBe(false);
	});

	it("makes room by forgetting devices the roster now holds, and says what it couldn't keep", async () => {
		const old = Array.from({ length: 8 }, (_, n) => entry(`old${n}`));
		const { store } = inGroup([entry("laptop"), ...old]);
		await store.setWaiting(old.map((e, n) => ({ ...introduced(e.id, n), entry: e })));
		expect(await store.addWaiting([introduced("phone", 20)])).toEqual({
			kept: ["phone"],
			full: [],
		});
		const full = inGroup();
		await full.store.setWaiting(Array.from({ length: 8 }, (_, n) => introduced(`w${n}`, n)));
		expect(await full.store.addWaiting([introduced("phone", 20)])).toEqual({
			kept: [],
			full: ["phone"],
		});
	});

	it("doesn't count as kept an introduction the list keeps another device under that id for", async () => {
		const { store } = inGroup();
		await store.addWaiting([waiting("phone", 1)]);
		const impostor = { ...introduced("phone", 2), entry: { ...entry("phone"), publicKey: "pk-x" } };
		expect(await store.addWaiting([impostor])).toEqual({ kept: [], full: [] });
	});

	it("declining one forgets it on this device alone, and doesn't keep it again", async () => {
		const { m, store } = inGroup();
		await store.addWaiting([introduced("phone", 1)]);
		await store.decline("phone");
		expect(await store.waiting()).toEqual([]);
		expect(roster(m).revoked).toEqual([]);
		expect(await store.isDeclined(entry("phone").publicKey)).toBe(true);
		expect(await store.addWaiting([introduced("phone", 2)])).toEqual({ kept: [], full: [] });
		// A member's roster naming it is the user's own word elsewhere: that one is kept.
		expect((await store.addWaiting([waiting("phone", 3)])).kept).toEqual(["phone"]);
	});

	it("lets in no device on its own records, with no tap: its introduction can't ride a member's word", async () => {
		// The re-review's proof: desktop 0.23.0 names X with no record (it requires no admission and
		// strips records), then X introduces itself with a record under the master password's key.
		const { m, store } = inGroup([entry("laptop")], true);
		await store.addWaiting([waiting("xat", 1)]);
		expect((await store.addWaiting([introduced("xat", 2)])).kept).toEqual(["xat"]);
		expect(roster(m).devices.map((d) => d.id)).toEqual(["laptop"]);
		const [w] = await store.waiting();
		expect(w?.introduced).toBe(true);
	});

	it("keeps none of a device's own records this device doesn't trust, once it has a key", async () => {
		// The review's proof: eight knocks while this device had no key, each with a record under a key
		// made up for it. Kept as records, they would hold every place for thirty days.
		const DAY = 86_400_000;
		const { m, store } = inGroup();
		for (let n = 0; n < 8; n++) {
			const junk = introduced(`j${n}`, n - 29 * DAY, `MadeUp${n}`);
			expect((await store.addWaiting([junk])).kept).toEqual([`j${n}`]);
		}
		// The password is typed. A month on, the user's own device comes, with a record under this
		// device's key, and so does one with no record: both find room.
		m.values.set("sync.admission:v1", KEYED);
		expect(await store.addWaiting([introduced("phone", 0)])).toEqual({ kept: ["phone"], full: [] });
		const bare: WaitingDevice = { ...waiting("tablet", 1), introduced: true };
		expect(await store.addWaiting([bare])).toEqual({ kept: ["tablet"], full: [] });
		expect((await store.waiting()).map((w) => w.entry.id)).toEqual(["phone", "tablet"]);
	});

	it("drops them for good: hearing one again with no record brings none back", async () => {
		const { m, store } = inGroup();
		await store.addWaiting([introduced("j0", 0, "MadeUp0")]);
		m.values.set("sync.admission:v1", KEYED);
		await store.addWaiting([{ ...waiting("j0", 5), introduced: true }]);
		const [j0] = await store.waiting();
		expect(j0?.records).toEqual([]);
		// One with no record: shown by its key alone, among the two heard last, for a day.
		expect(waitingReason(j0 as WaitingDevice, "K", [])).toBe("unvouched");
		expect(liveWaiting([j0 as WaitingDevice], roster(m), T0 + 5 + 86_400_000)).toEqual([]);
	});

	it("keeps the records it trusts, and a member's word whatever its records", async () => {
		const { m, store } = inGroup([entry("laptop")], true);
		const other = { ...waiting("tablet", 2), records: [recordFor(entry("tablet"), "J")] };
		await store.setWaiting([introduced("phone", 1), other]);
		const before = structuredClone(m.values);
		await store.forgetUntrusted();
		expect(m.values).toEqual(before);
	});

	it("drops them the moment the key is there, not only when another device comes", async () => {
		const { m, store } = inGroup();
		await store.addWaiting(Array.from({ length: 4 }, (_, n) => introduced(`j${n}`, n, `J${n}`)));
		await store.forgetUntrusted();
		expect((await store.waiting()).every((w) => w.records.length === 1)).toBe(true);
		m.values.set("sync.admission:v1", KEYED);
		await store.forgetUntrusted();
		// The two heard last are left, by their keys alone.
		expect((await store.waiting()).map((w) => [w.entry.id, w.records])).toEqual([
			["j2", []],
			["j3", []],
		]);
	});

	it("lets in a device a member's roster named with a record this device trusts", async () => {
		// The usual rule: the record arrived in a member's roster, so it counts without a tap.
		const { m, store } = inGroup([entry("laptop")], true);
		const named = { ...waiting("phone", 1), records: [recordFor(entry("phone"))] };
		expect((await store.addWaiting([named])).kept).toEqual(["phone"]);
		expect(
			roster(m)
				.devices.map((d) => d.id)
				.sort(),
		).toEqual(["laptop", "phone"]);
	});
});
