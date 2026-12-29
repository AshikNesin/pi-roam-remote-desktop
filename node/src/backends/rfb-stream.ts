// Follows an RFB (VNC) connection in both directions without changing it, except where the host must:
//
// - for a watcher, the server's list of security types is cut to the ones the host can follow (None, the VNC
//   password, Apple's account login; macOS also offers newer Apple logins this doesn't know), and every input message
//   is dropped;
// - the host learns where each framebuffer update from the server ends and where each request from the viewer is, so
//   it can keep a request waiting at the server (see `UpdatePacer`): updates then stream as the screen changes instead
//   of one per round trip to the page.
//
// Each direction is a generator that asks the driver for bytes (`read`, `peek`, `skip`). Whatever it can't follow
// (an encoding or login it doesn't know) turns the stream opaque: from then on bytes pass untouched and the host only
// stops pacing; a watcher's stream it can't follow is refused instead, as input could slip through.

export type Step =
	| { readonly kind: "ok"; readonly pass: Uint8Array }
	| { readonly kind: "refuse"; readonly reason: string; readonly pass: Uint8Array };

type Need =
	| { readonly peek: number }
	| { readonly read: number }
	| { readonly skip: number }
	| { readonly replace: Uint8Array }
	| { readonly refuse: string }
	| { readonly opaque: string };

type Parser = Generator<Need, void, Uint8Array | undefined>;

/** What both directions learn about one connection. */
export class RfbSession {
	readonly watch: boolean;
	serverMinor: number | undefined;
	clientMinor: number | undefined;
	/** The security type in use: the viewer's choice (3.7+), or the server's (3.3). */
	security: number | undefined;
	/** Apple's login (type 30): the Diffie-Hellman key length, which sizes the viewer's answer. */
	keyLength: number | undefined;
	/** Set once the server's init is through: messages follow. */
	ready = false;
	width = 0;
	height = 0;
	/** Bits per pixel of what the server sends: the server's own format, then the viewer's SetPixelFormat. */
	bitsPerPixel = 32;
	onUpdate: () => void = () => {};
	onRequest: () => void = () => {};

	constructor(watch: boolean) {
		this.watch = watch;
	}

	/** The protocol both ends speak: the lower of the two versions. */
	get minor(): number {
		return Math.min(this.serverMinor ?? 8, this.clientMinor ?? 8);
	}
}

/** Feeds a byte stream to a parser; passes what it consumed (as the parser rewrote it). */
export class RfbStream {
	readonly #parser: Parser;
	#need: Need | undefined;
	#chunks: Uint8Array[] = [];
	#buffered = 0;
	#opaque: string | undefined;
	#refused: string | undefined;

	constructor(parser: Parser) {
		this.#parser = parser;
		this.#need = this.#advance(undefined);
	}

	/** Why the stream is no longer followed (bytes pass untouched), or undefined while it is. */
	get opaque(): string | undefined {
		return this.#opaque;
	}

	push(chunk: Uint8Array): Step {
		if (this.#refused !== undefined) return { kind: "refuse", reason: this.#refused, pass: new Uint8Array(0) };
		if (this.#opaque !== undefined) return { kind: "ok", pass: chunk };
		if (chunk.byteLength > 0) {
			this.#chunks.push(chunk);
			this.#buffered += chunk.byteLength;
		}
		const out: Uint8Array[] = [];
		let lastRead = -1;
		for (;;) {
			const need = this.#need;
			if (need === undefined) {
				this.#opaque ??= "the parser ended";
				out.push(...this.#takePieces(this.#buffered));
				break;
			}
			if ("peek" in need) {
				if (this.#buffered < need.peek) break;
				this.#need = this.#advance(this.#copy(need.peek, false));
			} else if ("read" in need) {
				if (this.#buffered < need.read) break;
				const value = this.#copy(need.read, true);
				out.push(value);
				lastRead = out.length - 1;
				this.#need = this.#advance(value);
			} else if ("skip" in need) {
				if (need.skip === 0) {
					this.#need = this.#advance(undefined);
					continue;
				}
				if (this.#buffered === 0) break;
				const n = Math.min(need.skip, this.#buffered);
				out.push(...this.#takePieces(n));
				lastRead = -1;
				if (n < need.skip) {
					this.#need = { skip: need.skip - n };
					break;
				}
				this.#need = this.#advance(undefined);
			} else if ("replace" in need) {
				if (lastRead >= 0) out[lastRead] = need.replace;
				this.#need = this.#advance(undefined);
			} else if ("refuse" in need) {
				this.#refused = need.refuse;
				return { kind: "refuse", reason: need.refuse, pass: concat(out) };
			} else {
				this.#opaque = need.opaque;
				out.push(...this.#takePieces(this.#buffered));
				break;
			}
		}
		return { kind: "ok", pass: out.length === 1 ? out[0]! : concat(out) };
	}

	#advance(value: Uint8Array | undefined): Need | undefined {
		const next = this.#parser.next(value);
		return next.done === true ? undefined : next.value;
	}

	/** The first `n` bytes, as one array; consumed or not. */
	#copy(n: number, consume: boolean): Uint8Array {
		const first = this.#chunks[0];
		let value: Uint8Array;
		if (first !== undefined && first.byteLength >= n) {
			value = first.subarray(0, n);
		} else {
			value = new Uint8Array(n);
			let filled = 0;
			for (const chunk of this.#chunks) {
				const k = Math.min(n - filled, chunk.byteLength);
				value.set(chunk.subarray(0, k), filled);
				filled += k;
				if (filled === n) break;
			}
		}
		if (consume) this.#takePieces(n);
		return value;
	}

	/** Consumes `n` bytes, answering them as the pieces they arrived in (no copy). */
	#takePieces(n: number): Uint8Array[] {
		const pieces: Uint8Array[] = [];
		let left = n;
		while (left > 0) {
			const chunk = this.#chunks[0]!;
			if (chunk.byteLength <= left) {
				pieces.push(chunk);
				this.#chunks.shift();
				left -= chunk.byteLength;
			} else {
				pieces.push(chunk.subarray(0, left));
				this.#chunks[0] = chunk.subarray(left);
				left = 0;
			}
		}
		this.#buffered -= n;
		return pieces;
	}
}

const VERSION = /^RFB 003\.(\d{3})\n$/;
const decoder = new TextDecoder();
const u16 = (b: Uint8Array, at: number) => (b[at]! << 8) | b[at + 1]!;
const u32 = (b: Uint8Array, at: number) =>
	((b[at]! << 24) >>> 0) + ((b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!);
const i32 = (b: Uint8Array, at: number) => u32(b, at) | 0;

/** Security types the host can follow for a watcher: None, the VNC password and Apple's account login (30). */
const WATCHABLE = new Set([1, 2, 30]);

/** What the server sends. */
export function* serverSide(s: RfbSession): Parser {
	const version = (yield { read: 12 })!;
	const match = VERSION.exec(decoder.decode(version));
	if (match === null) return yield* giveUp(s, "the server isn't RFB 3.x");
	s.serverMinor = Number(match[1]);
	if (s.serverMinor === 3) {
		const type = u32((yield { read: 4 })!, 0);
		if (type === 0) {
			yield { opaque: "the server refused" };
			return;
		}
		s.security = type;
		if (s.watch && !WATCHABLE.has(type)) {
			yield { refuse: `watch-only can't follow VNC security type ${type}` };
			return;
		}
	} else {
		const count = (yield { peek: 1 })![0]!;
		if (count === 0) {
			yield { opaque: "the server refused" };
			return;
		}
		// Read with its count byte, so a watcher's list can be rewritten whole.
		const offered = [...(yield { read: 1 + count })!.subarray(1)];
		if (s.watch) {
			const kept = offered.filter((t) => WATCHABLE.has(t));
			if (kept.length === 0) {
				const reason =
					"This VNC server offers no login the host can watch through (None, a VNC password, or a Mac " +
					"account): take control instead.";
				// No types and the reason, as a refusing server answers.
				yield { replace: failure(reason) };
				yield { refuse: reason };
				return;
			}
			yield { replace: new Uint8Array([kept.length, ...kept]) };
		}
		// The server's next bytes come after the viewer chose: by then the choice is known.
		yield { peek: 1 };
	}
	switch (s.security) {
		case 1:
			if (s.minor < 8) break; // 3.7 sends no result for None
			if (!(yield* securityResult())) {
				yield { opaque: "the login failed" };
				return;
			}
			break;
		case 2:
			yield { read: 16 };
			if (!(yield* securityResult())) {
				yield { opaque: "the login failed" };
				return;
			}
			break;
		case 30: {
			const head = (yield { read: 4 })!;
			s.keyLength = u16(head, 2);
			yield { skip: 2 * s.keyLength };
			if (!(yield* securityResult())) {
				yield { opaque: "the login failed" };
				return;
			}
			break;
		}
		default:
			return yield* giveUp(s, `security type ${s.security}`);
	}
	const init = (yield { read: 24 })!;
	s.width = u16(init, 0);
	s.height = u16(init, 2);
	s.bitsPerPixel = init[4]!;
	yield { skip: u32(init, 20) };
	s.ready = true;
	for (;;) {
		const type = (yield { read: 1 })![0]!;
		switch (type) {
			case 0: {
				const head = (yield { read: 3 })!;
				const count = u16(head, 1);
				for (let i = 0; count === 0xffff || i < count; i++) {
					const rect = (yield { read: 12 })!;
					const w = u16(rect, 4);
					const h = u16(rect, 6);
					const encoding = i32(rect, 8);
					if (encoding === -224) break; // LastRect
					const skip = yield* rectangle(s, encoding, w, h);
					if (skip === undefined) {
						yield { opaque: `encoding ${encoding}` };
						return;
					}
					yield { skip };
				}
				s.onUpdate();
				break;
			}
			case 1: {
				const head = (yield { read: 5 })!;
				yield { skip: 6 * u16(head, 3) };
				break;
			}
			case 2: // Bell
			case 150: // EndOfContinuousUpdates
				break;
			case 3: {
				const head = (yield { read: 7 })!;
				yield { skip: Math.abs(i32(head, 3)) };
				break;
			}
			case 248: {
				const head = (yield { read: 8 })!;
				yield { skip: head[7]! };
				break;
			}
			case 250: // XVP
				yield { read: 3 };
				break;
			default: {
				yield { opaque: `server message ${type}` };
				return;
			}
		}
	}
}

/** How many bytes follow a rectangle's header, reading any length fields; undefined: an encoding not followed. */
function* rectangle(
	s: RfbSession,
	encoding: number,
	w: number,
	h: number,
): Generator<Need, number | undefined, Uint8Array | undefined> {
	const pixel = s.bitsPerPixel / 8;
	switch (encoding) {
		case 0: // Raw
			return w * h * pixel;
		case 1: // CopyRect
			return 4;
		case 2: {
			// RRE
			const head = (yield { read: 4 + pixel })!;
			return u32(head, 0) * (pixel + 8);
		}
		case 6: // zlib
		case 16: // ZRLE
			return u32((yield { read: 4 })!, 0);
		case -239: // Cursor
			return w * h * pixel + Math.ceil(w / 8) * h;
		case -240: // XCursor
			return w * h === 0 ? 0 : 6 + 2 * Math.ceil(w / 8) * h;
		case -223: // DesktopSize
			s.width = w;
			s.height = h;
			return 0;
		case -308: {
			// ExtendedDesktopSize
			s.width = w;
			s.height = h;
			const head = (yield { read: 4 })!;
			return 16 * head[0]!;
		}
		case -307: // DesktopName
			return u32((yield { read: 4 })!, 0);
		case -261: // QEMU LED state
			return 1;
		case -258: // QEMU extended key event
		case -312: // Fence
		case -313: // ContinuousUpdates
			return 0;
		default:
			return undefined;
	}
}

function* securityResult(): Generator<Need, boolean, Uint8Array | undefined> {
	return u32((yield { read: 4 })!, 0) === 0;
}

/** A watcher's stream must be followed to the end; anyone else's may just stop being followed. */
function* giveUp(s: RfbSession, why: string): Parser {
	if (s.watch) {
		yield { refuse: `watch-only can't follow ${why}` };
		return;
	}
	yield { opaque: why };
	return;
}

/** A 3.7+ security list that offers nothing: no types, then the reason. */
function failure(reason: string): Uint8Array {
	const text = new TextEncoder().encode(reason);
	const out = new Uint8Array(5 + text.byteLength);
	new DataView(out.buffer).setUint32(1, text.byteLength);
	out.set(text, 5);
	return out;
}

/** Input messages: KeyEvent, PointerEvent, ClientCutText, XVP and QEMU (extended key). Dropped for watchers. */
const INPUT_MESSAGES = new Set([4, 5, 6, 250, 255]);

/** The longest clipboard a viewer may send in one message. */
const MAX_CUT_TEXT = 16 * 1024 * 1024;

/** What the viewer sends. Messages pass whole, so the host may slip its own in between. */
export function* clientSide(s: RfbSession): Parser {
	const version = (yield { read: 12 })!;
	const match = VERSION.exec(decoder.decode(version));
	const minor = match === null ? undefined : Number(match[1]);
	if (minor === undefined || (s.watch && minor !== 7 && minor !== 8 && !(minor >= 800 && minor < 900))) {
		return yield* giveUp(s, `the viewer's version ${decoder.decode(version).trim()}`);
	}
	s.clientMinor = minor >= 800 ? 8 : minor;
	if (s.minor !== 3) s.security = (yield { read: 1 })![0]!;
	if (s.watch && !WATCHABLE.has(s.security ?? 0)) {
		yield { refuse: `watch-only can't follow VNC security type ${s.security}` };
		return;
	}
	switch (s.security) {
		case 1:
			break;
		case 2:
			yield { read: 16 };
			break;
		case 30:
			// The answer comes after the server's key, which says how long the answer is.
			yield { peek: 1 };
			if (s.keyLength === undefined) return yield* giveUp(s, "Apple's login");
			yield { read: 128 + s.keyLength };
			break;
		default:
			return yield* giveUp(s, `VNC security type ${s.security}`);
	}
	yield { read: 1 }; // ClientInit
	for (;;) {
		const type = (yield { peek: 1 })![0]!;
		const head = HEADER[type];
		if (head === undefined) return yield* giveUp(s, `RFB message ${type}`);
		const size = messageSize((yield { peek: head })!);
		if (size === undefined) return yield* giveUp(s, `RFB message ${type}`);
		if (size > MAX_CUT_TEXT + 8) {
			yield { refuse: "the viewer's clipboard is too large" };
			return;
		}
		const message = (yield { read: size })!;
		if (type === 0) s.bitsPerPixel = message[4]!;
		if (type === 3) s.onRequest();
		if (s.watch && INPUT_MESSAGES.has(type)) yield { replace: new Uint8Array(0) };
	}
}

/** How many bytes of a client message say its size. */
const HEADER: Record<number, number> = { 0: 1, 2: 4, 3: 1, 4: 1, 5: 1, 6: 8, 150: 1, 248: 9, 250: 1, 251: 8, 255: 2 };

/** The whole size of the client message at the start of `b` (which holds its header), or undefined. */
function messageSize(b: Uint8Array): number | undefined {
	switch (b[0]) {
		case 0: // SetPixelFormat
			return 20;
		case 2: // SetEncodings
			return 4 + 4 * u16(b, 2);
		case 3: // FramebufferUpdateRequest
			return 10;
		case 4: // KeyEvent
			return 8;
		case 5: // PointerEvent
			return 6;
		case 6: // ClientCutText: negative length is the extended form, abs is its size
			return 8 + Math.abs(i32(b, 4));
		case 150: // EnableContinuousUpdates
			return 10;
		case 248: // ClientFence
			return 9 + b[8]!;
		case 250: // XVP
			return 4;
		case 251: // SetDesktopSize
			return 8 + 16 * b[6]!;
		case 255: // QEMU: submessage 0 is the extended key event
			return b[1] === 0 ? 12 : undefined;
		default:
			return undefined;
	}
}

/** An incremental FramebufferUpdateRequest for the whole screen. */
export function updateRequest(width: number, height: number): Uint8Array {
	const b = new Uint8Array(10);
	b[0] = 3;
	b[1] = 1;
	new DataView(b.buffer).setUint16(6, width);
	new DataView(b.buffer).setUint16(8, height);
	return b;
}

/**
 * Keeps a request waiting at the server, so a change is sent the moment it happens instead of when the page's next
 * request arrives (a round trip to the page later). The page still paces it: it sends one request per update it has
 * drawn, and at most `ahead` updates may be on their way to it, so a slow path fills no queue.
 */
export class UpdatePacer {
	readonly #ahead: number;
	readonly #ask: () => boolean;
	#inFlight = 0;
	#waiting = false;

	/** `ask` sends a request to the server if it may now (answers whether it did). */
	constructor(ask: () => boolean, ahead = 2) {
		this.#ask = ask;
		this.#ahead = ahead;
	}

	/** The server finished an update. */
	update(): void {
		this.#waiting = false;
		this.#inFlight++;
		this.poke();
	}

	/** The page asked for an update (it drew the last one). */
	request(): void {
		this.#inFlight = Math.max(0, this.#inFlight - 1);
		this.#waiting = true;
	}

	/** Asks the server if nothing is waiting there and the page can take more. */
	poke(): void {
		if (this.#waiting || this.#inFlight === 0 || this.#inFlight >= this.#ahead) return;
		if (this.#ask()) this.#waiting = true;
	}

	get inFlight(): number {
		return this.#inFlight;
	}
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
	if (parts.length === 1) return parts[0]!;
	const total = parts.reduce((n, p) => n + p.byteLength, 0);
	const out = new Uint8Array(total);
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.byteLength;
	}
	return out;
}
