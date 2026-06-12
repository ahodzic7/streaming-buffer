# BHRT Time-Shift Buffer

A zero-dependency Node server that continuously records the live BHRT HLS stream
to disk and re-serves it with a configurable delay. Because each segment gets the
whole delay window (not the origin's ~16s live window) to retry, a flaky or slow
origin never stalls playback. Includes a small web player with a delay control.

```
 origin (BHRT HLS) ──poll/download──► buffer/ (.ts on disk) ──delayed playlist──► your player
```

## Requirements

- **Node.js 22.12.0 or newer** (uses the built-in `fetch` — no `npm install` needed).
  Check with `node --version`.
- Disk space for the buffer: **~630 MB per hour** of buffered span at the default
  stream bitrate (~1.4 Mbps). Default `MAX_BUFFER` is 3 h ≈ **1.9 GB**.

There are no third-party dependencies. `package.json` declares none.

## Start the service

```bash
# from the project root
npm start
# or directly:
node server.mjs
```

On boot the server clears any leftover `.ts` files in `buffer/`, then begins
downloading the live stream. It listens on **all interfaces (`0.0.0.0`)** so other
devices on your LAN can reach it.

Open the player:

- This machine: <http://localhost:8754/>
- Another device on the LAN: `http://<this-machine-ip>:8754/`

Find this machine's IP on Windows with `ipconfig` (look for the IPv4 address of
your Wi-Fi adapter, e.g. `192.168.1.42`).

### Endpoints

| Path | Description |
|------|-------------|
| `/` | Web player (delay slider, live buffer stats) |
| `/live.m3u8?delay=<sec>` | Delayed HLS playlist. `delay` in **seconds** (overrides default) |
| `/seg/<n>.ts` | Individual buffered segment |
| `/status` | JSON: buffer span, segments downloaded/failed, retries, uptime, last error |

Note: the web player's delay box is in **minutes**; the `delay` query param on
`/live.m3u8` is in **seconds**.

## Configuration (environment variables)

| Var | Default | Meaning |
|-----|---------|---------|
| `SOURCE_URL` | `https://bhrtstream.bhtelecom.ba/bhrtportal_hd.m3u8` | Master or media playlist URL |
| `PORT` | `8754` | HTTP listen port |
| `DELAY` | `120` | Default delay in seconds |
| `MAX_BUFFER` | `10800` | Max buffered span in seconds (3 h) |
| `BUFFER_DIR` | `./buffer` | Where `.ts` segments are stored |

Example:

```bash
PORT=9000 DELAY=300 MAX_BUFFER=21600 node server.mjs
```

PowerShell:

```powershell
$env:PORT=9000; $env:DELAY=300; node server.mjs
```

## Opening the port on a Windows private Wi-Fi network

The server binds `0.0.0.0`, but Windows Defender Firewall blocks inbound
connections by default. To let other devices on your **private** Wi-Fi network
reach the player, allow inbound TCP on the port (8754 by default).

> First make sure your Wi-Fi network is set to **Private**, not Public — the
> firewall rule below only applies on the Private profile. Either via the GUI
> (*Settings → Network & internet → Wi-Fi → (your network) → Network profile type → Private*)
> or via PowerShell (run as Administrator):
>
> ```powershell
> # See current network connections and their profiles
> Get-NetConnectionProfile
>
> # Set your Wi-Fi connection to Private (use the Name from the command above)
> Set-NetConnectionProfile -Name "Your-WiFi-Name" -NetworkCategory Private
>
> # Or target by interface alias instead of name:
> Set-NetConnectionProfile -InterfaceAlias "Wi-Fi" -NetworkCategory Private
> ```

### Option A — PowerShell (run as Administrator)

```powershell
New-NetFirewallRule `
  -DisplayName "BHRT Buffer 8754" `
  -Direction Inbound `
  -Action Allow `
  -Protocol TCP `
  -LocalPort 8754 `
  -Profile Private
```

To remove it later:

```powershell
Remove-NetFirewallRule -DisplayName "BHRT Buffer 8754"
```

### Option B — Windows Defender Firewall GUI

1. Open **Windows Defender Firewall with Advanced Security** (`wf.msc`).
2. **Inbound Rules → New Rule…**
3. Rule type: **Port** → Next.
4. **TCP**, Specific local ports: **8754** → Next.
5. **Allow the connection** → Next.
6. Tick **Private** only (untick Domain and Public) → Next.
7. Name it e.g. `BHRT Buffer 8754` → Finish.

### Verify

From another device on the same Wi-Fi, browse to `http://<windows-ip>:8754/`.
If it still fails:

- Confirm both devices are on the **same** Wi-Fi network (not a guest network,
  which usually isolates clients).
- Confirm the network profile is **Private** on the Windows machine.
- Make sure the `PORT` in the firewall rule matches the `PORT` the server is using.

## How it works

- **Poll loop** fetches the live playlist every second, resolving a master
  playlist to its highest-bitrate variant.
- **Workers** (3 parallel) download new segments lowest-sequence-first, retrying
  each up to 4 times. Parallelism matters: the origin paces each connection at
  roughly realtime, so a single downloader could never recover lost ground.
- **Playlist generation** serves only segments that arrived more than `delay`
  seconds ago, anchored to arrival wall-clock time — so the window advances in
  real time even before the buffer reaches the full requested delay.
- **Pruning** drops the oldest segments once the buffered span exceeds
  `MAX_BUFFER`.
- Upstream discontinuities and gaps from failed segments are marked with
  `#EXT-X-DISCONTINUITY` so players resync cleanly.

## The `buffer/` folder

Runtime cache of downloaded `.ts` segments. It is **wiped on every server start**
and refilled from the live stream, so it holds no source code or persistent
state. It is git-ignored and safe to delete at any time (when the server is not
running).
