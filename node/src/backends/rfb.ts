// The host's backend: the raw VNC (RFB) stream of a VNC server on this machine's loopback (macOS Screen Sharing, TigerVNC,
// TightVNC, or the fake test-pattern server). Each `rfb` channel is one TCP connection; its bytes go both ways as
// binary frames, so noVNC in the page speaks RFB end to end. Both directions are followed (rfb-stream.ts):
//
// - A `watch` grant is enforced here: the server's login list is cut to what the host can follow (None, the VNC
//   password, a Mac account) and every input message (key, pointer, clipboard, QEMU key) is dropped.
// - Updates are paced from here: the host keeps a request waiting at the server, so changes stream to the page
//   without a round trip to the page for each one.

import { connect, type Socket } from "node:net";
import { FrameKind } from "../../../shared/frames.ts";
import { CHANNEL_CLOSE } from "../../../shared/protocol.ts";
import { macPointer, type PointerSource } from "../pointer.ts";
import { clientSide, RfbSession, RfbStream, serverSide, UpdatePacer, updateRequest } from "./rfb-stream.ts";
import { type Backend, BackendError, type ChannelSink, type OpenChannel, type OpenOptions } from "./types.ts";

export type RfbOptions = {
	readonly host: string;
	readonly port: number;
	/** Where the machine's pointer is, told to watchers beside the stream (default: this Mac's). */
	readonly pointer?: PointerSource;
};

const encoder = new TextEncoder();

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

	async watchEnforced(): Promise<boolean> {
		return true; // per connection: refused at the handshake when its security type can't be followed
	}

	async open(options: OpenOptions, sink: ChannelSink): Promise<OpenChannel> {
		if (options.channel !== "rfb") throw new BackendError("unsupported", `rfb has no ${options.channel} channel`);
		const socket = await this.#connect();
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
		socket.on("data", (data: Buffer) => {
			const step = fromServer.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
			if (step.pass.byteLength > 0) sink.message(FrameKind.binary, step.pass);
			if (step.kind === "refuse") end(CHANNEL_CLOSE.forbidden, step.reason);
		});
		socket.on("close", () => end(CHANNEL_CLOSE.backendGone, "vnc server closed"));
		socket.on("error", () => end(CHANNEL_CLOSE.backendGone, "vnc server error"));
		return {
			send: (kind, payload) => {
				if (closed || kind !== FrameKind.binary) return;
				const step = fromViewer.push(payload);
				if (step.pass.byteLength > 0) socket.write(step.pass);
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

	#connect(): Promise<Socket> {
		return new Promise((resolve, reject) => {
			const socket = connect(this.#options.port, this.#options.host);
			socket.setNoDelay(true);
			socket.once("connect", () => resolve(socket));
			socket.once("error", (error) => reject(new BackendError("unavailable", `vnc server: ${error.message}`)));
		});
	}
}

/** Follows a viewer's stream as a watcher's: input messages dropped (kept for its tests; the backend uses the stream). */
export class WatchFilter {
	readonly #stream: RfbStream;

	constructor() {
		const session = new RfbSession(true);
		session.serverMinor = 8;
		this.#stream = new RfbStream(clientSide(session));
	}

	push(chunk: Uint8Array): { kind: "ok"; pass: Uint8Array } | { kind: "refuse"; reason: string } {
		const step = this.#stream.push(chunk);
		return step.kind === "ok" ? step : { kind: "refuse", reason: step.reason };
	}
}
