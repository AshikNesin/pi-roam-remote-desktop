// The remote desktop plugin on the page: the screen kind's title and icon, its live view, its make form, its texts.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { ComputerIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { ScreenKind, ScreenView } from "./contract.ts";
import { ScreenMake } from "./make.tsx";
import { messages } from "./messages.ts";
import { SCREEN_READ, ScreenScreen } from "./screen-view.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, ScreenKind, {
		title: messages.message("kindTitle"),
		icon: ComputerIcon,
		views: [
			{
				id: ScreenView,
				title: messages.message("view"),
				area: "main",
				component: ScreenScreen,
				read: SCREEN_READ,
				keepMounted: true,
			},
		],
		make: { component: ScreenMake },
	});
	self.contribute(Translations, messages.translations);
});
