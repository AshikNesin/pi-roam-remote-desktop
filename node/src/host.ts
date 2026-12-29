// The host: the machine whose screen is shown. It runs one iroh endpoint and accepts two ALPNs:
// - `pi-roam-remote-desktop/pair/1` only while a pairing ticket is open (one at a time, single use, five minutes);
// - `pi-roam-remote-desktop/1` only from paired endpoint ids: anything else is closed before an application byte is read.
// It captures and encodes nothing itself: each channel is bridged to a backend on this machine's loopback.

import { release } from "node:os";
import { type Connection, Endpoint, EndpointTicket, type Incoming, type SecretKey } from "@number0/iroh";
import { closeFrame, encodeFrame, FrameKind, readClose } from "../../shared/frames.ts";
import {
	ALPN_INVITE,
	INVITE_TTL_MS,
	type InviteRequest,
	inviteKey,
	inviteProof,
	parseInvite,
} from "../../shared/invite.ts";
import { formatTicket, pairingProof, pairingWords, sameHex } from "../../shared/pairing.ts";
import {
	ALPN_PAIR,
	ALPN_SCREEN,
	CHANNEL_CLOSE,
	CLOSE_DONE,
	CLOSE_NOT_PAIRED,
	type ErrorCode,
	type HostInfo,
	type Mode,
	type OpenRequest,
	type PairReply,
	type PairRequest,
	PROTOCOL_VERSION,
	type Reply,
	type Request,
	type RpcRequest,
} from "../../shared/protocol.ts";
import { type Backend, BackendError } from "./backends/types.ts";
import type { AllowEntry, HostConfig } from "./config.ts";
import { readFirstJson, requestStream } from "./quic.ts";
import { type Screenshooter, type Shot, type ShotFormat, shotWidth, systemScreenshot } from "./screenshot.ts";
import { VERSION } from "./version.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** What the host reports as it runs: its CLI prints these, a menu bar app would show them. */
export type HostEvent =
	| { readonly type: "refused"; readonly peer: string; readonly alpn: string }
	| { readonly type: "connected"; readonly peer: string; readonly label: string; readonly path: string }
	| { readonly type: "disconnected"; readonly peer: string; readonly label: string }
	| {
			readonly type: "channel";
			readonly peer: string;
			readonly label: string;
			readonly viewer: string;
			readonly channel: string;
			readonly grant: string;
			readonly open: boolean;
	  }
	| {
			readonly type: "rpc";
			readonly peer: string;
			readonly label: string;
			readonly viewer: string;
			readonly op: string;
	  }
	| { readonly type: "paired"; readonly peer: string; readonly label: string; readonly words: readonly string[] }
	| { readonly type: "pairing-refused"; readonly peer: string; readonly reason: string }
	| { readonly type: "error"; readonly message: string };

export type HostOptions = {
	readonly secretKey: SecretKey;
	readonly config: HostConfig;
	readonly backends: readonly Backend[];
	/** `disabled` for tests and LAN-only use; default: n0's relays and DNS discovery. */
	readonly relay?: "default" | "disabled";
	/** Binds here; default: every interface, any port. */
	readonly bindAddr?: string;
	readonly onEvent?: (event: HostEvent) => void;
	/** Asks the person at this machine to accept a pairing; default: accept. */
	readonly confirmPair?: (request: { label: string; peer: string; words: readonly string[] }) => Promise<boolean>;
	/** Asks the person at this machine before a Roam takes control (when `askBeforeControl`); default: allow. */
	readonly confirmControl?: (request: { label: string; viewer: string }) => Promise<boolean>;
	/** Takes a screenshot (tests pass their own); default: `screencapture` on macOS. */
	readonly screenshot?: Screenshooter;
	/** Stores the config after a pairing or a revoke. */
	readonly saveConfig?: (config: HostConfig) => Promise<void>;
};

type Pending = { readonly secret: Uint8Array; readonly expiresAt: number };

export class Host {
	readonly #endpoint: Endpoint;
	readonly #options: HostOptions;
	#config: HostConfig;
	#pending: Pending | undefined;
	readonly #connections = new Set<Connection>();
	#closed = false;

	private constructor(endpoint: Endpoint, options: HostOptions) {
		this.#endpoint = endpoint;
		this.#options = options;
		this.#config = options.config;
	}

	static async start(options: HostOptions): Promise<Host> {
		// One bind address per family replaces that family's default (every interface, any port).
		const bind = (addrs: readonly string[]) => {
			const builder = Endpoint.builder();
			if (options.relay === "disabled") builder.applyN0DisableRelay();
			else builder.applyN0();
			builder.secretKey(options.secretKey.toBytes());
			builder.alpns([encoder.encode(ALPN_SCREEN), encoder.encode(ALPN_PAIR)]);
			for (const addr of addrs) builder.bindAddr(addr);
			return builder.bind();
		};
		const endpoint = await bind(options.bindAddr !== undefined ? [options.bindAddr] : []);
		const host = new Host(endpoint, options);
		void host.#acceptLoop();
		return host;
	}

	get id(): string {
		return this.#endpoint.id().toString();
	}

	get config(): HostConfig {
		return this.#config;
	}

	/** Waits until the endpoint has a home relay (with relays on), so a ticket carries a reachable address. */
	async online(timeoutMs = 10_000): Promise<boolean> {
		if (this.#options.relay === "disabled") return true;
		const timeout = new Promise<false>((resolve) => setTimeout(() => resolve(false), timeoutMs).unref());
		return Promise.race([this.#endpoint.online().then(() => true), timeout]);
	}

	/** Opens a pairing: a ticket for one Roam, valid `ttlMs`. A new one replaces any still open. */
	openPairing(ttlMs = 5 * 60_000): { ticket: string; expiresAt: number } {
		const secret = crypto.getRandomValues(new Uint8Array(32));
		const expiresAt = Date.now() + ttlMs;
		this.#pending = { secret, expiresAt };
		const own = this.#endpoint.addr();
		const endpoint = EndpointTicket.fromAddr(own).toString();
		return { ticket: formatTicket({ endpoint, secret }), expiresAt };
	}

	/** Whether a pairing is still waiting. */
	get pairing(): boolean {
		return this.#pending !== undefined && this.#pending.expiresAt > Date.now();
	}

	/** Forgets a paired Roam: its connections close at once, and it is refused from now on. */
	async revoke(id: string): Promise<boolean> {
		const before = this.#config.allow.length;
		this.#config = { ...this.#config, allow: this.#config.allow.filter((entry) => entry.id !== id) };
		for (const conn of this.#connections) {
			if (conn.remoteId().toString() === id) conn.close(CLOSE_NOT_PAIRED, encoder.encode("unpaired"));
		}
		if (this.#config.allow.length === before) return false;
		await this.#options.saveConfig?.(this.#config);
		return true;
	}

	/** Replaces the config (the CLI reloads it when the file changes): removed entries are cut off. */
	async reload(config: HostConfig): Promise<void> {
		const kept = new Set(config.allow.map((entry) => entry.id));
		this.#config = config;
		for (const conn of this.#connections) {
			if (!kept.has(conn.remoteId().toString())) conn.close(CLOSE_NOT_PAIRED, encoder.encode("unpaired"));
		}
	}

	async info(): Promise<HostInfo> {
		const modes: Mode[] = [];
		for (const mode of this.#config.backend.modes) {
			const backend = this.#options.backends.find((b) => b.mode === mode);
			if (backend !== undefined && (await backend.check()).ok) modes.push(mode);
		}
		return {
			name: this.#config.name,
			os: `${process.platform} ${release()}`,
			modes,
			preferred: modes[0] ?? this.#config.backend.modes[0] ?? "rfb",
			rfbWatch: true,
			version: VERSION,
		};
	}

	async close(): Promise<void> {
		this.#closed = true;
		for (const conn of this.#connections) conn.close(CLOSE_DONE, encoder.encode("host stopping"));
		await this.#endpoint.close();
		for (const backend of this.#options.backends) await backend.close();
	}

	#emit(event: HostEvent): void {
		this.#options.onEvent?.(event);
	}

	async #acceptLoop(): Promise<void> {
		while (!this.#closed) {
			let incoming: Incoming | null;
			try {
				incoming = await this.#endpoint.acceptNext();
			} catch (error) {
				if (!this.#closed) this.#emit({ type: "error", message: `accept: ${(error as Error).message}` });
				return;
			}
			if (incoming === null) return;
			void this.#handle(incoming).catch((error: unknown) => {
				this.#emit({ type: "error", message: `connection: ${(error as Error).message}` });
			});
		}
	}

	async #handle(incoming: Incoming): Promise<void> {
		const accepting = await incoming.accept();
		const alpn = decoder.decode(await accepting.alpn());
		const conn = await accepting.connect();
		const peer = conn.remoteId().toString();
		if (alpn === ALPN_PAIR) {
			await this.#pair(conn, peer);
			return;
		}
		const entry = this.#config.allow.find((e) => e.id === peer);
		if (alpn !== ALPN_SCREEN || entry === undefined) {
			this.#emit({ type: "refused", peer, alpn });
			conn.close(CLOSE_NOT_PAIRED, encoder.encode("not paired"));
			return;
		}
		this.#connections.add(conn);
		const path = conn.paths().find((p) => p.isSelected);
		this.#emit({
			type: "connected",
			peer,
			label: entry.label,
			path: path === undefined ? "unknown" : path.isRelay ? "relay" : "direct",
		});
		try {
			for (;;) {
				const bi = await conn.acceptBi();
				void this.#serve(conn, peer, bi).catch((error: unknown) => {
					this.#emit({ type: "error", message: `stream: ${(error as Error).message}` });
				});
			}
		} catch {
			// the connection ended
		} finally {
			this.#connections.delete(conn);
			this.#emit({ type: "disconnected", peer, label: entry.label });
		}
	}

	/** The paired entry of `peer` now (revocations apply to every new request at once). */
	#entry(peer: string): AllowEntry | undefined {
		return this.#config.allow.find((e) => e.id === peer);
	}

	async #serve(conn: Connection, peer: string, bi: import("@number0/iroh").BiStream): Promise<void> {
		const { frames, writer } = requestStream(bi);
		const reply = async (value: Reply) => writer.json(value);
		const refuse = async (code: ErrorCode, message: string) => {
			await reply({ t: "error", code, message });
			await writer.finish();
		};
		let request: Request;
		try {
			request = await readFirstJson<Request>(frames);
		} catch {
			await writer.finish();
			return;
		}
		const entry = this.#entry(peer);
		if (entry === undefined) {
			await refuse("not-paired", "this Roam is not paired with the host");
			conn.close(CLOSE_NOT_PAIRED, encoder.encode("unpaired"));
			return;
		}
		if (request.v !== PROTOCOL_VERSION) {
			await refuse("unsupported", `protocol version ${request.v} (this host speaks ${PROTOCOL_VERSION})`);
			return;
		}
		if (request.t === "rpc") {
			await this.#rpc(entry, request, writer, refuse);
			return;
		}
		if (request.t !== "open") {
			await refuse("invalid", "unknown request");
			return;
		}
		await this.#open(entry, request, frames, writer, refuse);
	}

	async #rpc(
		entry: AllowEntry,
		request: RpcRequest,
		writer: ReturnType<typeof requestStream>["writer"],
		refuse: (code: ErrorCode, message: string) => Promise<void>,
	): Promise<void> {
		this.#emit({ type: "rpc", peer: entry.id, label: entry.label, viewer: request.viewer, op: request.op });
		try {
			switch (request.op) {
				case "info":
					await writer.json({ t: "ok", info: await this.info() } satisfies Reply);
					await writer.finish();
					return;
				case "screenshot": {
					const shot = await this.#screenshot(request.width, request.format);
					await writer.json({ t: "ok", mime: shot.mime } satisfies Reply);
					await writer.write(encodeFrame(FrameKind.binary, shot.bytes));
					await writer.finish();
					return;
				}
				default:
					await refuse("invalid", "unknown call");
					return;
			}
		} catch (error) {
			await refuse(error instanceof BackendError ? error.code : "unavailable", (error as Error).message);
		}
	}

	/** Tries a screenshot as an agent's `capture` would; answers why it can't, or undefined when it can. */
	async screenshotProblem(): Promise<string | undefined> {
		try {
			const shot = await this.#screenshot(64, "jpeg");
			return shot.bytes.byteLength > 0 ? undefined : "the screenshot came back empty";
		} catch (error) {
			return (error as Error).message;
		}
	}

	#screenshot(width?: number, format?: ShotFormat): Promise<Shot> {
		return (this.#options.screenshot ?? systemScreenshot)(format ?? "png", shotWidth(width));
	}

	async #mayControl(entry: AllowEntry, viewer: string): Promise<boolean> {
		if (!this.#config.askBeforeControl) return true;
		return (await this.#options.confirmControl?.({ label: entry.label, viewer })) ?? false;
	}

	async #open(
		entry: AllowEntry,
		request: OpenRequest,
		frames: AsyncGenerator<import("../../shared/frames.ts").Frame>,
		writer: ReturnType<typeof requestStream>["writer"],
		refuse: (code: ErrorCode, message: string) => Promise<void>,
	): Promise<void> {
		const grant = request.grant === "control" && entry.control ? "control" : "watch";
		if (request.grant === "control" && grant !== "control") {
			await refuse("forbidden", "this Roam may only watch this host");
			return;
		}
		const mode: Mode = request.channel;
		const backend = this.#options.backends.find(
			(b) => b.mode === mode && this.#config.backend.modes.includes(b.mode),
		);
		if (backend === undefined) {
			await refuse("unsupported", `this host does not offer ${mode}`);
			return;
		}
		if (grant === "control" && request.take === true && !(await this.#mayControl(entry, request.viewer))) {
			await refuse("declined", "the person at the host declined control");
			return;
		}
		// Messages the backend sends before the reply is written wait: the reply goes first.
		let ready = false;
		const early: Uint8Array[] = [];
		const out = (frame: Uint8Array) => {
			if (ready) void writer.write(frame).catch(() => {});
			else early.push(frame);
		};
		let open = true;
		const finish = () => {
			if (!open) return;
			open = false;
			this.#emit({
				type: "channel",
				peer: entry.id,
				label: entry.label,
				viewer: request.viewer,
				channel: request.channel,
				grant,
				open: false,
			});
		};
		let channel: Awaited<ReturnType<Backend["open"]>>;
		try {
			channel = await backend.open(
				{ channel: request.channel, grant, take: request.take === true, viewer: request.viewer },
				{
					message: (kind, payload) => out(encodeFrame(kind, payload)),
					close: (code, reason) => {
						out(closeFrame(code, reason));
						void writer.finish();
						finish();
					},
				},
			);
		} catch (error) {
			await refuse(error instanceof BackendError ? error.code : "unavailable", (error as Error).message);
			return;
		}
		await writer.json({ t: "ok" } satisfies Reply);
		ready = true;
		for (const frame of early.splice(0)) void writer.write(frame).catch(() => {});
		this.#emit({
			type: "channel",
			peer: entry.id,
			label: entry.label,
			viewer: request.viewer,
			channel: request.channel,
			grant,
			open: true,
		});
		try {
			for await (const frame of frames) {
				if (!this.#entry(entry.id)) break; // revoked meanwhile
				if (frame.kind === FrameKind.close) {
					const { code, reason } = readClose(frame.payload);
					channel.close(code, reason);
					break;
				}
				if (frame.kind === FrameKind.binary || frame.kind === FrameKind.text)
					channel.send(frame.kind, frame.payload);
			}
		} catch {
			// the viewer's stream broke
		}
		channel.close(CHANNEL_CLOSE.normal, "viewer left");
		await writer.finish();
		finish();
	}

	async #pair(conn: Connection, peer: string): Promise<void> {
		const pending = this.#pending;
		const bi = await conn.acceptBi();
		const { frames, writer } = requestStream(bi);
		const answer = async (reply: PairReply) => {
			await writer.json(reply);
			await writer.finish();
			setTimeout(() => conn.close(CLOSE_DONE, encoder.encode("paired")), 2000).unref();
		};
		let request: PairRequest;
		try {
			request = await readFirstJson<PairRequest>(frames);
		} catch {
			conn.close(CLOSE_DONE, encoder.encode("no request"));
			return;
		}
		if (pending === undefined || pending.expiresAt <= Date.now()) {
			this.#emit({ type: "pairing-refused", peer, reason: "no pairing open" });
			await answer({
				t: "error",
				code: "expired",
				message: "no pairing is open on the host (run: pi-roam-remote-desktop pair)",
			});
			return;
		}
		const expected = await pairingProof(pending.secret, peer, this.id);
		if (request.t !== "pair" || typeof request.proof !== "string" || !sameHex(request.proof, expected)) {
			this.#emit({ type: "pairing-refused", peer, reason: "wrong proof" });
			await answer({ t: "error", code: "forbidden", message: "the pairing code does not match" });
			return;
		}
		// Single use: the ticket is spent whether the person accepts or not.
		this.#pending = undefined;
		const label =
			typeof request.name === "string" && request.name.trim() !== "" ? request.name.trim().slice(0, 80) : "Pi";
		const words = await pairingWords(pending.secret, peer, this.id);
		const accepted = (await this.#options.confirmPair?.({ label, peer, words })) ?? true;
		if (!accepted) {
			this.#emit({ type: "pairing-refused", peer, reason: "declined" });
			await answer({ t: "error", code: "declined", message: "the person at the host declined the pairing" });
			return;
		}
		await this.#admit(peer, label, words);
		await answer({ t: "paired", info: await this.info(), words });
	}

	/** Adds a Roam to the allowlist (replacing its earlier entry), and saves. */
	async #admit(peer: string, label: string, words: readonly string[]): Promise<void> {
		const entry: AllowEntry = {
			id: peer,
			label,
			words: [...words],
			pairedAt: new Date().toISOString(),
			control: true,
		};
		this.#config = { ...this.#config, allow: [...this.#config.allow.filter((e) => e.id !== peer), entry] };
		await this.#options.saveConfig?.(this.#config);
		this.#emit({ type: "paired", peer, label, words: [...words] });
	}

	/**
	 * Accepts an invite a Roam's page made (shared/invite.ts): listens as the invite's own endpoint until the Roam
	 * that holds it dials, checks its proof, and pairs with it. Whoever ran the command with the invite on this
	 * machine accepted it: nothing is asked. `rendezvous` is where to dial without discovery (tests).
	 */
	async acceptInvite(
		invite: string,
		options: { ttlMs?: number; onListening?: (rendezvous: string) => void } = {},
	): Promise<{ peer: string; label: string; words: string[] }> {
		const secret = parseInvite(invite);
		if (secret === undefined) throw new Error("that isn't an invite from Pi Roam (it starts with rd1-)");
		const builder = Endpoint.builder();
		if (this.#options.relay === "disabled") builder.applyN0DisableRelay();
		else builder.applyN0();
		builder.secretKey(await inviteKey(secret));
		builder.alpns([encoder.encode(ALPN_INVITE)]);
		if (this.#options.bindAddr !== undefined) builder.bindAddr(this.#options.bindAddr);
		const rendezvous = await builder.bind();
		const expired = new Promise<never>((_, reject) =>
			setTimeout(
				() => reject(new Error("Pi Roam didn't come: make a new Screen there and run its command again")),
				options.ttlMs ?? INVITE_TTL_MS,
			).unref(),
		);
		try {
			options.onListening?.(EndpointTicket.fromAddr(rendezvous.addr()).toString());
			const id = rendezvous.id().toString();
			const paired = (async () => {
				// Until a Roam with the right proof comes: anything else that dials is turned away.
				for (;;) {
					const incoming = await rendezvous.acceptNext();
					if (incoming === null) throw new Error("the invite's endpoint closed");
					try {
						const conn = await (await incoming.accept()).connect();
						const peer = conn.remoteId().toString();
						const { frames, writer } = requestStream(await conn.acceptBi());
						const request = await readFirstJson<InviteRequest>(frames);
						const expected = await inviteProof(secret, peer, id);
						if (
							request.t !== "invite" ||
							typeof request.proof !== "string" ||
							!sameHex(request.proof, expected)
						) {
							this.#emit({ type: "pairing-refused", peer, reason: "wrong proof" });
							await writer.json({ t: "error", code: "forbidden", message: "the invite does not match" });
							await writer.finish();
							continue;
						}
						const label =
							typeof request.name === "string" && request.name.trim() !== ""
								? request.name.trim().slice(0, 80)
								: "Pi";
						const words = await pairingWords(secret, peer, this.id);
						await this.#admit(peer, label, words);
						const endpoint = EndpointTicket.fromAddr(this.#endpoint.addr()).toString();
						await writer.json({
							t: "paired",
							host: { id: this.id, addr: endpoint },
							info: await this.info(),
							words,
						});
						await writer.finish();
						await Promise.race([conn.closed(), new Promise((done) => setTimeout(done, 2000))]);
						return { peer, label, words };
					} catch (error) {
						this.#emit({ type: "error", message: `invite: ${(error as Error).message}` });
					}
				}
			})();
			return await Promise.race([paired, expired]);
		} finally {
			await rendezvous.close().catch(() => {});
		}
	}
}
