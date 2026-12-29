// The host's local control socket (`host.sock`, mode 0600): how `pi-roam-remote-desktop pair` reaches a host already running
// (in another terminal, or as a launchd service) to open a pairing and answer its confirmation at the terminal.
// JSON lines both ways.

import { chmod, rm } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { configDir } from "./config.ts";

export function hostSocketPath(): string {
	return process.env.PI_ROAM_REMOTE_DESKTOP_HOST_SOCKET ?? join(configDir(), "host.sock");
}

export type ControlMessage =
	| { t: "ticket"; ticket: string; expiresAt: number }
	| { t: "confirm"; label: string; peer: string; words: readonly string[] }
	| { t: "done"; ok: boolean; message: string };

/** A pairing confirmation that an attached `pair` command answers. */
export type PairAsk = (request: { label: string; peer: string; words: readonly string[] }) => Promise<boolean>;

/** Serves the control socket: `pair` opens a pairing and routes its confirmation to the asking terminal. */
export async function serveControl(handlers: {
	openPairing(ttlMs: number): { ticket: string; expiresAt: number };
	/** Installs the confirmation for the next pairing; answers a function that removes it. */
	attachConfirm(ask: PairAsk, done: (ok: boolean, message: string) => void): () => void;
	/** Tries a screenshot in the host's own process (the one that needs Screen Recording); why not, or undefined. */
	screenshotProblem(): Promise<string | undefined>;
}): Promise<Server> {
	const path = hostSocketPath();
	await rm(path, { force: true });
	const server = createServer((socket: Socket) => {
		const lines = createInterface({ input: socket });
		const send = (message: ControlMessage) => socket.write(`${JSON.stringify(message)}\n`);
		let answer: ((ok: boolean) => void) | undefined;
		let detach: (() => void) | undefined;
		lines.on("line", (line) => {
			let message: { op?: string; ttlMs?: number; answer?: boolean };
			try {
				message = JSON.parse(line);
			} catch {
				socket.destroy();
				return;
			}
			if (message.op === "pair") {
				detach = handlers.attachConfirm(
					(request) =>
						new Promise<boolean>((resolve) => {
							answer = resolve;
							send({ t: "confirm", ...request });
						}),
					(ok, text) => {
						send({ t: "done", ok, message: text });
						socket.end();
					},
				);
				const ttl = Math.max(30_000, Math.min(30 * 60_000, message.ttlMs ?? 5 * 60_000));
				send({ t: "ticket", ...handlers.openPairing(ttl) });
			} else if (message.op === "screenshot") {
				void handlers.screenshotProblem().then((problem) => {
					send({ t: "done", ok: problem === undefined, message: problem ?? "" });
					socket.end();
				});
			} else if (typeof message.answer === "boolean") {
				answer?.(message.answer);
				answer = undefined;
			}
		});
		socket.on("close", () => {
			answer?.(false);
			detach?.();
		});
		socket.on("error", () => socket.destroy());
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(path, () => resolve());
	});
	await chmod(path, 0o600);
	return server;
}

/** Asks the running host to try a screenshot: why it can't, undefined when it can, or "no host" when none runs. */
export async function hostScreenshotProblem(): Promise<string | undefined | "no host"> {
	const socket = await connectControl();
	if (socket === undefined) return "no host";
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			socket.destroy();
			resolve("the host didn't answer");
		}, 15_000);
		const finish = (value: string | undefined | "no host") => {
			clearTimeout(timer);
			resolve(value);
		};
		createInterface({ input: socket }).on("line", (line) => {
			try {
				const message = JSON.parse(line) as ControlMessage;
				if (message.t === "done") finish(message.ok ? undefined : message.message);
			} catch {
				finish("the host answered something else: is it an older version? Restart it");
			}
		});
		// A host from before this check closes without an answer.
		socket.once("close", () => finish("the host didn't answer: is it an older version? Restart it"));
		socket.once("error", () => finish("no host"));
		socket.write(`${JSON.stringify({ op: "screenshot" })}\n`);
	});
}

/** Connects to a running host's control socket; `undefined` when no host runs. */
export function connectControl(): Promise<Socket | undefined> {
	return new Promise((resolve) => {
		const socket = connect(hostSocketPath());
		socket.once("connect", () => resolve(socket));
		socket.once("error", () => resolve(undefined));
	});
}
