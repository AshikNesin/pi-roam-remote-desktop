import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { clientSide, RfbSession, RfbStream, serverSide } from "../src/backends/rfb-stream.ts";
import { UpdatePacer } from "../src/backends/update-pacer.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const bytes = (...parts: (Uint8Array | number[])[]) => new Uint8Array(parts.flatMap((p) => [...p]));
const be16 = (n: number) => [n >> 8, n & 255];
const be32 = (n: number) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];

// macOS Screen Sharing's opening: RFB 3.889 and its five logins (Apple's 30, 33, 36, 35 and the VNC password, 2).
const MAC_VERSION = enc("RFB 003.889\n");
const MAC_TYPES = [5, 30, 33, 36, 2, 35];
const serverInit = (w: number, h: number) =>
	bytes(be16(w), be16(h), [32, 24, 0, 1], be16(255), be16(255), be16(255), [16, 8, 0, 0, 0, 0], be32(3), enc("mac"));
const zrleUpdate = (payload: number) =>
	bytes([0, 0], be16(1), be16(0), be16(0), be16(64), be16(64), be32(16), be32(payload), new Array(payload).fill(7));
const updateRequest = [3, 1, 0, 0, 0, 0, 0, 64, 0, 64];
const keyEvent = [4, 1, 0, 0, 0, 0, 0, 0x61];

function pair(watch: boolean) {
	const session = new RfbSession(watch);
	const server = new RfbStream(serverSide(session));
	const client = new RfbStream(clientSide(session));
	let updates = 0;
	let requests = 0;
	session.onUpdate = () => updates++;
	session.onRequest = () => requests++;
	const fromServer = (b: Uint8Array) => {
		const step = server.push(b);
		return step;
	};
	return { session, server, client, fromServer, counts: () => ({ updates, requests }) };
}

describe("RFB stream: watching", () => {
	it("offers a watcher only the logins it can follow: a Mac account and the VNC password", () => {
		const { fromServer } = pair(true);
		const step = fromServer(bytes(MAC_VERSION, MAC_TYPES));
		assert.equal(step.kind, "ok");
		assert.deepEqual([...step.pass], [...bytes(MAC_VERSION, [2, 30, 2])]);
	});

	it("follows a watcher through Apple's login, dropping input", () => {
		const { fromServer, client, counts } = pair(true);
		fromServer(bytes(MAC_VERSION, MAC_TYPES));
		assert.equal(client.push(bytes(enc("RFB 003.008\n"), [30])).kind, "ok");
		fromServer(bytes(be16(2), be16(8), new Array(16).fill(5)));
		assert.equal(client.push(bytes(new Array(136).fill(3), [1])).kind, "ok");
		fromServer(bytes(be32(0), serverInit(64, 64)));
		const step = client.push(bytes(keyEvent, updateRequest, [5, 0, 0, 1, 0, 1]));
		assert.deepEqual([...step.pass], updateRequest);
		assert.deepEqual(counts(), { updates: 0, requests: 1 });
	});

	it("refuses with the reason when nothing can be watched", () => {
		const { fromServer } = pair(true);
		const step = fromServer(bytes(MAC_VERSION, [2, 33, 36]));
		assert.equal(step.kind, "refuse");
		// No types (count 0), then the reason, so the page says why.
		assert.equal(step.pass[12], 0);
		const reason = new TextDecoder().decode(step.pass.subarray(17));
		assert.match(reason, /take control instead/);
	});

	it("follows the VNC password login to the screen, dropping input", () => {
		const { fromServer, client, counts } = pair(true);
		fromServer(bytes(MAC_VERSION, MAC_TYPES));
		assert.equal(client.push(bytes(enc("RFB 003.008\n"), [2])).kind, "ok");
		fromServer(bytes(new Array(16).fill(1))); // the challenge
		assert.equal(client.push(bytes(new Array(16).fill(2), [1])).kind, "ok");
		fromServer(bytes(be32(0), serverInit(64, 64)));
		const step = client.push(bytes(keyEvent, updateRequest));
		assert.deepEqual([...step.pass], updateRequest);
		fromServer(zrleUpdate(10));
		assert.deepEqual(counts(), { updates: 1, requests: 1 });
	});
});

describe("RFB stream: controlling", () => {
	it("follows Apple's login (type 30) and counts updates and requests", () => {
		const { fromServer, client, session, server, counts } = pair(false);
		const offered = fromServer(bytes(MAC_VERSION, MAC_TYPES));
		assert.deepEqual([...offered.pass], [...bytes(MAC_VERSION, MAC_TYPES)], "unchanged for a controller");
		client.push(bytes(enc("RFB 003.008\n"), [30]));
		const keyLength = 8;
		fromServer(bytes(be16(2), be16(keyLength), new Array(2 * keyLength).fill(5)));
		assert.equal(session.keyLength, keyLength);
		client.push(bytes(new Array(128 + keyLength).fill(3), [1]));
		fromServer(bytes(be32(0), serverInit(1920, 1080)));
		assert.equal(session.ready, true);
		assert.equal(session.width, 1920);
		const input = client.push(bytes(keyEvent, updateRequest));
		assert.deepEqual([...input.pass], [...keyEvent, ...updateRequest], "a controller's input passes");
		// A big update in pieces: counted once, when its last byte is through.
		const update = zrleUpdate(100_000);
		fromServer(update.subarray(0, 5000));
		assert.equal(counts().updates, 0);
		const rest = fromServer(update.subarray(5000));
		assert.equal(rest.pass.byteLength, update.byteLength - 5000);
		assert.deepEqual(counts(), { updates: 1, requests: 1 });
		assert.equal(server.opaque, undefined);
	});

	it("passes bytes untouched when an encoding isn't followed", () => {
		const { fromServer, client, server, counts } = pair(false);
		fromServer(bytes(enc("RFB 003.008\n"), [1, 1]));
		client.push(bytes(enc("RFB 003.008\n"), [1], [1]));
		fromServer(bytes(be32(0), serverInit(64, 64)));
		const odd = bytes([0, 0], be16(1), be16(0), be16(0), be16(8), be16(8), be32(7), [9, 9, 9]);
		const step = fromServer(odd);
		assert.deepEqual([...step.pass], [...odd]);
		assert.equal(server.opaque, "encoding 7");
		assert.equal(counts().updates, 0);
		const later = bytes([1, 2, 3]);
		assert.deepEqual([...fromServer(later).pass], [...later]);
	});

	it("gives the same bytes one at a time", () => {
		const { fromServer, client } = pair(false);
		const stream = bytes(MAC_VERSION, MAC_TYPES);
		const out: number[] = [];
		for (const b of stream) out.push(...fromServer(new Uint8Array([b])).pass);
		assert.deepEqual(out, [...stream]);
		client.push(bytes(enc("RFB 003.008\n"), [30]));
		const rest = bytes(be16(2), be16(4), new Array(8).fill(5));
		const out2: number[] = [];
		for (const b of rest) out2.push(...fromServer(new Uint8Array([b])).pass);
		assert.deepEqual(out2, [...rest]);
	});
});

describe("UpdatePacer", () => {
	it("keeps one request waiting at the server, at most two updates ahead of the page", () => {
		let asked = 0;
		const pacer = new UpdatePacer(() => {
			asked++;
			return true;
		});
		pacer.request(); // the page's first request
		pacer.update(); // update 1 on its way: ask for the next one now
		assert.equal(asked, 1);
		pacer.update(); // update 2 on its way: two ahead, wait for the page
		assert.equal(asked, 1);
		pacer.request(); // the page drew update 1 and asked: that request waits at the server
		pacer.update(); // update 3
		assert.equal(asked, 1);
		pacer.request();
		pacer.request(); // the page caught up
		pacer.update();
		assert.equal(asked, 2);
	});

	it("asks nothing while it may not", () => {
		const pacer = new UpdatePacer(() => false);
		pacer.update();
		assert.equal(pacer.inFlight, 1);
	});
});

/** A watcher's side of a connection to an RFB 3.8 server, on its own. */
function watcher(): RfbStream {
	const session = new RfbSession(true);
	session.serverMinor = 8;
	return new RfbStream(clientSide(session));
}

const handshake = bytes(enc("RFB 003.008\n"), [1], [1]);
const setEncodings = [2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 1];
const pointerEvent = [5, 1, 0, 10, 0, 10];
const cutText = [6, 0, 0, 0, 0, 0, 0, 3, 0x61, 0x62, 0x63];

describe("RFB stream: a watcher's side alone", () => {
	it("passes the handshake and view messages, drops input", () => {
		const filter = watcher();
		const input = bytes(handshake, setEncodings, keyEvent, pointerEvent, updateRequest, cutText);
		const result = filter.push(input);
		assert.equal(result.kind, "ok");
		assert.deepEqual([...result.pass], [...bytes(handshake, setEncodings, updateRequest)]);
	});

	it("works one byte at a time", () => {
		const filter = watcher();
		const input = bytes(handshake, keyEvent, updateRequest, pointerEvent, setEncodings);
		const out: number[] = [];
		for (const byte of input) {
			const result = filter.push(new Uint8Array([byte]));
			assert.equal(result.kind, "ok");
			out.push(...result.pass);
		}
		assert.deepEqual(out, [...bytes(handshake, updateRequest, setEncodings)]);
	});

	it("follows a VNC password response", () => {
		const filter = watcher();
		const input = bytes(enc("RFB 003.008\n"), [2], new Array(16).fill(9), [1], keyEvent, updateRequest);
		const result = filter.push(input);
		assert.equal(result.kind, "ok");
		assert.equal(result.pass.byteLength, 12 + 1 + 16 + 1 + updateRequest.length);
	});

	it("refuses what it can't follow", () => {
		assert.equal(watcher().push(enc("RFB 003.003\n")).kind, "refuse");
		assert.equal(watcher().push(bytes(enc("RFB 003.008\n"), [35])).kind, "refuse");
		assert.equal(watcher().push(bytes(handshake, [99])).kind, "refuse");
	});
});
