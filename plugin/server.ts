// The screen kind on the server. A screen is paired by its make (`making`): the pairing code goes to the client
// iroh helper (`helper.ts` starts it in this process), which holds this Roam's iroh identity and talks QUIC to the host.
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
import { parseInvite } from "../shared/invite.ts";
import { parseTicket } from "../shared/pairing.ts";
import type { Channel, Grant, HostInfo } from "../shared/protocol.ts";
import { PROTOCOL_VERSION } from "../shared/protocol.ts";
import { PairedHost, ScreenKind } from "./contract.ts";
import { ensureHelper, withHelper } from "./helper.ts";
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
const Paired = remoteDesktopPlugin.thingValue(ScreenKind, "paired", {
	version: 4,
	schema: PairedHost,
	empty: UNPAIRED,
	// Older values may list screen-relay (VNC is the one mode now) and the host's tailnet addresses (iroh finds the
	// path itself now): both are dropped.
	migrate: (old) => {
		const value = old as PairedHost & { info: { modes: readonly string[]; preferred: string; tailnet?: unknown } };
		const modes = value.info.modes.filter((m) => m === "rfb") as PairedHost["info"]["modes"];
		const { tailnet: _tailnet, ...info } = value.info;
		return { ...value, info: { ...info, modes, preferred: "rfb" } } as PairedHost;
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
	// Started now, so the first pairing doesn't wait for it; a call made before it's up starts it too (`withHelper`).
	void ensureHelper().catch((error: unknown) => {
		console.error(`pi-roam-remote-desktop: its iroh helper didn't start: ${(error as Error).message}`);
	});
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
				return { id: value.id, addr: value.addr };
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
			const name = `Pi Roam on ${hostname()}`;
			const { invite, ticket } = input;
			if (ticket !== undefined && parseTicket(ticket) === undefined) {
				throw invalid(
					"args",
					"pi-roam-remote-desktop: that isn't a Pi Roam Remote Desktop pairing code (remotedesktop1.…)",
				);
			}
			if (ticket === undefined && (invite === undefined || parseInvite(invite) === undefined)) {
				throw invalid("args", "pi-roam-remote-desktop: a Screen is made with an invite (rd1-…) or a pairing code");
			}
			// The pasted code first: a person who pasted one means it. Else the invite the form made, which the
			// machine's command is waiting on (or is about to: the helper keeps trying for a while).
			const paired = await sidecar(() =>
				ticket !== undefined
					? local.pair(clientSocketPath(), ticket, name)
					: local.invite(clientSocketPath(), invite!, name),
			);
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
		channel = await withHelper(() =>
			local.open(clientSocketPath(), entry.host, {
				t: "open",
				v: PROTOCOL_VERSION,
				channel: entry.channel,
				grant: entry.grant,
				viewer: entry.viewer,
				take: entry.take,
			}),
		);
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

/** Calls the helper, in words a person can act on when it refuses. */
async function sidecar<T>(call: () => Promise<T>): Promise<T> {
	try {
		return await withHelper(call);
	} catch (error) {
		if (error instanceof local.LocalError) {
			if (error.code === "not-paired") throw forbidden(`pi-roam-remote-desktop: ${error.message}`);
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
	};
}
