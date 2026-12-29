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
		sendCredentials(credentials: { username?: string; password?: string }): void;
		sendCtrlAltDel(): void;
		disconnect(): void;
		focus(): void;
	}
}
