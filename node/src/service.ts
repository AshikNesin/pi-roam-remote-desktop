// `pi-roam-remote-desktop service install|uninstall host|client`: runs the host or the client at login, as a launchd
// agent of the person signed in (macOS only).

import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { configDir, ensureConfigDir } from "./config.ts";
import { run } from "./exec.ts";
import { VERSION } from "./version.ts";

export type ServiceRole = "host" | "client";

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
	if (action === "install") {
		const { label, logs } = await installService(role, flags);
		console.log(`✓ ${label} runs at login; log: ${logs}`);
		if (role === "host") console.log("  pair a Roam: pi-roam-remote-desktop pair");
		return 0;
	}
	const { label, plist, uid } = await removeOldLabel(role);
	await run("launchctl", ["bootout", `gui/${uid}/${label}`]).catch(() => {});
	await rm(plist, { force: true });
	console.log(`✓ removed ${label}`);
	return 0;
}

/** The role's launchd names, after the service of the old label (up to 0.2.0) is gone. */
async function removeOldLabel(role: ServiceRole): Promise<{ label: string; plist: string; uid: string }> {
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
	return { label, plist, uid };
}

/** Whether the role's launchd agent is there (it runs at login). */
export async function serviceInstalled(role: ServiceRole): Promise<boolean> {
	const plist = join(homedir(), "Library", "LaunchAgents", `io.nesin.pi-roam-remote-desktop.${role}.plist`);
	return access(plist).then(
		() => true,
		() => false,
	);
}

/** Writes the role's launchd agent and (re)starts it: it runs now and at every login. */
export async function installService(
	role: ServiceRole,
	flags: readonly string[] = [],
): Promise<{ label: string; logs: string }> {
	const { label, plist, uid } = await removeOldLabel(role);
	const bin = await lastingBin();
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
	return { label, logs };
}

/**
 * The command a service runs: the one that was run (npm's bin link when installed, which survives upgrades; the
 * source file in a checkout). Run through `npx` it's in npm's cache, which npm may clear: the package is installed
 * for good first, and that copy is the one the service runs.
 */
export async function lastingBin(ran: string = process.argv[1] ?? ""): Promise<string> {
	const bin = resolve(ran);
	if (!bin.includes(`${sep}_npx${sep}`)) return bin;
	const spec = process.env.PI_ROAM_REMOTE_DESKTOP_PACKAGE ?? `pi-roam-remote-desktop@${VERSION}`;
	console.log(`  installing ${spec} (npm install -g), so the service outlives npx's cache…`);
	try {
		await run("npm", ["install", "-g", spec], { timeoutMs: 300_000 });
		return join((await run("npm", ["prefix", "-g"])).trim(), "bin", "pi-roam-remote-desktop");
	} catch (error) {
		throw new Error(
			`npm couldn't install it: ${(error as Error).message.trim().split("\n").at(-1)}\n` +
				"install it yourself, then run setup again: npm install -g pi-roam-remote-desktop && pi-roam-remote-desktop setup",
		);
	}
}

function xmlEscape(text: string): string {
	return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
