import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { closeFrame, encodeFrame, FrameKind, FrameReader, jsonFrame, readClose, readJson } from "../frames.ts";
import { formatTicket, fromBase64url, pairingProof, pairingWords, parseTicket, sameHex, WORDS } from "../pairing.ts";
import { hostOf, isTailnetAddr, isTailnetIp, portOf, socketAddr } from "../tailnet.ts";

describe("frames", () => {
	it("reassembles frames split at any byte", () => {
		const bytes = new Uint8Array([
			...jsonFrame({ a: 1 }),
			...encodeFrame(FrameKind.binary, new Uint8Array([1, 2, 3])),
			...closeFrame(4103, "no"),
		]);
		for (let split = 0; split <= bytes.length; split++) {
			const reader = new FrameReader();
			const frames = [...reader.push(bytes.subarray(0, split)), ...reader.push(bytes.subarray(split))];
			assert.equal(frames.length, 3);
			assert.deepEqual(readJson(frames[0]!.payload), { a: 1 });
			assert.deepEqual([...frames[1]!.payload], [1, 2, 3]);
			assert.deepEqual(readClose(frames[2]!.payload), { code: 4103, reason: "no" });
		}
	});

	it("refuses an oversized frame", () => {
		const header = new Uint8Array(5);
		new DataView(header.buffer).setUint32(0, 64 * 1024 * 1024);
		assert.throws(() => new FrameReader().push(header));
	});
});

describe("pairing", () => {
	it("has 256 distinct words", () => {
		assert.equal(WORDS.length, 256);
		assert.equal(new Set(WORDS).size, 256);
	});

	it("round-trips a ticket and refuses junk", () => {
		const secret = crypto.getRandomValues(new Uint8Array(32));
		const parsed = parseTicket(formatTicket({ endpoint: "endpointabcdefghijklmnop", secret }));
		assert.ok(parsed);
		assert.equal(parsed.endpoint, "endpointabcdefghijklmnop");
		assert.deepEqual([...parsed.secret], [...secret]);
		assert.equal(parseTicket("remotedesktop1.x"), undefined);
		assert.equal(parseTicket("nope"), undefined);
		assert.equal(fromBase64url("***"), undefined);
	});

	it("binds the proof and words to both ids", async () => {
		const secret = new Uint8Array(32).fill(7);
		const proof = await pairingProof(secret, "client", "host");
		assert.ok(sameHex(proof, await pairingProof(secret, "client", "host")));
		assert.ok(!sameHex(proof, await pairingProof(secret, "other", "host")));
		const words = await pairingWords(secret, "client", "host");
		assert.equal(words.length, 4);
		assert.notDeepEqual(words, await pairingWords(secret, "client", "other"));
	});
});

describe("tailnet", () => {
	it("knows Tailscale's address ranges", () => {
		for (const ip of [
			"100.64.0.1",
			"100.100.100.100",
			"100.127.255.254",
			"fd7a:115c:a1e0::1",
			"FD7A:115C:A1E0:AB12::9",
		])
			assert.ok(isTailnetIp(ip), ip);
		for (const ip of [
			"100.63.255.255",
			"100.128.0.1",
			"10.0.0.1",
			"192.168.1.2",
			"127.0.0.1",
			"fd7a:115c:a1e1::1",
			"::1",
			"x",
		])
			assert.ok(!isTailnetIp(ip), ip);
	});

	it("reads socket addresses", () => {
		assert.ok(isTailnetAddr("100.101.102.103:47100"));
		assert.ok(isTailnetAddr("[fd7a:115c:a1e0::5]:47100"));
		assert.ok(!isTailnetAddr("192.168.1.2:47100"));
		assert.ok(!isTailnetAddr("100.101.102.103"));
		assert.equal(hostOf("[fd7a:115c:a1e0::5]:1"), "fd7a:115c:a1e0::5");
		assert.equal(portOf("[::]:47100"), 47100);
		assert.equal(socketAddr("fd7a:115c:a1e0::5", 9), "[fd7a:115c:a1e0::5]:9");
		assert.equal(socketAddr("100.64.0.1", 9), "100.64.0.1:9");
	});
});
