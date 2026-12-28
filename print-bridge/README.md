# Nivas Print Bridge

A tiny background app that lets the Nivas web app print to **network thermal
printers** on the hotel's local network: kitchen tickets, bills, charging
slips and PIN slips.

The web app (in the browser) can't open a raw socket to a `192.168.x.x` printer.
The bridge runs on a PC on the same network and prints over ESC/POS
(`node-thermal-printer`):

```
Any device (phone/web/API)  -->  Nivas backend  (print_jobs)
Bridge  --HTTPS poll (x-print-key)-->  backend  --TCP :9100-->  Printer
```

The backend keeps each job, this program fetches it, prints it on the right
printer and reports back. A printer that is off or out of paper only delays its
own prints. (Web apps from before 2.11 also talk to the bridge over a WebSocket
on this computer, see *Protocol*.)

Connect it once: in Nivas open **Settings, Printers**, copy the
**connection code** under **Computer that prints**, and paste it into the window
that opens on the first start. The code is `https://your-nivas#pbk_...`: where
Nivas is, and the key of the hotel.

## What it does

- **Printing** (click the tray icon): whether Nivas answers, each printer with
  what it prints, its state (ready, printing, out of paper, cover open, not
  answering) and a test page, what is on its way, and what was printed last.
- **Printed**: a copy of each print, only while *Keep a copy of each print* is on.
  The PIN of a guest is never kept.
- **Settings**: the connection, the name of this computer, starting with it,
  updates, practice printers (they print on the screen instead of paper) and the log.
- The tray icon has a red dot while something keeps it from printing. Trouble that
  lasts 25 seconds is told once beside the clock.
- Starts quietly with the computer (`--at-login`) and goes on when its windows are
  closed. Opened by hand it shows **Printing**.
- Looks for printers on port 9100 in its own network when a printer is added in
  Nivas, and once when the hotel has none yet.
- Tells Nivas which computer it is and which printers it reaches, so **Settings,
  Printers** shows it on any device. With two computers in two networks each prints
  what only it can reach.

### Nothing is lost, nothing comes out twice unmarked

- `src/print-journal.js` writes to disk before a print starts and when it is done.
  After a power cut, a print that had started is known.
- A print that was cut short comes out again. Bills are then numbered as a copy by
  Nivas (`begun` in the acknowledgement); kitchen tickets say *PRINTED AGAIN*.
- A job that waited so long that Nivas may have given it to another computer is
  left to the queue.
- A bill cannot be printed again from the *Printed* page, because its copies are
  counted in Nivas.
- A printer that never reports its state cannot tell that it ran out of paper.

## Install (staff)

Download the installer for your OS from [GitHub Releases](https://github.com/siddarthan007/nivas-deploy/releases):

- **Windows** - `Nivas-Print-Bridge-Setup-x.y.z.exe` (one-click, auto-starts).
- **macOS** - `Nivas-Print-Bridge-x.y.z.dmg` → drag to Applications.
- **Linux** - `Nivas-Print-Bridge-x.y.z.AppImage` → mark executable, run.

After it starts, a printer icon appears next to the clock, and the window
**Connect to Nivas** opens.

Install 2.10.9 manually when upgrading from 2.10.8 or earlier. Open **Updates** from the tray. Packaged Windows x64 and Linux x64 AppImage installations check after startup and every six hours. A signed release downloads in the background. Choose **Install now** when convenient. The bridge waits for print jobs and acknowledgements to finish. Closing the window leaves the bridge running. On a Mac without a notarized build, use **Open the downloads** to install manually.

## Develop

```bash
cd apps/print-bridge
npm install          # also generates tray/app icons (postinstall)
npm start            # launch the tray app locally
```

## Build installers

```bash
npm run dist:win     # or dist:mac / dist:linux  (build on the target OS)
```

Output lands in `dist/`. There are **no native modules**, so packaging is clean
across platforms - `node-thermal-printer` (network mode) and `ws` are pure JS.

## Security

- **Debug routes** (`/debug/*`) require an `X-Debug-Token` header matching
  `NIVAS_PRINT_DEBUG_TOKEN` (or the local token the Electron main process
  passes to the server). Without it, debug routes return 401. Set the env var
  on the bridge host to enable the debug viewer; leave it unset to disable
  debug entirely (503).
- **Release verification** uses a Sigstore bundle signed by the public deployment workflow on `main`. The updater checks the issuer, exact signing identity, release tag, platform, filenames and feed checksums before downloading. It checks the installer against the signed SHA-256 after download and again before restart. It never installs on ordinary quit. Set `NIVAS_ENABLE_AUTO_UPDATE=false` for administrator-managed installations.
- **Native signatures** are separate. A GitHub release signature does not identify the publisher to Windows or macOS. The release workflow supports an additional Windows publisher certificate and Apple Developer ID notarization.
- **Queue pressure**: `NIVAS_PRINT_QUEUE_LIMIT` caps the in-memory print queue
  (default `500`) so an unavailable printer cannot exhaust bridge memory.

## Publishing a bridge release

1. Update the package version, npm lock and workspace lock. Push `bridge-vX.Y.Z` at the reviewed commit to publish just the bridge. A tag `vX.Y.Z` also triggers the platform build. A manual workflow run only tests and packages.
2. The three build jobs use locked dependencies. The publication job checks all installer, blockmap and update-feed files before creating a release. Only that job receives `PUBLIC_REPO_TOKEN`, which needs contents write access in the public deployment repository.
3. The publisher dispatches `sign-print-bridge` to the public repository with the tag and SHA-256 of the sorted checksum manifest. The public workflow checks the bytes, signs them through GitHub OIDC and publishes `SHA256SUMS` and `nivas-bridge.sigstore.json`. The publishing job verifies the returned bundle and checksums. While the signature is unavailable the updater refuses the download.
4. If dispatch fails, verify the release against the original CI artifacts before manually running the public signing workflow with the original manifest digest. Never replace files under an existing tag.

### Native signing configuration

Use **Settings → Secrets and variables → Actions** in the private source repository. Keep production credentials out of source control and support messages.

- On Windows, supply an eligible trusted signing certificate as `WIN_CSC_LINK` (base64 PFX), `WIN_CSC_KEY_PASSWORD` and the exact `WIN_PUBLISHER_NAME` variable. The build checks the signer and timestamp on both the app and installer. For a non-exportable hardware or cloud key, integrate the provider's supported signing tools before requiring this path. Never export a protected key.
- For macOS, supply the Developer ID Application certificate and private key as base64 PKCS#12 in `CSC_LINK`, plus `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`. The build verifies the stapled notarization and signature for Intel and Apple silicon.
- Partial credential sets fail. After enrolling both publishers, set the repository variable `REQUIRE_NATIVE_SIGNING=true` so missing credentials also fail the release.

## Protocol (for the web app)

WebSocket `ws://localhost:9250`:

| Client -> Bridge | |
|---|---|
| `{type:'KOT'\|'INVOICE'\|'TEST', ip, port, payload, paperWidth?, jobId}` | print; replies `RESULT` |
| `{type:'SUBSCRIBE', printers:[{id,ip,port}]}` | start status polling for these |
| `{type:'PING'}` | replies `PONG` |

| Bridge -> Client | |
|---|---|
| `{type:'CONNECTED', version, platform}` | on connect |
| `{type:'STATUS', statuses:[{id,ip,port,online}]}` | on subscribe + every 8s |
| `{type:'RESULT', jobId, status:'PRINTED'\|'FAILED', error?}` | per job |

HTTP: `GET /status`, `GET /discover`, `GET /health`. From its own windows only
(`X-Bridge-Token`): `GET /settings`, `POST /settings {computerName?, startWithComputer?}`,
`POST /printers/test {ip, port}` for a printer of this hotel, `POST /printers/search`
and `POST /open {what: 'connect'|'updates'|'log'}`. A request with another `Host`
than this computer is refused.

Queue (`/api/v1/print-bridge` in the backend, header `x-print-key`): `GET /ping`
answers with the hotel and its printers, `POST /ack` takes `begun: true` when some
of a failed print may be on paper and answers `marked: true` once the next one is
a numbered copy. A backend without them still works; the bridge then marks the
copy itself. `GET /poll` with the header `x-print-computer` answers `search: true`
when printers are wanted, and `POST /heartbeat {computer: {id, name, version,
printers, found?}}` is the report, every 30 seconds and at each change. A backend
that refuses it is asked again after an hour.

`node --test test/*.test.js` runs against stand-in printers. Never against real ones.

## Security / allowed origins

The bridge binds to **`127.0.0.1`** only (not the LAN), so other devices on the
network can't reach it. The browser can't carry a secret (the page never sees the
key and browsers can't set WebSocket headers), so the bridge authenticates
the page by its **`Origin`** instead - a random website hitting
`ws://localhost:9250` presents its own origin and is rejected.

Allowed origins are: `localhost`/`127.0.0.1` (always), the domain of the
connected Nivas *and its registrable parent* (so `app.hotel.com` is trusted when
the backend is `api.hotel.com`), the built-in `app.nivaspms.com`, and anything in
the **`NIVAS_WEB_ORIGINS`** env var (comma-separated hosts) - set this for a
white-label web app on a domain unrelated to the backend. Rejected origins are
logged (`origin not allowed: …`) so they're easy to allow-list.
