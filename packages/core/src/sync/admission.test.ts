import { describe, expect, it } from "vitest";
import {
	type AdmissionRecord,
	AdmissionRecordSchema,
	type AdmissionState,
	admits,
	canonicalAdmit,
	canonicalLink,
	groupAdmissionSalt,
	isBehind,
	keepRecords,
	normalizePassword,
	recordId,
	recordMessage,
	trustedKeys,
	unionRecords,
} from "./admission";
import { activeDevices, mergeRosters, type RosterEntry } from "./roster";

const entry = (id: string, extra: Partial<RosterEntry> = {}): RosterEntry => ({
	id,
	publicKey: `pk-${id}`,
	label: id,
	addedAt: 1,
	hlc: { wall: 1, counter: 0, node: id },
	sigKey: `sk-${id}`,
	...extra,
});
const device = (e: RosterEntry) => ({
	id: e.id,
	publicKey: e.publicKey,
	...(e.sigKey ? { sigKey: e.sigKey } : {}),
	addedAt: e.addedAt,
});
const admit = (key: string, ...entries: RosterEntry[]): AdmissionRecord => ({
	kind: "admit",
	key,
	devices: entries.map(device),
	sig: `sig-${key}`,
});
const link = (from: string, to: string): AdmissionRecord => ({
	kind: "link",
	from,
	to,
	sig: `sig-${from}-${to}`,
});

describe("admission records", () => {
	it("the salt and both canonical forms match their pinned vectors", async () => {
		expect(await groupAdmissionSalt("Z3JvdXAta2V5LWZvci10ZXN0cy0zMi1ieXRlcy1sb25nIQ==")).toBe(
			"lnTS9TLEpFnqx5/cwUR0+w==",
		);
		expect(
			canonicalAdmit([
				{ id: "b", publicKey: "pk-b", sigKey: "sk-b", addedAt: 2 },
				{ id: "a", publicKey: "pk-a", addedAt: 1 },
			]),
		).toBe('["bramble/group-admission/v1","admit",[["a","pk-a","",1],["b","pk-b","sk-b",2]]]');
		expect(canonicalLink("k1", "k2")).toBe('["bramble/group-admission/v1","link","k1","k2"]');
		expect(recordMessage(link("k1", "k2"))).toEqual({
			key: "k1",
			message: canonicalLink("k1", "k2"),
		});
	});

	it("one password in two Unicode forms normalizes to one string", () => {
		expect(normalizePassword("café")).toBe(normalizePassword("café"));
	});

	it("trust follows links forward and never backward", () => {
		const records = [link("k1", "k2"), link("k2", "k3")];
		expect([...trustedKeys("k1", records)].sort()).toEqual(["k1", "k2", "k3"]);
		expect([...trustedKeys("k2", records)].sort()).toEqual(["k2", "k3"]);
		expect([...trustedKeys(null, records)]).toEqual([]);
	});

	it("a record under an untrusted key admits nobody", () => {
		const phone = entry("phone");
		expect(admits(phone, [admit("k9", phone)], new Set(["k1"]))).toBe(false);
		expect(admits(phone, [admit("k1", phone)], new Set(["k1"]))).toBe(true);
	});

	it("a record admits only the id and keys it names", () => {
		const phone = entry("phone");
		const records = [admit("k1", phone)];
		const trusted = new Set(["k1"]);
		for (const changed of [
			{ publicKey: "pk-other" },
			{ sigKey: "sk-other" },
			{ addedAt: 2 },
			{ id: "tablet" },
		]) {
			expect(admits({ ...phone, ...changed }, records, trusted)).toBe(false);
		}
		expect(
			admits(
				{ ...phone, label: "renamed", hlc: { wall: 9, counter: 0, node: "phone" } },
				records,
				trusted,
			),
		).toBe(true);
	});

	it("a device on an old password sees a link forward from its key", () => {
		expect(isBehind("k1", [link("k1", "k2")])).toBe(true);
		expect(isBehind("k2", [link("k1", "k2")])).toBe(false);
	});

	it("is behind only when links lead away from its key and never back", () => {
		// Changed and changed back elsewhere: the chain returns, so nobody is stranded.
		expect(isBehind("KA", [link("KA", "KB"), link("KB", "KA")])).toBe(false);
		expect(isBehind("KA", [link("KA", "KB")])).toBe(true);
		expect(isBehind("KB", [link("KA", "KB")], ["KA"])).toBe(false);
		expect(isBehind("KA", [link("KA", "KB"), link("KB", "KC"), link("KC", "KB")])).toBe(true);
		expect(isBehind("KA", [link("KA", "KB"), link("KB", "KC"), link("KC", "KA")])).toBe(false);
	});

	it("a link to one of this device's own earlier keys isn't a change elsewhere", () => {
		// Changed back (k1 -> k2 -> k1), or a change whose slot never got written.
		expect(isBehind("k1", [link("k1", "k2"), link("k2", "k1")], ["k2"])).toBe(false);
		expect(isBehind("k1", [link("k1", "k2"), link("k1", "k3")], ["k2"])).toBe(true);
	});
});

describe("a record's devices", () => {
	it("carry added dates a Date can hold, or the record doesn't parse", () => {
		const at = (addedAt: number) =>
			AdmissionRecordSchema.safeParse(admit("K", entry("d", { addedAt }))).success;
		expect(at(8.64e15)).toBe(true);
		expect(at(9e15)).toBe(false);
	});
});

describe("keepRecords", () => {
	const phone = entry("phone");
	const laptop = entry("laptop");
	const devices = [phone, laptop];

	it("a keyed device keeps trusted records and its own outgoing links", () => {
		const state: AdmissionState = { slotId: "s", key: "k2", previous: ["k1"] };
		const records = [
			admit("k2", phone),
			admit("k3", laptop),
			admit("k9", phone),
			link("k1", "k2"),
			link("k2", "k3"),
		];
		const kept = keepRecords([], records, { devices }, state).map(recordId).sort();
		const want = [admit("k2", phone), admit("k3", laptop), link("k1", "k2"), link("k2", "k3")];
		expect(kept).toEqual(want.map(recordId).sort());
	});

	it("a link into a trusted key is kept, so a device still on the old password can hear it", () => {
		// A device that joined after the change (on k2) relays k1 -> k2 to one still on k1.
		const state: AdmissionState = { slotId: "s", key: "k2", previous: [] };
		expect(keepRecords([], [link("k1", "k2")], { devices }, state)).toEqual([link("k1", "k2")]);
	});

	it("keeps at most four links into trusted keys", () => {
		const state: AdmissionState = { slotId: "s", key: "k2", previous: [] };
		const links = ["a", "b", "c", "d", "e", "f"].map((k) => link(k, "k2"));
		expect(keepRecords([], links, { devices }, state)).toHaveLength(4);
	});

	it("a record that names no device in the roster is not kept", () => {
		const state: AdmissionState = { slotId: "s", key: "k1", previous: [] };
		expect(keepRecords([], [admit("k1", entry("gone"))], { devices }, state)).toEqual([]);
	});

	it("a device with no key keeps at most four records per device", () => {
		const records = ["k6", "k5", "k4", "k3", "k2", "k1"].map((k) => admit(k, phone));
		const kept = keepRecords([], records, { devices }, null);
		expect(kept.map((r) => (r.kind === "admit" ? r.key : ""))).toEqual(["k1", "k2", "k3", "k4"]);
	});

	it("a device with no key keeps at most four links", () => {
		const records = ["k5", "k4", "k3", "k2", "k1"].map((k) => link(k, `${k}-next`));
		expect(keepRecords([], records, { devices }, null)).toHaveLength(4);
	});

	it("a device with no key keeps four records per device across many merges", () => {
		// A member mints records under made-up keys that sort ahead of what is held, every message.
		let held: AdmissionRecord[] = [];
		for (let i = 0; i < 50; i++) {
			const batch = [0, 1, 2, 3].map((j) =>
				admit(`k${String(999 - i).padStart(3, "0")}-${j}`, phone),
			);
			held = unionRecords(held, keepRecords(held, batch, { devices }, null));
		}
		expect(
			held.filter((r) => r.kind === "admit" && r.devices.some((d) => d.id === "phone")),
		).toHaveLength(4);
	});

	it("a held record is not displaced by ones that sort ahead of it", () => {
		const genuine = admit("k9", phone);
		const junk = ["a1", "a2", "a3", "a4"].map((k) => admit(k, phone));
		const kept = keepRecords([genuine], junk, { devices }, null);
		expect(kept).toContainEqual(genuine);
		expect(kept).toHaveLength(4);
	});

	it("a device with no key drops a record naming a device it doesn't have", () => {
		expect(keepRecords([], [admit("k1", phone, entry("filler"))], { devices }, null)).toEqual([]);
	});

	it("typing the master password never drops an established member", () => {
		// The desktop app was removed once (its key revoked) and paired again under a new id with the
		// same key, since it has one identity for all its vaults. It lives while a record names it, and
		// that record is under the password of the device that let it in. This device's password is
		// another, after a recovery-code reset or a change made on one device only.
		const own = entry("own");
		const desktop = entry("d2");
		const roster = {
			devices: [own, desktop],
			revoked: [{ id: "d1", hlc: { wall: 1, counter: 0, node: "own" } }],
			revokedKeys: [desktop.publicKey],
			records: [admit("J", desktop)],
		};
		expect(activeDevices(roster).map((d) => d.id)).toEqual(["own", "d2"]);
		const state: AdmissionState = { slotId: "s", key: "K", previous: [] };
		const kept = keepRecords(roster.records, [admit("K", own)], roster, state);
		const after = mergeRosters({ ...roster, records: kept }, { devices: [], revoked: [] });
		expect(activeDevices(after).map((d) => d.id)).toEqual(["own", "d2"]);
	});

	it("still drops an untrusted record no member stands on", () => {
		const state: AdmissionState = { slotId: "s", key: "K", previous: [] };
		const onRevoked = { devices, revokedKeys: [laptop.publicKey] };
		expect(keepRecords([admit("J", phone)], [], onRevoked, state)).toEqual([]);
		expect(keepRecords([admit("J", phone)], [], { devices }, state)).toEqual([]);
		// Only what this device held: an untrusted record arriving now keeps nobody.
		expect(keepRecords([], [admit("J", laptop)], onRevoked, state)).toEqual([]);
	});

	it("keeps one copy of a record it was given twice", () => {
		const state: AdmissionState = { slotId: "s", key: "k1", previous: [] };
		expect(
			keepRecords([], [admit("k1", phone), admit("k1", phone)], { devices }, state),
		).toHaveLength(1);
	});
});
