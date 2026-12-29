// A screen, live: the host's name and path, its VNC stream through noVNC, and Take control for those with Control.
// Each connection asks the server for a fresh single-use socket address.

import { Button, CodeSnippet, Stack, Strong, Text } from "@earendil-works/elanor-react";
import { ErrorLine, NotAvailable, type ThingViewProps, useAction, useMessages } from "@earendil-works/pi-roam/v1/web";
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

	// Polls the path while shown. Opening the view changes nothing kept: what the host serves is asked again only
	// when a person presses Check again.
	// biome-ignore lint/correctness/useExhaustiveDependencies: see above
	useEffect(() => {
		if (watch === undefined) return;
		const poll = () => pathing.run(async (ctx) => setPath(await watch.path({}, ctx)));
		poll();
		const timer = setInterval(poll, 5000);
		return () => clearInterval(timer);
	}, []);

	const onState = useCallback((next: ViewerState, detail?: string) => setState({ state: next, detail }), []);
	const checking = useAction(held);

	if (host.id === "") return <NotAvailable />;
	if (!serves) {
		return (
			<Stack align="start" data-remote-desktop-screen gap="small">
				<Text>{t("noModes")}</Text>
				<CodeSnippet data-selectable variant="line">
					pi-roam-remote-desktop doctor
				</CodeSnippet>
				{watch !== undefined && (
					<Button
						onClick={() => checking.run(async (ctx) => void (await watch.refresh({}, ctx)))}
						pending={checking.pending}
					>
						{t("checkAgain")}
					</Button>
				)}
				<ErrorLine text={checking.error} />
			</Stack>
		);
	}
	// Why the view closed: one of the viewer's own reasons, or the server's words.
	const reasons: Record<string, string> = { clean: t("closedClean"), lost: t("closedLost"), refused: t("refused") };
	const closedText = state.detail === undefined ? undefined : (reasons[state.detail] ?? state.detail);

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
						: `${path.kind === "direct" ? t("direct") : t("relay")}${path.rttMs === null ? "" : ` · ${Math.round(path.rttMs)} ms`}`}
				</Badge>
				<Badge>{driving ? t("controlling") : t("watching")}</Badge>
				<span style={{ flex: 1 }} />
				{control !== undefined && (
					<Button data-remote-desktop-take onClick={() => setControlling((now) => !now)}>
						{driving ? t("releaseControl") : t("takeControl")}
					</Button>
				)}
				{state.state === "closed" && (
					<Button onClick={() => setAttempt((n) => n + 1)} pending={connecting.pending}>
						{t("reconnect")}
					</Button>
				)}
			</Stack>
			{state.state === "closed" && closedText !== undefined && <Text style={SUPPORTING}>{closedText}</Text>}
			<ErrorLine text={connecting.error} />
			<section aria-label={t("screenLabel", host.info.name)} style={WELL}>
				{url !== undefined && <RfbView control={driving} onState={onState} url={url} />}
			</section>
			<Text data-selectable style={SUPPORTING}>
				{t("words", host.words.join(" "))}
			</Text>
		</Stack>
	);
}

// The host's tokens, so the view follows the theme in both colour schemes.
const SUPPORTING = { color: "var(--semantic-color-text-secondary)" } as const;
const WELL = {
	flex: 1,
	minHeight: 320,
	background: "var(--semantic-color-background-surface)",
	border: "1px solid var(--semantic-color-border-secondary)",
	borderRadius: "var(--semantic-dimension-radius-medium)",
	overflow: "hidden",
} as const;

/** A small label beside the screen's name. */
function Badge({ children, data }: { readonly children: ReactNode; readonly data?: Record<string, string> }) {
	return (
		<span
			{...data}
			style={{
				border: "1px solid var(--semantic-color-border-secondary)",
				borderRadius: "var(--semantic-dimension-radius-full)",
				color: "var(--semantic-color-text-secondary)",
				padding: "1px var(--semantic-dimension-space-gap-small)",
				fontSize: "0.75em",
			}}
		>
			{children}
		</span>
	);
}
