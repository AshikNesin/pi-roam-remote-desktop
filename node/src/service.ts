// `pi-roam-remote-desktop service install|uninstall host|client`: runs the host or the client at login, as a launchd
// agent of the person signed in (macOS only).

import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { configDir, ensureConfigDir } from "./config.ts";
import { run } from "./exec.ts";

export async function service(args: string[]): Promise<number> {
	const [action, role, ...flags] = args;
	if ((action !== "install" && action !== "uninstall") || (role !== "host" && role !== "client")) {
		console.error("usage: pi-roam-remote-desktop service install|uninstall host|client");
		return 2;
	}
	if (process.platform !== "darwin") {
		console.error("service: launchd is macOS only; on Linux run it under systemd --user (see README)");
		return 1;
	}
	const label = `io.nesin.pi-roam-remote-desktop.${role}`;
	const agents = join(homedir(), "Library", "LaunchAgents");
	const plist = join(agents, `${label}.plist`);
	const uid = String(process.getuid?.() ?? 501);
	// Up to 0.2.0 the label was dev.pi-roam-remote-desktop.<role>: that service is removed, so two never run at once.
	const before = `dev.pi-roam-remote-desktop.${role}`;
	await run("launchctl", ["bootout", `gui/${uid}/${before}`]).catch(() => {});
	await rm(join(agents, `${before}.plist`), { force: true });
	for (let i = 0; i < 20; i++) {
		const gone = await run("launchctl", ["print", `gui/${uid}/${before}`]).then(
			() => false,
			() => true,
		);
		if (gone) break;
		await new Promise((done) => setTimeout(done, 250));
	}
	if (action === "uninstall") {
		await run("launchctl", ["bootout", `gui/${uid}/${label}`]).catch(() => {});
		await rm(plist, { force: true });
		console.log(`✓ removed ${label}`);
		return 0;
	}
	// The command that was run: npm's bin link when installed (it survives upgrades), the source file in a checkout.
	const bin = resolve(process.argv[1] ?? "");
	const logs = join(configDir(), `${role}.log`);
	const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${label}</string>
	<key>ProgramArguments</key>
	<array>${[process.execPath, bin, role, ...flags].map((a) => `<string>${xmlEscape(a)}</string>`).join("")}</array>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key><true/>
	<key>StandardOutPath</key><string>${logs}</string>
	<key>StandardErrorPath</key><string>${logs}</string>
</dict>
</plist>
`;
	await mkdir(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
	await ensureConfigDir();
	await writeFile(plist, xml);
	await run("launchctl", ["bootout", `gui/${uid}/${label}`]).catch(() => {});
	// bootout returns before the old job is gone; bootstrap fails (5, I/O error) until it is: try again for a while.
	for (let attempt = 1; ; attempt++) {
		try {
			await run("launchctl", ["bootstrap", `gui/${uid}`, plist]);
			break;
		} catch (error) {
			if (attempt >= 10) throw error;
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
	console.log(`✓ ${label} runs at login; log: ${logs}`);
	if (role === "host") console.log("  pair a Roam: pi-roam-remote-desktop pair");
	return 0;
}

function xmlEscape(text: string): string {
	return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
