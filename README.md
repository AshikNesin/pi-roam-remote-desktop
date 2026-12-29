# Pi Roam Remote Desktop

See and control your Mac mini (or any machine) from [Pi Roam](https://pi.dev/roam), peer to peer over
[iroh](https://iroh.computer). It uses the Screen Sharing the Mac already has, so there's no new screen server to install.

![A Screen in Pi Roam, live and watching](https://raw.githubusercontent.com/AshikNesin/pi-roam-remote-desktop/main/docs/screenshots/live-watching.png)

- **No port forwarding, VPN or account.** iroh connects the two machines directly where it can, and through a relay
  where it can't. The relay can't read anything: the connection is end-to-end encrypted either way.
- **Uses Tailscale if you have it.** It's the same connection, keys and allowlist, sent over your tailnet.
- **Keys instead of passwords.** Each side has its own key, and the host only lets in Roams it has paired with.
- **Watch and control are separate permissions.** Viewers watch and Editors control. The host drops a viewer's
  keyboard and mouse input itself, so it's not just the page enforcing it.
- **Agents can look.** A `capture` tool gives Pi's agents a screenshot of the machine.

## Quick start

You need:

- [Pi Roam](https://pi.dev/roam) on the machine you'll view from.
- [Node](https://nodejs.org) 26 (the current LTS) on both machines, for example `brew install node` or `nvm install 26`.
- On the machine you want to see (the host), macOS with Screen Sharing.

### 1. Install, on both machines

```sh
npm install -g pi-roam-remote-desktop
```

### 2. Set up the host (the Mac you want to see)

1. Turn on **System Settings → General → Sharing → Screen Sharing**. To give some Roams watch-only access, open its ⓘ
   and turn on *VNC viewers may control screen with password*.
2. Check that everything's ready:

   ```sh
   pi-roam-remote-desktop doctor
   ```

3. Start the host at login, then open a pairing:

   ```sh
   pi-roam-remote-desktop service install host
   pi-roam-remote-desktop pair
   ```

   `pair` prints a single-use code, valid for 5 minutes.

### 3. Set up the client (the machine running Pi Roam)

```sh
pi-roam-remote-desktop service install client
pi-roam plugin install npm:pi-roam-remote-desktop
```

The client is a small helper that holds this machine's iroh key. Pi Roam talks to it over a local socket.

### 4. Pair

In Pi Roam, choose **More to make (+) → New thing… → Screen** and paste the code.

![Pasting the pairing code into a new Screen](https://raw.githubusercontent.com/AshikNesin/pi-roam-remote-desktop/main/docs/screenshots/pair.png)

The host asks you to confirm, and both sides show the same four words. Check that they match, and the screen opens
live. **Take control** to drive it (this needs Editor access):

![Controlling the Mac from Pi Roam](https://raw.githubusercontent.com/AshikNesin/pi-roam-remote-desktop/main/docs/screenshots/live-controlling.png)

> **Try it without a Mac.** `pi-roam-remote-desktop host --fake-vnc --pair` serves a moving test pattern instead of a
> real screen, which is what the screenshots above show.

## Commands

| Command | What it does |
| --- | --- |
| `host [--pair] [--fake-vnc] [--no-relay] [--no-tailscale]` | Run the host in a terminal |
| `pair [--ttl 5m]` | Open a pairing on the running host |
| `list` / `revoke <id>` | List the paired Roams, or cut one off immediately |
| `client [--transport auto\|iroh\|tailscale]` | Run the helper beside Pi Roam in a terminal |
| `service install\|uninstall host\|client` | Run the host or the client at login (launchd) |
| `doctor` | Show what works, what doesn't, and how to fix it |

## iroh and Tailscale

Both machines only need iroh, and Tailscale is used when it's there. The connection is the same either way: iroh's
encrypted QUIC, tied to the same keys and checked against the same allowlist. A tailnet device that isn't paired is
refused like any other.

- **The host** also listens on its Tailscale addresses, at UDP port 47100. Turn that off with `--no-tailscale`, or
  change the port with `--tailscale-port N`.
- **The client** picks the path with `--transport` (or `PI_ROAM_REMOTE_DESKTOP_TRANSPORT`):
  - `auto` (default): every path iroh knows, plus the tailnet. It keeps whichever is fastest.
  - `iroh`: iroh only, never the tailnet.
  - `tailscale`: the tailnet only. There are no relays, and traffic can't leave any other way.
- The Screen's badge shows the path in use (**Direct**, **Tailscale** or **Relayed**) and the round-trip time.

## Security

- **Each side's key** lives in the macOS Keychain (or a 0600 file with `PI_ROAM_REMOTE_DESKTOP_KEYSTORE=file`). The
  host refuses any endpoint that isn't in its allowlist (`~/.config/pi-roam-remote-desktop/host.json`) before it opens
  a single stream.
- **Pairing codes** work once and expire after 5 minutes. The Roam proves it has the code's secret, the host's person
  confirms, and the four words let both sides check that nobody was in the middle.
- **Watch means watch.** The host reads a viewer's VNC stream and drops every input message. It refuses viewers whose
  login it can't follow, rather than let their input through.
- **VNC stays on loopback.** The host only connects to `127.0.0.1`. You type the VNC password in the page; it's never
  stored, and it travels inside the iroh connection.
- **Live sockets** need a single-use sign-in token and a nonce that expires after a minute.
- **Revoking is immediate:** `pi-roam-remote-desktop revoke <id>`, or delete the Screen.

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
| `shared/` | The wire format: frames, protocol, pairing, tailnet addresses |
| `node/src/host.ts`, `client.ts` | The host and the client helper (the only processes that use iroh) |
| `node/src/backends/rfb.ts` | VNC, including the watch filter |
| `node/src/fake-vnc.ts` | A fake VNC server (a moving test pattern) for tests and demos |
| `plugin/` | The Pi Roam plugin: the Screen kind, the live socket route, the noVNC page, the `capture` tool |

Pi Roam bundles plugins with esbuild, so a plugin can't load iroh's native add-on. That's why iroh lives in the client
helper, and the plugin reaches it over a Unix socket.

## Known limits

- Agents can take screenshots but can't click or type. A person takes control in the live view.
- `capture` uses macOS's `screencapture`. Other hosts show the live view but not screenshots.
- VNC sends changed rectangles, not video. It's smooth over a direct or tailnet path, but slower through a relay or on
  big screens.
- Taking away someone's Control ends their next session, not the one already open.
- There's no signed app yet: the host runs on Node.

## Update

```sh
npm install -g pi-roam-remote-desktop@latest
pi-roam-remote-desktop service install host     # or client: restarts the service on the new version
pi-roam plugin update npm:pi-roam-remote-desktop
```

## License

[Apache-2.0](LICENSE)
