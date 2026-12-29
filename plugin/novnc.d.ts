// noVNC's RFB client (no types of its own): the parts the viewer uses.
declare module "@novnc/novnc/lib/rfb.js" {
	export default class RFB extends EventTarget {
		constructor(
			target: HTMLElement,
			urlOrChannel: string | WebSocket,
			options?: {
				shared?: boolean;
				credentials?: { username?: string; password?: string; target?: string };
				wsProtocols?: string[];
			},
		);
		viewOnly: boolean;
		scaleViewport: boolean;
		clipViewport: boolean;
		resizeSession: boolean;
		focusOnClick: boolean;
		background: string;
		showDotCursor: boolean;
		static cursors: Record<string, { rgbaPixels: Uint8Array; w: number; h: number; hotx: number; hoty: number }>;
		sendCredentials(credentials: { username?: string; password?: string }): void;
		sendCtrlAltDel(): void;
		disconnect(): void;
		focus(): void;
	}
}
