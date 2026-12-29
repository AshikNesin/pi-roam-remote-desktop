// Tailscale addresses: how a host and the helper tell a tailnet path from any other. Tailscale gives every device an
// address in 100.64.0.0/10 (IPv4, the CGNAT range) and fd7a:115c:a1e0::/48 (IPv6). The same iroh QUIC connection,
// keyed to the same endpoint ids and allowlist, runs over the tailnet when it dials those addresses: Tailscale is a
// path, not a second security model. Pure TypeScript: the plugin, the page, the helper and the host all import it.

/** How the helper reaches a host: `auto` tries every path iroh can, `iroh` keeps off the tailnet, `tailscale` uses
 * only the tailnet (no relays, no discovery). */
export type Transport = "auto" | "iroh" | "tailscale";
export const TRANSPORTS: readonly Transport[] = ["auto", "iroh", "tailscale"];

/** Whether `ip` (no port, no brackets) is a Tailscale address. */
export function isTailnetIp(ip: string): boolean {
	const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
	if (v4 !== null) {
		const a = Number(v4[1]);
		const b = Number(v4[2]);
		return a === 100 && b >= 64 && b <= 127;
	}
	const lower = ip.toLowerCase();
	if (!lower.includes(":")) return false;
	const groups = expandV6(lower);
	return groups !== undefined && groups[0] === 0xfd7a && groups[1] === 0x115c && groups[2] === 0xa1e0;
}

/** The ip part of `ip:port` or `[ipv6]:port`; undefined when it isn't one. */
export function hostOf(addr: string): string | undefined {
	const bracketed = /^\[([^\]]+)\]:\d+$/.exec(addr);
	if (bracketed !== null) return bracketed[1];
	const plain = /^([^:]+):\d+$/.exec(addr);
	return plain === null ? undefined : plain[1];
}

/** Whether `addr` (`ip:port` or `[ipv6]:port`) is on the tailnet. */
export function isTailnetAddr(addr: string): boolean {
	const ip = hostOf(addr);
	return ip !== undefined && isTailnetIp(ip);
}

/** `ip` and `port` as a socket address (`[ip]:port` for IPv6). */
export function socketAddr(ip: string, port: number): string {
	return ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`;
}

/** The port of `ip:port` or `[ipv6]:port`. */
export function portOf(addr: string): number | undefined {
	const match = /:(\d+)$/.exec(addr);
	return match === null ? undefined : Number(match[1]);
}

function expandV6(ip: string): number[] | undefined {
	const zoneless = ip.split("%")[0] ?? "";
	const halves = zoneless.split("::");
	if (halves.length > 2) return undefined;
	const parse = (part: string) => (part === "" ? [] : part.split(":").map((g) => Number.parseInt(g, 16)));
	const head = parse(halves[0] ?? "");
	const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
	const missing = 8 - head.length - tail.length;
	if (missing < 0 || (halves.length === 1 && missing !== 0)) return undefined;
	const groups = [...head, ...Array<number>(missing).fill(0), ...tail];
	return groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : undefined;
}
