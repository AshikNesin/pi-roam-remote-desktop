// Running another program (security, screencapture, sips, launchctl): one helper for all of them.

import { spawn } from "node:child_process";

export type RunOptions = {
	/** Written to the program's stdin (a secret goes here, never on the command line, where `ps` shows it). */
	readonly stdin?: string;
	/** Kills the program after this long; default: no limit. */
	readonly timeoutMs?: number;
};

/** Runs `command`; answers its stdout, rejects on a non-zero exit (with its stderr), a signal or a timeout. */
export function run(command: string, args: readonly string[], options: RunOptions = {}): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"] });
		let out = "";
		let err = "";
		let timedOut = false;
		const timer =
			options.timeoutMs === undefined
				? undefined
				: setTimeout(() => {
						timedOut = true;
						child.kill();
					}, options.timeoutMs);
		child.stdout.on("data", (d) => {
			out += d;
		});
		child.stderr.on("data", (d) => {
			err += d;
		});
		child.on("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve(out);
			else if (timedOut) reject(new Error(`${command} took longer than ${options.timeoutMs} ms`));
			else reject(new Error(`${command} exited ${code}${err.trim() === "" ? "" : `: ${err.trim()}`}`));
		});
		child.stdin.on("error", () => {});
		child.stdin.end(options.stdin ?? "");
	});
}
