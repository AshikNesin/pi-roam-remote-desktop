// The host signing in to the VNC server itself, with a login saved on this machine (`pi-roam-remote-desktop login`),
// so a paired Roam opens the screen without typing one. The saved login never leaves this machine: the host does the
// server's login here, on loopback, and tells the viewer that none is needed.
//
// It knows Apple's account login (security type 30, what macOS Screen Sharing offers: a Diffie-Hellman exchange, then
// the name and password under AES-128-ECB keyed by the MD5 of the shared secret) and None.

import { createCipheriv, createDiffieHellman, createHash, randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import { deleteSecret, readSecret, writeSecret } from "../secrets.ts";

/** A Mac account that may use Screen Sharing. */
export type ScreenLogin = { readonly username: string; readonly password: string };

const SECRET = "screen-login";

export async function readScreenLogin(): Promise<ScreenLogin | undefined> {
	const stored = await readSecret(SECRET);
	if (stored === undefined) return undefined;
	try {
		const value = JSON.parse(new TextDecoder().decode(stored)) as Partial<ScreenLogin>;
		if (typeof value.username !== "string" || typeof value.password !== "string") return undefined;
		return { username: value.username, password: value.password };
	} catch {
		return undefined;
	}
}

export async function writeScreenLogin(login: ScreenLogin): Promise<void> {
	await writeSecret(SECRET, "Pi Roam Remote Desktop screen login", new TextEncoder().encode(JSON.stringify(login)));
}

export async function forgetScreenLogin(): Promise<void> {
	await deleteSecret(SECRET);
}

/** Why a login didn't go through. `wrong`: the server refused the name and password themselves. */
export class LoginError extends Error {
	readonly wrong: boolean;
	constructor(message: string, wrong = false) {
		super(message);
		this.wrong = wrong;
	}
}

/** What the viewer is told in place of the server's own version and login: RFB 3.8, and no login. */
export const NO_LOGIN_GREETING = new Uint8Array([...Buffer.from("RFB 003.008\n", "latin1"), 1, 1]);
/** What the viewer answers that with (its version and its choice): bytes the server never sees. */
export const NO_LOGIN_ANSWER_BYTES = 13;
export const SECURITY_OK = new Uint8Array(4);

/**
 * Signs in on a fresh connection to the VNC server, up to its "login accepted". What follows on the socket is the
 * viewer's ClientInit and the server's answer, as after any login. Resolves with bytes the server sent beyond that
 * (none, in practice); rejects with a `LoginError`, the socket no longer usable.
 */
export async function signIn(socket: Socket, login: ScreenLogin, timeoutMs = 10_000): Promise<Uint8Array> {
	const reader = new SocketReader(socket);
	const timer = setTimeout(
		() => reader.fail(new LoginError("the VNC server didn't answer the login in time")),
		timeoutMs,
	);
	try {
		const version = (await reader.read(12)).toString("latin1");
		if (!/^RFB 003\.00[78]\n$/.test(version) && !/^RFB 003\.889\n$/.test(version)) {
			throw new LoginError(`the VNC server speaks ${JSON.stringify(version.trim())}, not RFB 3.7 or newer`);
		}
		socket.write("RFB 003.008\n");
		const count = (await reader.read(1))[0]!;
		if (count === 0) throw new LoginError(`the VNC server refused: ${await reason(reader)}`);
		const types = [...(await reader.read(count))];
		if (types.includes(30)) {
			socket.write(Buffer.from([30]));
			const head = await reader.read(4);
			const keyLength = head.readUInt16BE(2);
			const prime = await reader.read(keyLength);
			const serverPublic = await reader.read(keyLength);
			socket.write(appleLoginAnswer(login, head.readUInt16BE(0), prime, serverPublic));
		} else if (types.includes(1)) {
			socket.write(Buffer.from([1]));
		} else {
			throw new LoginError(`the VNC server offers no login the host can do (types ${types.join(", ")})`);
		}
		if ((await reader.read(4)).readUInt32BE(0) !== 0) {
			throw new LoginError(`the VNC server refused the saved login: ${await reason(reader)}`, true);
		}
		return reader.rest();
	} finally {
		clearTimeout(timer);
		reader.release();
	}
}

/** The viewer's answer to Apple's login: the name and password encrypted, then its public key. */
export function appleLoginAnswer(login: ScreenLogin, generator: number, prime: Buffer, serverPublic: Buffer): Buffer {
	const keyLength = prime.byteLength;
	const dh = createDiffieHellman(prime, generator);
	const publicKey = leftPad(dh.generateKeys(), keyLength);
	const key = createHash("md5")
		.update(leftPad(dh.computeSecret(serverPublic), keyLength))
		.digest();
	// Two 64-byte fields, each the text and a NUL, the rest random.
	const fields = randomBytes(128);
	Buffer.from(`${login.username}\0`).copy(fields, 0, 0, 64);
	Buffer.from(`${login.password}\0`).copy(fields, 64, 0, 64);
	const cipher = createCipheriv("aes-128-ecb", key, null).setAutoPadding(false);
	return Buffer.concat([cipher.update(fields), cipher.final(), publicKey]);
}

export function leftPad(bytes: Buffer, length: number): Buffer {
	if (bytes.byteLength >= length) return bytes;
	const padded = Buffer.alloc(length);
	bytes.copy(padded, length - bytes.byteLength);
	return padded;
}

async function reason(reader: SocketReader): Promise<string> {
	try {
		const length = (await reader.read(4)).readUInt32BE(0);
		return (await reader.read(Math.min(length, 1000))).toString("utf8");
	} catch {
		return "no reason given";
	}
}

/** Reads exact byte counts from a socket, while it's this reader's. */
class SocketReader {
	readonly #socket: Socket;
	#buffer = Buffer.alloc(0);
	#waiting: { n: number; resolve: (bytes: Buffer) => void; reject: (error: Error) => void } | undefined;
	#failed: Error | undefined;
	readonly #onData = (data: Buffer) => {
		this.#buffer = Buffer.concat([this.#buffer, data]);
		this.#pump();
	};
	readonly #onEnd = () => this.fail(new LoginError("the VNC server closed the connection during the login"));

	constructor(socket: Socket) {
		this.#socket = socket;
		socket.on("data", this.#onData);
		socket.once("close", this.#onEnd);
		socket.once("error", this.#onEnd);
	}

	read(n: number): Promise<Buffer> {
		return new Promise((resolve, reject) => {
			this.#waiting = { n, resolve, reject };
			this.#pump();
		});
	}

	fail(error: Error): void {
		this.#failed ??= error;
		this.#pump();
	}

	/** What arrived and wasn't read. */
	rest(): Uint8Array {
		const rest = this.#buffer;
		this.#buffer = Buffer.alloc(0);
		return rest;
	}

	release(): void {
		this.#socket.off("data", this.#onData);
		this.#socket.off("close", this.#onEnd);
		this.#socket.off("error", this.#onEnd);
	}

	#pump(): void {
		const waiting = this.#waiting;
		if (waiting === undefined) return;
		if (this.#buffer.byteLength >= waiting.n) {
			this.#waiting = undefined;
			const bytes = this.#buffer.subarray(0, waiting.n);
			this.#buffer = this.#buffer.subarray(waiting.n);
			waiting.resolve(bytes);
		} else if (this.#failed !== undefined) {
			this.#waiting = undefined;
			waiting.reject(this.#failed);
		}
	}
}
