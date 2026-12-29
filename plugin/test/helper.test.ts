// The helper the plugin starts itself: with nothing listening on the socket, a call starts one in this process and
// goes through, over iroh on loopback.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { SecretKey } from "@number0/iroh";
import { RfbBackend } from "../../node/src/backends/rfb.ts";
import { clientSocketPath, defaultHostConfig } from "../../node/src/config.ts";
import { type FakeVnc, startFakeVnc } from "../../node/src/fake-vnc.ts";
import { Host } from "../../node/src/host.ts";
import * as local from "../../node/src/local.ts";
import { stopHelper, withHelper } from "../helper.ts";

let home: string;
let vnc: FakeVnc;
let host: Host;
const env = { ...process.env };

before(async () => {
	home = await mkdtemp(join(tmpdir(), "rsh-"));
	process.env.PI_ROAM_REMOTE_DESKTOP_HOME = home;
	process.env.PI_ROAM_REMOTE_DESKTOP_KEYSTORE = "file";
	delete process.env.PI_ROAM_REMOTE_DESKTOP_SOCKET;
	vnc = await startFakeVnc(0);
	host = await Host.start({
		secretKey: SecretKey.generate(),
		config: { ...defaultHostConfig(), name: "test-mac" },
		backends: [new RfbBackend({ host: "127.0.0.1", port: vnc.port })],
		relay: "disabled",
		saveConfig: async () => {},
	});
});

after(async () => {
	await stopHelper();
	await host?.close();
	await vnc?.close();
	await rm(home, { recursive: true, force: true });
	process.env = env;
});

it("starts the helper when nothing answers, and keeps the one it started", async () => {
	await assert.rejects(
		local.whoami(clientSocketPath()),
		(error) => (error as local.LocalError).code === "not-running",
	);
	const { ticket } = host.openPairing(60_000);
	const paired = await withHelper(() => local.pair(clientSocketPath(), ticket, "a test Roam"));
	assert.equal(paired.host.id, host.id);
	// The same helper, and the same identity, answer the next call.
	const id = await local.whoami(clientSocketPath());
	assert.equal(await withHelper(() => local.whoami(clientSocketPath())), id);
});

it("says so when the call fails for another reason", async () => {
	await assert.rejects(
		withHelper(() => local.pair(clientSocketPath(), "remotedesktop1.nope.x", "a test Roam")),
		(error) => error instanceof local.LocalError && error.code !== "not-running",
	);
});
