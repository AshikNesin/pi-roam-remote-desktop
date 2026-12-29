// Where this Mac's pointer is. macOS Screen Sharing sends neither the pointer's shape nor its place and leaves it out
// of the picture, so a watcher would never see it move: the host reads the place itself and sends it beside the VNC
// stream. One small `osascript` (JavaScript for Automation) runs while anyone watches; it needs no permission.
//
// A place is a fraction of the main display: x from its left, y from its top.

import { type ChildProcess, spawn } from "node:child_process";

export type PointerListener = (x: number, y: number) => void;
/** Starts telling `listener` where the pointer is (first its place now); answers how to stop. */
export type PointerSource = (listener: PointerListener) => () => void;

const SCRIPT = `
ObjC.import('AppKit');
const out = $.NSFileHandle.fileHandleWithStandardOutput;
let last = '';
for (;;) {
	const p = $.NSEvent.mouseLocation;
	const f = $.NSScreen.screens.objectAtIndex(0).frame;
	const s = (p.x / f.size.width).toFixed(4) + ' ' + (1 - p.y / f.size.height).toFixed(4) + '\\n';
	if (s !== last) { last = s; out.writeData($(s).dataUsingEncoding($.NSUTF8StringEncoding)); }
	delay(0.033);
}
`;

const listeners = new Set<PointerListener>();
let child: ChildProcess | undefined;
let place: readonly [number, number] | undefined;

function start(): void {
	const process_ = spawn("osascript", ["-l", "JavaScript", "-e", SCRIPT], { stdio: ["ignore", "pipe", "ignore"] });
	child = process_;
	let rest = "";
	process_.stdout?.on("data", (data: Buffer) => {
		const lines = (rest + data.toString("utf8")).split("\n");
		rest = lines.pop() ?? "";
		const line = lines.at(-1);
		if (line === undefined) return;
		const [x, y] = line.split(" ").map(Number);
		if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) return;
		place = [x, y];
		for (const listener of listeners) listener(x, y);
	});
	process_.on("error", () => {});
	process_.on("exit", () => {
		if (child === process_) child = undefined;
	});
}

process.on("exit", () => child?.kill());

/** This Mac's pointer; on other systems nothing is told. */
export const macPointer: PointerSource = (listener) => {
	if (process.platform !== "darwin") return () => {};
	listeners.add(listener);
	if (child === undefined) start();
	else if (place !== undefined) listener(place[0], place[1]);
	return () => {
		listeners.delete(listener);
		if (listeners.size === 0) {
			child?.kill();
			child = undefined;
			place = undefined;
		}
	};
};
