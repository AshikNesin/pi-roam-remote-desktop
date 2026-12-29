#!/usr/bin/env node
// Node 26 (the current LTS, and what Pi Roam runs on) runs the TypeScript sources directly; nothing to build.
const major = Number(process.versions.node.split(".")[0]);
if (major < 26) {
	console.error(`pi-roam-remote-desktop needs Node 26 or newer (this is ${process.version}): https://nodejs.org`);
	process.exit(1);
}
const { main } = await import("../src/cli.ts");

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(error) => {
		console.error(`pi-roam-remote-desktop: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	},
);
