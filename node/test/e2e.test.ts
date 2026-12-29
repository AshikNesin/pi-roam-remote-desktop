// End to end over real iroh (relays off, loopback): the client sidecar, the host and the fake VNC server, driven
// through `local.ts` exactly as the plugin's server facet drives them.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { SecretKey } from "@number0/iroh";
import { encodeFrame, type Frame, FrameKind } from "../../shared/frames.ts";
import { newInvite, parseInvite } from "../../shared/invite.ts";
import { parseTicket } from "../../shared/pairing.ts";
import type { OpenRequest, RpcRequest } from "../../shared/protocol.ts";
import { RfbBackend } from "../src/backends/rfb.ts";
import { Client } from "../src/client.ts";
import { defaultHostConfig, type HostConfig } from "../src/config.ts";
import { type FakeVnc, startFakeVnc } from "../src/fake-vnc.ts";
import { Host, type HostEvent } from "../src/host.ts";
import * as local from "../src/local.ts";

let home: string;
let vnc: FakeVnc;
/** The widths screenshots were asked at (the host's screenshot is faked: tests run anywhere). */
const shots: number[] = [];
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let host: Host;
let client: Client;
let sock: string;
let saved: HostConfig;
let hostRef: local.HostRef;
let pointerStops = 0;
const events: HostEvent[] = [];

const rpc = (request: Omit<RpcRequest, "t" | "v" | "viewer"> & Record<string, unknown>) =>
	local.rpc(sock, hostRef, { t: "rpc", v: 1, viewer: "test", ...request } as RpcRequest);
const openChannel = (channel: OpenRequest["channel"], grant: OpenRequest["grant"], take = false) =>
	local.open(sock, hostRef, { t: "open", v: 1, channel, grant, viewer: "test", take });

/** Collects a channel's binary bytes and messages; `bytes(n)` waits until at least n arrived. */
function collect(channel: local.LocalChannel) {
	const frames: Frame[] = [];
	let buffer = new Uint8Array(0);
	let ended = false;
	const waiters = new Set<() => void>();
	const wake = () => {
		for (const w of waiters) w();
	};
	channel.onFrame((frame) => {
		frames.push(frame);
		if (frame.kind === FrameKind.binary) buffer = new Uint8Array([...buffer, ...frame.payload]);
		wake();
	});
	channel.onEnd(() => {
		ended = true;
		wake();
	});
	const until = (check: () => boolean, what: string, ms = 10_000) =>
		new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				waiters.delete(test);
				reject(new Error(`timed out waiting for ${what}`));
			}, ms);
			const test = () => {
				if (!check()) return;
				clearTimeout(timer);
				waiters.delete(test);
				resolve();
			};
			waiters.add(test);
			test();
		});
	return {
		frames,
		get buffer() {
			return buffer;
		},
		get ended() {
			return ended;
		},
		bytes: (n: number) => until(() => buffer.byteLength >= n, `${n} bytes`),
		until,
		send: (bytes: Uint8Array | number[]) => channel.send(encodeFrame(FrameKind.binary, new Uint8Array(bytes))),
		close: () => channel.close(),
	};
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs the RFB 3.8 handshake (security None) as a viewer; answers once the ServerInit arrived. */
async function rfbHandshake(c: ReturnType<typeof collect>) {
	await c.bytes(12);
	assert.equal(new TextDecoder().decode(c.buffer.subarray(0, 12)), "RFB 003.008\n");
	c.send(new TextEncoder().encode("RFB 003.008\n"));
	await c.bytes(12 + 2);
	c.send([1]);
	await c.bytes(12 + 2 + 4);
	c.send([1]); // shared
	await c.bytes(12 + 2 + 4 + 24);
}

before(async () => {
	home = await mkdtemp(join(tmpdir(), "rs-"));
	process.env.PI_ROAM_REMOTE_DESKTOP_HOME = home;
	vnc = await startFakeVnc(0);
	const config: HostConfig = {
		...defaultHostConfig(),
		name: "test-mac",
		backend: { modes: ["rfb"], rfb: { host: "127.0.0.1", port: vnc.port } },
	};
	saved = config;
	host = await Host.start({
		secretKey: SecretKey.generate(),
		config,
		backends: [
			new RfbBackend({
				host: "127.0.0.1",
				port: vnc.port,
				pointer: (listener) => {
					listener(0.25, 0.75);
					return () => {
						pointerStops++;
					};
				},
			}),
		],
		screenshot: async (format, width) => {
			shots.push(width);
			return { bytes: PNG, mime: format === "jpeg" ? "image/jpeg" : "image/png" };
		},
		relay: "disabled",
		onEvent: (event) => events.push(event),
		confirmPair: async () => true,
		saveConfig: async (next) => {
			saved = next;
		},
	});
	sock = join(home, "c.sock");
	client = await Client.start({ secretKey: SecretKey.generate(), socketPath: sock, relay: "disabled" });
});

after(async () => {
	await client?.close();
	await host?.close();
	await vnc?.close();
	await rm(home, { recursive: true, force: true });
});

describe("pairing", () => {
	it("the sidecar answers whoami", async () => {
		assert.equal(await local.whoami(sock), client.id);
	});

	it("refuses a Roam that isn't paired", async () => {
		const { ticket } = host.openPairing(60_000);
		const parsed = parseTicket(ticket);
		assert.ok(parsed);
		hostRef = { id: host.id, addr: parsed.endpoint };
		await assert.rejects(rpc({ op: "info" }), (error: local.LocalError) => {
			assert.equal(error.code, "not-paired");
			return true;
		});
		assert.ok(events.some((e) => e.type === "refused"));
	});

	it("pairs with a ticket, once", async () => {
		const { ticket } = host.openPairing(60_000);
		const paired = await local.pair(sock, ticket, "Test Roam");
		assert.equal(paired.host.id, host.id);
		assert.equal(paired.words.length, 4);
		assert.equal(paired.info.name, "test-mac");
		const event = events.find((e) => e.type === "paired");
		assert.ok(event && event.type === "paired");
		assert.deepEqual(event.words, paired.words);
		assert.equal(saved.allow.length, 1);
		assert.equal(saved.allow[0]!.id, client.id);
		assert.equal(saved.allow[0]!.label, "Test Roam");
		hostRef = paired.host;
		await assert.rejects(local.pair(sock, ticket, "Again"), (error: local.LocalError) => {
			assert.equal(error.code, "expired");
			return true;
		});
	});

	it("refuses a wrong secret", async () => {
		const { ticket } = host.openPairing(60_000);
		const forged = `${ticket.slice(0, ticket.lastIndexOf(".") + 1)}${"A".repeat(43)}`;
		await assert.rejects(local.pair(sock, forged, "Forger"), (error: local.LocalError) => {
			assert.equal(error.code, "forbidden");
			return true;
		});
	});
});

describe("an invite", () => {
	it("pairs the Roam that made it, with nothing to confirm", async () => {
		const text = newInvite();
		const second = await Client.start({
			secretKey: SecretKey.generate(),
			socketPath: join(home, "c2.sock"),
			relay: "disabled",
		});
		try {
			let listening = (_rendezvous: string) => {};
			const rendezvous = new Promise<string>((resolve) => {
				listening = resolve;
			});
			const accepted = host.acceptInvite(text, { onListening: listening });
			const paired = await local.invite(join(home, "c2.sock"), text, "Invited Roam", await rendezvous);
			assert.equal(paired.host.id, host.id);
			assert.equal(paired.info.name, "test-mac");
			const done = await accepted;
			assert.equal(done.peer, second.id);
			assert.equal(done.label, "Invited Roam");
			assert.deepEqual(done.words, paired.words);
			assert.ok(saved.allow.some((entry) => entry.id === second.id));
			// Paired for real: the host answers it.
			const { reply } = await local.rpc(join(home, "c2.sock"), paired.host, {
				t: "rpc",
				v: 1,
				viewer: "test",
				op: "info",
			});
			assert.equal(reply.t, "ok");
		} finally {
			await second.close();
		}
	});

	it("turns away a Roam whose proof is for another invite", async () => {
		const mine = newInvite();
		let listening = (_rendezvous: string) => {};
		const rendezvous = new Promise<string>((resolve) => {
			listening = resolve;
		});
		const accepted = host.acceptInvite(mine, { onListening: listening, ttlMs: 3000 });
		accepted.catch(() => {});
		// It reaches the rendezvous (told where it is), but holds a different invite.
		await assert.rejects(local.invite(sock, newInvite(), "Stranger", await rendezvous));
		await assert.rejects(accepted, /didn't come/);
	});

	it("refuses text that isn't an invite", async () => {
		await assert.rejects(host.acceptInvite("rd1-nope"), /isn't an invite/);
		assert.equal(parseInvite(`${newInvite()} `)?.byteLength, 16);
	});
});

describe("rpc", () => {
	it("tells the host's info", async () => {
		const { reply } = await rpc({ op: "info" });
		assert.equal(reply.t, "ok");
		assert.deepEqual(reply.t === "ok" ? reply.info?.modes : [], ["rfb"]);
	});

	it("takes a screenshot", async () => {
		const { reply, bytes } = await rpc({ op: "screenshot", width: 800 });
		assert.equal(reply.t, "ok");
		assert.equal(reply.t === "ok" ? reply.mime : "", "image/png");
		assert.ok(bytes);
		assert.deepEqual([...bytes.subarray(1, 4)], [0x50, 0x4e, 0x47]);
		await rpc({ op: "screenshot" });
		await rpc({ op: "screenshot", width: 99_999 });
		assert.deepEqual(shots, [800, 1280, 4096]); // as asked, the default, clamped
	});

	it("has no input call: agents only look", async () => {
		const { reply } = await rpc({ op: "input" as "info", grant: "control", records: "AAAA" });
		assert.equal(reply.t, "error");
		assert.equal(reply.t === "error" ? reply.code : "", "invalid");
		assert.equal(vnc.events.keys + vnc.events.pointers, 0);
	});

	it("reports a direct path", async () => {
		const path = await local.status(sock, hostRef);
		assert.equal(path.kind, "direct");
	});
});

describe("rfb channel", () => {
	it("tells a watcher where the machine's pointer is, and stops when it leaves", async () => {
		const before = pointerStops;
		const c = collect(await openChannel("rfb", "watch"));
		await c.until(() => c.frames.some((f) => f.kind === FrameKind.text), "the pointer's place");
		const text = c.frames.find((f) => f.kind === FrameKind.text);
		assert.deepEqual(JSON.parse(new TextDecoder().decode(text?.payload)), { pointer: [0.25, 0.75] });
		c.close();
		for (let i = 0; i < 100 && pointerStops === before; i++) await new Promise((r) => setTimeout(r, 20));
		assert.equal(pointerStops, before + 1);
	});

	it("a watcher sees the screen and its input never arrives", async () => {
		const c = collect(await openChannel("rfb", "watch"));
		await rfbHandshake(c);
		const before = c.buffer.byteLength;
		c.send([4, 1, 0, 0, 0, 0, 0, 0x61]); // KeyEvent
		c.send([5, 1, 0, 10, 0, 10]); // PointerEvent
		c.send([3, 0, 0, 0, 0, 0, 0, 16, 0, 16]); // FramebufferUpdateRequest 16x16
		await c.bytes(before + 4 + 12 + 16 * 16 * 4);
		assert.equal(c.buffer[before], 0); // FramebufferUpdate
		await sleep(200);
		assert.equal(vnc.events.keys, 0);
		assert.equal(vnc.events.pointers, 0);
	});

	it("a controller's input arrives", async () => {
		const c = collect(await openChannel("rfb", "control"));
		await rfbHandshake(c);
		c.send([4, 1, 0, 0, 0, 0, 0, 0x61]);
		c.send([5, 1, 0, 10, 0, 10]);
		const deadline = Date.now() + 5000;
		while ((vnc.events.keys === 0 || vnc.events.pointers === 0) && Date.now() < deadline) await sleep(50);
		assert.equal(vnc.events.keys, 1);
		assert.equal(vnc.events.pointers, 1);
	});
});

describe("modes", () => {
	it("refuses a channel that isn't VNC's", async () => {
		await assert.rejects(openChannel("stream" as OpenRequest["channel"], "watch"), (error: local.LocalError) => {
			assert.equal(error.code, "unsupported");
			return true;
		});
	});
});

describe("revoke", () => {
	it("cuts a paired Roam off at once", async () => {
		const c = collect(await openChannel("rfb", "watch"));
		await c.bytes(12);
		assert.equal(await host.revoke(client.id), true);
		await c.until(() => c.ended, "the channel to end");
		assert.ok(!saved.allow.some((entry) => entry.id === client.id));
		await assert.rejects(rpc({ op: "info" }), (error: local.LocalError) => {
			assert.equal(error.code, "not-paired");
			return true;
		});
	});
});
