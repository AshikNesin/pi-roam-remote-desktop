// A screen, live: the host's name and path, its VNC stream through noVNC, and Take control for those with Control.
// Each connection asks the server for a fresh single-use socket address.

import { Button, Stack, Strong, Text } from "@earendil-works/elanor-react";
import { ErrorLine, type ThingViewProps, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
import type { ReactNode } from "react";
import { useCallback, useEffect, useState } from "react";
import type { ScreenKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { RfbView, type ViewerState } from "./rfb-view.tsx";

/** The members the view reads. */
export const SCREEN_READ = ["host"] as const;

/** The socket's address for an answered URL: a path of the page's own origin, or a whole address. */
export function socketUrl(url: string, page: { readonly protocol: string; readonly host: string }): string {
	if (/^wss?:\/\//.test(url)) return url;
	if (/^https?:\/\//.test(url)) return url.replace(/^http/, "ws");
	return `${page.protocol === "https:" ? "wss" : "ws"}://${page.host}${url}`;
}

export function ScreenScreen({ held }: ThingViewProps<typeof ScreenKind, typeof SCREEN_READ>) {
	const { t } = useMessages(messages);
	const { host } = held.data;
	const watch = held.can.watch;
	const control = held.can.control;
	// What the host serves, as it last told: VNC, or nothing ready (its doctor says why).
	const serves = host.info.modes.includes("rfb");
	const [controlling, setControlling] = useState(false);
	const [attempt, setAttempt] = useState(0);
	const [url, setUrl] = useState<string | undefined>(undefined);
	const [state, setState] = useState<{ state: ViewerState; detail?: string }>({ state: "connecting" });
	const [path, setPath] = useState<{ kind: string; rttMs: number | null } | undefined>(undefined);
	const connecting = useAction(held);
	const pathing = useAction(held);
	const driving = controlling && control !== undefined;

	// A new address per grant and attempt: the holds and actions are read as they are then.
	// biome-ignore lint/correctness/useExhaustiveDependencies: see above
	useEffect(() => {
		if (!serves || watch === undefined) return;
		setUrl(undefined);
		connecting.run(async (ctx) => {
			const answer = driving
				? await control!.controlLive({ channel: "rfb", take: true }, ctx)
				: await watch.watchLive({ channel: "rfb" }, ctx);
			setUrl(socketUrl(answer.url, location));
		});
	}, [serves, driving, attempt]);

	// Polls the path while shown.
	// biome-ignore lint/correctness/useExhaustiveDependencies: see above
	useEffect(() => {
		if (watch === undefined) return;
		const poll = () => pathing.run(async (ctx) => setPath(await watch.path({}, ctx)));
		// Once per opening, ask the host what it serves now: whether VNC is up, and its tailnet addresses, change.
		pathing.run(async (ctx) => {
			try {
				await watch.refresh({}, ctx);
			} catch {
				// the host is away: the live view says so
			}
		});
		poll();
		const timer = setInterval(poll, 5000);
		return () => clearInterval(timer);
	}, []);

	const onState = useCallback((next: ViewerState, detail?: string) => setState({ state: next, detail }), []);

	if (host.id === "") return <ErrorLine text="This screen isn't paired." />;
	if (!serves) return <Text>{t("noModes")}</Text>;

	return (
		<Stack align="stretch" data-remote-desktop-screen gap="small" style={{ height: "100%" }}>
			<Stack align="center" direction="row" gap="small" style={{ flexWrap: "wrap" }}>
				<Strong>{host.info.name}</Strong>
				<Badge data={{ "data-remote-desktop-state": state.state }}>
					{state.state === "live"
						? t("connected")
						: state.state === "connecting"
							? t("connecting")
							: t("disconnected")}
				</Badge>
				<Badge data={{ "data-remote-desktop-path": path?.kind ?? "none" }}>
					{path === undefined || path.kind === "none"
						? t("noPath")
						: `${path.kind === "direct" ? t("direct") : path.kind === "tailscale" ? t("tailscale") : t("relay")}${path.rttMs === null ? "" : ` · ${Math.round(path.rttMs)} ms`}`}
				</Badge>
				<Badge>{driving ? t("controlling") : t("watching")}</Badge>
				<span style={{ flex: 1 }} />
				{control !== undefined && (
					<Button data-remote-desktop-take onClick={() => setControlling((now) => !now)}>
						{driving ? t("releaseControl") : t("takeControl")}
					</Button>
				)}
				{state.state === "closed" && <Button onClick={() => setAttempt((n) => n + 1)}>{t("reconnect")}</Button>}
			</Stack>
			{state.state === "closed" && state.detail !== undefined && <Text style={SUBTLE}>{state.detail}</Text>}
			<ErrorLine text={connecting.error} />
			<div style={{ flex: 1, minHeight: 320, background: "#111", borderRadius: 8, overflow: "hidden" }}>
				{url !== undefined && <RfbView control={driving} onState={onState} url={url} />}
			</div>
			<Text style={SUBTLE}>{t("words", host.words.join(" "))}</Text>
		</Stack>
	);
}

const SUBTLE = { opacity: 0.7, fontSize: "0.875em" } as const;

/** A small label beside the screen's name. */
function Badge({ children, data }: { readonly children: ReactNode; readonly data?: Record<string, string> }) {
	return (
		<span
			{...data}
			style={{
				border: "1px solid currentColor",
				borderRadius: 999,
				padding: "1px 8px",
				fontSize: "0.75em",
				opacity: 0.8,
			}}
		>
			{children}
		</span>
	);
}
