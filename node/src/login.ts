// `pi-roam-remote-desktop login`: saves this Mac's Screen Sharing login on this Mac, so the host signs in itself and
// paired Roams open the screen without typing it. The login is checked against the VNC server before it's kept, goes
// in the Keychain (secrets.ts), and never leaves this machine.

import { connect } from "node:net";
import { userInfo } from "node:os";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import {
	forgetScreenLogin,
	LoginError,
	readScreenLogin,
	type ScreenLogin,
	signIn,
	writeScreenLogin,
} from "./backends/rfb-login.ts";
import { readHostConfig } from "./config.ts";

/** What saving a login means, said wherever one is asked for. */
export const LOGIN_NOTE =
	"It stays in this Mac's Keychain and is never sent to Pi Roam. With it saved, whoever may open this Screen\n" +
	"in Pi Roam needs no password: unpair a Roam with `revoke`, or undo this with `login --forget`.";

export async function login(args: string[]): Promise<number> {
	const { values } = parseArgs({
		args,
		options: {
			forget: { type: "boolean", default: false },
			status: { type: "boolean", default: false },
			user: { type: "string" },
		},
	});
	if (values.forget) {
		await forgetScreenLogin();
		console.log("✓ forgotten: viewers type the login themselves again");
		return 0;
	}
	if (values.status) {
		const saved = await checkSavedLogin();
		console.log(saved.detail);
		return saved.state === "refused" ? 1 : 0;
	}
	console.log(`Save this Mac's Screen Sharing login, so Screens open without typing it.\n${LOGIN_NOTE}\n`);
	const saved = await askAndSaveLogin(values.user);
	return saved ? 0 : 1;
}

/**
 * Asks for the login (the password hidden), checks it against the VNC server and saves it. An empty password
 * skips; a wrong one is asked again, three times in all. Answers whether one was saved.
 */
export async function askAndSaveLogin(user?: string, indent = ""): Promise<boolean> {
	const say = (text: string) => console.log(indent + text.replaceAll("\n", `\n${indent}`));
	const fallback = userInfo().username;
	const username = user ?? ((await ask(`${indent}Mac user [${fallback}]: `)).trim() || fallback);
	for (let attempt = 1; attempt <= 3; attempt++) {
		const password = await ask(`${indent}Password for ${username} (Enter to skip): `, true);
		if (password === "") {
			say("skipped: viewers type the login themselves");
			return false;
		}
		const problem = await tryLogin({ username, password });
		if (problem === undefined) {
			await writeScreenLogin({ username, password });
			say(`✓ saved: the host signs in as ${username}`);
			return true;
		}
		say(`✗ ${problem.message}`);
		if (!problem.wrong) return false;
	}
	return false;
}

/** The saved login, tried against the VNC server. */
export async function checkSavedLogin(): Promise<{ state: "none" | "ok" | "refused" | "unknown"; detail: string }> {
	const saved = await readScreenLogin();
	if (saved === undefined) {
		return {
			state: "none",
			detail: "not saved: viewers type this Mac's login (save it: pi-roam-remote-desktop login)",
		};
	}
	const problem = await tryLogin(saved);
	if (problem === undefined) return { state: "ok", detail: `saved: the host signs in as ${saved.username}` };
	if (problem.wrong) {
		return {
			state: "refused",
			detail: `saved for ${saved.username}, but the server refuses it (save it again: pi-roam-remote-desktop login)`,
		};
	}
	return { state: "unknown", detail: `saved for ${saved.username}; not checked: ${problem.message}` };
}

/** Why the VNC server doesn't take `candidate`, or undefined when it does. */
async function tryLogin(candidate: ScreenLogin): Promise<LoginError | undefined> {
	const { rfb } = (await readHostConfig()).backend;
	const socket = connect(rfb.port, rfb.host);
	try {
		await new Promise<void>((resolve, reject) => {
			socket.once("connect", resolve);
			socket.once("error", (error) => reject(new LoginError(`the VNC server isn't reachable: ${error.message}`)));
		});
		await signIn(socket, candidate);
		return undefined;
	} catch (error) {
		return error instanceof LoginError ? error : new LoginError((error as Error).message);
	} finally {
		socket.destroy();
	}
}

/** A line from the terminal; `hidden` shows nothing of what's typed. Piped input is read as it is. */
function ask(question: string, hidden = false): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY === true });
	return new Promise((resolve) => {
		rl.question(question, (answer) => {
			rl.close();
			if (hidden && process.stdin.isTTY) process.stdout.write("\n");
			resolve(answer);
		});
		// After the question is written: from here on nothing typed is echoed.
		if (hidden) (rl as unknown as { _writeToOutput: (text: string) => void })._writeToOutput = () => {};
	});
}
