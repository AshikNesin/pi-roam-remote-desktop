#!/usr/bin/env node
// Node 23.6+ runs the TypeScript sources directly (type stripping); nothing to build.
import { main } from "../src/cli.ts";

main(process.argv.slice(2)).then(
	(code) => process.exit(code),
	(error) => {
		console.error(`pi-roam-remote-desktop: ${error instanceof Error ? error.message : String(error)}`);
		process.exit(1);
	},
);
