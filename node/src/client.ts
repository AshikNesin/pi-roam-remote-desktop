// The client: the iroh helper of a Pi, which owns its iroh endpoint (one identity per Pi machine, kept like the
// host's). The plugin starts it inside Pi Roam's server (plugin/helper.ts) and talks to it over a Unix socket;
// `pi-roam-remote-desktop client` runs the same thing as a process of its own.
//
// The local socket speaks the same frames as a QUIC stream: one connection per request, the first frame a JSON
// `LocalRequest`, the answer a JSON `LocalReply`; an `open` then carries the channel's frames both ways untouched
// (the bytes are piped, not re-framed). The socket is in the config directory (mode 0700): anyone who can reach it is
// the same OS user as Pi Roam, the trust boundary Pi Roam's own control socket has.

import { chmod, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import {
	type Connection,
	Endpoint,
	EndpointAddr,
	EndpointId,
	EndpointTicket,
	RelayMode,
	SecretKey,
} from "@number0/iroh";
import { encodeFrame, FrameKind, FrameReader, jsonFrame, readJson } from "../../shared/frames.ts";
import { ALPN_INVITE, inviteKey, inviteProof, parseInvite } from "../../shared/invite.ts";
import { pairingProof, pairingWords, parseTicket } from "../../shared/pairing.ts";
import {
	ALPN_PAIR,
	ALPN_SCREEN,
	type HostInfo,
	type OpenRequest,
	type PairReply,
	PROTOCOL_VERSION,
	type Reply,
	type RpcRequest,
} from "../../shared/protocol.ts";
import type { HostRef, PathInfo } from "./local.ts";
import { FrameWriter, framesOf, readFirstJson } from "./quic.ts";

const encoder = new TextEncoder();

/** How long the helper keeps dialing an invite's endpoint before saying the machine isn't waiting. */
const INVITE_DIAL_MS = 45_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms).unref()),
	]);
}

export type LocalRequest =
	| { readonly op: "whoami" }
	| { readonly op: "pair"; readonly ticket: string; readonly name: string }
	/** Pairs through an invite this Roam's page made; `rendezvous` says where to dial without discovery (tests). */
	| { readonly op: "invite"; readonly invite: string; readonly name: string; readonly rendezvous?: string }
	| { readonly op: "rpc"; readonly host: HostRef; readonly request: RpcRequest }
	| { readonly op: "open"; readonly host: HostRef; readonly request: OpenRequest }
	| { readonly op: "status"; readonly host: HostRef };

export type LocalReply =
	| { readonly ok: true; readonly id?: string; readonly version?: string }
	| {
			readonly ok: true;
			readonly paired: { readonly host: HostRef; readonly info: HostInfo; readonly words: readonly string[] };
	  }
	| { readonly ok: true; readonly reply: Reply }
	| { readonly ok: true; readonly path: PathInfo }
	| { readonly ok: false; readonly code: string; readonly message: string };

export type ClientOptions = {
	readonly secretKey: SecretKey;
	readonly socketPath: string;
	readonly relay?: "default" | "disabled";
	readonly bindAddr?: string;
	readonly log?: (line: string) => void;
};

export class Client {
	readonly #endpoint: Endpoint;
	readonly #server: Server;
	readonly #options: ClientOptions;
	readonly #connections = new Map<string, Promise<Connection>>();

	private constructor(endpoint: Endpoint, server: Server, options: ClientOptions) {
		this.#endpoint = endpoint;
		this.#server = server;
		this.#options = options;
	}

	static async start(options: ClientOptions): Promise<Client> {
		const endpoint = await Endpoint.bind(
			{
				secretKey: options.secretKey.toBytes(),
				...(options.bindAddr !== undefined ? { bindAddr: options.bindAddr } : {}),
			},
			options.relay === "disabled" ? RelayMode.disabled() : RelayMode.defaultMode(),
		);
		await rm(options.socketPath, { force: true });
		const server = createServer();
		const client = new Client(endpoint, server, options);
		server.on("connection", (socket) => {
			void client.#serve(socket).catch((error: unknown) => {
				options.log?.(`request failed: ${(error as Error).message}`);
				socket.destroy();
			});
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(options.socketPath, () => resolve());
		});
		await chmod(options.socketPath, 0o600);
		return client;
	}

	get id(): string {
		return this.#endpoint.id().toString();
	}

	/** The local sockets the endpoint bound (`ip:port`). */
	boundSockets(): string[] {
		return this.#endpoint.boundSockets();
	}

	async close(): Promise<void> {
		await new Promise<void>((resolve) => this.#server.close(() => resolve()));
		for (const pending of this.#connections.values()) {
			void pending.then((conn) => conn.close(0n, encoder.encode("client stopping"))).catch(() => {});
		}
		await this.#endpoint.close();
		await rm(this.#options.socketPath, { force: true });
	}

	async #serve(socket: Socket): Promise<void> {
		const reader = new FrameReader();
		const request = await new Promise<{ value: LocalRequest; rest: Uint8Array[] }>((resolve, reject) => {
			const onData = (data: Buffer) => {
				let frames: ReturnType<FrameReader["push"]>;
				try {
					frames = reader.push(new Uint8Array(data));
				} catch (error) {
					reject(error);
					return;
				}
				if (frames.length === 0) return;
				socket.off("data", onData);
				socket.pause();
				const [first, ...more] = frames;
				if (first!.kind !== FrameKind.json) {
					reject(new Error("expected a JSON request"));
					return;
				}
				// Bytes after the request (an eager viewer) are kept to forward as they came: whole frames, then a part.
				const rest = [...more.map((f) => encodeFrame(f.kind, f.payload)), reader.takeRest()].filter(
					(b) => b.byteLength > 0,
				);
				resolve({ value: readJson<LocalRequest>(first!.payload), rest });
			};
			socket.on("data", onData);
			socket.once("error", reject);
			socket.once("end", () => reject(new Error("closed before a request")));
		});
		const reply = (value: LocalReply) => socket.write(jsonFrame(value));
		try {
			switch (request.value.op) {
				case "whoami":
					reply({ ok: true, id: this.id, version: String(PROTOCOL_VERSION) });
					socket.end();
					return;
				case "pair":
					reply(await this.#pair(request.value.ticket, request.value.name));
					socket.end();
					return;
				case "invite":
					reply(await this.#invite(request.value.invite, request.value.name, request.value.rendezvous));
					socket.end();
					return;
				case "status":
					reply({ ok: true, path: await this.#path(request.value.host) });
					socket.end();
					return;
				case "rpc":
					await this.#rpc(socket, request.value.host, request.value.request);
					return;
				case "open":
					await this.#open(socket, request.value.host, request.value.request, request.rest);
					return;
				default:
					reply({ ok: false, code: "invalid", message: "unknown op" });
					socket.end();
			}
		} catch (error) {
			const message = (error as Error).message;
			const value = request.value;
			// A failed call drops the cached connection, so the next one dials afresh.
			if (value.op === "rpc" || value.op === "open") this.#connections.delete(value.host.id);
			// The host closes an unpaired (or just unpaired) Roam's connection with 403.
			const notPaired = /\b403\b|unpaired/.test(message);
			this.#options.log?.(`${value.op} failed: ${message}`);
			if (!socket.destroyed) {
				reply(
					notPaired
						? {
								ok: false,
								code: "not-paired",
								message: "this Roam isn't paired with that host (any more): pair it again",
							}
						: { ok: false, code: error instanceof LocalFailure ? error.code : "unavailable", message },
				);
				socket.end();
			}
		}
	}

	/** Pairs with the host a ticket names: dials it, proves the ticket, answers what the host said and the words. */
	async #pair(text: string, name: string): Promise<LocalReply> {
		const ticket = parseTicket(text);
		if (ticket === undefined)
			return { ok: false, code: "invalid", message: "that is not a Pi Roam Remote Desktop pairing code" };
		const addr = EndpointTicket.fromString(ticket.endpoint).endpointAddr();
		const hostId = addr.id().toString();
		const conn = await this.#endpoint.connect(addr, encoder.encode(ALPN_PAIR));
		try {
			const bi = await conn.openBi();
			const writer = new FrameWriter(bi.send);
			await writer.json({
				t: "pair",
				v: PROTOCOL_VERSION,
				proof: await pairingProof(ticket.secret, this.id, hostId),
				name,
			});
			const answer = await readFirstJson<PairReply>(framesOf(bi.recv));
			if (answer.t === "error") return { ok: false, code: answer.code, message: answer.message };
			const words = await pairingWords(ticket.secret, this.id, hostId);
			if (words.join(" ") !== answer.words.join(" ")) {
				return {
					ok: false,
					code: "forbidden",
					message: "the host's words don't match this side's: pairing refused",
				};
			}
			return { ok: true, paired: { host: { id: hostId, addr: ticket.endpoint }, info: answer.info, words } };
		} finally {
			conn.close(0n, encoder.encode("paired"));
		}
	}

	/**
	 * Pairs through an invite (shared/invite.ts): dials the endpoint the invite names, which the machine listens as
	 * once its person ran the command, and keeps trying for a while, as the command may still be starting.
	 */
	async #invite(text: string, name: string, rendezvous?: string): Promise<LocalReply> {
		const secret = parseInvite(text);
		if (secret === undefined) return { ok: false, code: "invalid", message: "that is not an invite" };
		const id = SecretKey.fromBytes(await inviteKey(secret))
			.public()
			.toString();
		const addr =
			rendezvous !== undefined
				? EndpointTicket.fromString(rendezvous).endpointAddr()
				: new EndpointAddr(EndpointId.fromString(id));
		const until = Date.now() + INVITE_DIAL_MS;
		let conn: Connection | undefined;
		while (conn === undefined) {
			try {
				conn = await withTimeout(this.#endpoint.connect(addr, encoder.encode(ALPN_INVITE)), 10_000);
			} catch (error) {
				this.#options.log?.(`invite ${text.slice(0, 8)}… to ${id.slice(0, 10)}: ${(error as Error).message}`);
				if (Date.now() > until) {
					return {
						ok: false,
						code: "unavailable",
						message:
							"the machine isn't waiting for this Screen yet: run the command on it, wait until it says it's waiting, then try again",
					};
				}
				await new Promise((resolve) => setTimeout(resolve, 1500));
			}
		}
		try {
			const bi = await conn.openBi();
			const writer = new FrameWriter(bi.send);
			await writer.json({ t: "invite", proof: await inviteProof(secret, this.id, id), name });
			const answer = await readFirstJson<
				| { t: "paired"; host: { id: string; addr: string }; info: HostInfo; words: readonly string[] }
				| { t: "error"; code: string; message: string }
			>(framesOf(bi.recv));
			if (answer.t === "error") return { ok: false, code: answer.code, message: answer.message };
			const words = await pairingWords(secret, this.id, answer.host.id);
			if (words.join(" ") !== answer.words.join(" ")) {
				return { ok: false, code: "forbidden", message: "the machine's words don't match this side's: refused" };
			}
			return { ok: true, paired: { host: answer.host, info: answer.info, words } };
		} finally {
			conn.close(0n, encoder.encode("paired"));
		}
	}

	/** One RPC: the reply, then (a screenshot) its bytes as one binary frame. */
	async #rpc(socket: Socket, host: HostRef, request: RpcRequest): Promise<void> {
		const conn = await this.#connect(host);
		const bi = await conn.openBi();
		const writer = new FrameWriter(bi.send);
		await writer.json(request);
		await writer.finish();
		const frames = framesOf(bi.recv);
		const reply = await readFirstJson<Reply>(frames);
		socket.write(jsonFrame({ ok: true, reply } satisfies LocalReply));
		if (reply.t === "ok" && request.op === "screenshot") {
			const next = await frames.next();
			if (next.done !== true) socket.write(encodeFrame(next.value.kind, next.value.payload));
		}
		socket.end();
	}

	/** Opens a channel: after the host's reply, the bytes are piped both ways until either side ends. */
	async #open(socket: Socket, host: HostRef, request: OpenRequest, early: Uint8Array[]): Promise<void> {
		const conn = await this.#connect(host);
		const bi = await conn.openBi();
		await bi.send.writeAll(jsonFrame(request));
		// The host's reply: read whole frames until the first one, keeping the rest of the chunk to forward.
		const reader = new FrameReader();
		let reply: Reply | undefined;
		let after: Uint8Array[] = [];
		while (reply === undefined) {
			const chunk = await bi.recv.read(256 * 1024);
			if (chunk.byteLength === 0) throw new Error("the host closed before answering");
			const frames = reader.push(chunk);
			if (frames.length === 0) continue;
			const [first, ...more] = frames;
			reply = readJson<Reply>(first!.payload);
			after = [...more.map((f) => encodeFrame(f.kind, f.payload)), reader.takeRest()].filter(
				(b) => b.byteLength > 0,
			);
		}
		socket.write(jsonFrame({ ok: true, reply } satisfies LocalReply));
		if (reply.t !== "ok") {
			socket.end();
			await bi.send.finish().catch(() => {});
			return;
		}
		for (const bytes of after) socket.write(bytes);
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			socket.destroy();
			void bi.send.finish().catch(() => {});
		};
		// Socket → QUIC, in order, pausing the socket while a write is out.
		let tail: Promise<unknown> = Promise.resolve();
		const toHost = (bytes: Uint8Array) => {
			socket.pause();
			tail = tail
				.then(() => bi.send.writeAll(bytes))
				.then(
					() => socket.resume(),
					() => finish(),
				);
		};
		for (const bytes of early) toHost(bytes);
		socket.on("data", (data: Buffer) => toHost(new Uint8Array(data)));
		socket.on("end", () => void tail.then(() => bi.send.finish()).catch(() => {}));
		socket.on("close", finish);
		socket.on("error", finish);
		socket.resume();
		// QUIC → socket, honouring the socket's buffer.
		try {
			for (;;) {
				const chunk = await bi.recv.read(256 * 1024);
				if (chunk.byteLength === 0 || done) break;
				if (!socket.write(chunk)) await new Promise((resolve) => socket.once("drain", resolve));
			}
		} catch {
			// the stream broke
		}
		if (!done) socket.end();
	}

	async #path(host: HostRef): Promise<PathInfo> {
		const pending = this.#connections.get(host.id);
		if (pending === undefined) return { kind: "none", rttMs: null };
		try {
			const conn = await pending;
			const selected = conn.paths().find((p) => p.isSelected);
			if (selected === undefined) return { kind: "none", rttMs: null };
			const kind = selected.isRelay ? "relay" : "direct";
			return { kind, rttMs: selected.rttMs };
		} catch {
			return { kind: "none", rttMs: null };
		}
	}

	/** One connection per host, reused while it lives; a closed one is dialed again. */
	#connect(host: HostRef): Promise<Connection> {
		const existing = this.#connections.get(host.id);
		if (existing !== undefined) return existing;
		const addr = this.#addrOf(host);
		const pending = this.#endpoint.connect(addr, encoder.encode(ALPN_SCREEN)).then((conn) => {
			void conn.closed().then(
				(reason) => {
					if (this.#connections.get(host.id) === pending) this.#connections.delete(host.id);
					this.#options.log?.(`connection to ${host.id.slice(0, 10)} closed: ${reason}`);
				},
				() => this.#connections.delete(host.id),
			);
			return conn;
		});
		pending.catch(() => this.#connections.delete(host.id));
		this.#connections.set(host.id, pending);
		return pending;
	}

	#addrOf(host: HostRef): EndpointAddr {
		let hint = new EndpointAddr(EndpointId.fromString(host.id));
		if (host.addr !== undefined) {
			try {
				const addr = EndpointTicket.fromString(host.addr).endpointAddr();
				if (addr.id().toString() === host.id) hint = addr;
			} catch {
				// a stale or bad hint: dial by id
			}
		}
		return hint;
	}
}

/** A refusal with a code the plugin understands (`unavailable`, `forbidden`, …). */
export class LocalFailure extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}
