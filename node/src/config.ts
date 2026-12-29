// Where Pi Roam Remote Desktop keeps its files, and the host's and client's config.
//
// ~/.config/pi-roam-remote-desktop/ (mode 0700), or $PI_ROAM_REMOTE_DESKTOP_HOME:
//   host.json     the host's name, backend and allowlist of paired Roam endpoints
//   client.json   the client's (the sidecar beside a Pi) paired hosts' last known addresses
//   client.sock   the sidecar's Unix socket (the Roam plugin connects here)
//   *.key         an identity's secret key, when the macOS Keychain isn't used (mode 0600)

import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { MODES, type Mode } from "../../shared/protocol.ts";

export function configDir(): string {
	return process.env.PI_ROAM_REMOTE_DESKTOP_HOME ?? join(homedir(), ".config", "pi-roam-remote-desktop");
}

export function clientSocketPath(): string {
	return process.env.PI_ROAM_REMOTE_DESKTOP_SOCKET ?? join(configDir(), "client.sock");
}

export async function ensureConfigDir(): Promise<string> {
	const dir = configDir();
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await chmod(dir, 0o700);
	return dir;
}

/** A paired Roam endpoint the host accepts. */
export type AllowEntry = {
	readonly id: string;
	/** The Pi's name as it gave it at pairing. */
	readonly label: string;
	readonly words: readonly string[];
	readonly pairedAt: string;
	/** Whether this Roam may control (input), or only watch. */
	readonly control: boolean;
};

export type HostConfig = {
	readonly name: string;
	readonly backend: {
		/** The modes offered, the first preferred: VNC (`rfb`) for now. */
		readonly modes: readonly Mode[];
		/** The VNC server on this machine's loopback (macOS Screen Sharing listens on 5900). */
		readonly rfb: { readonly host: string; readonly port: number };
	};
	/** Ask on this machine before a Roam takes control. */
	readonly askBeforeControl: boolean;
	/** Answer on this machine's Tailscale addresses too, at a fixed UDP port so a saved address keeps working. */
	readonly tailscale: { readonly enabled: boolean; readonly port: number };
	readonly allow: readonly AllowEntry[];
};

/** The UDP port the host's iroh endpoint binds when Tailscale is on (any free port works; this one is the default). */
export const DEFAULT_TAILSCALE_PORT = 47100;

export function defaultHostConfig(): HostConfig {
	return {
		name: hostname().replace(/\.local$/, ""),
		backend: {
			modes: ["rfb"],
			rfb: { host: "127.0.0.1", port: 5900 },
		},
		askBeforeControl: false,
		tailscale: { enabled: true, port: DEFAULT_TAILSCALE_PORT },
		allow: [],
	};
}

export async function readJsonFile<T>(path: string, fallback: T): Promise<T> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
		throw new Error(`could not read ${path}: ${(error as Error).message}`);
	}
}

/** Writes JSON atomically (a temporary file renamed over), mode 0600. */
export async function writeJsonFile(path: string, value: unknown): Promise<void> {
	await ensureConfigDir();
	const temp = `${path}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600 });
	await rename(temp, path);
}

export function hostConfigPath(): string {
	return join(configDir(), "host.json");
}

export async function readHostConfig(): Promise<HostConfig> {
	const stored = await readJsonFile<Partial<HostConfig>>(hostConfigPath(), {});
	const base = defaultHostConfig();
	// Files written before screen-relay was removed may list it: keep only modes this version serves.
	const modes = (stored.backend?.modes ?? []).filter((m) => MODES.includes(m));
	return {
		...base,
		...stored,
		backend: {
			modes: modes.length > 0 ? modes : base.backend.modes,
			rfb: {
				host: stored.backend?.rfb?.host ?? base.backend.rfb.host,
				port: stored.backend?.rfb?.port ?? base.backend.rfb.port,
			},
		},
		tailscale: { ...base.tailscale, ...stored.tailscale },
		allow: stored.allow ?? [],
	};
}

export async function writeHostConfig(config: HostConfig): Promise<void> {
	await writeJsonFile(hostConfigPath(), config);
}
