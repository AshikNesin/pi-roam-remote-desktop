// The VNC viewer: noVNC on the plugin's socket (the host's VNC server's bytes, end to end over iroh). Watching, noVNC
// sends no input and the host drops any that comes anyway.

import { Button, Input, Stack, Text } from "@earendil-works/elanor-react";
import RFBImport from "@novnc/novnc/lib/rfb.js";
import { useEffect, useRef, useState } from "react";

// noVNC 1.5 ships CommonJS (`exports.default = RFB`); depending on the bundler's interop the class arrives as the
// default import or one `default` deeper. Take whichever is the constructor.
const RFB: typeof RFBImport =
	typeof RFBImport === "function" ? RFBImport : (RFBImport as unknown as { default: typeof RFBImport }).default;
type RFB = RFBImport;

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
	const target = useRef<HTMLDivElement>(null);
	const client = useRef<RFB | undefined>(undefined);
	const [asked, setAsked] = useState<readonly string[] | undefined>(undefined);
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	useEffect(() => {
		const element = target.current;
		if (element === null) return;
		onState("connecting");
		const rfb = new RFB(element, url, { shared: true });
		client.current = rfb;
		rfb.viewOnly = !control;
		rfb.scaleViewport = true;
		rfb.focusOnClick = control;
		rfb.background = "transparent";
		rfb.addEventListener("connect", () => onState("live"));
		rfb.addEventListener("disconnect", (event) => {
			const clean = (event as CustomEvent<{ clean: boolean }>).detail?.clean;
			onState("closed", clean ? "closed" : "the connection was lost");
		});
		rfb.addEventListener("securityfailure", (event) => {
			onState("closed", (event as CustomEvent<{ reason?: string }>).detail?.reason ?? "the VNC server refused");
		});
		rfb.addEventListener("credentialsrequired", (event) => {
			setAsked((event as CustomEvent<{ types: string[] }>).detail.types);
		});
		return () => {
			client.current = undefined;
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
			{asked !== undefined && (
				<form
					onSubmit={(event) => {
						event.preventDefault();
						send();
					}}
					style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}
				>
					<Stack gap="small">
						<Text>The Mac's screen sharing asks for its password (it stays on this page).</Text>
						{asked.includes("username") && (
							<Input
								autoComplete="username"
								onValueChange={setUsername}
								placeholder="Account name"
								value={username}
							/>
						)}
						<Input
							autoComplete="current-password"
							onValueChange={setPassword}
							placeholder="Password"
							type="password"
							value={password}
						/>
						<Button type="submit">Connect</Button>
					</Stack>
				</form>
			)}
		</div>
	);
}
