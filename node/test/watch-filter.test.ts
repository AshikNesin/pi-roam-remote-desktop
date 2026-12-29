import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WatchFilter } from "../src/backends/rfb.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const bytes = (...parts: (Uint8Array | number[])[]) => new Uint8Array(parts.flatMap((p) => [...p]));

const handshake = bytes(enc("RFB 003.008\n"), [1], [1]);
const setEncodings = [2, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 1];
const updateRequest = [3, 1, 0, 0, 0, 0, 2, 128, 1, 144];
const keyEvent = [4, 1, 0, 0, 0, 0, 0, 0x61];
const pointerEvent = [5, 1, 0, 10, 0, 10];
const cutText = [6, 0, 0, 0, 0, 0, 0, 3, 0x61, 0x62, 0x63];

describe("WatchFilter", () => {
	it("passes the handshake and view messages, drops input", () => {
		const filter = new WatchFilter();
		const input = bytes(handshake, setEncodings, keyEvent, pointerEvent, updateRequest, cutText);
		const result = filter.push(input);
		assert.equal(result.kind, "ok");
		assert.deepEqual(
			[...(result.kind === "ok" ? result.pass : [])],
			[...bytes(handshake, setEncodings, updateRequest)],
		);
	});

	it("works one byte at a time", () => {
		const filter = new WatchFilter();
		const input = bytes(handshake, keyEvent, updateRequest, pointerEvent, setEncodings);
		const out: number[] = [];
		for (const byte of input) {
			const result = filter.push(new Uint8Array([byte]));
			assert.equal(result.kind, "ok");
			if (result.kind === "ok") out.push(...result.pass);
		}
		assert.deepEqual(out, [...bytes(handshake, updateRequest, setEncodings)]);
	});

	it("follows a VNC password response", () => {
		const filter = new WatchFilter();
		const input = bytes(enc("RFB 003.008\n"), [2], new Array(16).fill(9), [1], keyEvent, updateRequest);
		const result = filter.push(input);
		assert.equal(result.kind, "ok");
		assert.equal(result.kind === "ok" ? result.pass.byteLength : 0, 12 + 1 + 16 + 1 + updateRequest.length);
	});

	it("refuses what it can't follow", () => {
		assert.equal(new WatchFilter().push(enc("RFB 003.003\n")).kind, "refuse");
		assert.equal(new WatchFilter().push(bytes(enc("RFB 003.008\n"), [35])).kind, "refuse");
		assert.equal(new WatchFilter().push(bytes(handshake, [99])).kind, "refuse");
	});
});
