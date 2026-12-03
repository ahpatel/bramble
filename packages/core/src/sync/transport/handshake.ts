// Drives a Noise handshake to completion over a Channel and returns the live
// session id (for handshake_encrypt/decrypt) plus the peer's static public key.
// The pattern (XXpsk3 for enrollment, KK for roster-auth) only differs in the
// first step, injected as a `start` thunk; the message pump is shared.
// See docs/p2p-sync.md.

import type { Channel } from "./channel";

/** A crypto result that's synchronous on the in-webview WASM path and a Promise on
 * mobile (where the crypto crosses the native plugin bridge). Callers await it; on the
 * sync path the await is a no-op, so the same transport drives both. */
export type Awaitable<T> = T | Promise<T>;

export interface PumpWasm {
	handshake_read(
		sessionId: number,
		messageB64: string,
	): Awaitable<{ message?: string; done: boolean }>;
	handshake_remote_static(sessionId: number): Awaitable<string>;
}

export interface Session {
	sessionId: number;
	remoteStatic: string;
}

/** A handshake message that didn't open. `read` counts this side's reads from 1. */
export class HandshakeReadError extends Error {
	constructor(
		readonly read: number,
		cause: unknown,
	) {
		super(cause instanceof Error ? cause.message : String(cause));
		this.name = "HandshakeReadError";
	}
}

/** The other side finished the handshake with a static key other than the one expected. */
export class UnexpectedPeerError extends Error {
	constructor() {
		super("not the expected device");
		this.name = "UnexpectedPeerError";
	}
}

async function pump(
	wasm: PumpWasm,
	channel: Channel,
	sessionId: number,
	expectRemote?: string,
): Promise<void> {
	for (let read = 1, done = false; !done; read++) {
		const message = await channel.recv();
		let reply: { message?: string; done: boolean };
		try {
			reply = await wasm.handshake_read(sessionId, message);
		} catch (e) {
			throw new HandshakeReadError(read, e);
		}
		done = reply.done;
		// Before the reply: XX's final message carries this side's static key.
		if (
			done &&
			expectRemote !== undefined &&
			(await wasm.handshake_remote_static(sessionId)) !== expectRemote
		) {
			throw new UnexpectedPeerError();
		}
		if (reply.message) channel.send(reply.message);
	}
}

/** Run the side that sends the first message (`start` returns its id + first message). With
 * `expectRemote`, a peer with any other static key gets no final message. */
export async function runInitiator(
	wasm: PumpWasm,
	channel: Channel,
	start: () => Awaitable<{ sessionId: number; message: string }>,
	expectRemote?: string,
): Promise<Session> {
	const { sessionId, message } = await start();
	channel.send(message);
	await pump(wasm, channel, sessionId, expectRemote);
	return { sessionId, remoteStatic: await wasm.handshake_remote_static(sessionId) };
}

/** Run the side that awaits the first message (`start` returns its session id). */
export async function runResponder(
	wasm: PumpWasm,
	channel: Channel,
	start: () => Awaitable<number>,
): Promise<Session> {
	const sessionId = await start();
	await pump(wasm, channel, sessionId);
	return { sessionId, remoteStatic: await wasm.handshake_remote_static(sessionId) };
}
