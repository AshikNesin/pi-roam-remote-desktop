// The plugin's texts people read.

import { remoteDesktopPlugin } from "./plugin.ts";

export const messages = remoteDesktopPlugin.messages({
	en: {
		kindTitle: "Screen",
		view: "Screen",
		tickWatch: "Watch",
		tickControl: "Control",
		makeStepRun: "1. On the Mac you want to see, open Terminal and run:",
		makeCopy: "Copy",
		makeStepCreate: "2. When it says it's waiting for Pi Roam, press Make here.",
		makeNote:
			"The command sets the Mac up (the first time) and pairs it with this Pi. It works once, for the Mac that runs it.",
		makeHaveCode: "Have a pairing code instead?",
		makeTicket: "Pairing code",
		makeTicketHint: "The code that the pair command prints on a Mac that's already set up.",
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
		noModes: "The Mac isn't sharing its screen right now. To see why, run this on it:",
		checkAgain: "Check again",
		closedClean: "The connection was closed.",
		closedLost: "The connection was lost.",
		refused: "The Mac's Screen Sharing refused the login.",
		loginAccount: "Log in with an account on the Mac. It stays on this page.",
		loginSkipBefore: "To skip this from now on, run ",
		loginSkipAfter: " on the Mac.",
		loginVnc:
			"Enter Screen Sharing's VNC password (System Settings → Sharing → Screen Sharing). It stays on this page.",
		loginUser: "Account name",
		loginPassword: "Password",
		loginSubmit: "Connect",
		screenLabel: (name: string) => `The screen of ${name}`,
	},
});
