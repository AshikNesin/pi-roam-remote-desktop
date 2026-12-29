// The plugin's texts people read.

import { remoteDesktopPlugin } from "./plugin.ts";

export const messages = remoteDesktopPlugin.messages({
	en: {
		kindTitle: "Screen",
		view: "Screen",
		tickWatch: "Watch",
		tickControl: "Control",
		makeHint:
			"On the Mac to show, run `npx pi-roam-remote-desktop setup` (later: `pi-roam-remote-desktop pair`) and paste the code it prints.",
		makeTicket: "Pairing code",
		makeMissing: "Paste the pairing code that `pi-roam-remote-desktop setup` (or `pair`) printed on the Mac to show.",
		makeBad: "That isn't a Pi Roam Remote Desktop pairing code (it starts with remotedesktop1.).",
		connecting: "Connecting…",
		connected: "Live",
		disconnected: "Disconnected",
		reconnect: "Reconnect",
		takeControl: "Take control",
		releaseControl: "Stop controlling",
		watching: "Watching",
		controlling: "Controlling",
		direct: "Direct",
		relay: "Relayed",
		noPath: "No path yet",
		words: (words: string) => `Paired with the words ${words}`,
		noModes: "The host serves nothing right now: run `pi-roam-remote-desktop doctor` on it.",
		sidecarDown:
			"Pi Roam Remote Desktop's iroh helper isn't running. Reload the plugin (or restart Pi Roam) to start it again.",
	},
});
