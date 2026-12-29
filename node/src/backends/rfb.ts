// The host's backend: the raw VNC (RFB) stream of a VNC server on this machine's loopback (macOS Screen Sharing, TigerVNC,
// TightVNC, or the fake test-pattern server). Each `rfb` channel is one TCP connection; its bytes go both ways as
// binary frames, so noVNC in the page speaks RFB end to end. Both directions are followed (rfb-stream.ts):
//
// - A `watch` grant is enforced here: the server's login list is cut to what the host can follow (None, the VNC
//   password, a Mac account) and every input message (key, pointer, clipboard, QEMU key) is dropped.
// - With a login saved on this machine (rfb-login.ts), the host signs in to the server itself and the viewer is told
//   that no login is needed. The viewer's own version and choice then stop here; everything after goes through.
// - Updates are paced from here: the host keeps a request waiting at the server, so changes stream to the page
//   without a round trip to the page for each one.

import { connect, type Socket } from "node:net";
import { FrameKind } from "../../../shared/frames.ts";
import { CHANNEL_CLOSE } from "../../../shared/protocol.ts";
import type { HostConfig } from "../config.ts";
import { macPointer, type PointerSource } from "../pointer.ts";
import {
	LoginError,
	NO_LOGIN_ANSWER_BYTES,
	NO_LOGIN_GREETING,
	readScreenLogin,
	type ScreenLogin,
	SECURITY_OK,
	signIn,
} from "./rfb-login.ts";
import { clientSide, RfbSession, RfbStream, serverSide } from "./rfb-stream.ts";
import { type Backend, BackendError, type ChannelSink, type OpenChannel, type OpenOptions } from "./types.ts";
import { UpdatePacer, updateRequest } from "./update-pacer.ts";

export type RfbOptions = {
	readonly host: string;
	readonly port: number;
	/** Where the machine's pointer is, told to watchers beside the stream (default: this Mac's). */
	readonly pointer?: PointerSource;
	/** The login saved on this machine, if any: the host then signs in itself (default: none). */
	readonly login?: () => Promise<ScreenLogin | undefined>;
	/** Told when the saved login didn't work, and the viewer is asked for one instead. */
	readonly onLoginFailed?: (message: string) => void;
};

const encoder = new TextEncoder();

/** The backends a host with this config serves its screen with. */
export function backendsOf(config: HostConfig, onLoginFailed?: (message: string) => void): Backend[] {
	return [
		new RfbBackend({ ...config.backend.rfb, login: readScreenLogin, ...(onLoginFailed ? { onLoginFailed } : {}) }),
	];
}

export class RfbBackend implements Backend {
	readonly mode = "rfb" as const;
	readonly #options: RfbOptions;

	constructor(options: RfbOptions) {
		if (options.host !== "127.0.0.1" && options.host !== "::1" && options.host !== "localhost") {
			throw new Error("rfb: the VNC server must be on this machine's loopback");
		}
		this.#options = options;
	}

	async check(): Promise<{ ok: boolean; detail: string }> {
		return new Promise((resolve) => {
			const socket = connect(this.#options.port, this.#options.host);
			const done = (ok: boolean, detail: string) => {
				socket.destroy();
				resolve({ ok, detail });
			};
			socket.setTimeout(2000, () => done(false, `no answer from ${this.#where()}`));
			socket.once("data", (data: Buffer) => {
				const version = data.subarray(0, 12).toString("latin1").trim();
				done(version.startsWith("RFB "), version.startsWith("RFB ") ? `${version} at ${this.#where()}` : "not RFB");
			});
			socket.once("error", (error) => done(false, `${this.#where()}: ${error.message}`));
		});
	}

	async open(options: OpenOptions, sink: ChannelSink): Promise<OpenChannel> {
		if (options.channel !== "rfb") throw new BackendError("unsupported", `rfb has no ${options.channel} channel`);
		const { socket, early } = await this.#signedIn();
		// Signed in by the host: the viewer's version and choice of "no login" are answered here, not by the server.
		let answering = early === undefined ? 0 : NO_LOGIN_ANSWER_BYTES;
		const session = new RfbSession(options.grant === "watch");
		const fromServer = new RfbStream(serverSide(session));
		const fromViewer = new RfbStream(clientSide(session));
		let closed = false;
		let stopPointer = () => {};
		const end = (code: number, reason: string) => {
			if (closed) return;
			closed = true;
			stopPointer();
			socket.destroy();
			sink.close(code, reason);
		};
		// A watcher never moves the pointer, so it's told where the machine's is: a text message, which a VNC viewer
		// takes for no bytes at all.
		if (options.grant === "watch") {
			stopPointer = (this.#options.pointer ?? macPointer)((x, y) => {
				if (!closed) sink.message(FrameKind.text, encoder.encode(JSON.stringify({ pointer: [x, y] })));
			});
		}
		const pacer = new UpdatePacer(() => {
			// Only between the viewer's whole messages: its stream must be followed, and the init through.
			if (closed || !session.ready || fromServer.opaque !== undefined || fromViewer.opaque !== undefined)
				return false;
			if (session.width === 0 || session.height === 0) return false;
			socket.write(updateRequest(session.width, session.height));
			return true;
		});
		session.onUpdate = () => pacer.update();
		session.onRequest = () => pacer.request();
		const serverSaid = (bytes: Uint8Array) => {
			const step = fromServer.push(bytes);
			if (step.pass.byteLength > 0) sink.message(FrameKind.binary, step.pass);
			if (step.kind === "refuse") end(CHANNEL_CLOSE.forbidden, step.reason);
		};
		socket.on("data", (data: Buffer) => serverSaid(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
		if (early !== undefined) serverSaid(NO_LOGIN_GREETING);
		socket.on("close", () => end(CHANNEL_CLOSE.backendGone, "vnc server closed"));
		socket.on("error", () => end(CHANNEL_CLOSE.backendGone, "vnc server error"));
		return {
			send: (kind, payload) => {
				if (closed || kind !== FrameKind.binary) return;
				const step = fromViewer.push(payload);
				let pass = step.pass;
				if (answering > 0 && pass.byteLength > 0) {
					const mine = Math.min(answering, pass.byteLength);
					pass = pass.subarray(mine);
					answering -= mine;
					if (answering === 0) {
						if (session.security !== 1) return end(CHANNEL_CLOSE.forbidden, "the viewer didn't take the login");
						serverSaid(SECURITY_OK);
						if (early !== undefined && early.byteLength > 0) serverSaid(early);
					}
				}
				if (pass.byteLength > 0) socket.write(pass);
				if (step.kind === "refuse") end(CHANNEL_CLOSE.forbidden, step.reason);
			},
			close: () => {
				if (closed) return;
				closed = true;
				stopPointer();
				socket.end();
				socket.destroy();
			},
		};
	}

	async close(): Promise<void> {}

	#where(): string {
		return `${this.#options.host}:${this.#options.port}`;
	}

	/**
	 * A connection to the server: signed in with the saved login when there is one (`early`: what the server sent
	 * beyond its "accepted"), else fresh. A saved login the server refuses is reported, and the viewer asked instead.
	 */
	async #signedIn(): Promise<{ socket: Socket; early?: Uint8Array }> {
		const login = await this.#options.login?.().catch(() => undefined);
		const socket = await this.#connect();
		if (login === undefined) return { socket };
		try {
			return { socket, early: await signIn(socket, login) };
		} catch (error) {
			socket.destroy();
			if (!(error instanceof LoginError)) throw error;
			this.#options.onLoginFailed?.(error.message);
			return { socket: await this.#connect() };
		}
	}

	#connect(): Promise<Socket> {
		return new Promise((resolve, reject) => {
			const socket = connect(this.#options.port, this.#options.host);
			socket.setNoDelay(true);
			socket.once("connect", () => resolve(socket));
			socket.once("error", (error) => reject(new BackendError("unavailable", `vnc server: ${error.message}`)));
		});
	}
}
