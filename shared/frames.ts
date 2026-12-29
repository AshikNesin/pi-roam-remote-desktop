// Length-prefixed frames: how every Pi Roam Remote Desktop hop carries messages over a byte stream (a QUIC stream, the
// sidecar's Unix socket). Pure TypeScript, no Node or DOM types: the plugin's facets, the page, the sidecar and the
// host all import it.
//
// A frame is [u32 big-endian length of kind + payload][u8 kind][payload]. One frame is one message of the hop above it
// (a WebSocket message, a JSON control message, a chunk of a raw TCP stream).

/** What a frame carries. */
export const FrameKind = {
	/** A JSON control message (UTF-8). */
	json: 0,
	/** A binary message (a WebSocket binary message, or a chunk of a raw byte stream). */
	binary: 1,
	/** A text message (a WebSocket text message). */
	text: 2,
	/** The far end closed: payload is a u16 code then a UTF-8 reason. */
	close: 3,
} as const;
export type FrameKind = (typeof FrameKind)[keyof typeof FrameKind];

/** One decoded frame. */
export type Frame = { readonly kind: FrameKind; readonly payload: Uint8Array };

/** The largest frame accepted: room for a full-screen screenshot; VNC stream chunks are far smaller. */
export const MAX_FRAME = 9 * 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Encodes one frame. */
export function encodeFrame(kind: FrameKind, payload: Uint8Array): Uint8Array {
	if (payload.byteLength + 1 > MAX_FRAME) throw new RangeError(`frame too large: ${payload.byteLength} bytes`);
	const out = new Uint8Array(5 + payload.byteLength);
	const view = new DataView(out.buffer);
	view.setUint32(0, payload.byteLength + 1);
	out[4] = kind;
	out.set(payload, 5);
	return out;
}

/** Encodes a JSON control message. */
export function jsonFrame(value: unknown): Uint8Array {
	return encodeFrame(FrameKind.json, encoder.encode(JSON.stringify(value)));
}

/** Encodes a close frame. */
export function closeFrame(code: number, reason: string): Uint8Array {
	const text = encoder.encode(reason.slice(0, 120));
	const payload = new Uint8Array(2 + text.byteLength);
	new DataView(payload.buffer).setUint16(0, code);
	payload.set(text, 2);
	return encodeFrame(FrameKind.close, payload);
}

/** Reads a close frame's code and reason. */
export function readClose(payload: Uint8Array): { code: number; reason: string } {
	if (payload.byteLength < 2) return { code: 1005, reason: "" };
	const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
	return { code: view.getUint16(0), reason: decoder.decode(payload.subarray(2)) };
}

/** Parses a JSON frame's payload. */
export function readJson<T = unknown>(payload: Uint8Array): T {
	return JSON.parse(decoder.decode(payload)) as T;
}

/**
 * Splits a byte stream into frames: push each chunk as it arrives, take the frames it completed. Refuses a frame
 * larger than `MAX_FRAME` (the stream is then broken: drop it).
 */
export class FrameReader {
	#chunks: Uint8Array[] = [];
	#buffered = 0;

	/** Adds `chunk` and answers every frame now complete, in order. */
	push(chunk: Uint8Array): Frame[] {
		if (chunk.byteLength > 0) {
			this.#chunks.push(chunk);
			this.#buffered += chunk.byteLength;
		}
		const frames: Frame[] = [];
		for (;;) {
			if (this.#buffered < 4) return frames;
			const length = this.#peekLength();
			if (length < 1 || length > MAX_FRAME) throw new RangeError(`bad frame length ${length}`);
			if (this.#buffered < 4 + length) return frames;
			const whole = this.#take(4 + length);
			frames.push({ kind: whole[4] as FrameKind, payload: whole.subarray(5) });
		}
	}

	/** Bytes held that are not yet a whole frame. */
	get buffered(): number {
		return this.#buffered;
	}

	/** Hands over the bytes held (part of a frame) and empties the reader: for switching a stream to raw piping. */
	takeRest(): Uint8Array {
		const rest = this.#take(this.#buffered);
		this.#chunks = [];
		this.#buffered = 0;
		return rest;
	}

	#peekLength(): number {
		const head = new Uint8Array(4);
		let filled = 0;
		for (const chunk of this.#chunks) {
			const n = Math.min(4 - filled, chunk.byteLength);
			head.set(chunk.subarray(0, n), filled);
			filled += n;
			if (filled === 4) break;
		}
		return new DataView(head.buffer).getUint32(0);
	}

	#take(n: number): Uint8Array {
		const first = this.#chunks[0];
		if (first !== undefined && first.byteLength >= n) {
			const out = first.subarray(0, n);
			if (first.byteLength === n) this.#chunks.shift();
			else this.#chunks[0] = first.subarray(n);
			this.#buffered -= n;
			return out;
		}
		const out = new Uint8Array(n);
		let filled = 0;
		while (filled < n) {
			const chunk = this.#chunks[0]!;
			const k = Math.min(n - filled, chunk.byteLength);
			out.set(chunk.subarray(0, k), filled);
			filled += k;
			if (k === chunk.byteLength) this.#chunks.shift();
			else this.#chunks[0] = chunk.subarray(k);
		}
		this.#buffered -= n;
		return out;
	}
}
