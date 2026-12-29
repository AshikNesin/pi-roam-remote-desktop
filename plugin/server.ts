// The screen kind on the server. A screen is paired by its make (`making`): the pairing code goes to the client
// sidecar beside Pi Roam (`pi-roam-remote-desktop client`), which holds this Roam's iroh identity and talks QUIC to the host.
// Live channels don't go through Chord: `watch`/`control` answer a single-use address of this plugin's socket route,
// signed in as the calling person for that path only; the route bridges the page's WebSocket to a sidecar channel.
// The grant (watch or control) is decided here, from the tick the caller holds, and enforced again by the host.

import { hostname } from "node:os";
import {
	type Ctx,
	contribute,
	defineFacet,
	forbidden,
	invalid,
	type PiRoamPrincipal,
} from "@earendil-works/pi-roam/v1";
import { Http, thingServer } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { clientSocketPath } from "../node/src/config.ts";
import * as local from "../node/src/local.ts";
import { closeFrame, encodeFrame, FrameKind, readClose } from "../shared/frames.ts";
import { parseTicket } from "../shared/pairing.ts";
import type { Channel, Grant, HostInfo } from "../shared/protocol.ts";
import { PROTOCOL_VERSION } from "../shared/protocol.ts";
import { PairedHost, ScreenKind } from "./contract.ts";
import { remoteDesktopPlugin } from "./plugin.ts";

/** The socket route: `/x/pi-roam-remote-desktop/live/<thing>/<nonce>`. */
export const LIVE_PATH = remoteDesktopPlugin.route("live");

/** How long an address `watch`/`control` answered stays usable. */
const NONCE_MS = 60_000;

const UNPAIRED: PairedHost = {
	id: "",
	addr: "",
	words: [],
	pairedAt: 0,
	info: { name: "", os: "", modes: [], preferred: "rfb", rfbWatch: false, version: "" },
};

/** The paired host, a value per screen. */
/** Version 2: the host's info may carry its tailnet addresses. A version 1 value is a valid version 2 one as it is
 * (the field is optional): the next `refresh` fills it in. */
const Paired = remoteDesktopPlugin.thingValue(ScreenKind, "paired", {
	version: 3,
	schema: PairedHost,
	empty: UNPAIRED,
	// v1 and v2 hosts may list screen-relay, which this version no longer shows: VNC is the one mode now.
	migrate: (old) => {
		const value = old as PairedHost & { info: { modes: readonly string[]; preferred: string } };
		const modes = value.info.modes.filter((m) => m === "rfb") as PairedHost["info"]["modes"];
		return { ...value, info: { ...value.info, modes, preferred: "rfb" } } as PairedHost;
	},
});

/** A channel a page may open once: who asked, for which screen, with what grant. */
type Pending = {
	readonly thing: string;
	readonly host: local.HostRef;
	readonly channel: Channel;
	readonly grant: Grant;
	readonly take: boolean;
	readonly signIn: string;
	readonly viewer: string;
	readonly expiresAt: number;
};

export default defineFacet((host) => {
	const pending = new Map<string, Pending>();
	const sweep = () => {
		const now = Date.now();
		for (const [nonce, entry] of pending) if (entry.expiresAt < now) pending.delete(nonce);
	};

	thingServer(host, ScreenKind, {
		values: [Paired],
		implement: ({ thing, self }) => {
			const paired = Paired.at(self, thing);
			const hostRef = (): local.HostRef => {
				const value = paired.value.value;
				if (value.id === "") throw invalid("args", "pi-roam-remote-desktop: this screen isn't paired");
				return { id: value.id, addr: value.addr, tailnet: value.info.tailnet ?? [] };
			};
			const address = async (channel: Channel, grant: Grant, take: boolean, ctx: Ctx<PiRoamPrincipal>) => {
				const principal = ctx.principal;
				if (principal?.kind !== "person" || principal.signIn === undefined) {
					throw forbidden(
						"pi-roam-remote-desktop: only a signed-in person opens a live screen (agents use capture)",
					);
				}
				sweep();
				const nonce = crypto.randomUUID();
				pending.set(nonce, {
					thing,
					host: hostRef(),
					channel,
					grant,
					take,
					signIn: principal.signIn,
					viewer: "a person on Pi Roam",
					expiresAt: Date.now() + NONCE_MS,
				});
				// Asked when an address is minted: the screen works (capture) without the sign-in plugin.
				const signIns = await ctx.get(SignIns, {});
				return signIns.urlToken({ signIn: principal.signIn, path: `${LIVE_PATH}/${thing}/${nonce}` }, ctx);
			};
			return {
				host: () => paired.value,
				watchLive: ({ channel }, ctx) => address(channel, "watch", false, ctx as Ctx<PiRoamPrincipal>),
				controlLive: ({ channel, take }, ctx) =>
					address(channel, "control", take === true, ctx as Ctx<PiRoamPrincipal>),
				capture: async ({ width }, ctx) => {
					const { reply, bytes } = await sidecar(() =>
						local.rpc(clientSocketPath(), hostRef(), {
							t: "rpc",
							v: PROTOCOL_VERSION,
							op: "screenshot",
							viewer: viewerOf((ctx as Ctx<PiRoamPrincipal>).principal),
							width: width ?? 1280,
							format: "jpeg",
						}),
					);
					if (reply.t !== "ok" || bytes === undefined) throw refusal(reply);
					return { data: Buffer.from(bytes).toString("base64"), mimeType: reply.mime ?? "image/png" };
				},
				path: async () => {
					if (paired.value.value.id === "") return { kind: "none" as const, rttMs: null };
					return sidecar(() => local.status(clientSocketPath(), hostRef()));
				},
				refresh: async (_args, ctx) => {
					const { reply } = await sidecar(() =>
						local.rpc(clientSocketPath(), hostRef(), {
							t: "rpc",
							v: PROTOCOL_VERSION,
							op: "info",
							viewer: viewerOf((ctx as Ctx<PiRoamPrincipal>).principal),
						}),
					);
					if (reply.t !== "ok" || reply.info === undefined) throw refusal(reply);
					const info = toInfo(reply.info);
					await paired.update((current) => ({ ...current, info }), ctx);
					return info;
				},
			};
		},
		/** Pairs before the commit that makes the screen: a screen exists only paired. */
		making: async ({ thing, input }, ctx) => {
			if (parseTicket(input.ticket) === undefined) {
				throw invalid(
					"args",
					"pi-roam-remote-desktop: that isn't a Pi Roam Remote Desktop pairing code (remotedesktop1.…)",
				);
			}
			const paired = await sidecar(() => local.pair(clientSocketPath(), input.ticket, `Pi Roam on ${hostname()}`));
			await Paired.start(
				thing,
				{
					id: paired.host.id,
					addr: paired.host.addr ?? "",
					words: [...paired.words],
					pairedAt: Date.now(),
					info: toInfo(paired.info),
				},
				ctx,
			);
		},
	});

	contribute(host, remoteDesktopPlugin.id("live"), (self) => {
		self.contribute(Http, {
			sockets: {
				[`${LIVE_PATH}/:thing/:nonce`]: {
					handler: (socket, request, ctx) => {
						const entry = pending.get(request.params.nonce ?? "");
						pending.delete(request.params.nonce ?? "");
						const principal = ctx.principal as { kind?: string; signIn?: string } | undefined;
						if (
							entry === undefined ||
							entry.expiresAt < Date.now() ||
							entry.thing !== request.params.thing ||
							principal?.kind !== "person" ||
							principal.signIn !== entry.signIn
						) {
							socket.close(4103, "forbidden");
							return;
						}
						void bridge(socket, entry);
					},
				},
			},
		});
	});
});

/** Bridges a page's WebSocket and a sidecar channel until either ends. */
async function bridge(socket: import("ws").WebSocket, entry: Pending): Promise<void> {
	let channel: local.LocalChannel;
	try {
		channel = await local.open(clientSocketPath(), entry.host, {
			t: "open",
			v: PROTOCOL_VERSION,
			channel: entry.channel,
			grant: entry.grant,
			viewer: entry.viewer,
			take: entry.take,
		});
	} catch (error) {
		const code = error instanceof local.LocalError && error.code === "forbidden" ? 4103 : 4104;
		socket.close(code, (error as Error).message.slice(0, 120));
		return;
	}
	if (socket.readyState !== socket.OPEN) {
		channel.close();
		return;
	}
	socket.binaryType = "nodebuffer";
	socket.on("message", (data: Buffer, isBinary: boolean) => {
		const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		channel.send(encodeFrame(isBinary ? FrameKind.binary : FrameKind.text, bytes));
	});
	socket.on("close", () => {
		channel.send(closeFrame(1000, "viewer left"));
		channel.close();
	});
	channel.onFrame((frame) => {
		if (frame.kind === FrameKind.binary) socket.send(frame.payload, { binary: true });
		else if (frame.kind === FrameKind.text) socket.send(new TextDecoder().decode(frame.payload));
		else if (frame.kind === FrameKind.close) {
			const { code, reason } = readClose(frame.payload);
			socket.close(code >= 3000 ? code : 1000, reason.slice(0, 120));
		}
	});
	channel.onEnd(() => {
		if (socket.readyState === socket.OPEN) socket.close(4100, "host gone");
	});
}

/** Calls the sidecar, saying how to start it when it isn't running. */
async function sidecar<T>(call: () => Promise<T>): Promise<T> {
	try {
		return await call();
	} catch (error) {
		if (error instanceof local.LocalError) {
			if (error.code === "not-paired") throw forbidden(`pi-roam-remote-desktop: ${error.message}`);
			if (error.code === "sidecar") {
				throw invalid(
					"args",
					"pi-roam-remote-desktop: the Pi Roam Remote Desktop client isn't running beside Pi Roam: run `pi-roam-remote-desktop client`",
				);
			}
			throw invalid("args", `pi-roam-remote-desktop: ${error.message}`);
		}
		throw error;
	}
}

function refusal(reply: { t: string; code?: string; message?: string }): Error {
	const message = `pi-roam-remote-desktop: ${reply.message ?? "the host refused"}`;
	return reply.code === "forbidden" || reply.code === "not-paired" ? forbidden(message) : invalid("args", message);
}

function viewerOf(principal: unknown): string {
	const kind = (principal as { kind?: string } | undefined)?.kind;
	return kind === "agent" ? "an agent on Pi Roam" : "a person on Pi Roam";
}

function toInfo(info: HostInfo) {
	return {
		name: info.name.slice(0, 200),
		os: info.os.slice(0, 200),
		modes: [...info.modes],
		preferred: info.preferred,
		rfbWatch: info.rfbWatch,
		version: info.version.slice(0, 40),
		...(info.tailnet !== undefined && info.tailnet.length > 0
			? { tailnet: info.tailnet.slice(0, 8).map((a) => a.slice(0, 64)) }
			: {}),
	};
}
