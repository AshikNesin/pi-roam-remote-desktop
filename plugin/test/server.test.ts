// The screen kind on a test server, paired for real: a host (relays off, the fake VNC server behind it, screenshots
// faked) and the client sidecar in this process, over iroh on loopback.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer } from "@earendil-works/pi-roam/v1/testing";
import { SecretKey } from "@number0/iroh";
import { RfbBackend } from "../../node/src/backends/rfb.ts";
import { Client } from "../../node/src/client.ts";
import { defaultHostConfig, type HostConfig } from "../../node/src/config.ts";
import { type FakeVnc, startFakeVnc } from "../../node/src/fake-vnc.ts";
import { Host } from "../../node/src/host.ts";
import { ScreenKind } from "../contract.ts";
import { remoteDesktopPlugin } from "../plugin.ts";
import remoteDesktopServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let home: string;
let vnc: FakeVnc;
let host: Host;
let client: Client;
let saved: HostConfig;
let n: KindServer<typeof ScreenKind>;

before(async () => {
	home = await mkdtemp(join(tmpdir(), "rsp-"));
	process.env.PI_ROAM_REMOTE_DESKTOP_SOCKET = join(home, "c.sock");
	vnc = await startFakeVnc(0);
	saved = {
		...defaultHostConfig(),
		name: "test-mac",
		backend: { modes: ["rfb"], rfb: { host: "127.0.0.1", port: vnc.port } },
	};
	host = await Host.start({
		secretKey: SecretKey.generate(),
		config: saved,
		backends: [new RfbBackend({ host: "127.0.0.1", port: vnc.port })],
		screenshot: async (format) => ({
			bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
			mime: format === "jpeg" ? "image/jpeg" : "image/png",
		}),
		relay: "disabled",
		saveConfig: async (next) => {
			saved = next;
		},
	});
	client = await Client.start({
		secretKey: SecretKey.generate(),
		socketPath: process.env.PI_ROAM_REMOTE_DESKTOP_SOCKET,
		relay: "disabled",
	});
});

after(async () => {
	await client?.close();
	await host?.close();
	await vnc?.close();
	await rm(home, { recursive: true, force: true });
});

beforeEach(async () => {
	n = await kindServer(
		{ name: remoteDesktopPlugin.name, root: ROOT, server: remoteDesktopServer },
		ScreenKind,
		context,
	);
});

afterEach(() => n.close());

describe("making", () => {
	it("pairs with the code, and keeps the host", async () => {
		const { ticket } = host.openPairing(60_000);
		const screen = await n.thingIn(n.pi, "Mac mini", { ticket });
		assert.equal(saved.allow.length >= 1, true);
		assert.equal(saved.allow.at(-1)!.id, client.id);
		const ann = await n.person("Ann");
		await n.holding(ann, n.pi, screen, async (ref) => {
			const value = await ref.host!.watch(context);
			const paired = value.value;
			await value.stop();
			assert.equal(paired.id, host.id);
			assert.equal(paired.words.length, 4);
			assert.equal(paired.info.name, "test-mac");
			assert.deepEqual(paired.info.modes, ["rfb"]);
		});
	});

	it("refuses a code that isn't one", async () => {
		await assert.rejects(n.thingIn(n.pi, "Nope", { ticket: "remotedesktop1.not-a-real-code-at-all.x" }));
	});
});

describe("ticks", () => {
	it("gives Watch to a viewer and Control to an editor", async () => {
		const { ticket } = host.openPairing(60_000);
		const screen = await n.thingIn(n.pi, "Mac mini", { ticket });
		const ann = await n.person("Ann");
		const editor = await n.granted(ann, n.pi, screen);
		assert.ok(editor.includes("control") && editor.includes("controlLive"));
		await n.role(n.pi, screen, { kind: "person", person: ann.person }, "viewer");
		const viewer = await n.granted(ann, n.pi, screen);
		assert.ok(viewer.includes("watch") && viewer.includes("capture") && viewer.includes("watchLive"));
		assert.ok(!viewer.includes("controlLive"));
	});
});

describe("methods", () => {
	it("captures the screen through the host", async () => {
		const { ticket } = host.openPairing(60_000);
		const screen = await n.thingIn(n.pi, "Mac mini", { ticket });
		const ann = await n.person("Ann");
		await n.holding(ann, n.pi, screen, async (ref, ctx) => {
			const shot = await ref.capture!({}, ctx);
			assert.equal(shot.mimeType, "image/jpeg");
			assert.ok(shot.data.length > 0);
			const path = await ref.path!({}, ctx);
			assert.equal(path.kind, "direct");
		});
	});
});

describe("agents", () => {
	it("the rung a session's agents get (Participant) watches but never controls", async () => {
		const { ticket } = host.openPairing(60_000);
		const screen = await n.thingIn(n.pi, "Mac mini", { ticket });
		const ann = await n.person("Ann");
		await n.role(n.pi, screen, { kind: "person", person: ann.person }, "participant");
		const granted = await n.granted(ann, n.pi, screen);
		assert.ok(granted.includes("capture") && granted.includes("watch"));
		assert.ok(!granted.includes("control") && !granted.includes("controlLive"));
	});
});
