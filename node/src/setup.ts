// `pi-roam-remote-desktop setup`: everything the machine to show needs, in one command. It checks Screen Sharing
// (opening its settings when it's off, and waiting), offers to save this Mac's login so Screens open without typing
// it, runs the host at login, and opens a pairing.

import { parseArgs } from "node:util";
import { parseInvite } from "../../shared/invite.ts";
import { backendsOf } from "./backends/rfb.ts";
import { readHostConfig } from "./config.ts";
import { connectControl, hostVersion } from "./control.ts";
import { run } from "./exec.ts";
import { askAndSaveLogin, checkSavedLogin, LOGIN_NOTE } from "./login.ts";
import { installService, serviceInstalled } from "./service.ts";
import { VERSION } from "./version.ts";

const SHARING_SETTINGS = "x-apple.systempreferences:com.apple.Sharing-Settings.extension";

/** How long setup waits for Screen Sharing to be turned on, and for the host to start. */
const SHARING_WAIT_MS = 10 * 60_000;
const HOST_WAIT_MS = 20_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function setup(args: string[], pair: (args: string[]) => Promise<number>): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		options: {
			"fake-vnc": { type: "boolean", default: false },
			"no-pair": { type: "boolean", default: false },
			yes: { type: "boolean", default: false },
		},
		allowPositionals: true,
	});
	// The invite Pi Roam's New Screen form put in the command: pairing then needs no code and no question.
	const invite = positionals[0];
	if (invite !== undefined && parseInvite(invite) === undefined) {
		console.error(
			"setup: that isn't an invite from Pi Roam (it starts with rd1-). Copy the command from the New Screen form again.",
		);
		return 2;
	}
	if (process.platform !== "darwin") {
		console.error(
			"setup: the host runs as a service on macOS only for now. Elsewhere, with a VNC server on 127.0.0.1:5900:\n\n" +
				"  pi-roam-remote-desktop host --pair\n",
		);
		return 1;
	}
	console.log(`Pi Roam Remote Desktop ${VERSION}: setting up this Mac as a host\n`);

	console.log("1/4  Screen Sharing");
	if (values["fake-vnc"])
		console.log("     skipped: showing a test pattern instead of this Mac's screen (--fake-vnc)");
	else if (!(await screenSharing())) return 1;

	console.log("2/4  Sign-in");
	if (values["fake-vnc"]) console.log("     skipped: the test pattern needs none");
	else await signInStep();

	console.log("3/4  Host service");
	try {
		// A host of this version that already runs is left alone: its open screens stay open.
		if (!values["fake-vnc"] && (await hostVersion()) === VERSION && (await serviceInstalled("host"))) {
			console.log("     ✓ already running, and starts at login");
		} else {
			await startService(values["fake-vnc"]);
		}
	} catch (error) {
		console.error(`     ✗ ${(error as Error).message}`);
		return 1;
	}

	console.log("4/4  Pair with Pi Roam");
	if (values["no-pair"]) {
		console.log("     skipped (--no-pair). When you're ready: pi-roam-remote-desktop pair");
		return 0;
	}
	if (invite !== undefined) return pair([invite]);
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

/** Installs the host's service and waits for it to answer. */
async function startService(fakeVnc: boolean): Promise<void> {
	const { label, logs } = await installService("host", fakeVnc ? ["--fake-vnc"] : []);
	if (!(await hostAnswers())) throw new Error(`${label} was installed but didn't start. Its log: ${logs}`);
	console.log(`     ✓ running, and starts at login (${label})`);
}

/** Keeps a saved login that works; otherwise asks for one, where there's a person to ask. */
async function signInStep(): Promise<void> {
	const saved = await checkSavedLogin();
	if (saved.state === "ok") {
		console.log(`     ✓ ${saved.detail} (Screens open without a password)`);
		return;
	}
	if (saved.state !== "none") console.log(`     ! ${saved.detail}`);
	if (!process.stdin.isTTY) {
		console.log("     not asked here (no terminal). Later: pi-roam-remote-desktop login");
		return;
	}
	console.log(
		`     Save this Mac's login, and Screens open without typing it each time.\n     ${LOGIN_NOTE.replaceAll("\n", "\n     ")}`,
	);
	await askAndSaveLogin(undefined, "     ");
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
