// The plugin's texts people read.

import { remoteDesktopPlugin } from "./plugin.ts";

export const messages = remoteDesktopPlugin.messages({
	en: {
		kindTitle: "Screen",
		view: "Screen",
		tickWatch: "Watch",
		tickControl: "Control",
		makeHint: "On the machine to show, run `pi-roam-remote-desktop pair` and paste the code it prints.",
		makeTicket: "Pairing code",
		makeMissing: "Paste the pairing code from `pi-roam-remote-desktop pair`.",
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
		tailscale: "Tailscale",
		relay: "Relayed",
		noPath: "No path yet",
		words: (words: string) => `Paired with the words ${words}`,
		noModes: "The host serves nothing right now: run `pi-roam-remote-desktop doctor` on it.",
		sidecarDown:
			"The Pi Roam Remote Desktop client isn't running beside Pi Roam: run `pi-roam-remote-desktop client`.",
	},
});
