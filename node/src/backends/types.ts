// What a host shows its screen with: a backend opens channels (a byte pipe per viewer socket).

import type { FrameKind } from "../../../shared/frames.ts";
import type { Channel, Grant, Mode } from "../../../shared/protocol.ts";

/** Where a channel delivers what the backend sends. */
export type ChannelSink = {
	message(kind: typeof FrameKind.binary | typeof FrameKind.text, payload: Uint8Array): void;
	close(code: number, reason: string): void;
};

/** An open channel: what the viewer sends goes in here. */
export type OpenChannel = {
	send(kind: typeof FrameKind.binary | typeof FrameKind.text, payload: Uint8Array): void;
	close(code: number, reason: string): void;
};

export type OpenOptions = {
	readonly channel: Channel;
	readonly grant: Grant;
	readonly take: boolean;
	readonly viewer: string;
};

/** Why a backend refused: code is the protocol's. */
export class BackendError extends Error {
	readonly code: "unsupported" | "unavailable" | "forbidden" | "busy" | "invalid";
	constructor(code: BackendError["code"], message: string) {
		super(message);
		this.code = code;
	}
}

export interface Backend {
	readonly mode: Mode;
	/** Whether it can serve now, and why not. */
	check(): Promise<{ readonly ok: boolean; readonly detail: string }>;
	/** Whether a watch grant is enforced (input dropped) rather than refused. */
	watchEnforced(): Promise<boolean>;
	open(options: OpenOptions, sink: ChannelSink): Promise<OpenChannel>;
	close(): Promise<void>;
}
