// An endpoint's long-lived iroh secret key: in the macOS Keychain on a Mac (service "pi-roam-remote-desktop", account "host" or
// "client"), else a 0600 file in the config directory. The key never goes on a command line: the Keychain is written
// through `security -i`, which reads its commands from stdin, so `ps` never shows the secret.

import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SecretKey } from "@number0/iroh";
import { hex } from "../../shared/pairing.ts";
import { configDir, ensureConfigDir } from "./config.ts";

export type Role = "host" | "client";
const SERVICE = "pi-roam-remote-desktop";

/** Where keys are kept: the Keychain on macOS unless PI_ROAM_REMOTE_DESKTOP_KEYSTORE=file (tests, CI). */
function keychainChosen(): boolean {
	return process.platform === "darwin" && process.env.PI_ROAM_REMOTE_DESKTOP_KEYSTORE !== "file";
}

/** Loads the role's key, making and storing one the first time. */
export async function loadOrCreateKey(role: Role): Promise<SecretKey> {
	const stored = keychainChosen() ? await keychainRead(role) : await fileRead(role);
	if (stored !== undefined) return SecretKey.fromBytes(stored);
	const key = SecretKey.generate();
	if (keychainChosen()) await keychainWrite(role, key.toBytes());
	else await fileWrite(role, key.toBytes());
	return key;
}

/** Forgets the role's key: the next start is a new endpoint id, and every pairing of the old one is void. */
export async function forgetKey(role: Role): Promise<void> {
	if (keychainChosen()) await run("security", ["delete-generic-password", "-s", SERVICE, "-a", role]).catch(() => {});
	else await writeFile(join(configDir(), `${role}.key`), "").catch(() => {});
}

async function fileRead(role: Role): Promise<Uint8Array | undefined> {
	try {
		const text = (await readFile(join(configDir(), `${role}.key`), "utf8")).trim();
		return /^[0-9a-f]{64}$/.test(text) ? fromHex(text) : undefined;
	} catch {
		return undefined;
	}
}

async function fileWrite(role: Role, bytes: Uint8Array): Promise<void> {
	await ensureConfigDir();
	await writeFile(join(configDir(), `${role}.key`), `${hex(bytes)}\n`, { mode: 0o600 });
}

async function keychainRead(role: Role): Promise<Uint8Array | undefined> {
	try {
		const out = (await run("security", ["find-generic-password", "-s", SERVICE, "-a", role, "-w"])).trim();
		return /^[0-9a-f]{64}$/.test(out) ? fromHex(out) : undefined;
	} catch {
		return undefined;
	}
}

async function keychainWrite(role: Role, bytes: Uint8Array): Promise<void> {
	const label = `Pi Roam Remote Desktop ${role} key`;
	await run("security", ["-i"], `add-generic-password -U -s ${SERVICE} -a ${role} -l "${label}" -w ${hex(bytes)}\n`);
}

function fromHex(text: string): Uint8Array {
	return Uint8Array.from(text.match(/../g)!, (h) => Number.parseInt(h, 16));
}

/** Runs a command, feeding `stdin`; answers stdout, rejects on a non-zero exit. */
function run(command: string, args: string[], stdin?: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => {
			out += d;
		});
		child.stderr.on("data", (d) => {
			err += d;
		});
		child.on("error", reject);
		child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${command} exited ${code}: ${err}`))));
		child.stdin.end(stdin ?? "");
	});
}
