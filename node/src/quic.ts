// Frames over iroh QUIC streams: read a stream as frames, write frames, and relay a stream to another frame sink.

import type { BiStream, RecvStream, SendStream } from "@number0/iroh";
import { type Frame, FrameKind, FrameReader, jsonFrame, readJson } from "../../shared/frames.ts";

/** How much one read asks for: the binding allocates this per call. */
const READ_CHUNK = 256 * 1024;

/** Reads `recv` as frames until it ends (an empty read) or fails. */
export async function* framesOf(recv: RecvStream): AsyncGenerator<Frame> {
	const reader = new FrameReader();
	for (;;) {
		const chunk = await recv.read(READ_CHUNK);
		if (chunk.byteLength === 0) {
			if (reader.buffered > 0) throw new Error("stream ended inside a frame");
			return;
		}
		for (const frame of reader.push(chunk)) yield frame;
	}
}

/** Reads the first frame of `bi` as JSON; throws if the stream ends first or the frame isn't JSON. */
export async function readFirstJson<T>(frames: AsyncGenerator<Frame>): Promise<T> {
	const first = await frames.next();
	if (first.done === true) throw new Error("stream ended before its request");
	if (first.value.kind !== FrameKind.json) throw new Error("expected a JSON frame first");
	return readJson<T>(first.value.payload);
}

/** Writes frames to `send` one at a time, in order (QUIC flow control applies the backpressure). */
export class FrameWriter {
	#send: SendStream;
	#tail: Promise<void> = Promise.resolve();
	#failed: unknown;

	constructor(send: SendStream) {
		this.#send = send;
	}

	/** Queues `frame`; answers when it was written. A write after a failure rejects with that failure. */
	write(frame: Uint8Array): Promise<void> {
		this.#tail = this.#tail.then(async () => {
			if (this.#failed !== undefined) throw this.#failed;
			try {
				await this.#send.writeAll(frame);
			} catch (error) {
				this.#failed = error;
				throw error;
			}
		});
		return this.#tail;
	}

	json(value: unknown): Promise<void> {
		return this.write(jsonFrame(value));
	}

	/** Finishes the stream after what is queued; never throws. */
	async finish(): Promise<void> {
		await this.#tail.catch(() => {});
		await this.#send.finish().catch(() => {});
	}

	/** Bytes waiting is not tracked by the binding: callers bound their own queues. */
	get failed(): boolean {
		return this.#failed !== undefined;
	}
}

/** A request stream: its frames and a writer. */
export type RequestStream = {
	readonly frames: AsyncGenerator<Frame>;
	readonly writer: FrameWriter;
	readonly bi: BiStream;
};

export function requestStream(bi: BiStream): RequestStream {
	return { frames: framesOf(bi.recv), writer: new FrameWriter(bi.send), bi };
}
