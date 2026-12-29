// The client: the sidecar beside a Pi. Pi Roam bundles a plugin's npm dependencies, and iroh's Node binding is a
// native module that can't be bundled, so the plugin's server facet talks to this process over a Unix socket and this
// process owns the iroh endpoint (one identity per Pi machine, kept like the host's).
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
	type SecretKey,
} from "@number0/iroh";
import { FrameKind, FrameReader, jsonFrame, readJson } from "../../shared/frames.ts";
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
import { isTailnetAddr, type Transport } from "../../shared/tailnet.ts";
import { FrameWriter, framesOf, readFirstJson } from "./quic.ts";
import { tailnetIps } from "./tailscale.ts";

const encoder = new TextEncoder();

/** A host as the plugin names it: its endpoint id, the address it was last reached at (a hint), and where it said it
 * answers on its tailnet. */
export type HostRef = { readonly id: string; readonly addr?: string; readonly tailnet?: readonly string[] };

export type LocalRequest =
	| { readonly op: "whoami" }
	| { readonly op: "pair"; readonly ticket: string; readonly name: string }
	| { readonly op: "rpc"; readonly host: HostRef; readonly request: RpcRequest }
	| { readonly op: "open"; readonly host: HostRef; readonly request: OpenRequest }
	| { readonly op: "status"; readonly host: HostRef };

/** The path a connection uses now: straight over the internet or LAN, over the tailnet, through a relay, or none. */
export type PathInfo = { readonly kind: "direct" | "tailscale" | "relay" | "none"; readonly rttMs: number | null };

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
	/** Which paths to dial (see `Transport`); default `auto`. */
	readonly transport?: Transport;
	/** This machine's Tailscale addresses (tests pass their own); default: from its network interfaces. */
	readonly tailnetIps?: () => readonly string[];
	/** Whether an address is a tailnet one (tests pass their own); default: Tailscale's address ranges. */
	readonly isTailnet?: (addr: string) => boolean;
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
		let endpoint: Endpoint;
		if (options.transport === "tailscale") {
			// Tailnet only. Dialing only tailnet addresses isn't enough (iroh opens more paths once connected, to any
			// address the host has), so both sockets bind to this machine's own Tailscale addresses (loopback for a
			// family it has none of): no packet can leave except over the tailnet. No relays, no discovery either.
			const ips = (options.tailnetIps ?? tailnetIps)();
			if (ips.length === 0) {
				throw new Error(
					"transport tailscale: this machine isn't on a tailnet now (start Tailscale, or use --transport auto)",
				);
			}
			const v4 = ips.find((ip) => !ip.includes(":"));
			const v6 = ips.find((ip) => ip.includes(":"));
			const builder = Endpoint.builder();
			builder.applyMinimal();
			builder.secretKey(options.secretKey.toBytes());
			builder.relayMode(RelayMode.disabled());
			builder.bindAddr(v4 !== undefined ? `${v4}:0` : "127.0.0.1:0");
			builder.bindAddr(v6 !== undefined ? `[${v6}]:0` : "[::1]:0");
			endpoint = await builder.bind();
		} else {
			endpoint = await Endpoint.bind(
				{
					secretKey: options.secretKey.toBytes(),
					...(options.bindAddr !== undefined ? { bindAddr: options.bindAddr } : {}),
				},
				options.relay === "disabled" ? RelayMode.disabled() : RelayMode.defaultMode(),
			);
		}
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

	get transport(): Transport {
		return this.#options.transport ?? "auto";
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
				const rest = [...more.map((f) => reencode(f.kind, f.payload)), reader.takeRest()].filter(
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
		const addr = this.#dialable(EndpointTicket.fromString(ticket.endpoint).endpointAddr(), []);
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
			if (next.done !== true) socket.write(reencode(next.value.kind, next.value.payload));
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
			after = [...more.map((f) => reencode(f.kind, f.payload)), reader.takeRest()].filter((b) => b.byteLength > 0);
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
			const kind = selected.isRelay ? "relay" : this.#isTailnet(selected.remoteAddr) ? "tailscale" : "direct";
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
		return this.#dialable(hint, host.tailnet ?? []);
	}

	/** The address to dial for this transport: `auto` adds the host's tailnet addresses when this machine is on a
	 * tailnet, `iroh` drops them, `tailscale` keeps nothing else (and refuses when there are none). */
	#dialable(hint: EndpointAddr, tailnet: readonly string[]): EndpointAddr {
		const direct = hint.directAddresses();
		const onTailnet = [...new Set([...tailnet, ...direct.filter((a) => this.#isTailnet(a))])];
		switch (this.transport) {
			case "iroh":
				return new EndpointAddr(
					hint.id(),
					hint.relayUrl(),
					direct.filter((a) => !this.#isTailnet(a)),
				);
			case "tailscale":
				if (onTailnet.length === 0) {
					throw new LocalFailure(
						"unavailable",
						"this host has no Tailscale address: is Tailscale running on it, with the host's tailscale setting on?",
					);
				}
				return new EndpointAddr(hint.id(), null, onTailnet);
			default: {
				const usable = (this.#options.tailnetIps ?? tailnetIps)().length > 0 ? onTailnet : [];
				return new EndpointAddr(hint.id(), hint.relayUrl(), [...new Set([...direct, ...usable])]);
			}
		}
	}

	#isTailnet(addr: string): boolean {
		return (this.#options.isTailnet ?? isTailnetAddr)(addr);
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

function reencode(kind: number, payload: Uint8Array): Uint8Array {
	const out = new Uint8Array(5 + payload.byteLength);
	new DataView(out.buffer).setUint32(0, payload.byteLength + 1);
	out[4] = kind;
	out.set(payload, 5);
	return out;
}
