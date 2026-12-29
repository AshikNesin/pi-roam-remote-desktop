// The Roam side's way to the sidecar (the iroh helper, node/src/client.ts): one Unix socket connection per request, frames as on
// QUIC. No iroh import here: the plugin's server facet bundles this file.

import { connect, type Socket } from "node:net";
import { type Frame, FrameKind, FrameReader, jsonFrame, readJson } from "../../shared/frames.ts";
import type { HostInfo, OpenRequest, Reply, RpcRequest } from "../../shared/protocol.ts";

/** A host as the plugin names it: its endpoint id, and the address it was last reached at (a hint). */
export type HostRef = { readonly id: string; readonly addr?: string };
/** The path a connection uses now: straight over the internet or LAN, through a relay, or none. */
export type PathInfo = { readonly kind: "direct" | "relay" | "none"; readonly rttMs: number | null };

/** The sidecar refused, or isn't running: `code` says which. */
export class LocalError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

type Opened = {
	readonly socket: Socket;
	readonly reader: FrameReader;
	readonly first: Promise<{ reply: unknown; rest: Frame[] }>;
};

function dial(path: string, request: unknown, timeoutMs: number): Opened {
	const socket = connect(path);
	const reader = new FrameReader();
	const first = new Promise<{ reply: unknown; rest: Frame[] }>((resolve, reject) => {
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new LocalError("timeout", "the Pi Roam Remote Desktop client did not answer in time"));
		}, timeoutMs);
		const onData = (data: Buffer) => {
			let frames: Frame[];
			try {
				frames = reader.push(new Uint8Array(data));
			} catch (error) {
				clearTimeout(timer);
				socket.destroy();
				reject(error);
				return;
			}
			if (frames.length === 0) return;
			clearTimeout(timer);
			socket.off("data", onData);
			socket.pause();
			const [head, ...rest] = frames;
			resolve({ reply: readJson(head!.payload), rest });
		};
		socket.on("data", onData);
		socket.once("error", (error: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			const missing = error.code === "ENOENT" || error.code === "ECONNREFUSED";
			reject(
				new LocalError(
					missing ? "not-running" : "unavailable",
					missing ? "the iroh helper of Pi Roam Remote Desktop is not running on this machine" : error.message,
				),
			);
		});
		socket.once("end", () => {
			clearTimeout(timer);
			reject(new LocalError("unavailable", "the Pi Roam Remote Desktop client closed the request"));
		});
	});
	socket.write(jsonFrame(request));
	return { socket, reader, first };
}

type OkOrError = { ok: true } | { ok: false; code: string; message: string };

function check<T extends object>(reply: unknown): T {
	const r = reply as OkOrError;
	if (r.ok !== true) throw new LocalError(r.code, r.message);
	return reply as T;
}

/** The sidecar's endpoint id. */
export async function whoami(path: string): Promise<string> {
	const { socket, first } = dial(path, { op: "whoami" }, 5000);
	try {
		return check<{ id: string }>((await first).reply).id;
	} finally {
		socket.destroy();
	}
}

/** Pairs with the host a ticket names (waits while the host's person decides: up to two minutes). */
export async function pair(
	path: string,
	ticket: string,
	name: string,
): Promise<{ host: HostRef; info: HostInfo; words: readonly string[] }> {
	const { socket, first } = dial(path, { op: "pair", ticket, name }, 130_000);
	try {
		return check<{ paired: { host: HostRef; info: HostInfo; words: readonly string[] } }>((await first).reply).paired;
	} finally {
		socket.destroy();
	}
}

/** Pairs through an invite the page made (waits while the machine's command starts: up to a minute). */
export async function invite(
	path: string,
	text: string,
	name: string,
	rendezvous?: string,
): Promise<{ host: HostRef; info: HostInfo; words: readonly string[] }> {
	const request = { op: "invite" as const, invite: text, name, ...(rendezvous !== undefined ? { rendezvous } : {}) };
	const { socket, first } = dial(path, request, 75_000);
	try {
		return check<{ paired: { host: HostRef; info: HostInfo; words: readonly string[] } }>((await first).reply).paired;
	} finally {
		socket.destroy();
	}
}

/** The path to a host the sidecar holds a connection to. */
export async function status(path: string, host: HostRef): Promise<PathInfo> {
	const { socket, first } = dial(path, { op: "status", host }, 5000);
	try {
		return check<{ path: PathInfo }>((await first).reply).path;
	} finally {
		socket.destroy();
	}
}

/** One call to a host; a screenshot's bytes come with its reply. */
export async function rpc(
	path: string,
	host: HostRef,
	request: RpcRequest,
	timeoutMs = 30_000,
): Promise<{ reply: Reply; bytes?: Uint8Array }> {
	const { socket, reader, first } = dial(path, { op: "rpc", host, request }, timeoutMs);
	try {
		const { reply: local, rest } = await first;
		const { reply } = check<{ reply: Reply }>(local);
		if (reply.t !== "ok" || request.op !== "screenshot") return { reply };
		const bytes = await new Promise<Uint8Array>((resolve, reject) => {
			const done = (frames: Frame[]) => {
				const binary = frames.find((f) => f.kind === FrameKind.binary);
				if (binary !== undefined) resolve(binary.payload);
				return binary !== undefined;
			};
			if (done(rest)) return;
			socket.on("data", (data: Buffer) => {
				try {
					done(reader.push(new Uint8Array(data)));
				} catch (error) {
					reject(error);
				}
			});
			socket.once("end", () => reject(new LocalError("unavailable", "the screenshot did not arrive")));
			socket.resume();
		});
		return { reply, bytes };
	} finally {
		socket.destroy();
	}
}

/** An open channel through the sidecar: frames both ways. */
export type LocalChannel = {
	/** Sends a binary or text message, or a close. */
	send(frame: Uint8Array): void;
	/** Every frame from the host, then `end` once. */
	onFrame(listener: (frame: Frame) => void): void;
	onEnd(listener: () => void): void;
	close(): void;
};

/** Opens a channel; rejects with the host's refusal. */
export async function open(path: string, host: HostRef, request: OpenRequest): Promise<LocalChannel> {
	const { socket, reader, first } = dial(path, { op: "open", host, request }, 30_000);
	const { reply: local, rest } = await first.catch((error: unknown) => {
		socket.destroy();
		throw error;
	});
	let reply: Reply;
	try {
		reply = check<{ reply: Reply }>(local).reply;
	} catch (error) {
		socket.destroy();
		throw error;
	}
	if (reply.t !== "ok") {
		socket.destroy();
		throw new LocalError(reply.code, reply.message);
	}
	const frameListeners: ((frame: Frame) => void)[] = [];
	const endListeners: (() => void)[] = [];
	const queued: Frame[] = [...rest];
	let ended = false;
	const end = () => {
		if (ended) return;
		ended = true;
		for (const l of endListeners) l();
	};
	socket.on("data", (data: Buffer) => {
		let frames: Frame[];
		try {
			frames = reader.push(new Uint8Array(data));
		} catch {
			socket.destroy();
			return;
		}
		for (const frame of frames) {
			if (frameListeners.length === 0) queued.push(frame);
			else for (const l of frameListeners) l(frame);
		}
	});
	socket.on("close", end);
	socket.on("error", () => socket.destroy());
	socket.resume();
	return {
		send: (frame) => {
			if (!socket.destroyed) socket.write(frame);
		},
		onFrame: (listener) => {
			frameListeners.push(listener);
			for (const frame of queued.splice(0)) listener(frame);
		},
		onEnd: (listener) => {
			endListeners.push(listener);
			if (ended) listener();
		},
		close: () => {
			socket.end();
			setTimeout(() => socket.destroy(), 1000).unref();
		},
	};
}
