# Remote Desktop

See and control your machines from Pi Roam: a **Screen** is a Mac mini (or any machine running
`pi-roam-remote-desktop host`) paired with this Roam over [iroh](https://iroh.computer): end-to-end encrypted QUIC,
hole-punched where it can be, relayed where it can't, no port forwarding and no account.

## The kind

`pi-roam-remote-desktop.screen`. Made from the pairing code `pi-roam-remote-desktop pair` prints on the machine; the make pairs
(the machine's person confirms, both sides show the same four words).

| Tick | Rung | Gives |
| --- | --- | --- |
| Watch | Viewer | the live view (watch-only channel), `capture`, the path, `refresh` |
| Control | Editor | Watch, plus a channel that drives the machine |

The host enforces the same split: a watcher's input is dropped there, not just in the page.

## How it shows the screen

VNC through noVNC: the host's own VNC server (macOS Screen Sharing), loopback only. Watching filters the RFB stream
so no input message reaches the server.

## Agents' tools

`capture` (Watch): a screenshot, at most `width` pixels wide (default 1280). Agents look; they don't click or type.

## Architecture

The page's socket goes to this plugin's route (`/x/pi-roam-remote-desktop/live/<thing>/<nonce>`, a single-use address signed
in as the calling person), which bridges to the iroh helper holding this Roam's iroh identity. The plugin starts that helper inside Pi Roam's
server (`helper.ts`; iroh is a `chord.external` package), and reaches it over a Unix socket. See the repository's README for setup.
