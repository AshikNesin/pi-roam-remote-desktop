// The screen's make form. It makes an invite and shows it inside the one command to run on the machine: that command
// sets the machine up and waits, and Create pairs with it (server's `making`). Nothing is carried back by hand.
// A machine already set up may print a pairing code instead (`pi-roam-remote-desktop pair`): the form takes that too.

import { Button, CodeSnippet, Collapsible, CopyButton, Field, Input, Stack, Text } from "@earendil-works/elanor-react";
import type { Static } from "@earendil-works/pi-roam/v1";
import { type MakeProps, useMakeState, useMessages } from "@earendil-works/pi-roam/v1/web";
import { useState } from "react";
import { newInvite } from "../shared/invite.ts";
import { TICKET_PREFIX } from "../shared/pairing.ts";
import type { ScreenInput } from "./contract.ts";
import { messages } from "./messages.ts";

/** The command for the machine, with this form's invite. */
export function setupCommand(invite: string): string {
	return `npx pi-roam-remote-desktop setup ${invite}`;
}

export function ScreenMake({ onState, blocked }: MakeProps<Static<typeof ScreenInput>>) {
	const { t } = useMessages(messages);
	// One invite per opening of the form: it works once, for the machine that runs the command.
	const [invite] = useState(newInvite);
	const [ticket, setTicket] = useState("");
	const trimmed = ticket.trim();
	const looksRight = trimmed.startsWith(`${TICKET_PREFIX}.`) && trimmed.split(".").length === 3;
	useMakeState(
		onState,
		() =>
			trimmed === ""
				? { kind: "ready", input: { invite }, name: "Screen" }
				: looksRight
					? { kind: "ready", input: { ticket: trimmed }, name: "Screen" }
					: { kind: "missing", line: t("makeBad") },
		[trimmed, looksRight, invite, t],
	);
	const command = setupCommand(invite);
	return (
		<Stack align="stretch" data-remote-desktop-make gap="medium" style={FORM}>
			<Stack align="stretch" gap="small">
				<Text>{t("makeStepRun")}</Text>
				<Stack align="center" direction="row" gap="small">
					<CodeSnippet data-remote-desktop-command data-selectable style={{ flex: 1, minWidth: 0 }} variant="line">
						{command}
					</CodeSnippet>
					<CopyButton value={command}>{t("makeCopy")}</CopyButton>
				</Stack>
				<Text>{t("makeStepCreate")}</Text>
				<Text style={SUPPORTING}>{t("makeNote")}</Text>
			</Stack>
			<Collapsible.Root>
				{/* Elanor's Collapsible brings no look of its own: the trigger is drawn as a quiet button. */}
				<Collapsible.Trigger render={<Button density="compact" hierarchy="tertiary" />}>
					{t("makeHaveCode")}
				</Collapsible.Trigger>
				<Collapsible.Panel style={PANEL}>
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
						<Field.Description>{t("makeTicketHint")}</Field.Description>
						{trimmed !== "" && !looksRight ? <Field.Error match>{t("makeBad")}</Field.Error> : null}
					</Field.Root>
				</Collapsible.Panel>
			</Collapsible.Root>
		</Stack>
	);
}

// The sheet's body ends where the form does, right above its footer: room is left below the last control.
const FORM = { paddingBottom: "var(--semantic-dimension-space-gap-large)" } as const;
const PANEL = { paddingTop: "var(--semantic-dimension-space-gap-small)" } as const;
const SUPPORTING = { color: "var(--semantic-color-text-secondary)" } as const;
