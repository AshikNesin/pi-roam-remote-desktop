// The screen kind's tool for the agents: `capture`, a screenshot (with Watch). Agents look; they don't drive the machine
// (no click or type tools for now): a person takes control in the live view.

import { defineFacet, type IdOf, int, obj, opt, str } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { defineTool, getThingWith, thingTools } from "@earendil-works/pi-roam/v1/worker/harness";
import { ScreenKind } from "./contract.ts";

const ScreenId = str<IdOf<typeof ScreenKind>>();

const SCREEN_FROM = "`screen` from the things tool";

export default defineFacet((_host, self) => {
	thingTools(self, ScreenKind, {
		description: "Remote Desktop: a paired machine's screen. capture shows it to you.",
		instructions: INSTRUCTIONS,
		tools: () => [capture()],
	});
});

const INSTRUCTIONS = [
	"A screen is a real machine's display (a Mac mini, say), paired with this Roam. capture shows you what is on it now.",
	"You can look but not act: there are no click or type tools. Describe what you see and what a person should do; " +
		"they take control in the screen's live view.",
	"Screens can show private things (mail, messages, passwords being typed): mention only what the task needs.",
].join("\n");

function capture() {
	return defineTool({
		name: "capture",
		description:
			`Takes a screenshot of a screen (${SCREEN_FROM}) now, at most \`width\` pixels wide (default 1280). ` +
			"Answers the picture.",
		parameters: obj({ screen: ScreenId, width: opt(int({ min: 64, max: 4096 })) }),
		structuredOutputSchema: obj({ mimeType: str(), bytes: int() }),
		replay: "safe",
		execute: async ({ screen, width }, _api, context) => {
			const shot = await chord(
				async (ctx) => (await getThingWith(ScreenKind, screen, "watch", ctx)).capture({ width }, ctx),
				context,
			);
			const image = { type: "image" as const, data: shot.data, mimeType: shot.mimeType };
			const json = { mimeType: shot.mimeType, bytes: Math.floor((shot.data.length * 3) / 4) };
			return {
				output: [image, { type: "text" as const, text: JSON.stringify(json) }],
				structuredOutput: json,
			};
		},
	});
}
