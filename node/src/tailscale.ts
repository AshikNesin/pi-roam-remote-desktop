// Whether this machine is on a tailnet, from its network interfaces: Tailscale's interface (utun on macOS,
// tailscale0 on Linux) carries the device's 100.x and fd7a:115c:a1e0:: addresses. No Tailscale CLI or API needed.

import { networkInterfaces } from "node:os";
import { isTailnetIp } from "../../shared/tailnet.ts";

/** This machine's Tailscale addresses (IPv4 first); empty when Tailscale is off or not installed. */
export function tailnetIps(): string[] {
	const found: string[] = [];
	for (const addrs of Object.values(networkInterfaces())) {
		for (const addr of addrs ?? []) {
			if (!addr.internal && isTailnetIp(addr.address)) found.push(addr.address);
		}
	}
	return found.sort((a, b) => Number(a.includes(":")) - Number(b.includes(":")));
}
