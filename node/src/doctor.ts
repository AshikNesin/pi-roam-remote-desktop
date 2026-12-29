// `pi-roam-remote-desktop doctor`: what works on this machine, what doesn't, and the fix.

import { Endpoint, RelayMode } from "@number0/iroh";
import { backendsOf } from "./backends/rfb.ts";
import { clientSocketPath, hostConfigPath, readHostConfig } from "./config.ts";
import { hostScreenshotProblem } from "./control.ts";
import { whoami } from "./local.ts";

export async function doctor(): Promise<number> {
	let failures = 0;
	const line = (ok: boolean | "warn", label: string, detail: string) => {
		if (ok === false) failures++;
		console.log(`${ok === true ? "✓" : ok === "warn" ? "!" : "✗"} ${label.padEnd(16)} ${detail}`);
	};
	const major = Number(process.versions.node.split(".")[0]);
	line(major >= 26, "node", `${process.version}${major >= 26 ? "" : " (needs Node 26 or newer: https://nodejs.org)"}`);
	const config = await readHostConfig();
	line(true, "config", hostConfigPath());
	for (const backend of backendsOf(config)) {
		const check = await backend.check();
		const fix =
			"turn on System Settings → General → Sharing → Screen Sharing (and set a VNC password), or run --fake-vnc";
		line(check.ok ? true : "warn", "vnc", check.ok ? check.detail : `${check.detail}\n${" ".repeat(19)}fix: ${fix}`);
	}
	if (process.platform === "darwin") {
		// The running host takes the screenshot: Screen Recording is granted to the program that runs it (its terminal,
		// or Node for a launchd service), which needn't be this terminal.
		const problem = await hostScreenshotProblem();
		const fix =
			"allow Screen Recording for the program that runs the host (System Settings → Privacy & Security → " +
			"Screen & System Audio Recording), then restart the host";
		if (problem === "no host")
			line("warn", "screenshots", "not checked: no host is running here (start it, then run doctor again)");
		else if (problem === undefined)
			line(true, "screenshots", "the running host can take them (agents' capture works)");
		else if (problem.startsWith("the host didn't answer"))
			line(
				"warn",
				"screenshots",
				"not checked: the running host is an older version (restart it, then run doctor again)",
			);
		else line("warn", "screenshots", `${problem}\n${" ".repeat(19)}fix: ${fix}`);
	}
	try {
		const id = await whoami(clientSocketPath());
		line(true, "client", `running, endpoint ${id.slice(0, 10)}`);
	} catch (error) {
		line("warn", "client", `${(error as Error).message} (only needed beside Pi Roam)`);
	}
	const probe = await Endpoint.bind({}, RelayMode.defaultMode());
	const online = await Promise.race([
		probe.online().then(() => true),
		new Promise<false>((resolve) => setTimeout(() => resolve(false), 8000).unref()),
	]);
	const relay = probe.homeRelayStatus().find((s) => s.isConnected);
	line(
		online,
		"relay",
		online ? `reached ${relay?.url ?? "a home relay"}` : `no iroh relay reached in 8 s: check outbound HTTPS and UDP`,
	);
	line(true, "addresses", probe.boundSockets().join(" ") || "none");
	await probe.close();
	return failures === 0 ? 0 : 1;
}
