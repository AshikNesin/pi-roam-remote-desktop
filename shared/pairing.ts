// Pairing: the ticket a host shows, the proof the Roam side sends with it, and the four words both sides show.
//
// The ticket carries the host's iroh address (its endpoint id, which iroh authenticates in the QUIC handshake) and a
// one-time 32-byte secret. Dialing the address proves the host is who the ticket names; the proof (an HMAC keyed by the
// secret over both endpoint ids) proves the Roam side holds the ticket, bound to its own key, so a copied proof is
// useless from any other endpoint. The words are a short authentication string over the same inputs: a person
// compares them on both screens.

export const TICKET_PREFIX = "remotedesktop1";

const encoder = new TextEncoder();

/** A pairing ticket: the host's iroh endpoint ticket and a one-time secret. */
export type PairingTicket = { readonly endpoint: string; readonly secret: Uint8Array };

/** The ticket as people copy it: `remotedesktop1.<endpoint ticket>.<secret, base64url>`. */
export function formatTicket(ticket: PairingTicket): string {
	return `${TICKET_PREFIX}.${ticket.endpoint}.${base64url(ticket.secret)}`;
}

/** Reads a ticket a person pasted (whitespace around it ignored); `undefined` when it isn't one. */
export function parseTicket(text: string): PairingTicket | undefined {
	const parts = text.trim().split(".");
	if (parts.length !== 3 || parts[0] !== TICKET_PREFIX) return undefined;
	const [, endpoint, secret] = parts as [string, string, string];
	if (!/^[a-z0-9]{20,4000}$/.test(endpoint)) return undefined;
	const bytes = fromBase64url(secret);
	if (bytes === undefined || bytes.byteLength !== 32) return undefined;
	return { endpoint, secret: bytes };
}

/** The proof a Roam side sends: HMAC-SHA256(secret, "pi-roam-remote-desktop pair v1" | client | host), hex. */
export async function pairingProof(secret: Uint8Array, client: string, host: string): Promise<string> {
	return hex(await hmac(secret, `pi-roam-remote-desktop pair v1|${client}|${host}`));
}

/** The four words for a pairing: HMAC-SHA256(secret, "pi-roam-remote-desktop words v1" | client | host), first 4 bytes. */
export async function pairingWords(secret: Uint8Array, client: string, host: string): Promise<string[]> {
	const mac = await hmac(secret, `pi-roam-remote-desktop words v1|${client}|${host}`);
	return [...mac.subarray(0, 4)].map((byte) => WORDS[byte]!);
}

/** Compares two hex strings in time independent of where they differ. */
export function sameHex(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

async function hmac(secret: Uint8Array, message: string): Promise<Uint8Array> {
	const key = await crypto.subtle.importKey("raw", secret as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, [
		"sign",
	]);
	return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

export function hex(bytes: Uint8Array): string {
	return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function base64url(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64url(text: string): Uint8Array | undefined {
	if (!/^[A-Za-z0-9_-]*$/.test(text)) return undefined;
	const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
	try {
		return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
	} catch {
		return undefined;
	}
}

/** 256 short, distinct, easy-to-say words: one per byte. */
export const WORDS: readonly string[] = [
	"acorn",
	"adobe",
	"agate",
	"alarm",
	"album",
	"alder",
	"alpine",
	"amber",
	"anchor",
	"angle",
	"apple",
	"apron",
	"arbor",
	"arrow",
	"aspen",
	"atlas",
	"attic",
	"autumn",
	"badge",
	"bagel",
	"baker",
	"bamboo",
	"banjo",
	"barley",
	"basil",
	"basin",
	"beacon",
	"bench",
	"berry",
	"birch",
	"bison",
	"blanket",
	"blossom",
	"bonnet",
	"border",
	"bottle",
	"breeze",
	"brick",
	"bridge",
	"brook",
	"bucket",
	"budget",
	"buffalo",
	"bundle",
	"butter",
	"button",
	"cabin",
	"cactus",
	"camel",
	"canal",
	"candle",
	"canoe",
	"canyon",
	"carbon",
	"cargo",
	"carpet",
	"castle",
	"cedar",
	"cellar",
	"chalk",
	"cherry",
	"chess",
	"cider",
	"cinema",
	"circle",
	"citrus",
	"clover",
	"cobalt",
	"cocoa",
	"comet",
	"copper",
	"coral",
	"cotton",
	"cougar",
	"cradle",
	"crayon",
	"cricket",
	"crystal",
	"cumin",
	"curtain",
	"cushion",
	"daisy",
	"dawn",
	"delta",
	"denim",
	"desert",
	"diesel",
	"dingo",
	"dolphin",
	"domino",
	"dragon",
	"drum",
	"dune",
	"eagle",
	"easel",
	"echo",
	"eclipse",
	"elbow",
	"ember",
	"emerald",
	"engine",
	"falcon",
	"fennel",
	"fern",
	"ferry",
	"fiddle",
	"fjord",
	"flannel",
	"flint",
	"flute",
	"forest",
	"fossil",
	"fountain",
	"fox",
	"galaxy",
	"garden",
	"garnet",
	"gecko",
	"geyser",
	"ginger",
	"glacier",
	"globe",
	"goblet",
	"granite",
	"grape",
	"gravel",
	"guitar",
	"hammer",
	"harbor",
	"harvest",
	"hazel",
	"heron",
	"hickory",
	"honey",
	"horizon",
	"husky",
	"iceberg",
	"igloo",
	"indigo",
	"island",
	"ivory",
	"jacket",
	"jaguar",
	"jasmine",
	"jelly",
	"jigsaw",
	"juniper",
	"kayak",
	"kernel",
	"kettle",
	"kiwi",
	"koala",
	"ladder",
	"lagoon",
	"lantern",
	"laurel",
	"lava",
	"lemon",
	"lentil",
	"lily",
	"linen",
	"lizard",
	"lobster",
	"locket",
	"lotus",
	"lumber",
	"magnet",
	"mango",
	"maple",
	"marble",
	"meadow",
	"melon",
	"meteor",
	"mint",
	"mitten",
	"monsoon",
	"mosaic",
	"moss",
	"muffin",
	"nectar",
	"needle",
	"nickel",
	"noodle",
	"nutmeg",
	"oasis",
	"ocean",
	"olive",
	"onyx",
	"opal",
	"orbit",
	"orchid",
	"otter",
	"paddle",
	"palm",
	"panda",
	"paper",
	"parsley",
	"pebble",
	"pecan",
	"pepper",
	"piano",
	"pigeon",
	"pillow",
	"pine",
	"planet",
	"plum",
	"pocket",
	"pollen",
	"poppy",
	"prairie",
	"pretzel",
	"puffin",
	"pumpkin",
	"quartz",
	"quill",
	"quilt",
	"rabbit",
	"radar",
	"radish",
	"raven",
	"reef",
	"ribbon",
	"river",
	"robin",
	"rocket",
	"saddle",
	"saffron",
	"salmon",
	"sapphire",
	"satchel",
	"scarf",
	"sequoia",
	"shadow",
	"shell",
	"sierra",
	"silver",
	"sparrow",
	"spruce",
	"squash",
	"summit",
	"sunset",
	"teapot",
	"thistle",
	"thunder",
	"tiger",
	"timber",
	"tulip",
	"tundra",
	"turtle",
	"velvet",
	"violet",
	"walnut",
	"willow",
	"wombat",
	"yarrow",
	"zephyr",
];
