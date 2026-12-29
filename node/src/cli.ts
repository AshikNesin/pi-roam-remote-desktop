// pi-roam-remote-desktop: the command for both ends.
//
//   pi-roam-remote-desktop host [--pair] [--yes] [--fake-vnc] [--vnc-port N] [--no-relay]
//                               [--no-tailscale] [--tailscale-port N]
//   pi-roam-remote-desktop pair [--yes] [--ttl 5m]        open a pairing on the running host and confirm it here
//   pi-roam-remote-desktop list | revoke <id>     the Roams paired with this host
//   pi-roam-remote-desktop client [--transport auto|iroh|tailscale] [--no-relay]    the sidecar beside Pi Roam
//   pi-roam-remote-desktop doctor                 what works, what doesn't, and the fix
//   pi-roam-remote-desktop service install|uninstall host|client [flags]    run at login (launchd)
//   pi-roam-remote-desktop fake-vnc [--port N]    a test-pattern VNC server on loopback

import { execFile, spawn } from "node:child_process";
import { watch } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { Endpoint, RelayMode } from "@number0/iroh";
import { TRANSPORTS, type Transport } from "../../shared/tailnet.ts";
import { RfbBackend } from "./backends/rfb.ts";
import type { Backend } from "./backends/types.ts";
import { Client } from "./client.ts";
import {
	clientSocketPath,
	configDir,
	ensureConfigDir,
	type HostConfig,
	hostConfigPath,
	readHostConfig,
	writeHostConfig,
} from "./config.ts";
import { connectControl, type PairAsk, serveControl } from "./control.ts";
import { startFakeVnc } from "./fake-vnc.ts";
import { Host, type HostEvent } from "./host.ts";
import { loadOrCreateKey } from "./identity.ts";
import { whoami } from "./local.ts";
import { tailnetIps } from "./tailscale.ts";
import { VERSION } from "./version.ts";

const USAGE = `pi-roam-remote-desktop ${VERSION}: see and control your machines from Pi Roam, over iroh

On the machine to show (the host):
  pi-roam-remote-desktop host [--pair] [--yes]     run the host; --pair opens a pairing at start
        [--vnc-port 5900] [--fake-vnc] [--no-relay]
        [--no-tailscale] [--tailscale-port 47100]      answer on this machine's Tailscale addresses (default on)
  pi-roam-remote-desktop pair [--yes] [--ttl 5m]           open a pairing on the running host, confirm it here
  pi-roam-remote-desktop list                      the Roams paired with this host
  pi-roam-remote-desktop revoke <id-prefix>        unpair one (its connections close at once)

Beside Pi Roam (the client):
  pi-roam-remote-desktop client [--no-relay]       the sidecar the Roam plugin talks to
        [--transport auto|iroh|tailscale]          auto (default): every path, the best wins;
                                                   iroh: never the tailnet; tailscale: only the tailnet

Both:
  pi-roam-remote-desktop doctor                    check keys, backends, permissions and the network
  pi-roam-remote-desktop service install|uninstall host|client [flags]     start at login (macOS launchd)
  pi-roam-remote-desktop fake-vnc [--port 5901]    a test-pattern VNC server on loopback
`;

export async function main(argv: string[]): Promise<number> {
	const [command, ...rest] = argv;
	switch (command) {
		case "host":
			return host(rest);
		case "pair":
			return pairCommand(rest);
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

function backendsOf(config: HostConfig): Backend[] {
	return [new RfbBackend({ host: config.backend.rfb.host, port: config.backend.rfb.port })];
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
	if (values["no-tailscale"]) config = { ...config, tailscale: { ...config.tailscale, enabled: false } };
	if (values["tailscale-port"] !== undefined) {
		const port = Number(values["tailscale-port"]);
		if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("--tailscale-port takes 1 to 65535");
		config = { ...config, tailscale: { ...config.tailscale, port } };
	}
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
		backends: backendsOf(config),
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
	console.log(
		`  tailscale ${
			!config.tailscale.enabled
				? "off (--no-tailscale)"
				: info.tailnet !== undefined
					? `${info.tailnet.join(", ")} (Roams on your tailnet reach it here)`
					: "not on a tailnet here (iroh paths only)"
		}`,
	);
	console.log(`  paired    ${config.allow.length === 0 ? "nobody yet" : config.allow.map((e) => e.label).join(", ")}`);
	if (values.pair) {
		if (!values["no-relay"] && !(await h.online()))
			console.log("  (no relay reached yet: the code may only work on this network)");
		const { ticket, expiresAt } = h.openPairing(parseDuration(values.ttl));
		printTicket(ticket, expiresAt);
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

function printTicket(ticket: string, expiresAt: number): void {
	const seconds = Math.round((expiresAt - Date.now()) / 1000);
	const left = seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
	console.log(`\nPairing code (works once, for ${left}). In Pi Roam: + New → Screen, paste it:\n\n${ticket}\n`);
}

async function pairCommand(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		options: { ttl: { type: "string", default: "5m" }, yes: { type: "boolean", default: false } },
	});
	const socket = await connectControl();
	if (socket === undefined) {
		console.error(
			"No host is running here. Start one with the pairing open:\n\n  pi-roam-remote-desktop host --pair\n",
		);
		return 1;
	}
	socket.write(`${JSON.stringify({ op: "pair", ttlMs: parseDuration(values.ttl) })}\n`);
	const lines = createInterface({ input: socket });
	return new Promise<number>((resolve) => {
		let result = 1;
		lines.on("line", (line) => {
			const message = JSON.parse(line) as
				| { t: "ticket"; ticket: string; expiresAt: number }
				| { t: "confirm"; label: string; peer: string; words: string[] }
				| { t: "done"; ok: boolean; message: string };
			if (message.t === "ticket") {
				printTicket(message.ticket, message.expiresAt);
				console.log("Waiting for Roam…");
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
			transport: { type: "string", default: process.env.PI_ROAM_REMOTE_DESKTOP_TRANSPORT ?? "auto" },
		},
	});
	const transport = values.transport as Transport;
	if (!TRANSPORTS.includes(transport)) throw new Error(`--transport takes ${TRANSPORTS.join(", ")}`);
	await ensureConfigDir();
	const key = await loadOrCreateKey("client");
	const c = await Client.start({
		secretKey: key,
		socketPath: clientSocketPath(),
		relay: values["no-relay"] ? "disabled" : "default",
		transport,
		log: (line) => console.log(`${new Date().toLocaleTimeString()}  ${line}`),
	});
	console.log(`Pi Roam Remote Desktop client ${VERSION}`);
	console.log(`  endpoint  ${c.id}`);
	console.log(`  socket    ${clientSocketPath()}`);
	const ips = tailnetIps();
	console.log(
		`  transport ${transport}${
			transport === "iroh"
				? ""
				: ips.length > 0
					? ` (on a tailnet: ${ips[0]})`
					: transport === "tailscale"
						? " (but this machine isn't on a tailnet now: start Tailscale)"
						: " (not on a tailnet: iroh paths only)"
		}`,
	);
	await new Promise<void>((resolve) => {
		process.once("SIGINT", resolve);
		process.once("SIGTERM", resolve);
	});
	await c.close();
	return 0;
}

async function doctor(): Promise<number> {
	let failures = 0;
	const line = (ok: boolean | "warn", label: string, detail: string) => {
		if (ok === false) failures++;
		console.log(`${ok === true ? "✓" : ok === "warn" ? "!" : "✗"} ${label.padEnd(16)} ${detail}`);
	};
	const major = Number(process.versions.node.split(".")[0]);
	line(major >= 26, "node", `${process.version}${major >= 26 ? "" : " (needs Node 26 or newer: https://nodejs.org)"}`);
	const config = await readHostConfig();
	line(true, "config", hostConfigPath());
	for (const backend of backendsOf(config)) {
		const check = await backend.check();
		const fix =
			"turn on System Settings → General → Sharing → Screen Sharing (and set a VNC password), or run --fake-vnc";
		line(check.ok ? true : "warn", "vnc", check.ok ? check.detail : `${check.detail}\n${" ".repeat(19)}fix: ${fix}`);
	}
	if (process.platform === "darwin") {
		line(
			"warn",
			"permissions",
			"agent screenshots need Screen Recording for the host's terminal or launchd job (System Settings → Privacy & Security)",
		);
	}
	try {
		const id = await whoami(clientSocketPath());
		line(true, "client", `running, endpoint ${short(id)}`);
	} catch (error) {
		line("warn", "client", `${(error as Error).message} (only needed beside Pi Roam)`);
	}
	const ips = tailnetIps();
	line(
		ips.length > 0 ? true : "warn",
		"tailscale",
		ips.length > 0
			? `on a tailnet: ${ips.join(", ")}${config.tailscale.enabled ? `; the host answers on UDP ${config.tailscale.port}` : "; the host's tailscale setting is off"}`
			: "not on a tailnet (optional: iroh works without it)",
	);
	const probe = await Endpoint.bind({}, RelayMode.defaultMode());
	const online = await Promise.race([
		probe.online().then(() => true),
		new Promise<false>((resolve) => setTimeout(() => resolve(false), 8000).unref()),
	]);
	const relay = probe.homeRelayStatus().find((s) => s.isConnected);
	line(
		online ? true : ips.length > 0 ? "warn" : false,
		"relay",
		online
			? `reached ${relay?.url ?? "a home relay"}`
			: `no iroh relay reached in 8 s: check outbound HTTPS and UDP${ips.length > 0 ? " (the tailnet path still works)" : ""}`,
	);
	line(true, "addresses", probe.boundSockets().join(" ") || "none");
	await probe.close();
	return failures === 0 ? 0 : 1;
}

async function service(args: string[]): Promise<number> {
	const [action, role, ...flags] = args;
	if ((action !== "install" && action !== "uninstall") || (role !== "host" && role !== "client")) {
		console.error("usage: pi-roam-remote-desktop service install|uninstall host|client");
		return 2;
	}
	if (process.platform !== "darwin") {
		console.error("service: launchd is macOS only; on Linux run it under systemd --user (see README)");
		return 1;
	}
	const label = `dev.pi-roam-remote-desktop.${role}`;
	const plist = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
	const uid = String(process.getuid?.() ?? 501);
	if (action === "uninstall") {
		await run("launchctl", ["bootout", `gui/${uid}/${label}`]).catch(() => {});
		await rm(plist, { force: true });
		console.log(`✓ removed ${label}`);
		return 0;
	}
	// The command that was run: npm's bin link when installed (it survives upgrades), the source file in a checkout.
	const bin = resolve(process.argv[1] ?? "");
	const logs = join(configDir(), `${role}.log`);
	const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${label}</string>
	<key>ProgramArguments</key>
	<array>${[process.execPath, bin, role, ...flags].map((a) => `<string>${xmlEscape(a)}</string>`).join("")}</array>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>StandardOutPath</key><string>${logs}</string>
	<key>StandardErrorPath</key><string>${logs}</string>
</dict>
</plist>
`;
	await mkdir(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
	await ensureConfigDir();
	await writeFile(plist, xml);
	await run("launchctl", ["bootout", `gui/${uid}/${label}`]).catch(() => {});
	// bootout returns before the old job is gone; bootstrap fails (5, I/O error) until it is: try again for a while.
	for (let attempt = 1; ; attempt++) {
		try {
			await run("launchctl", ["bootstrap", `gui/${uid}`, plist]);
			break;
		} catch (error) {
			if (attempt >= 10) throw error;
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
	console.log(`✓ ${label} runs at login; log: ${logs}`);
	if (role === "host") console.log("  pair a Roam: pi-roam-remote-desktop pair");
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

function run(command: string, args: string[]): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: "ignore" });
		child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`))));
		child.on("error", reject);
	});
}

function xmlEscape(text: string): string {
	return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
