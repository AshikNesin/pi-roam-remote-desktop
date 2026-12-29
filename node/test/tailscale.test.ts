// The tailnet path, end to end over real iroh (relays off, loopback). A test machine has no Tailscale interface, so
// the host is told its "tailnet" address is 127.0.0.1 and the helper is told which addresses count as tailnet ones:
// everything else (the host's advertising, the helper's choice of addresses, the path it reports) is the real code.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { EndpointTicket, SecretKey } from "@number0/iroh";
import { parseTicket } from "../../shared/pairing.ts";
import { hostOf, type Transport } from "../../shared/tailnet.ts";
import { RfbBackend } from "../src/backends/rfb.ts";
import { Client } from "../src/client.ts";
import { defaultHostConfig, type HostConfig } from "../src/config.ts";
import { type FakeVnc, startFakeVnc } from "../src/fake-vnc.ts";
import { Host } from "../src/host.ts";
import * as local from "../src/local.ts";

let home: string;
let vnc: FakeVnc;
let host: Host;
let tailnetAddr: string;
const clients: Client[] = [];

// Loopback plays the tailnet here. (On one machine a socket bound to loopback still reaches the machine's own LAN
// addresses, so the path can't show the tailnet-only guarantee; the bound sockets do: between two machines, a socket
// bound to a Tailscale address can't reach anything off the tailnet.)
const isTailnet = (addr: string) => addr === tailnetAddr;

async function startClient(name: string, transport: Transport): Promise<string> {
	const sock = join(home, `${name}.sock`);
	clients.push(
		await Client.start({
			secretKey: SecretKey.generate(),
			socketPath: sock,
			relay: "disabled",
			transport,
			tailnetIps: () => ["127.0.0.1"],
			isTailnet,
		}),
	);
	return sock;
}

async function pairOn(sock: string): Promise<local.HostRef> {
	const { ticket } = host.openPairing(60_000);
	const paired = await local.pair(sock, ticket, "Tailnet Roam");
	assert.deepEqual(paired.info.tailnet, [tailnetAddr]);
	// What the plugin keeps: the id and the tailnet addresses, and here no ticket address, so only the tailnet is dialed.
	return { id: paired.host.id, tailnet: paired.info.tailnet };
}

const info = (sock: string, ref: local.HostRef) => local.rpc(sock, ref, { t: "rpc", v: 1, op: "info", viewer: "test" });

before(async () => {
	home = await mkdtemp(join(tmpdir(), "rs-ts-"));
	process.env.PI_ROAM_REMOTE_DESKTOP_HOME = home;
	vnc = await startFakeVnc(0);
	const config: HostConfig = {
		...defaultHostConfig(),
		name: "tailnet-mac",
		tailscale: { enabled: true, port: 0 },
		backend: { ...defaultHostConfig().backend, modes: ["rfb"], rfb: { host: "127.0.0.1", port: vnc.port } },
	};
	host = await Host.start({
		secretKey: SecretKey.generate(),
		config,
		backends: [new RfbBackend({ host: "127.0.0.1", port: vnc.port })],
		relay: "disabled",
		tailnetIps: () => ["127.0.0.1"],
		confirmPair: async () => true,
	});
	const [addr] = host.tailnet();
	assert.ok(addr?.startsWith("127.0.0.1:"));
	tailnetAddr = addr;
});

after(async () => {
	for (const c of clients) await c.close();
	await host?.close();
	await vnc?.close();
	await rm(home, { recursive: true, force: true });
});

describe("host", () => {
	it("tells its tailnet address in its info and its pairing code", async () => {
		assert.deepEqual((await host.info()).tailnet, [tailnetAddr]);
		const parsed = parseTicket(host.openPairing(60_000).ticket);
		assert.ok(parsed);
		assert.ok(EndpointTicket.fromString(parsed.endpoint).endpointAddr().directAddresses().includes(tailnetAddr));
	});
});

describe("transport tailscale", () => {
	it("binds only to this machine's tailnet addresses", async () => {
		await startClient("ts", "tailscale");
		const bound = clients.at(-1)!.boundSockets();
		assert.ok(bound.length > 0);
		for (const socket of bound) assert.ok(["127.0.0.1", "::1"].includes(hostOf(socket) ?? ""), socket);
	});

	it("pairs and connects knowing only the tailnet address, never through a relay", async () => {
		const sock = join(home, "ts.sock");
		const ref = await pairOn(sock);
		assert.equal(ref.addr, undefined);
		const { reply } = await info(sock, ref);
		assert.equal(reply.t, "ok");
		assert.notEqual((await local.status(sock, ref)).kind, "relay");
	});

	it("won't start when this machine isn't on a tailnet", async () => {
		await assert.rejects(
			Client.start({
				secretKey: SecretKey.generate(),
				socketPath: join(home, "none.sock"),
				transport: "tailscale",
				tailnetIps: () => [],
			}),
			/isn't on a tailnet/,
		);
	});

	it("refuses a host with no tailnet address, saying why", async () => {
		// A fresh helper: a connection already open is reused, whatever the transport.
		const sock = await startClient("ts-fresh", "tailscale");
		await assert.rejects(info(sock, { id: host.id }), (error: local.LocalError) => {
			assert.equal(error.code, "unavailable");
			assert.match(error.message, /Tailscale/);
			return true;
		});
	});
});

describe("transport auto", () => {
	it("connects knowing only the tailnet address, on whichever path iroh finds best", async () => {
		// iroh may learn the host's other addresses too (its LAN or IPv6 ones) and pick one of them: auto offers every
		// path and the best wins, so the path is the tailnet or a direct one, never a relay.
		const sock = await startClient("auto", "auto");
		const ref = await pairOn(sock);
		assert.equal((await info(sock, ref)).reply.t, "ok");
		assert.ok(["tailscale", "direct"].includes((await local.status(sock, ref)).kind));
	});
});

describe("host with tailscale off", () => {
	it("tells no tailnet address", async () => {
		const quiet = await Host.start({
			secretKey: SecretKey.generate(),
			config: {
				...defaultHostConfig(),
				tailscale: { enabled: false, port: 0 },
				backend: { ...defaultHostConfig().backend, modes: ["rfb"] },
			},
			backends: [new RfbBackend({ host: "127.0.0.1", port: vnc.port })],
			relay: "disabled",
			tailnetIps: () => ["127.0.0.1"],
		});
		try {
			assert.deepEqual(quiet.tailnet(), []);
			assert.equal((await quiet.info()).tailnet, undefined);
		} finally {
			await quiet.close();
		}
	});
});
