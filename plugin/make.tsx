// The screen's make form: the pairing code `pi-roam-remote-desktop pair` printed on the machine. The make pairs (server's
// `making`): the machine's person confirms, and both sides show the same four words.

import { Field, Input, Stack, Text } from "@earendil-works/elanor-react";
import type { Static } from "@earendil-works/pi-roam/v1";
import { type MakeProps, useMakeState, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { TICKET_PREFIX } from "../shared/pairing.ts";
import type { ScreenInput } from "./contract.ts";
import { messages } from "./messages.ts";

export function ScreenMake({ onState, blocked }: MakeProps<Static<typeof ScreenInput>>) {
	const { t } = useMessages(messages);
	const [ticket, setTicket] = useState("");
	const trimmed = ticket.trim();
	const looksRight = trimmed.startsWith(`${TICKET_PREFIX}.`) && trimmed.split(".").length === 3;
	useMakeState(
		onState,
		() =>
			trimmed === ""
				? { kind: "missing", line: t("makeMissing") }
				: looksRight
					? { kind: "ready", input: { ticket: trimmed }, name: "Screen" }
					: { kind: "missing", line: t("makeBad") },
		[trimmed, looksRight, t],
	);
	return (
		<Stack align="stretch" data-remote-desktop-make gap="small">
			<Text>{t("makeHint")}</Text>
			<Field.Root invalid={trimmed !== "" && !looksRight}>
				<Field.Label>{t("makeTicket")}</Field.Label>
				<Input
					autoComplete="off"
					data-remote-desktop-ticket
					disabled={blocked}
					onValueChange={(next: string) => setTicket(next)}
					placeholder="remotedesktop1.…"
					spellCheck={false}
					value={ticket}
				/>
				{trimmed !== "" && !looksRight ? <Field.Error match>{t("makeBad")}</Field.Error> : null}
			</Field.Root>
		</Stack>
	);
}
