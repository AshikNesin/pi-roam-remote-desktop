// The screen kind (`pi-roam-remote-desktop.screen`): a machine's screen, paired over iroh with a running `pi-roam-remote-desktop host`.
// Watch sees it (live, and as screenshots for agents); Control watches and drives it (keyboard and pointer). The host
// enforces the same split itself: a watcher's input never reaches the machine. Data only: every facet imports it.

import {
	arr,
	bool,
	editor,
	int,
	lit,
	method,
	nul,
	num,
	obj,
	opt,
	participant,
	type Static,
	str,
	union,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { remoteDesktopPlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/** The screen kind's one view. */
export const ScreenView = remoteDesktopPlugin.view("screen");

/** A mode the host serves: `rfb`, its VNC server, shown through noVNC. A list in `HostInfo` so a mode can be added. */
export const ScreenMode = lit("rfb");

/** A channel of a mode: rfb's one stream. */
export const ScreenChannel = lit("rfb");

/** What the host told about itself when paired (and at each refresh). */
export const HostInfo = obj({
	name: str({ max: 200 }),
	os: str({ max: 200 }),
	modes: arr(ScreenMode, { max: 4 }),
	preferred: ScreenMode,
	rfbWatch: bool(),
	version: str({ max: 40 }),
	/** Where the host answers on its tailnet (`ip:port`), when Tailscale is up there. */
	tailnet: opt(arr(str({ max: 64 }), { max: 8 })),
});

/** The paired host: its iroh endpoint id, an address hint, the pairing's four words and when, what it told. */
export const PairedHost = obj({
	id: str({ max: 128 }),
	addr: str({ max: 4000 }),
	words: arr(str({ max: 32 }), { max: 4 }),
	pairedAt: int(),
	info: HostInfo,
});

/** The paired host (see `PairedHost`). */
export type PairedHost = Static<typeof PairedHost>;

/** How the path to the host goes now: straight (hole-punched or on the LAN), over the tailnet, through a relay, or not
 * connected. */
export const ScreenPath = obj({
	kind: union([lit("direct"), lit("tailscale"), lit("relay"), lit("none")]),
	rttMs: union([num(), nul()]),
});

/** A single-use address of a live channel's socket. */
export const ChannelUrl = obj({ url: str() });

/** A screenshot, base64. */
export const Capture = obj({ data: str(), mimeType: str(), width: opt(int()) });

/** The make's input: the pairing code `pi-roam-remote-desktop pair` printed on the machine. */
export const ScreenInput = obj({ ticket: str({ min: 20, max: 4000 }) });

/** A screen. */
export const ScreenKind = remoteDesktopPlugin.thing("screen", {
	version: 1,
	make: { atLeast: editor },
	state: { host: PairedHost },
	methods: {
		/** A watch-only channel: input on it is dropped by the host. */
		watchLive: method(obj({ channel: ScreenChannel }), ChannelUrl),
		/** A channel that drives the machine; `take` asks the person at the host first, when the host is set to. */
		controlLive: method(obj({ channel: ScreenChannel, take: opt(bool()) }), ChannelUrl),
		/** A screenshot now, at most `width` pixels wide. */
		capture: method(obj({ width: opt(int({ min: 64, max: 4096 })) }), Capture),
		/** The path to the host now. */
		path: method(obj({}), ScreenPath),
		/** Asks the host what it serves now, and keeps the answer. */
		refresh: method(obj({}), HostInfo),
	},
	ticks: {
		watch: {
			label: messages.message("tickWatch"),
			gives: ["host", "watchLive", "capture", "path", "refresh"],
			atLeast: viewer,
		},
		control: {
			label: messages.message("tickControl"),
			gives: ["watch", "controlLive"],
			atLeast: editor,
		},
	},
	input: ScreenInput,
});

/** A participant's rung, re-exported for the tests' readers: agents in a session get Watch, never Control, by default. */
export const AGENTS_RUNG = participant;
