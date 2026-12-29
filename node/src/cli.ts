// pi-roam-remote-desktop: the command for both ends.
//
//   pi-roam-remote-desktop setup                  the host in one go: Screen Sharing, the service, a pairing
//   pi-roam-remote-desktop host [--pair] [--yes] [--fake-vnc] [--vnc-port N] [--no-relay]
//   pi-roam-remote-desktop pair [--yes] [--ttl 5m]        open a pairing on the running host and confirm it here
//   pi-roam-remote-desktop login [--forget|--status]    save this Mac's login, so Screens open without typing it
//   pi-roam-remote-desktop list | revoke <id>     the Roams paired with this host
//   pi-roam-remote-desktop client [--no-relay]    the iroh helper on its own (Pi Roam's plugin starts one itself)
//   pi-roam-remote-desktop doctor                 what works, what doesn't, and the fix
//   pi-roam-remote-desktop service install|uninstall host|client [flags]    run at login (launchd)
//   pi-roam-remote-desktop fake-vnc [--port N]    a test-pattern VNC server on loopback

import { execFile } from "node:child_process";
import { watch } from "node:fs";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { parseInvite } from "../../shared/invite.ts";
import { backendsOf } from "./backends/rfb.ts";
import { Client } from "./client.ts";
import { clientSocketPath, configDir, ensureConfigDir, readHostConfig, writeHostConfig } from "./config.ts";
import { connectControl, type PairAsk, serveControl } from "./control.ts";
import { doctor } from "./doctor.ts";
import { run } from "./exec.ts";
import { startFakeVnc } from "./fake-vnc.ts";
import { Host, type HostEvent } from "./host.ts";
import { loadOrCreateKey } from "./identity.ts";
import { login } from "./login.ts";
import { service } from "./service.ts";
import { setup } from "./setup.ts";
import { VERSION } from "./version.ts";

const USAGE = `pi-roam-remote-desktop ${VERSION}: see and control your machines from Pi Roam, over iroh

On the machine to show (the host):
  pi-roam-remote-desktop setup [rd1-…]             everything in one go: checks Screen Sharing, runs the host
        [--no-pair] [--fake-vnc] [--yes]           at login, and pairs (with the invite from Pi Roam's New
                                                   Screen form, or by printing a code to paste there)
  pi-roam-remote-desktop host [--pair] [--yes]     run the host; --pair opens a pairing at start
        [--vnc-port 5900] [--fake-vnc] [--no-relay]
  pi-roam-remote-desktop pair [rd1-…]              pair the running host: with an invite from Pi Roam, or
        [--yes] [--ttl 5m]                         by printing a code to paste there
  pi-roam-remote-desktop login [--forget] [--status]   save this Mac's login in its Keychain: the host signs in
                                                   itself, and Screens open without typing it
  pi-roam-remote-desktop list                      the Roams paired with this host
  pi-roam-remote-desktop revoke <id-prefix>        unpair one (its connections close at once)

Beside Pi Roam, nothing: its plugin brings the iroh helper itself. To run that helper on its own:
  pi-roam-remote-desktop client [--no-relay]

Both:
  pi-roam-remote-desktop doctor                    check keys, backends, permissions and the network
  pi-roam-remote-desktop service install|uninstall host|client [flags]     start at login (macOS launchd)
  pi-roam-remote-desktop fake-vnc [--port 5901]    a test-pattern VNC server on loopback
`;

export async function main(argv: string[]): Promise<number> {
	const [command, ...rest] = argv;
	switch (command) {
		case "setup":
			return setup(rest, pairCommand);
		case "host":
			return host(rest);
		case "pair":
			return pairCommand(rest);
		case "login":
			return login(rest);
		case "list":
			return list();
		case "revoke":
			return revoke(rest);
		case "client":
			return client(rest);
		case "doctor":
			return doctor();
		case "service":
			return service(rest);
		case "fake-vnc":
			return fakeVnc(rest);
		case "version":
		case "--version":
			console.log(VERSION);
			return 0;
		case undefined:
		case "help":
		case "--help":
		case "-h":
			console.log(USAGE);
			return 0;
		default:
			console.error(`unknown command "${command}"\n\n${USAGE}`);
			return 2;
	}
}

function parseDuration(text: string): number {
	const match = /^(\d+)(ms|s|m|h)?$/.exec(text.trim());
	if (match === null) throw new Error(`bad duration "${text}" (e.g. 90s, 5m)`);
	const n = Number(match[1]);
	return n * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 } as const)[(match[2] ?? "s") as "ms" | "s" | "m" | "h"];
}

function short(id: string): string {
	return id.slice(0, 10);
}

/** A yes or no from whoever can answer here: the terminal, else a macOS dialog, else no. */
async function askLocally(question: string, detail: string): Promise<boolean> {
	if (process.stdin.isTTY) {
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		const answer = await new Promise<string>((resolve) =>
			rl.question(`${question}\n${detail}\nAllow? [y/N] `, resolve),
		);
		rl.close();
		return /^y(es)?$/i.test(answer.trim());
	}
	if (process.platform === "darwin") {
		const script =
			`display dialog ${JSON.stringify(`${question}\n\n${detail}`)} with title "Pi Roam Remote Desktop" ` +
			`buttons {"Deny", "Allow"} default button "Deny" cancel button "Deny" giving up after 60`;
		return new Promise((resolve) =>
			execFile("osascript", ["-e", script], (error, stdout) => resolve(error === null && /Allow/.test(stdout))),
		);
	}
	return false;
}

function logEvent(event: HostEvent): void {
	const at = new Date().toLocaleTimeString();
	switch (event.type) {
		case "connected":
			console.log(`${at}  ${event.label} connected (${event.path})`);
			break;
		case "disconnected":
			console.log(`${at}  ${event.label} disconnected`);
			break;
		case "channel":
			if (event.open) announce(`${event.viewer} via ${event.label}`, event.grant);
			console.log(
				`${at}  ${event.viewer} via ${event.label}: ${event.open ? "opened" : "closed"} ${event.channel} (${event.grant})`,
			);
			break;
		case "rpc":
			if (event.op !== "info") console.log(`${at}  ${event.viewer} via ${event.label}: ${event.op}`);
			break;
		case "refused":
			console.log(`${at}  refused ${short(event.peer)} (not paired, ${event.alpn})`);
			break;
		case "paired":
			console.log(`${at}  paired with ${event.label} (${short(event.peer)}): ${event.words.join(" ")}`);
			break;
		case "pairing-refused":
			console.log(`${at}  pairing refused for ${short(event.peer)}: ${event.reason}`);
			break;
		case "error":
			console.error(`${at}  ${event.message}`);
			break;
	}
}

/** When each viewer was last announced, so a reconnecting page doesn't fill the screen with notes. */
const announced = new Map<string, number>();

/** Tells whoever is at this Mac that someone opened its screen: a notification, at most one a minute per viewer. */
function announce(who: string, grant: string): void {
	if (process.platform !== "darwin") return;
	const key = `${who} ${grant}`;
	if (Date.now() - (announced.get(key) ?? 0) < 60_000) return;
	announced.set(key, Date.now());
	const text = `${who} ${grant === "control" ? "is controlling" : "is watching"} this Mac's screen`;
	const script = `display notification ${JSON.stringify(text)} with title "Pi Roam Remote Desktop"`;
	void run("osascript", ["-e", script], { timeoutMs: 5000 }).catch(() => {});
}

/** Said when a flag of the Tailscale transport (removed in 0.2.0) is passed, so a service installed with one still starts. */
const GONE = "note: the Tailscale flags are gone (iroh finds the path itself); ignoring them";

async function host(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			pair: { type: "boolean", default: false },
			yes: { type: "boolean", default: false },
			"fake-vnc": { type: "boolean", default: false },
			"vnc-port": { type: "string" },
			"no-relay": { type: "boolean", default: false },
			"no-tailscale": { type: "boolean", default: false },
			"tailscale-port": { type: "string" },
			ttl: { type: "string", default: "5m" },
		},
	});
	await ensureConfigDir();
	let config = await readHostConfig();
	if (values["no-tailscale"] || values["tailscale-port"] !== undefined) console.error(GONE);
	let fake: Awaited<ReturnType<typeof startFakeVnc>> | undefined;
	if (values["fake-vnc"]) {
		fake = await startFakeVnc(0);
		config = {
			...config,
			backend: { ...config.backend, modes: ["rfb"], rfb: { host: "127.0.0.1", port: fake.port } },
		};
		console.log(`fake VNC test pattern on 127.0.0.1:${fake.port}`);
	} else if (values["vnc-port"] !== undefined) {
		config = {
			...config,
			backend: { ...config.backend, rfb: { ...config.backend.rfb, port: Number(values["vnc-port"]) } },
		};
	}
	let attached: { ask: PairAsk; done: (ok: boolean, message: string) => void } | undefined;
	const key = await loadOrCreateKey("host");
	const h = await Host.start({
		secretKey: key,
		config,
		backends: backendsOf(config, (message) =>
			console.error(
				`${new Date().toLocaleTimeString()}  the saved login failed (${message}); asking the viewer instead`,
			),
		),
		relay: values["no-relay"] ? "disabled" : "default",
		onEvent: (event) => {
			logEvent(event);
			if (event.type === "paired") attached?.done(true, `paired with ${event.label}`);
			if (event.type === "pairing-refused" && event.reason !== "no pairing open")
				attached?.done(false, event.reason);
		},
		confirmPair: async (request) => {
			const detail = `Its words: ${request.words.join(" ")}  (check Roam shows the same)\nRoam endpoint: ${short(request.peer)}`;
			if (attached !== undefined) return attached.ask(request);
			if (values.yes) return true;
			return askLocally(`Pair with "${request.label}"?`, detail);
		},
		confirmControl: async ({ label, viewer }) =>
			askLocally(`${viewer} (via ${label}) wants to control this screen.`, ""),
		saveConfig: async (next) => {
			// Only the allowlist is this process's to write: flags like --fake-vnc stay out of the file.
			const stored = await readHostConfig();
			await writeHostConfig({ ...stored, allow: next.allow });
		},
	});
	// The allowlist follows the file: `pi-roam-remote-desktop revoke` (or an edit) cuts a Roam off at once.
	const watcher = watch(configDir(), (_event, file) => {
		if (file !== "host.json") return;
		void readHostConfig()
			.then((stored) => h.reload({ ...h.config, allow: stored.allow, askBeforeControl: stored.askBeforeControl }))
			.catch(() => {});
	});
	const control = await serveControl({
		openPairing: (ttl) => h.openPairing(ttl),
		screenshotProblem: () => h.screenshotProblem(),
		acceptInvite: (invite, listening) => h.acceptInvite(invite, { onListening: listening }),
		version: VERSION,
		attachConfirm: (ask, done) => {
			attached = { ask, done };
			return () => {
				if (attached?.ask === ask) attached = undefined;
			};
		},
	});
	const info = await h.info();
	console.log(`Pi Roam Remote Desktop host "${config.name}" ${VERSION}`);
	console.log(`  endpoint  ${h.id}`);
	console.log(
		`  modes     ${info.modes.length > 0 ? info.modes.join(", ") : "none ready (run: pi-roam-remote-desktop doctor)"}`,
	);
	console.log(`  paired    ${config.allow.length === 0 ? "nobody yet" : config.allow.map((e) => e.label).join(", ")}`);
	if (values.pair) {
		if (!values["no-relay"] && !(await h.online()))
			console.log("  (no relay reached yet: the code may only work on this network)");
		const { ticket, expiresAt } = h.openPairing(parseDuration(values.ttl));
		await printTicket(ticket, expiresAt);
	} else {
		console.log("  pair one: pi-roam-remote-desktop pair   (in another terminal)");
	}
	await new Promise<void>((resolve) => {
		process.once("SIGINT", resolve);
		process.once("SIGTERM", resolve);
	});
	watcher.close();
	control.close();
	await h.close();
	await fake?.close();
	return 0;
}

async function printTicket(ticket: string, expiresAt: number): Promise<void> {
	const seconds = Math.round((expiresAt - Date.now()) / 1000);
	const left = seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
	// On the clipboard too, when a person is at a Mac's terminal: the code is long, and works once.
	const copied =
		process.platform === "darwin" &&
		process.stdout.isTTY === true &&
		(await run("pbcopy", [], { stdin: ticket, timeoutMs: 3000 }).then(
			() => true,
			() => false,
		));
	console.log(
		`\nPairing code (works once, for ${left}${copied ? "; copied to the clipboard" : ""}). ` +
			`In Pi Roam: + New → Screen, paste it:\n\n${ticket}\n`,
	);
}

async function pairCommand(args: string[]): Promise<number> {
	const { values, positionals } = parseArgs({
		args,
		options: { ttl: { type: "string", default: "5m" }, yes: { type: "boolean", default: false } },
		allowPositionals: true,
	});
	const invite = positionals[0];
	if (invite !== undefined && parseInvite(invite) === undefined) {
		console.error(
			"pair: that isn't an invite from Pi Roam (it starts with rd1-). Copy the command from the New Screen form again.",
		);
		return 2;
	}
	const socket = await connectControl();
	if (socket === undefined) {
		console.error("No host is running here. Set it up (it then runs at login):\n\n  pi-roam-remote-desktop setup\n");
		return 1;
	}
	socket.write(
		`${JSON.stringify(invite !== undefined ? { op: "invite", invite } : { op: "pair", ttlMs: parseDuration(values.ttl) })}\n`,
	);
	const lines = createInterface({ input: socket });
	return new Promise<number>((resolve) => {
		let result = 1;
		lines.on("line", (line) => {
			const message = JSON.parse(line) as
				| { t: "waiting" }
				| { t: "ticket"; ticket: string; expiresAt: number }
				| { t: "confirm"; label: string; peer: string; words: string[] }
				| { t: "done"; ok: boolean; message: string };
			if (message.t === "waiting") {
				console.log("Waiting for Pi Roam: press Make there now. (Ctrl+C to stop)");
			} else if (message.t === "ticket") {
				void printTicket(message.ticket, message.expiresAt).then(() => console.log("Waiting for Roam…"));
			} else if (message.t === "confirm" && values.yes) {
				console.log(`Pairing "${message.label}" without asking (--yes). Its words: ${message.words.join(" ")}`);
				socket.write(`${JSON.stringify({ answer: true })}\n`);
			} else if (message.t === "confirm") {
				void askLocally(
					`Pair with "${message.label}"?`,
					`Its words: ${message.words.join(" ")}  (check Roam shows the same)\nRoam endpoint: ${short(message.peer)}`,
				).then((ok) => socket.write(`${JSON.stringify({ answer: ok })}\n`));
			} else {
				console.log(message.ok ? `✓ ${message.message}` : `✗ ${message.message}`);
				result = message.ok ? 0 : 1;
			}
		});
		socket.on("close", () => resolve(result));
		process.once("SIGINT", () => socket.destroy());
	});
}

async function list(): Promise<number> {
	const config = await readHostConfig();
	if (config.allow.length === 0) {
		console.log("No Roam is paired with this host. Pair one: pi-roam-remote-desktop pair");
		return 0;
	}
	for (const entry of config.allow) {
		console.log(
			`${short(entry.id)}  ${entry.label.padEnd(24)}  ${entry.control ? "control" : "watch  "}  ${entry.pairedAt.slice(0, 10)}  ${entry.words.join(" ")}`,
		);
	}
	return 0;
}

async function revoke(args: string[]): Promise<number> {
	const prefix = args[0];
	if (prefix === undefined || prefix.length < 4) {
		console.error("revoke: give at least 4 characters of the endpoint id (pi-roam-remote-desktop list shows them)");
		return 2;
	}
	const config = await readHostConfig();
	const matches = config.allow.filter((e) => e.id.startsWith(prefix));
	if (matches.length !== 1) {
		console.error(
			matches.length === 0 ? `no paired Roam starts with ${prefix}` : `${prefix} names ${matches.length}: give more`,
		);
		return 1;
	}
	await writeHostConfig({ ...config, allow: config.allow.filter((e) => e !== matches[0]) });
	console.log(`✓ unpaired ${matches[0]!.label} (${short(matches[0]!.id)}); a running host cuts it off now`);
	return 0;
}

async function client(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			"no-relay": { type: "boolean", default: false },
			transport: { type: "string" }, // ignored: see GONE
		},
	});
	if (values.transport !== undefined) console.error(GONE);
	await ensureConfigDir();
	const key = await loadOrCreateKey("client");
	const c = await Client.start({
		secretKey: key,
		socketPath: clientSocketPath(),
		relay: values["no-relay"] ? "disabled" : "default",
		log: (line) => console.log(`${new Date().toLocaleTimeString()}  ${line}`),
	});
	console.log(`Pi Roam Remote Desktop client ${VERSION}`);
	console.log(`  endpoint  ${c.id}`);
	console.log(`  socket    ${clientSocketPath()}`);
	await new Promise<void>((resolve) => {
		process.once("SIGINT", resolve);
		process.once("SIGTERM", resolve);
	});
	await c.close();
	return 0;
}

async function fakeVnc(args: string[]): Promise<number> {
	const { values } = parseArgs({ args, options: { port: { type: "string", default: "5901" } } });
	const fake = await startFakeVnc(Number(values.port));
	console.log(`fake VNC test pattern on 127.0.0.1:${fake.port} (Ctrl+C to stop)`);
	await new Promise<void>((resolve) => process.once("SIGINT", resolve));
	await fake.close();
	return 0;
}
