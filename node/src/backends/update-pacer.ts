// Pacing a VNC server's screen updates from the host, beside the server, instead of from the page a round trip away.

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
