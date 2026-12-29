// `pi-roam-remote-desktop setup`: everything the machine to show needs, in one command. It checks Screen Sharing
// (opening its settings when it's off, and waiting), runs the host at login, and opens a pairing.

import { parseArgs } from "node:util";
import { backendsOf } from "./backends/rfb.ts";
import { readHostConfig } from "./config.ts";
import { connectControl } from "./control.ts";
import { run } from "./exec.ts";
import { installService } from "./service.ts";
import { VERSION } from "./version.ts";

const SHARING_SETTINGS = "x-apple.systempreferences:com.apple.Sharing-Settings.extension";

/** How long setup waits for Screen Sharing to be turned on, and for the host to start. */
const SHARING_WAIT_MS = 10 * 60_000;
const HOST_WAIT_MS = 20_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function setup(args: string[], pair: (args: string[]) => Promise<number>): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			"fake-vnc": { type: "boolean", default: false },
			"no-pair": { type: "boolean", default: false },
			yes: { type: "boolean", default: false },
		},
	});
	if (process.platform !== "darwin") {
		console.error(
			"setup: the host runs as a service on macOS only for now. Elsewhere, with a VNC server on 127.0.0.1:5900:\n\n" +
				"  pi-roam-remote-desktop host --pair\n",
		);
		return 1;
	}
	console.log(`Pi Roam Remote Desktop ${VERSION}: setting up this Mac as a host\n`);

	console.log("1/3  Screen Sharing");
	if (values["fake-vnc"])
		console.log("     skipped: showing a test pattern instead of this Mac's screen (--fake-vnc)");
	else if (!(await screenSharing())) return 1;

	console.log("2/3  Host service");
	try {
		const { label, logs } = await installService("host", values["fake-vnc"] ? ["--fake-vnc"] : []);
		if (!(await hostAnswers())) {
			console.error(`     ✗ ${label} was installed but didn't start. Its log: ${logs}`);
			return 1;
		}
		console.log(`     ✓ running, and starts at login (${label})`);
	} catch (error) {
		console.error(`     ✗ ${(error as Error).message}`);
		return 1;
	}

	console.log("3/3  Pair with Pi Roam");
	if (values["no-pair"]) {
		console.log("     skipped (--no-pair). When you're ready: pi-roam-remote-desktop pair");
		return 0;
	}
	console.log(
		"     In Pi Roam, add the plugin once (Plugins → Add plugin → npm:pi-roam-remote-desktop),\n" +
			"     then choose + → New thing… → Screen and paste this code:",
	);
	return pair(values.yes ? ["--yes"] : []);
}

/** Checks that Screen Sharing answers; when it doesn't, opens its settings and waits until it does. */
async function screenSharing(): Promise<boolean> {
	const [vnc] = backendsOf(await readHostConfig());
	if (vnc === undefined) return true;
	let check = await vnc.check();
	if (!check.ok) {
		console.log(
			"     It's off. Opening System Settings → General → Sharing: turn on Screen Sharing.\n" +
				"     (To let some people watch without controlling, open its ⓘ and set a VNC password.)\n" +
				"     Waiting for it… (Ctrl+C to stop)",
		);
		await run("open", [SHARING_SETTINGS]).catch(() => {});
		const until = Date.now() + SHARING_WAIT_MS;
		while (!check.ok && Date.now() < until) {
			await sleep(1500);
			check = await vnc.check();
		}
	}
	if (!check.ok) {
		console.error("     ✗ Screen Sharing is still off. Turn it on, then run setup again.");
		return false;
	}
	console.log(`     ✓ on (${check.detail})`);
	return true;
}

/** Whether the host's control socket answers within a while of its start. */
async function hostAnswers(): Promise<boolean> {
	const until = Date.now() + HOST_WAIT_MS;
	while (Date.now() < until) {
		const socket = await connectControl();
		if (socket !== undefined) {
			socket.destroy();
			return true;
		}
		await sleep(300);
	}
	return false;
}
