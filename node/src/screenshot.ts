// A screenshot of this machine, for agents' `capture`: macOS's `screencapture` (which needs Screen Recording for the
// program that runs the host), scaled down with `sips`.

import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackendError } from "./backends/types.ts";
import { run } from "./exec.ts";

export type ShotFormat = "png" | "jpeg";
export type Shot = { readonly bytes: Uint8Array; readonly mime: string };
/** Takes a screenshot at most `width` pixels wide. */
export type Screenshooter = (format: ShotFormat, width: number) => Promise<Shot>;

/** A screenshot's width when the caller names none: enough to read, small enough for an agent. */
const DEFAULT_WIDTH = 1280;

/** The width to take for the one asked: the default, within 64 to 4096. */
export function shotWidth(asked: number | undefined): number {
	return Math.max(64, Math.min(4096, Math.trunc(asked ?? DEFAULT_WIDTH)));
}

/** This machine's screenshooter. */
export const systemScreenshot: Screenshooter = async (format, width) => {
	if (process.platform !== "darwin") {
		throw new BackendError("unsupported", "screenshots work on macOS hosts only for now");
	}
	const type = format === "jpeg" ? "jpg" : "png";
	const file = join(tmpdir(), `pi-roam-remote-desktop-${process.pid}-${Date.now()}.${type}`);
	const tool = (command: string, args: readonly string[]) =>
		run(command, args, { timeoutMs: 10_000 }).catch((error: Error) => {
			throw new BackendError("unavailable", error.message);
		});
	try {
		await tool("screencapture", ["-x", "-t", type, file]);
		const now = Number(/pixelWidth:\s*(\d+)/.exec(await tool("sips", ["-g", "pixelWidth", file]))?.[1]);
		if (Number.isFinite(now) && now > width) await tool("sips", ["--resampleWidth", String(width), file]);
		return { bytes: new Uint8Array(await readFile(file)), mime: format === "jpeg" ? "image/jpeg" : "image/png" };
	} finally {
		await rm(file, { force: true });
	}
};
