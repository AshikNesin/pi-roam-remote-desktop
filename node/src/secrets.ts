// Where secrets are kept: the macOS Keychain on a Mac (service "pi-roam-remote-desktop", one account per secret),
// else a 0600 file in the config directory. A secret is stored as hex, and never goes on a command line: the
// Keychain is written through `security -i`, which reads its commands from stdin, so `ps` never shows it.

import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hex } from "../../shared/pairing.ts";
import { configDir, ensureConfigDir } from "./config.ts";
import { run } from "./exec.ts";

const SERVICE = "pi-roam-remote-desktop";

/** The Keychain on macOS unless PI_ROAM_REMOTE_DESKTOP_KEYSTORE=file (tests, CI). */
function keychainChosen(): boolean {
	return process.platform === "darwin" && process.env.PI_ROAM_REMOTE_DESKTOP_KEYSTORE !== "file";
}

const fileOf = (name: string) => join(configDir(), `${name}.key`);

export async function readSecret(name: string): Promise<Uint8Array | undefined> {
	try {
		const text = keychainChosen()
			? await run("security", ["find-generic-password", "-s", SERVICE, "-a", name, "-w"])
			: await readFile(fileOf(name), "utf8");
		const value = text.trim();
		return /^([0-9a-f]{2})+$/.test(value) ? fromHex(value) : undefined;
	} catch {
		return undefined;
	}
}

export async function writeSecret(name: string, label: string, bytes: Uint8Array): Promise<void> {
	if (keychainChosen()) {
		await run("security", ["-i"], {
			stdin: `add-generic-password -U -s ${SERVICE} -a ${name} -l "${label}" -w ${hex(bytes)}\n`,
		});
		return;
	}
	await ensureConfigDir();
	await writeFile(fileOf(name), `${hex(bytes)}\n`, { mode: 0o600 });
}

export async function deleteSecret(name: string): Promise<void> {
	if (keychainChosen()) await run("security", ["delete-generic-password", "-s", SERVICE, "-a", name]).catch(() => {});
	else await rm(fileOf(name), { force: true });
}

function fromHex(text: string): Uint8Array {
	return Uint8Array.from(text.match(/../g)!, (h) => Number.parseInt(h, 16));
}
