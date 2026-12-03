import { existsSync, readFileSync } from "node:fs";
import { makeChannel } from "@core/sync/transport/channel";
import {
	type PumpWasm,
	runInitiator,
	runResponder,
	UnexpectedPeerError,
} from "@core/sync/transport/handshake";
import { bytesToBase64 } from "@core/util/bytes";
import { beforeAll, describe, expect, it } from "vitest";

// GHSA-x4f5 item 5 with the real Noise core (enroll-host.test.ts covers it with a stub): the
// joiner's message 3 carries its static key, so only the inviter its code names may get it.

const WASM_DIR = `${process.cwd()}/../extension/public/wasm`;

interface NoiseWasm extends PumpWasm {
	handshake_generate_keypair(): { privateKey: string; publicKey: string };
	handshake_enroll_initiator(
		privB64: string,
		pskB64: string,
	): { sessionId: number; message: string };
	handshake_enroll_responder(privB64: string, pskB64: string): number;
	handshake_close(sessionId: number): void;
}

let wasm: NoiseWasm;

beforeAll(async () => {
	if (!existsSync(`${WASM_DIR}/vault_crypto.js`))
		throw new Error(`no WASM at ${WASM_DIR} (gitignored artifact): run \`pnpm run wasm:build\``);
	const mod = await import(`${WASM_DIR}/vault_crypto.js`);
	await mod.default({ module_or_path: readFileSync(`${WASM_DIR}/vault_crypto_bg.wasm`) });
	wasm = mod as unknown as NoiseWasm;
}, 30_000);

/** One connection, recording what the joiner's end sends. */
function connection() {
	const joinerSent: string[] = [];
	let toJoiner: (data: string) => void = () => {};
	const responder = makeChannel((data) => toJoiner(data));
	const joiner = makeChannel((data) => {
		joinerSent.push(data);
		responder.push(data);
	});
	toJoiner = joiner.push;
	return { joiner: joiner.channel, responder: responder.channel, joinerSent };
}

describe("joiner handshake against the real core", () => {
	const psk = () => bytesToBase64(globalThis.crypto.getRandomValues(new Uint8Array(32)));
	const keypair = () => wasm.handshake_generate_keypair();

	it("sends a peer with another static key nothing after message 1, even one holding the code", async () => {
		const joiner = keypair();
		const inviter = keypair();
		const impostor = keypair();
		const code = psk();
		const { joiner: j, responder: r, joinerSent } = connection();
		let impostorSession = -1;
		let joinerSession = -1;
		void runResponder(wasm, r, () => {
			impostorSession = wasm.handshake_enroll_responder(impostor.privateKey, code);
			return impostorSession;
		}).catch(() => {});

		await expect(
			runInitiator(
				wasm,
				j,
				() => {
					const started = wasm.handshake_enroll_initiator(joiner.privateKey, code);
					joinerSession = started.sessionId;
					return started;
				},
				inviter.publicKey,
			),
		).rejects.toBeInstanceOf(UnexpectedPeerError);
		expect(joinerSent).toHaveLength(1);

		wasm.handshake_close(joinerSession);
		wasm.handshake_close(impostorSession);
	});

	it("completes with the inviter the code names", async () => {
		const joiner = keypair();
		const inviter = keypair();
		const code = psk();
		const { joiner: j, responder: r, joinerSent } = connection();

		const [joined, invited] = await Promise.all([
			runInitiator(
				wasm,
				j,
				() => wasm.handshake_enroll_initiator(joiner.privateKey, code),
				inviter.publicKey,
			),
			runResponder(wasm, r, () => wasm.handshake_enroll_responder(inviter.privateKey, code)),
		]);

		expect(joined.remoteStatic).toBe(inviter.publicKey);
		expect(invited.remoteStatic).toBe(joiner.publicKey);
		expect(joinerSent).toHaveLength(2);
		wasm.handshake_close(joined.sessionId);
		wasm.handshake_close(invited.sessionId);
	});
});
