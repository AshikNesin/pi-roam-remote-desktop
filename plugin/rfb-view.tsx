// The VNC viewer: noVNC on the plugin's socket (the host's VNC server's bytes, end to end over iroh). Watching, noVNC
// sends no input and the host drops any that comes anyway.

import { Button, Field, InlineCode, Input, Stack, Text } from "@earendil-works/elanor-react";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import RFBImport from "@novnc/novnc/lib/rfb.js";
import { useEffect, useRef, useState } from "react";
import { installArrowCursor } from "./arrow-cursor.ts";
import { messages } from "./messages.ts";

// noVNC 1.5 ships CommonJS (`exports.default = RFB`); depending on the bundler's interop the class arrives as the
// default import or one `default` deeper. Take whichever is the constructor.
const RFB: typeof RFBImport =
	typeof RFBImport === "function" ? RFBImport : (RFBImport as unknown as { default: typeof RFBImport }).default;
type RFB = RFBImport;

installArrowCursor(RFB);

/** Where a live view is: connecting, showing the screen, or closed. */
export type ViewerState = "connecting" | "live" | "closed";

export function RfbView({
	url,
	control,
	onState,
}: {
	readonly url: string;
	readonly control: boolean;
	readonly onState: (state: ViewerState, detail?: string) => void;
}) {
	const { t } = useMessages(messages);
	const target = useRef<HTMLDivElement>(null);
	const client = useRef<RFB | undefined>(undefined);
	const pointer = useRef<SVGSVGElement>(null);
	const [asked, setAsked] = useState<readonly string[] | undefined>(undefined);
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	useEffect(() => {
		const element = target.current;
		if (element === null) return;
		onState("connecting");
		// The socket is made here so the host's own messages (text: where the machine's pointer is) can be read beside
		// the VNC stream; noVNC takes a text message for no bytes.
		const socket = new WebSocket(url);
		let place: [number, number] | undefined;
		const onMessage = (event: MessageEvent) => {
			if (typeof event.data !== "string") return;
			try {
				const [x, y] = (JSON.parse(event.data) as { pointer?: [number, number] }).pointer ?? [];
				if (typeof x === "number" && typeof y === "number") {
					place = [x, y];
					placePointer(x, y);
				}
			} catch {
				// not ours
			}
		};
		const placePointer = (x: number, y: number) => {
			const arrow = pointer.current;
			const canvas = element.querySelector("canvas");
			if (arrow === null || canvas === null || control) return;
			const box = canvas.getBoundingClientRect();
			const origin = element.getBoundingClientRect();
			arrow.style.display = x < 0 || x > 1 || y < 0 || y > 1 ? "none" : "block";
			arrow.style.left = `${box.left - origin.left + x * box.width}px`;
			arrow.style.top = `${box.top - origin.top + y * box.height}px`;
		};
		socket.addEventListener("message", onMessage);
		const rfb = new RFB(element, socket, { shared: true });
		// The picture changes size (the first update, the pane): the arrow keeps its place on it.
		const resized = new ResizeObserver(() => {
			if (place !== undefined) placePointer(place[0], place[1]);
		});
		resized.observe(element);
		const canvas = element.querySelector("canvas");
		if (canvas !== null) resized.observe(canvas);
		client.current = rfb;
		rfb.viewOnly = !control;
		rfb.scaleViewport = true;
		rfb.focusOnClick = control;
		rfb.background = "transparent";
		rfb.showDotCursor = true; // the arrow above, while the server sends no cursor
		rfb.addEventListener("connect", () => onState("live"));
		rfb.addEventListener("disconnect", (event) => {
			const clean = (event as CustomEvent<{ clean: boolean }>).detail?.clean;
			setAsked(undefined);
			onState("closed", clean ? "clean" : "lost");
		});
		rfb.addEventListener("securityfailure", (event) => {
			onState("closed", (event as CustomEvent<{ reason?: string }>).detail?.reason ?? "refused");
		});
		rfb.addEventListener("credentialsrequired", (event) => {
			setAsked((event as CustomEvent<{ types: string[] }>).detail.types);
		});
		return () => {
			client.current = undefined;
			socket.removeEventListener("message", onMessage);
			resized.disconnect();
			if (pointer.current !== null) pointer.current.style.display = "none";
			rfb.disconnect();
		};
	}, [url, control, onState]);
	const send = () => {
		client.current?.sendCredentials({ ...(username === "" ? {} : { username }), password });
		setAsked(undefined);
		setPassword("");
	};
	return (
		<div style={{ position: "relative", width: "100%", height: "100%", minHeight: 320 }}>
			<div data-remote-desktop-rfb ref={target} style={{ width: "100%", height: "100%" }} />
			{/* The machine's pointer while watching (the host says where it is). */}
			<svg
				aria-hidden="true"
				data-remote-desktop-pointer
				height="19"
				ref={pointer}
				style={{ position: "absolute", display: "none", pointerEvents: "none" }}
				viewBox="0 0 12 19"
				width="12"
			>
				<path d="M0.5 0.5v16l3.6-3.4 2.4 5.4 2.2-1-2.4-5.3h5.2z" fill="#fff" stroke="#000" />
			</svg>
			{asked !== undefined && (
				<form
					onSubmit={(event) => {
						event.preventDefault();
						send();
					}}
					style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}
				>
					<Stack align="stretch" gap="small" style={LOGIN}>
						<Text>{asked.includes("username") ? t("loginAccount") : t("loginVnc")}</Text>
						{asked.includes("username") && (
							<Field.Root>
								<Field.Label>{t("loginUser")}</Field.Label>
								<Input autoComplete="username" onValueChange={setUsername} value={username} />
							</Field.Root>
						)}
						<Field.Root>
							<Field.Label>{t("loginPassword")}</Field.Label>
							<Input
								autoComplete="current-password"
								onValueChange={setPassword}
								type="password"
								value={password}
							/>
						</Field.Root>
						<Button type="submit">{t("loginSubmit")}</Button>
						{asked.includes("username") && (
							<Text style={SUPPORTING}>
								{t("loginSkipBefore")}
								<InlineCode>pi-roam-remote-desktop login</InlineCode>
								{t("loginSkipAfter")}
							</Text>
						)}
					</Stack>
				</form>
			)}
		</div>
	);
}

const SUPPORTING = { color: "var(--semantic-color-text-secondary)" } as const;
/** The login over the screen's place: a surface of the theme, so it reads in both colour schemes. */
const LOGIN = {
	width: "min(22rem, 90%)",
	padding: "var(--semantic-dimension-space-gap-large)",
	background: "var(--semantic-color-background-canvas)",
	border: "1px solid var(--semantic-color-border-secondary)",
	borderRadius: "var(--semantic-dimension-radius-medium)",
} as const;
