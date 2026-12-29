# Pi Roam Remote Desktop

See and control your Mac mini (or any machine) from [Pi Roam](https://pi.dev/roam), peer to peer over
[iroh](https://iroh.computer). It uses the Screen Sharing the Mac already has, so there's no new screen server to install.

![A Screen in Pi Roam, live and watching](https://raw.githubusercontent.com/AshikNesin/pi-roam-remote-desktop/main/docs/screenshots/live-watching.png)

- **One command to set up.** Pi Roam gives you a command, you run it on the Mac, and the Screen opens.
- **No port forwarding, VPN or account.** iroh connects the two machines directly where it can, and through a relay
  where it can't. The relay can't read anything: the connection is end-to-end encrypted either way.
- **Keys instead of passwords.** Each side has its own key, and the host only lets in Roams it has paired with.
- **Watch and control are separate permissions.** Viewers watch and Editors control. The host drops a viewer's
  keyboard and mouse input itself, so it's not just the page enforcing it.
- **Agents can look.** A `capture` tool gives Pi's agents a screenshot of the machine.

## Quick start

Add the plugin, then one command on the Mac.

### 1. Add the plugin to Pi Roam

Open **Plugins → Add plugin** and enter `npm:pi-roam-remote-desktop`. Or, in a terminal:
`pi-roam plugin install npm:pi-roam-remote-desktop`.

There's nothing else to install or start beside Pi Roam, on macOS or Linux: the plugin brings iroh with it.

### 2. Make a Screen

Choose **More to make (+) → New thing… → Screen**. The form shows one command, made for this Screen:

![The New Screen form, with the command to run on the Mac](https://raw.githubusercontent.com/AshikNesin/pi-roam-remote-desktop/main/docs/screenshots/pair.png)

1. Copy it and run it in Terminal on the Mac you want to see.
2. When it says it's waiting for Pi Roam, press **Make**. The Screen opens.

```text
1/4  Screen Sharing
     ✓ on (RFB 003.889 at 127.0.0.1:5900)
2/4  Sign-in
     ✓ saved: the host signs in as ann (Screens open without a password)
3/4  Host service
     ✓ already running, and starts at login
4/4  Pair with Pi Roam
Waiting for Pi Roam: press Make there now. (Ctrl+C to stop)
✓ paired with Pi Roam on my-server
```

There's no code to carry back and nothing to confirm: running the command on the Mac is the confirmation.

The command needs [Node](https://nodejs.org) 26 (the current LTS) on the Mac: `brew install node` or `nvm install 26`.
The first time, it also:

- checks Screen Sharing, and opens its settings and waits if it's off;
- offers to save this Mac's login, so Screens open without typing it (press Enter to skip);
- runs the host now and at every login.

On a Mac that's already set up it only pairs, and leaves open Screens alone.

### 3. Watch, or take control

A Screen opens watching, with the Mac's pointer shown on it. If you didn't save the Mac's login, it asks for one
first. The badge shows whether the path is **Direct** or **Relayed**, and its round-trip time. **Take control** to
drive it (this needs Editor access):

![Controlling the Mac from Pi Roam](https://raw.githubusercontent.com/AshikNesin/pi-roam-remote-desktop/main/docs/screenshots/live-controlling.png)

> **Try it without Screen Sharing.** `npx pi-roam-remote-desktop host --fake-vnc --pair` serves a moving
> test pattern instead of a real screen, which is what the screenshots here show. Paste the code it prints under
> **Have a pairing code instead?**

## Opening a Screen without a password

macOS Screen Sharing asks every viewer for a Mac account. Save that login once on the Mac (setup offers to, or run
`pi-roam-remote-desktop login`), and the host signs in itself: a paired Roam opens the Screen with nothing to type.

- The login is checked, then kept in the Mac's Keychain. It's used on the Mac only, on loopback, and is never sent
  to Pi Roam or the browser.
- Pairing is then the only gate: whoever may open the Screen in Pi Roam needs no password. Viewers still only
  watch, and the Mac shows a notification whenever someone opens its screen.
- A locked Mac stays locked: you unlock it in the Screen as you would at its keyboard.
- If the saved login stops working (a changed password), the page asks for one again, and `doctor` says so.
- It needs a Mac account's name and password. Screen Sharing's separate VNC password can't be saved.
- Undo it with `pi-roam-remote-desktop login --forget`. Cut one Roam off with `revoke`.

## Commands

| Command | What it does |
| --- | --- |
| `setup [rd1-…] [--no-pair] [--fake-vnc]` | Set up the host in one go: Screen Sharing, the login, the service, and pairing (with the invite from the New Screen form, or a code to paste there) |
| `host [--pair] [--fake-vnc] [--no-relay]` | Run the host in a terminal |
| `pair [rd1-…] [--ttl 5m]` | Pair the running host: with an invite from the New Screen form, or by printing a code to paste there |
| `login [--forget] [--status]` | Save (or forget) this Mac's login, so Screens open without typing it |
| `list` / `revoke <id>` | List the paired Roams, or cut one off immediately |
| `client [--no-relay]` | Run the iroh helper on its own (not needed: the plugin starts one inside Pi Roam) |
| `service install\|uninstall host\|client` | Run the host or the client at login (launchd) |
| `doctor` | Show what works, what doesn't, and how to fix it |

## Security

- **Each side's key** lives in the macOS Keychain (or a 0600 file with `PI_ROAM_REMOTE_DESKTOP_KEYSTORE=file`). The
  host refuses any endpoint that isn't in its allowlist (`~/.config/pi-roam-remote-desktop/host.json`) before it opens
  a single stream.
- **Invites** (the `rd1-…` in the New Screen form's command) work once, for 10 minutes after the command is run.
  Pi Roam's page makes one; both sides derive the same temporary iroh endpoint from it and meet there; the Roam
  proves it holds the invite, bound to its own key. Whoever runs the command on the Mac accepted the pairing, so treat
  the command like a key until you've used it.
- **Pairing codes** (`pair` with no invite) work once and expire after 5 minutes. The Roam proves it has the
  code's secret, the person at the Mac confirms, and the four words let both sides check that nobody was in the middle.
- **Watch means watch.** The host reads a viewer's VNC stream and drops every input message. It refuses viewers whose
  login it can't follow, rather than let their input through.
- **VNC stays on loopback.** The host only connects to `127.0.0.1`. A login typed in the page is never stored, and
  travels inside the iroh connection. A login saved with `login` stays in the Mac's Keychain and never travels.
- **Live sockets** need a single-use sign-in token and a nonce that expires after a minute.
- **Revoking is immediate:** run `pi-roam-remote-desktop revoke <id>` on the Mac (`list` shows the ids). Deleting a
  Screen in Pi Roam doesn't unpair it: revoke it on the Mac too.

## Develop

```sh
git clone https://github.com/AshikNesin/pi-roam-remote-desktop.git && cd pi-roam-remote-desktop
nvm install         # Node 26, from .nvmrc
npm install         # dev dependencies too: Pi Roam's types and test kit
pi-roam plugin install .   # run the plugin from this checkout
npm test            # Node tests (incl. end to end over real iroh) and the plugin's tests
npm run check       # tsc, Biome and Pi Roam's plugin check
node node/bin/pi-roam-remote-desktop.js --help   # the CLI from source (npm's build bundles it into dist/)
```

| Where | What |
| --- | --- |
| `shared/` | The wire format: frames, protocol, pairing codes and invites |
| `node/src/host.ts`, `client.ts` | The host and the client helper (the only processes that use iroh) |
| `node/src/setup.ts`, `login.ts`, `doctor.ts` | The commands a person runs on the Mac |
| `node/src/backends/` | VNC: the watch filter, update pacing, and the host's own sign-in |
| `node/src/fake-vnc.ts` | A fake VNC server (a moving test pattern) for tests and demos |
| `plugin/` | The Pi Roam plugin: the Screen kind, the live socket route, the noVNC page, the `capture` tool |

Pi Roam bundles a plugin's dependencies, and iroh is a native add-on that can't be bundled. So `package.json` lists it
under `chord.external`, and the plugin's server loads it from `node_modules` and runs the iroh helper in-process
(`plugin/helper.ts`). The plugin still reaches the helper over a Unix socket, so `pi-roam-remote-desktop client` can
stand in for it.

## If something doesn't work

Run `pi-roam-remote-desktop doctor` on the Mac first: it checks Screen Sharing, the saved login, screenshots and the
network, and says how to fix what's wrong.

- **Make fails, saying the machine isn't waiting:** run the form's command on the Mac, wait for "Waiting for Pi Roam",
  then press Make again. Closing the form makes a new command.
- **Agents' `capture` fails:** allow Screen Recording for the program that runs the host (System Settings → Privacy &
  Security → Screen & System Audio Recording), then restart the host.
- **The host's log** is `~/.config/pi-roam-remote-desktop/host.log`.

## Known limits

- Agents can take screenshots but can't click or type. A person takes control in the live view.
- `capture` uses macOS's `screencapture`. Other hosts show the live view but not screenshots.
- VNC sends changed rectangles, not video. It's smooth over a direct path, but slower through a relay or on
  big screens.
- Taking away someone's Control ends their next session, not the one already open.
- `setup` and `service` are for macOS. Elsewhere, run `host --pair` yourself beside a VNC server on `127.0.0.1:5900`.
- There's no signed app yet: the host runs on Node.

## Update

On the Mac you see (this restarts the host on the new version):

```sh
npx pi-roam-remote-desktop@latest setup --no-pair
```

In Pi Roam: **Plugins → Update**, or `pi-roam plugin update npm:pi-roam-remote-desktop`.

## License

[Apache-2.0](LICENSE)
