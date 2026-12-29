// An invite: how a Roam and a machine that have never met find each other from one short secret.
//
// Pi Roam's page makes the invite (16 random bytes) and shows it inside the command to run on the machine. Both sides
// derive the same iroh secret key from it: the machine listens as that key's endpoint (a rendezvous, for a few
// minutes), and the Roam dials that endpoint's id, which iroh's discovery finds. Being that endpoint proves the
// machine holds the invite; the Roam proves the same with an HMAC over both endpoint ids, so a copied proof is useless
// from any other endpoint. The machine then answers with its own long-lived endpoint, and the two are paired. Whoever
// runs the command on the machine is the one who accepted: there's nothing more to confirm.

import { base64url, fromBase64url, hex } from "./pairing.ts";

export const INVITE_PREFIX = "rd1-";
export const ALPN_INVITE = "pi-roam-remote-desktop/invite/1";

/** How long a machine waits for the Roam after the command is run. */
export const INVITE_TTL_MS = 10 * 60_000;

const encoder = new TextEncoder();

/** A new invite, as people copy it: `rd1-<22 characters>`. */
export function newInvite(): string {
	return INVITE_PREFIX + base64url(crypto.getRandomValues(new Uint8Array(16)));
}

/** The invite's secret; `undefined` when the text isn't an invite. */
export function parseInvite(text: string): Uint8Array | undefined {
	const trimmed = text.trim();
	if (!trimmed.startsWith(INVITE_PREFIX)) return undefined;
	const secret = fromBase64url(trimmed.slice(INVITE_PREFIX.length));
	return secret !== undefined && secret.byteLength === 16 ? secret : undefined;
}

/** The rendezvous endpoint's secret key: SHA-256("pi-roam-remote-desktop invite key v1" | secret). */
export async function inviteKey(secret: Uint8Array): Promise<Uint8Array> {
	const input = new Uint8Array([...encoder.encode("pi-roam-remote-desktop invite key v1|"), ...secret]);
	return new Uint8Array(await crypto.subtle.digest("SHA-256", input));
}

/** The Roam's proof: HMAC-SHA256(secret, "pi-roam-remote-desktop invite v1" | roam id | rendezvous id), hex. */
export async function inviteProof(secret: Uint8Array, roam: string, rendezvous: string): Promise<string> {
	const key = await crypto.subtle.importKey("raw", secret as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, [
		"sign",
	]);
	const message = encoder.encode(`pi-roam-remote-desktop invite v1|${roam}|${rendezvous}`);
	return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, message)));
}

/** What the Roam sends on the rendezvous connection. */
export type InviteRequest = { readonly t: "invite"; readonly proof: string; readonly name: string };
