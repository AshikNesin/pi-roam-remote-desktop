// The host signing in to the VNC server with a login saved on its machine: the viewer is told no login is needed,
// a watcher's input still never arrives, and a saved login the server refuses falls back to asking the viewer.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { FrameKind } from "../../shared/frames.ts";
import { RfbBackend } from "../src/backends/rfb.ts";
import type { ScreenLogin } from "../src/backends/rfb-login.ts";
import type { OpenChannel } from "../src/backends/types.ts";
import { type FakeVnc, startFakeVnc } from "../src/fake-vnc.ts";

const LOGIN: ScreenLogin = { username: "ann", password: "correct horse battery" };
const VERSION = [...Buffer.from("RFB 003.008\n", "latin1")];

let vnc: FakeVnc;
const channels: OpenChannel[] = [];

before(async () => {
	vnc = await startFakeVnc(0, "127.0.0.1", { login: LOGIN });
});

after(async () => {
	for (const channel of channels) channel.close(1000, "done");
	await vnc.close();
});

/** A viewer on a channel of a backend whose saved login is `login`. */
async function view(grant: "watch" | "control", login: ScreenLogin | undefined) {
	const failures: string[] = [];
	const backend = new RfbBackend({
		host: "127.0.0.1",
		port: vnc.port,
		pointer: () => () => {},
		login: async () => login,
		onLoginFailed: (message) => failures.push(message),
	});
	let got = Buffer.alloc(0);
	let closed: string | undefined;
	let wake = () => {};
	const channel = await backend.open(
		{ channel: "rfb", grant, viewer: "a test", take: false },
		{
			message: (kind, payload) => {
				if (kind !== FrameKind.binary) return;
				got = Buffer.concat([got, payload]);
				wake();
			},
			close: (_code, reason) => {
				closed = reason;
				wake();
			},
		},
	);
	channels.push(channel);
	return {
		failures,
		send: (bytes: number[]) => channel.send(FrameKind.binary, new Uint8Array(bytes)),
		/** The next `n` bytes the viewer gets. */
		async read(n: number): Promise<number[]> {
			const until = Date.now() + 5000;
			while (got.byteLength < n) {
				if (closed !== undefined) throw new Error(`closed: ${closed}`);
				if (Date.now() > until) throw new Error(`only ${got.byteLength} of ${n} bytes came`);
				await new Promise<void>((resolve) => {
					wake = resolve;
					setTimeout(resolve, 100);
				});
			}
			const bytes = [...got.subarray(0, n)];
			got = got.subarray(n);
			return bytes;
		},
	};
}

describe("a saved login", () => {
	it("signs the host in, and the viewer needs no login", async () => {
		const viewer = await view("control", LOGIN);
		assert.deepEqual(await viewer.read(14), [...VERSION, 1, 1]);
		viewer.send([...VERSION, 1]);
		assert.deepEqual(await viewer.read(4), [0, 0, 0, 0]);
		viewer.send([1]); // ClientInit: the first byte the server gets from the viewer
		const init = await viewer.read(24);
		assert.equal((init[0]! << 8) | init[1]!, 640);
		assert.deepEqual(viewer.failures, []);
		const before = vnc.events.pointers;
		viewer.send([5, 1, 0, 10, 0, 10]);
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(vnc.events.pointers, before + 1);
	});

	it("still drops a watcher's input", async () => {
		const viewer = await view("watch", LOGIN);
		assert.deepEqual(await viewer.read(14), [...VERSION, 1, 1]);
		viewer.send([...VERSION, 1]);
		await viewer.read(4);
		viewer.send([1]);
		await viewer.read(24);
		const before = { ...vnc.events };
		viewer.send([5, 1, 0, 10, 0, 10]);
		viewer.send([4, 1, 0, 0, 0, 0, 0, 65]);
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.deepEqual(vnc.events, before);
	});

	it("refuses a viewer that picks another login than the one it was told", async () => {
		const viewer = await view("control", LOGIN);
		await viewer.read(14);
		viewer.send([...VERSION, 30]);
		await assert.rejects(viewer.read(4), /closed/);
	});

	it("that the server refuses is reported, and the viewer is asked instead", async () => {
		const viewer = await view("control", { ...LOGIN, password: "wrong" });
		// The server's own greeting, and after the viewer's version its one login: the account.
		assert.deepEqual(await viewer.read(12), VERSION);
		viewer.send(VERSION);
		assert.deepEqual(await viewer.read(2), [1, 30]);
		assert.equal(viewer.failures.length, 1);
		assert.match(viewer.failures[0]!, /refused the saved login/);
	});
});

describe("no saved login", () => {
	it("leaves the login to the viewer", async () => {
		const viewer = await view("control", undefined);
		assert.deepEqual(await viewer.read(12), VERSION);
		viewer.send(VERSION);
		assert.deepEqual(await viewer.read(2), [1, 30]);
		assert.deepEqual(viewer.failures, []);
	});
});
