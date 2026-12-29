// The client helper, started by the plugin itself.
//
// iroh is a native add-on, which a plugin's bundle can't hold: package.json lists it under `chord.external`, so the
// server facet loads it from this plugin's own node_modules. That lets the helper (this Roam's iroh endpoint and its
// local socket) run inside Pi Roam's server, with nothing to install or start beside it. A helper already listening
// on the socket (`pi-roam-remote-desktop client`, or another Pi on this machine) is used as it is.

import { Client } from "../node/src/client.ts";
import { clientSocketPath, ensureConfigDir } from "../node/src/config.ts";
import { loadOrCreateKey } from "../node/src/identity.ts";
import * as local from "../node/src/local.ts";
import { VERSION } from "../node/src/version.ts";

/** The helper this process runs, kept across reloads of the plugin (a facet has no hook for its own end). */
type Running = { readonly version: string; readonly client: Promise<Client> };
const SLOT = Symbol.for("pi-roam-remote-desktop.helper");
const slots = globalThis as { [SLOT]?: Running };

let starting: Promise<void> | undefined;

/** Calls the helper, starting one in this process first when nothing answers on its socket. */
export async function withHelper<T>(call: () => Promise<T>): Promise<T> {
	try {
		return await call();
	} catch (error) {
		if (!(error instanceof local.LocalError) || error.code !== "not-running") throw error;
		try {
			await ensureHelper();
		} catch (cause) {
			throw new local.LocalError("not-running", `the iroh helper didn't start: ${(cause as Error).message}`);
		}
		return await call();
	}
}

/** Makes sure a helper answers on the socket, starting one in this process when none does. */
export function ensureHelper(): Promise<void> {
	starting ??= start().finally(() => {
		starting = undefined;
	});
	return starting;
}

async function start(): Promise<void> {
	const path = clientSocketPath();
	const mine = slots[SLOT];
	if (mine !== undefined) {
		// An older version of this plugin started it: its sessions end, and this version's takes over.
		if (mine.version === VERSION && (await answers(path))) return;
		slots[SLOT] = undefined;
		await mine.client.then((client) => client.close()).catch(() => {});
	} else if (await answers(path)) {
		return;
	}
	await ensureConfigDir();
	const client = loadOrCreateKey("client").then((secretKey) =>
		Client.start({
			secretKey,
			socketPath: path,
			log: (line) => console.error(`pi-roam-remote-desktop: ${line}`),
		}),
	);
	slots[SLOT] = { version: VERSION, client };
	try {
		await client;
	} catch (error) {
		slots[SLOT] = undefined;
		throw error;
	}
}

async function answers(path: string): Promise<boolean> {
	try {
		await local.whoami(path);
		return true;
	} catch {
		return false;
	}
}

/** Stops the helper this process started, if it did (tests; a Pi's server keeps it until it exits). */
export async function stopHelper(): Promise<void> {
	const mine = slots[SLOT];
	slots[SLOT] = undefined;
	await mine?.client.then((client) => client.close()).catch(() => {});
}
