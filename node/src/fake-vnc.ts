// A fake VNC server for tests, demos and plugin development without a real screen: RFB 3.8, security None, a
// 640x400 framebuffer with a moving test pattern, raw encoding only (every viewer supports it). It honours the
// viewer's pixel format and records the input it receives, so tests can check that a watcher's input never arrives.

import { createServer, type Server, type Socket } from "node:net";

export type FakeVncEvents = { keys: number; pointers: number; cutTexts: number };

export type FakeVnc = {
	readonly port: number;
	readonly events: FakeVncEvents;
	close(): Promise<void>;
};

const WIDTH = 640;
const HEIGHT = 400;
const NAME = "Pi Roam Remote Desktop test pattern";

type PixelFormat = {
	bpp: number;
	bigEndian: boolean;
	redMax: number;
	greenMax: number;
	blueMax: number;
	redShift: number;
	greenShift: number;
	blueShift: number;
};

const DEFAULT_FORMAT: PixelFormat = {
	bpp: 32,
	bigEndian: false,
	redMax: 255,
	greenMax: 255,
	blueMax: 255,
	redShift: 16,
	greenShift: 8,
	blueShift: 0,
};

export async function startFakeVnc(port = 0, host = "127.0.0.1"): Promise<FakeVnc> {
	const events: FakeVncEvents = { keys: 0, pointers: 0, cutTexts: 0 };
	const sockets = new Set<Socket>();
	const server: Server = createServer((socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		serve(socket, events);
	});
	await new Promise<void>((resolve) => server.listen(port, host, () => resolve()));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("fake vnc: no port");
	return {
		port: address.port,
		events,
		close: () =>
			new Promise<void>((resolve) => {
				for (const s of sockets) s.destroy();
				server.close(() => resolve());
			}),
	};
}

function serve(socket: Socket, events: FakeVncEvents): void {
	socket.setNoDelay(true);
	let buffer = Buffer.alloc(0);
	let state: "version" | "security" | "init" | "messages" = "version";
	let format = DEFAULT_FORMAT;
	let frame = 0;
	let pending: { incremental: boolean } | undefined;
	let timer: NodeJS.Timeout | undefined;

	socket.write("RFB 003.008\n");
	socket.on("close", () => clearInterval(timer));
	socket.on("error", () => socket.destroy());

	const sendUpdate = () => {
		if (pending === undefined) return;
		pending = undefined;
		socket.write(framebufferUpdate(format, frame++));
	};

	socket.on("data", (data: Buffer) => {
		buffer = Buffer.concat([buffer, data]);
		for (;;) {
			if (state === "version") {
				if (buffer.length < 12) return;
				buffer = buffer.subarray(12);
				socket.write(Buffer.from([1, 1])); // one security type: None
				state = "security";
				continue;
			}
			if (state === "security") {
				if (buffer.length < 1) return;
				if (buffer[0] !== 1) {
					socket.destroy();
					return;
				}
				buffer = buffer.subarray(1);
				socket.write(Buffer.from([0, 0, 0, 0])); // SecurityResult OK
				state = "init";
				continue;
			}
			if (state === "init") {
				if (buffer.length < 1) return;
				buffer = buffer.subarray(1);
				socket.write(serverInit());
				state = "messages";
				// A moving pattern: an update every 100 ms while one is requested.
				timer = setInterval(sendUpdate, 100);
				continue;
			}
			if (buffer.length < 1) return;
			const type = buffer[0]!;
			let size: number;
			switch (type) {
				case 0:
					size = 20;
					break;
				case 2:
					if (buffer.length < 4) return;
					size = 4 + 4 * buffer.readUInt16BE(2);
					break;
				case 3:
					size = 10;
					break;
				case 4:
					size = 8;
					break;
				case 5:
					size = 6;
					break;
				case 6:
					if (buffer.length < 8) return;
					size = 8 + Math.abs(buffer.readInt32BE(4));
					break;
				default:
					socket.destroy(); // a message this fake doesn't know
					return;
			}
			if (buffer.length < size) return;
			const message = buffer.subarray(0, size);
			buffer = buffer.subarray(size);
			if (type === 0) format = readPixelFormat(message.subarray(4));
			if (type === 3) {
				const incremental = message[1] === 1;
				pending = { incremental };
				if (!incremental) sendUpdate();
			}
			if (type === 4) events.keys++;
			if (type === 5) events.pointers++;
			if (type === 6) events.cutTexts++;
		}
	});
}

function serverInit(): Buffer {
	const name = Buffer.from(NAME, "utf8");
	const out = Buffer.alloc(24 + name.length);
	out.writeUInt16BE(WIDTH, 0);
	out.writeUInt16BE(HEIGHT, 2);
	writePixelFormat(out, 4, DEFAULT_FORMAT);
	out.writeUInt32BE(name.length, 20);
	name.copy(out, 24);
	return out;
}

function writePixelFormat(out: Buffer, at: number, f: PixelFormat): void {
	out[at] = f.bpp;
	out[at + 1] = 24;
	out[at + 2] = f.bigEndian ? 1 : 0;
	out[at + 3] = 1; // true colour
	out.writeUInt16BE(f.redMax, at + 4);
	out.writeUInt16BE(f.greenMax, at + 6);
	out.writeUInt16BE(f.blueMax, at + 8);
	out[at + 10] = f.redShift;
	out[at + 11] = f.greenShift;
	out[at + 12] = f.blueShift;
}

function readPixelFormat(b: Buffer): PixelFormat {
	return {
		bpp: b[0]!,
		bigEndian: b[2] === 1,
		redMax: b.readUInt16BE(4),
		greenMax: b.readUInt16BE(6),
		blueMax: b.readUInt16BE(8),
		redShift: b[10]!,
		greenShift: b[11]!,
		blueShift: b[12]!,
	};
}

/** One full-screen raw rectangle: colour bars, a moving white bar, and a frame counter as a grey ramp. */
function framebufferUpdate(f: PixelFormat, n: number): Buffer {
	const bytesPerPixel = f.bpp / 8;
	const head = Buffer.alloc(4 + 12);
	head[0] = 0; // FramebufferUpdate
	head.writeUInt16BE(1, 2);
	head.writeUInt16BE(0, 4);
	head.writeUInt16BE(0, 6);
	head.writeUInt16BE(WIDTH, 8);
	head.writeUInt16BE(HEIGHT, 10);
	head.writeInt32BE(0, 12); // raw
	const pixels = Buffer.alloc(WIDTH * HEIGHT * bytesPerPixel);
	const bars: [number, number, number][] = [
		[235, 235, 235],
		[235, 235, 16],
		[16, 235, 235],
		[16, 235, 16],
		[235, 16, 235],
		[235, 16, 16],
		[16, 16, 235],
		[16, 16, 16],
	];
	const barX = (n * 8) % WIDTH;
	for (let y = 0; y < HEIGHT; y++) {
		for (let x = 0; x < WIDTH; x++) {
			let [r, g, b] = bars[Math.floor((x / WIDTH) * bars.length)]!;
			if (y > HEIGHT * 0.75) {
				const v = Math.round((x / WIDTH) * 255);
				r = v;
				g = v;
				b = v;
			}
			if (x >= barX && x < barX + 12) {
				r = 255;
				g = 255;
				b = 255;
			}
			const value =
				(Math.round((r * f.redMax) / 255) << f.redShift) |
				(Math.round((g * f.greenMax) / 255) << f.greenShift) |
				(Math.round((b * f.blueMax) / 255) << f.blueShift);
			const at = (y * WIDTH + x) * bytesPerPixel;
			if (bytesPerPixel === 4) {
				if (f.bigEndian) pixels.writeUInt32BE(value >>> 0, at);
				else pixels.writeUInt32LE(value >>> 0, at);
			} else if (bytesPerPixel === 2) {
				if (f.bigEndian) pixels.writeUInt16BE(value & 0xffff, at);
				else pixels.writeUInt16LE(value & 0xffff, at);
			} else {
				pixels[at] = value & 0xff;
			}
		}
	}
	return Buffer.concat([head, pixels]);
}
