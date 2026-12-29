// The host's backend: the raw VNC (RFB) stream of a VNC server on this machine's loopback (macOS Screen Sharing, TigerVNC,
// TightVNC, or the fake test-pattern server). Each `rfb` channel is one TCP connection; its bytes go both ways as
// binary frames, unchanged, so noVNC in the page speaks RFB end to end.
//
// A `watch` grant is enforced here: the viewer's bytes are parsed as RFB client messages and every input message
// (key, pointer, clipboard, QEMU key) is dropped. That needs the security handshake to be one this parser follows
// (None or VNC password, RFB 3.7/3.8); with any other (Apple's ARD logins) a watch is refused rather than unenforced.

import { connect, type Socket } from "node:net";
import { FrameKind } from "../../../shared/frames.ts";
import { CHANNEL_CLOSE } from "../../../shared/protocol.ts";
import { type Backend, BackendError, type ChannelSink, type OpenChannel, type OpenOptions } from "./types.ts";

export type RfbOptions = { readonly host: string; readonly port: number };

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
		const filter = options.grant === "watch" ? new WatchFilter() : undefined;
		let closed = false;
		const end = (code: number, reason: string) => {
			if (closed) return;
			closed = true;
			socket.destroy();
			sink.close(code, reason);
		};
		socket.on("data", (data: Buffer) => sink.message(FrameKind.binary, new Uint8Array(data)));
		socket.on("close", () => end(CHANNEL_CLOSE.backendGone, "vnc server closed"));
		socket.on("error", () => end(CHANNEL_CLOSE.backendGone, "vnc server error"));
		return {
			send: (kind, payload) => {
				if (closed || kind !== FrameKind.binary) return;
				if (filter === undefined) {
					socket.write(payload);
					return;
				}
				const result = filter.push(payload);
				if (result.kind === "refuse") {
					end(CHANNEL_CLOSE.forbidden, result.reason);
					return;
				}
				if (result.pass.byteLength > 0) socket.write(result.pass);
			},
			close: (code, reason) => {
				if (closed) return;
				closed = true;
				socket.end();
				socket.destroy();
				void code;
				void reason;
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

/** Client message sizes after the handshake: a fixed size, or how to read the variable part. */
type Step = { kind: "refuse"; reason: string } | { kind: "ok"; pass: Uint8Array };

/**
 * Follows the viewer's side of an RFB connection and drops its input messages. States: the 12-byte version, the
 * security choice (one byte, 3.7+), a VNC password response (16 bytes), ClientInit (one byte), then messages.
 */
export class WatchFilter {
	#buffer: Uint8Array = new Uint8Array(0);
	#state: "version" | "choice" | "response" | "init" | "messages" = "version";

	push(chunk: Uint8Array): Step {
		this.#buffer = concat(this.#buffer, chunk);
		const out: Uint8Array[] = [];
		for (;;) {
			const step = this.#next();
			if (step === "wait") break;
			if (step.kind === "refuse") return step;
			if (step.pass.byteLength > 0) out.push(step.pass);
		}
		return { kind: "ok", pass: out.length === 1 ? out[0]! : concat(...out) };
	}

	#take(n: number): Uint8Array {
		const head = this.#buffer.subarray(0, n);
		this.#buffer = this.#buffer.subarray(n);
		return head;
	}

	#next(): Step | "wait" {
		const b = this.#buffer;
		switch (this.#state) {
			case "version": {
				if (b.byteLength < 12) return "wait";
				const version = new TextDecoder().decode(b.subarray(0, 12));
				if (!/^RFB 003\.00[78]\n$/.test(version) && !/^RFB 003\.8\d\d\n$/.test(version)) {
					return { kind: "refuse", reason: `watch-only needs RFB 3.7 or 3.8 (viewer sent ${version.trim()})` };
				}
				this.#state = "choice";
				return { kind: "ok", pass: this.#take(12) };
			}
			case "choice": {
				if (b.byteLength < 1) return "wait";
				const type = b[0]!;
				if (type !== 1 && type !== 2) {
					return { kind: "refuse", reason: `watch-only can't follow VNC security type ${type}` };
				}
				this.#state = type === 2 ? "response" : "init";
				return { kind: "ok", pass: this.#take(1) };
			}
			case "response": {
				if (b.byteLength < 16) return "wait";
				this.#state = "init";
				return { kind: "ok", pass: this.#take(16) };
			}
			case "init": {
				if (b.byteLength < 1) return "wait";
				this.#state = "messages";
				return { kind: "ok", pass: this.#take(1) };
			}
			case "messages": {
				if (b.byteLength < 1) return "wait";
				const size = messageSize(b);
				if (size === "unknown") return { kind: "refuse", reason: `watch-only: unknown RFB message ${b[0]}` };
				if (size === "wait" || b.byteLength < size) return "wait";
				const message = this.#take(size);
				return { kind: "ok", pass: INPUT_MESSAGES.has(message[0]!) ? new Uint8Array(0) : message };
			}
		}
	}
}

/** KeyEvent, PointerEvent, ClientCutText, XVP and QEMU (extended key) messages: dropped for watchers. */
const INPUT_MESSAGES = new Set([4, 5, 6, 250, 255]);

/** The whole size of the client message at the start of `b`, "wait" for more bytes, or "unknown". */
function messageSize(b: Uint8Array): number | "wait" | "unknown" {
	const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
	switch (b[0]) {
		case 0: // SetPixelFormat
			return 20;
		case 2: // SetEncodings: u16 count at 2
			return b.byteLength < 4 ? "wait" : 4 + 4 * view.getUint16(2);
		case 3: // FramebufferUpdateRequest
			return 10;
		case 4: // KeyEvent
			return 8;
		case 5: // PointerEvent
			return 6;
		case 6: // ClientCutText: u32 length at 4 (negative: extended, abs length)
			return b.byteLength < 8 ? "wait" : 8 + Math.abs(view.getInt32(4));
		case 150: // EnableContinuousUpdates
			return 10;
		case 248: // ClientFence: 3 padding, u32 flags, u8 length, payload
			return b.byteLength < 9 ? "wait" : 9 + view.getUint8(8);
		case 250: // XVP
			return 4;
		case 251: // SetDesktopSize: u8 screens at 6, 16 bytes each
			return b.byteLength < 8 ? "wait" : 8 + 16 * view.getUint8(6);
		case 255: // QEMU client message: submessage 0 is the extended key event
			return b.byteLength < 2 ? "wait" : b[1] === 0 ? 12 : "unknown";
		default:
			return "unknown";
	}
}

function concat(...parts: Uint8Array[]): Uint8Array {
	const total = parts.reduce((n, p) => n + p.byteLength, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.byteLength;
	}
	return out;
}
