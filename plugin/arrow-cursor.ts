// The pointer noVNC shows over a screen whose server sends none.
//
// macOS Screen Sharing never sends the pointer's shape (noVNC asks; the Mac doesn't answer) and leaves it out of the
// picture, so noVNC would show no pointer at all. noVNC draws its "dot" cursor when the server's is empty: make that
// an arrow. A server that does send a cursor still has its own shown.
const ARROW = [
	"X...........",
	"XX..........",
	"XOX.........",
	"XOOX........",
	"XOOOX.......",
	"XOOOOX......",
	"XOOOOOX.....",
	"XOOOOOOX....",
	"XOOOOOOOX...",
	"XOOOOOOOOX..",
	"XOOOOOOOOOX.",
	"XOOOOOOXXXXX",
	"XOOOXOOX....",
	"XOOXXOOX....",
	"XOX..XOOX...",
	"XX...XOOX...",
	"X.....XOOX..",
	"......XOOX..",
	".......XX...",
];
const arrowPixels = new Uint8Array(
	ARROW.flatMap((row) =>
		[...row].flatMap((c) => (c === "X" ? [0, 0, 0, 255] : c === "O" ? [255, 255, 255, 255] : [0, 0, 0, 0])),
	),
);

/** Makes noVNC's stand-in cursor (shown with `showDotCursor` while the server's is empty) an arrow. */
export function installArrowCursor(RFB: typeof import("@novnc/novnc/lib/rfb.js").default): void {
	RFB.cursors.dot = {
		rgbaPixels: arrowPixels,
		w: ARROW[0]!.length,
		h: ARROW.length,
		hotx: 0,
		hoty: 0,
	};
}
