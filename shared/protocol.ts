// The Pi Roam Remote Desktop protocol between a Roam side (the sidecar beside a Pi) and a host (the machine shown), over iroh.
//
// Two ALPNs:
// - `pi-roam-remote-desktop/pair/1`: one pairing, allowed only while the host has a pairing ticket open.
// - `pi-roam-remote-desktop/1`: everything else, accepted only from endpoint ids the host has paired (its allowlist), refused
//   before any application byte otherwise.
//
// On `pi-roam-remote-desktop/1` every QUIC bidirectional stream is one request: the Roam side writes a JSON frame (`Request`),
// the host answers a JSON frame (`Reply`). An `open` then carries the channel's messages both ways as frames until
// either side closes; an `rpc` may follow its reply with one binary frame (a screenshot).

export const ALPN_SCREEN = "pi-roam-remote-desktop/1";
export const ALPN_PAIR = "pi-roam-remote-desktop/pair/1";
export const PROTOCOL_VERSION = 1;

/** What a host shows its screen with: its VNC server (RFB). Kept as a list in `HostInfo` so a mode can be added. */
export type Mode = "rfb";
export const MODES: readonly Mode[] = ["rfb"];

/** A channel of a mode: `rfb` is the raw VNC stream. */
export type Channel = "rfb";

/** What Roam's ticks let the viewer do: watch, or watch and control. The host enforces it too. */
export type Grant = "watch" | "control";

/** Opens a channel. `take` (control only) takes input from whoever holds it. */
export type OpenRequest = {
	readonly t: "open";
	readonly v: typeof PROTOCOL_VERSION;
	readonly channel: Channel;
	readonly grant: Grant;
	/** Who is watching, for the host's log and menu: a display name, never an id that grants anything. */
	readonly viewer: string;
	readonly take?: boolean;
};

/** One call: the host's info, or a screenshot. */
export type RpcRequest =
	| { readonly t: "rpc"; readonly v: typeof PROTOCOL_VERSION; readonly op: "info"; readonly viewer: string }
	| {
			readonly t: "rpc";
			readonly v: typeof PROTOCOL_VERSION;
			readonly op: "screenshot";
			readonly viewer: string;
			readonly width?: number;
			readonly format?: "png" | "jpeg";
	  };

export type Request = OpenRequest | RpcRequest;

/** What a host tells about itself. */
export type HostInfo = {
	readonly name: string;
	readonly os: string;
	readonly modes: readonly Mode[];
	/** The mode the host prefers to be shown with. */
	readonly preferred: Mode;
	/** Whether watching alone is enforced in RFB mode (the VNC server's security type allows filtering input). */
	readonly rfbWatch: boolean;
	readonly version: string;
	/** Where the host answers on its tailnet (`ip:port`), when Tailscale is up there: the helper dials these too. */
	readonly tailnet?: readonly string[];
};

export type Reply =
	| { readonly t: "ok"; readonly info?: HostInfo; readonly mime?: string }
	| { readonly t: "error"; readonly code: ErrorCode; readonly message: string };

/** Why a host refused. */
export type ErrorCode =
	| "not-paired"
	| "forbidden"
	| "unsupported"
	| "unavailable"
	| "busy"
	| "invalid"
	| "expired"
	| "declined";

/** The first message of a pairing, from the Roam side. */
export type PairRequest = {
	readonly t: "pair";
	readonly v: typeof PROTOCOL_VERSION;
	/** HMAC-SHA256(secret, "pi-roam-remote-desktop pair v1" | client id | host id), lowercase hex. */
	readonly proof: string;
	/** The Pi's display name, shown on the host before it accepts. */
	readonly name: string;
};

/** The host's answer to a pairing. */
export type PairReply =
	| { readonly t: "paired"; readonly info: HostInfo; readonly words: readonly string[] }
	| { readonly t: "error"; readonly code: ErrorCode; readonly message: string };

// QUIC close codes (application error codes).
export const CLOSE_NOT_PAIRED = 403n;
export const CLOSE_DONE = 0n;

// Close codes a channel's frames carry (WebSocket-like, 4xxx private range).
export const CHANNEL_CLOSE = {
	normal: 1000,
	backendGone: 4100,
	forbidden: 4103,
	unavailable: 4104,
	taken: 4001,
	busy: 4003,
} as const;
