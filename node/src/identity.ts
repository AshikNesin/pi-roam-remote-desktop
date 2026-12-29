// An endpoint's long-lived iroh secret key, kept with the other secrets (secrets.ts): the macOS Keychain on a Mac
// (account "host" or "client"), else a 0600 file in the config directory.

import { SecretKey } from "@number0/iroh";
import { deleteSecret, readSecret, writeSecret } from "./secrets.ts";

export type Role = "host" | "client";

/** Loads the role's key, making and storing one the first time. */
export async function loadOrCreateKey(role: Role): Promise<SecretKey> {
	const stored = await readSecret(role);
	if (stored !== undefined && stored.byteLength === 32) return SecretKey.fromBytes(stored);
	const key = SecretKey.generate();
	await writeSecret(role, `Pi Roam Remote Desktop ${role} key`, key.toBytes());
	return key;
}

/** Forgets the role's key: the next start is a new endpoint id, and every pairing of the old one is void. */
export async function forgetKey(role: Role): Promise<void> {
	await deleteSecret(role);
}
