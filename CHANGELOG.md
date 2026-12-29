## [0.5.0] - 2026-12-30

Making a Screen is now: copy one command from the form, run it on the Mac, press Make.

### Added

- **Invites.** The New Screen form makes an invite and shows it inside the command for the Mac
  (`npx pi-roam-remote-desktop setup rd1-…`). The command sets the Mac up and waits; Make pairs with it. No code is
  carried back, and nothing is confirmed twice. `pair rd1-…` does the same on a Mac that's already set up. The old
  pairing code still works ("Have a pairing code instead?").
- `setup` leaves a running host of the same version alone, so open Screens stay open.

### Changed

- The pages follow the [Pi Roam plugin design guide](https://rcarmo.github.io/pi-roam-plugins/design): the host's
  semantic tokens instead of fixed colours, every text translated, labelled fields, commands shown as code with a Copy
  button, pending buttons, and the plugin's icon in the Plugins list.
- Opening a Screen no longer asks the host what it serves (it changed what was kept); "Check again" does, when the Mac
  wasn't sharing its screen.

## [0.4.0] - 2026-12-30

### Added

- `pi-roam-remote-desktop login` saves this Mac's Screen Sharing login in its Keychain, after checking it. The host
  then signs in to Screen Sharing itself, and a paired Roam opens the Screen without typing anything. `setup` offers
  it; `login --forget` undoes it; `doctor` shows whether the saved login still works. The login never leaves the Mac.
  A saved login the server refuses falls back to asking in the page.
- The Mac shows a notification when someone opens its screen (at most one a minute per viewer).

## [0.3.0] - 2026-12-30

Setup is two steps now: one command on the Mac, one plugin in Pi Roam.

### Added

- `pi-roam-remote-desktop setup` (or `npx pi-roam-remote-desktop setup`) sets up the host in one go. It checks Screen
  Sharing, opening its settings and waiting when it's off; runs the host at login; and opens a pairing.
- The plugin starts its iroh helper itself, inside Pi Roam's server. Nothing is installed or started beside Pi Roam
  any more, on macOS or Linux: no Node, no npm package, no `service install client`.
- The pairing code is copied to the clipboard when it's printed in a Mac's terminal.

### Changed

- A service installed through `npx` installs the package globally first, so it doesn't run from npm's cache.
- `doctor` no longer warns on a host that the client isn't running, and points to `setup` when Screen Sharing is off.

### Fixed

- The plugin's "helper isn't running" case was never recognised (it looked for the wrong error code).

## [0.2.1] - 2026-12-29

### Changed

- The launchd services are named `io.nesin.pi-roam-remote-desktop.host` and `.client` (were
  `dev.pi-roam-remote-desktop.*`). `service install` and `service uninstall` remove the old one.

## [0.2.0] - 2026-12-29

### Fixed

- `doctor` warned about Screen Recording on every Mac without checking. It now asks the running host to take a
  screenshot and reports what happened.

### Removed

- The Tailscale transport: the host's fixed UDP port 47100 and tailnet addresses, `--no-tailscale`,
  `--tailscale-port`, the helper's `--transport`, and the **Tailscale** badge. iroh finds the path itself (direct
  where it can, its relay where it can't); two transports side by side were more confusing than useful. Old flags are
  ignored with a note, an old `host.json`'s `tailscale` setting is dropped, and paired Screens keep working (their
  stored value moves to version 4).

## [0.1.2] - 2026-12-29

### Added

- A watcher sees the Mac's pointer move. macOS sends neither its shape nor its place, so the host reads where it is
  (a small `osascript`, only while someone watches, no permission needed) and tells the page beside the VNC stream;
  the page draws an arrow there, and keeps it in place as the picture resizes.

## [0.1.1] - 2026-12-29

### Fixed

- Watching a Mac showed nothing: macOS offers Apple's logins first, noVNC took one, and the host (which couldn't
  follow it for a watcher) dropped the connection. The host now follows Apple's account login too, and offers watchers
  only the logins it follows (a Mac account, the VNC password, None), still dropping all their input.
- No pointer over the screen: macOS never sends its cursor, so the page now draws an arrow while the server sends none.
- The login form stayed up after the connection dropped, and didn't say which password it wanted.
- `service install` over a running service could fail (`launchctl exited 5`) and leave it stopped: it now waits for
  the old one to go.

### Changed

- Faster updates over slow paths: the host keeps a screen-update request waiting at the VNC server (at most two
  updates ahead of the page), so changes stream as they happen instead of one per round trip to the page. Twice the
  update rate on a 170 ms path against macOS Screen Sharing.

## [0.1.0] - 2026-12-29

First release on npm: `npm install -g pi-roam-remote-desktop`, and `pi-roam plugin install npm:pi-roam-remote-desktop`.
The CLI ships bundled in `dist/` (Node won't run TypeScript from `node_modules`); Pi Roam is an optional peer.

### Added

- Tailscale as a second path beside iroh's: the host answers on its tailnet addresses (fixed UDP port 47100,
  `--no-tailscale`, `--tailscale-port`) and tells paired Roams; the helper's `--transport auto|iroh|tailscale` picks
  the paths (`auto`: every path, the fastest wins; `tailscale`: tailnet only, sockets bound to the tailnet addresses).
- The Screen's badge shows **Tailscale** when the path is the tailnet; `doctor` reports each machine's tailnet.
- `pair --yes` confirms a pairing without asking (for scripts and terminals with no one at them).

### Changed

- Needs Node 26 (the current LTS, as Pi Roam does): `engines`, `.nvmrc`, `@types/node` 26, and the CLI and `doctor`
  say so on older Node. Pi Roam's dev packages come from npm.
- The Screen refreshes the host's info when opened (its modes and tailnet addresses).
- `capture` screenshots are scaled to `width` (default 1280) on the host.

### Removed

- screen-relay mode (H.264 over WebCodecs): VNC through macOS Screen Sharing is the one mode, with nothing extra to
  install on the host. `--modes` is gone; `host.json` files listing `screen-relay` read as VNC only.
- The agents' `click`, `type`, `key` and `scroll` tools and the host's `input` call: agents only `capture` for now.
- The Screen's stored host info is version 3 (versions 1 and 2 read with screen-relay dropped from their modes).

### Fixed

- The VNC viewer crashed in Pi Roam ("default is not a constructor"): noVNC's CommonJS class is now resolved at load.

## [0.1.0]

### Added

- `pi-roam-remote-desktop host`, `client`, `pair`, `list`, `revoke`, `doctor`, `service install|uninstall`, `fake-vnc`.
- Pairing over iroh: single-use codes, an HMAC proof bound to both endpoint ids, the host's confirmation, four
  matching words.
- VNC mode (noVNC) with host-enforced watch-only; screen-relay mode (H.264 over WebCodecs) with per-channel grants.
- The `pi-roam-remote-desktop` plugin: the Screen kind (Watch and Control ticks), the live socket route, the page, and the
  agents' `capture`, `click`, `type`, `key`, `scroll` tools.
