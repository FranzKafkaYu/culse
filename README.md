# culse

**English** | [简体中文](README.zh-CN.md)

[![CI](https://github.com/FranzKafkaYu/culse/actions/workflows/ci.yml/badge.svg)](https://github.com/FranzKafkaYu/culse/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/FranzKafkaYu/culse?display_name=tag)](https://github.com/FranzKafkaYu/culse/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An ultra-lightweight server monitoring probe written in **C11** for lean Linux VPS fleets. Built from one repository into two standalone static `musl` binaries (`amd64` / `arm64`) with zero runtime dependencies.

| Binary | Approx. Size (static musl) | Role |
| --- | --- | --- |
| `culse-hub` | ~2.7 MiB | `epoll` HTTP/WS server, embedded gzipped Preact UI (~64 KiB), SQLite WAL (config + 366-day tiered metrics), optional `libmaxminddb` mmap GeoIP, outbound `mbedTLS` alerts & `.mmdb` fetch |
| `culse-agent` | ~811 KiB | Minimal Linux collector (`/proc`, cgroup v2/v1, ZRAM, `NETLINK_SOCK_DIAG`, background TCPing) with outbound `mbedTLS` binary WebSocket reporting; zero SQLite or JSON parser |

## Design Highlights

- **Zero control plane**: `culse-agent` never listens on any port and cannot run remote commands, open shells, manage files, or self-update. Beyond handshake `ACK`, the only Hub → Agent payload is read-only `PING_CONFIG` (up to 8 TCPing targets). `make check-symbols` enforces zero `system`/`popen`/`exec*`/`fork`/`vfork`/`posix_spawn` symbols in `culse-agent`.
- **Direct Linux telemetry**: Collects CPU (cgroup v2/v1 quota-aware), RAM, disk SWAP, **ZRAM** (`/sys/block/zram*/mm_stat` original/compressed/mem + ratio, separated from disk SWAP), Disk, Load, live RX/TX, TCP/UDP socket counts (`NETLINK_SOCK_DIAG` with `/proc/net` fallback), uptime, OS/arch/virt, and background TCPing RTT/loss.
- **Clean storage & config split**:
  - `culse.ini` — 4 install-time keys (`listen_addr`, `listen_port`, `sqlite_path`, `secrets_file`), read once at startup and never written by the Hub.
  - `secrets.ini` (`0600`) — admin username, Argon2id password hash, a root-readable copy of the current admin password, Telegram bot token, and webhook secret; never stored in SQLite. Login still checks the hash.
  - `culse.db` (`0600`, SQLite WAL) — site settings, nodes (BLAKE2b token hashes), TCPing targets, 366-day 3-tier history (`1m/7d`, `10m/30d`, `1h/366d`), reboot-resilient 3-mode billing traffic ledger (`both` / `outbound` / `max`) + lifetime totals, and streaming `VACUUM INTO` hot backups.
- **Server-side Guest/Admin projection**: Allowlist filtering runs on `culse-hub` for both HTTP and `/ws/live`. Guests see public nodes, telemetry, billing summary, and `1h`–`1y` charts; hidden nodes, IPs, kernel/agent versions, private remarks, per-direction counters, alerts, and admin routes are omitted cleanly.
- **Self-hosted UI & offline GeoIP**: Embedded Preact + TypeScript UI in English and Simplified Chinese (follows the browser, switchable from the page head) with `light` / `dark` / `auto` themes, collapsible dotted Canvas globe, live sparklines, TCPing strips, lazy-loaded `uPlot` charts, and URL-routed admin (`/login`, `/admin/*`). Regions come exclusively from a local `<data_dir>/geoip.mmdb` — zero external runtime APIs.
- **Alerts & billing automation**: Outbound Telegram Bot and Webhook (`X-Culse-Secret`) alerts for offline grace period, cycle traffic %, and expiry reminders (`expiry_warn_days`), plus automatic expiry rollover for online renewing nodes.

## Quick Installation

The POSIX `sh` manager ([packaging/install.sh](packaging/install.sh)) has no `bash` dependency. It verifies `SHA256SUMS` for GitHub Releases, auto-detects **Debian/Ubuntu (`systemd`)** or **Alpine (`OpenRC`)**, and registers one `culse` service. That service runs as root and starts `culse-hub` / `culse-agent` as the unprivileged `culse` user. The two programs are not init services of their own.

### 1. Install Hub

```sh
curl -fsSL https://raw.githubusercontent.com/FranzKafkaYu/culse/develop/packaging/install.sh \
  | sudo sh -s -- --role hub
```

By default `culse-hub` binds to `127.0.0.1:28080` (override with `--listen <addr:port>`). Put Nginx or Caddy in front for TLS/WSS — see [packaging/reverse-proxy/](packaging/reverse-proxy/). Behind a loopback proxy, the Hub takes the client address from the last `X-Forwarded-For` hop (the proxy must overwrite it, as the examples do) for login rate limiting and sets `Secure` on session cookies when `X-Forwarded-Proto: https` is present.

On first start, the Hub creates the admin account (`admin` or `$CULSE_ADMIN_USER`) with `$CULSE_ADMIN_PASSWORD` or a generated password printed once to the log. That password is also stored in `secrets.ini` so root can read it later with `sudo culse-ctl info`:

```sh
# Debian / Ubuntu (systemd)
journalctl -u culse | grep 'initial admin login'

# Alpine (OpenRC)
grep 'initial admin login' /var/log/culse.log
```

Sign in at `/login`, add a node under **Nodes**, and copy the one-time Agent install command.

### 2. Install Agent

```sh
curl -fsSL https://raw.githubusercontent.com/FranzKafkaYu/culse/develop/packaging/install.sh \
  | sudo sh -s -- \
    --role agent \
    --hub wss://probe.example.com/ws/agent \
    --token culse_tk_...
```

To pin the script and the binaries to one release, fetch the script from that tag and pass the same tag: `curl -fsSL https://raw.githubusercontent.com/FranzKafkaYu/culse/v0.2.0/packaging/install.sh | sudo sh -s -- --version v0.2.0 ...`. The installer aborts when `SHA256SUMS` cannot be downloaded or verified.

To install a locally built binary instead of downloading from GitHub Releases, pass `--binary dist/culse-hub` or `--binary dist/culse-agent`.

After installation the same script is copied to `/usr/local/libexec/culse/culse-ctl`, and `/usr/local/bin/culse-ctl` is the command for it. Run that (as root) to inspect, update, stop, or remove one role without touching the other. `update` first replaces `culse-ctl` with the script for that version, then replaces that role's binary and restarts it only when the role is running. It does not ask for the token again. `--version` selects both the binary and the script.

`sudo culse-ctl info` first prints the manager version, then whether each installed role is running and the binary version. For the Hub it also prints the listen address, admin username, and current plaintext password. If that password has no stored plaintext, the command says the password is unavailable. For the Agent it prints the Hub URL and token. After `update`, run `sudo culse-ctl info` again and check the `manager:` line to confirm the manager script was replaced.

```sh
sudo culse-ctl info
sudo culse-ctl update --role agent
sudo culse-ctl stop --role hub
sudo culse-ctl start --role hub
sudo culse-ctl set --role agent --hub wss://probe.example.com/ws/agent
sudo culse-ctl set --role hub --listen 127.0.0.1:28080
sudo culse-ctl uninstall --role agent
sudo culse-ctl uninstall --role hub --purge-data   # also deletes /var/lib/culse
```

### 3. Migrate from per-role services

Older installs registered a separate systemd or OpenRC service for `culse-hub` and for `culse-agent`. The first switch to this manager must be `install`, not `update`: only `install` copies the manager to `/usr/local/libexec/culse/culse-ctl`. The old services are stopped and removed. `/etc/culse/culse.ini`, `/var/lib/culse`, and `/etc/culse/secrets.ini` stay in place, and an existing Hub listen address is left unchanged.

Hub-only host:

```sh
curl -fsSL https://raw.githubusercontent.com/FranzKafkaYu/culse/develop/packaging/install.sh \
  | sudo sh -s -- install --role hub
```

On an agent-only host, read the current hub URL and token and pass them back. `install` rewrites those two files:

```sh
sudo sed -n 's/^CULSE_HUB=//p' /etc/culse/agent.env
sudo cat /etc/culse/agent.token
```

```sh
curl -fsSL https://raw.githubusercontent.com/FranzKafkaYu/culse/develop/packaging/install.sh \
  | sudo sh -s -- install --role agent \
    --hub 'the URL printed above' \
    --token 'the token printed above'
```

When both run on one machine, run the Hub `install` first. That adopts the existing agent configuration and does not replace the agent binary. Then run:

```sh
sudo culse-ctl update --role agent
```

The role's process stops briefly and is started again by `culse`. After that, read logs with `journalctl -u culse` or `/var/log/culse.log`.

## Configuration & Operations

### Bootstrap `culse.ini`

`/etc/culse/culse.ini` holds only four install-time keys:

```ini
[hub]
listen_addr = 127.0.0.1
listen_port = 28080
sqlite_path = /var/lib/culse/culse.db
secrets_file = /etc/culse/secrets.ini
```

All other settings (site title, theme, globe default, nodes, sorting, billing, traffic corrections, TCPing targets, alerts) are managed in the web admin and persisted atomically to SQLite (`synchronous=FULL` on config writes).

- Deleting a node removes its token hash, traffic ledger, and metric/ping history in one transaction.
- `GET /api/admin/backup` streams a consistent `VACUUM INTO` snapshot (config, node token hashes, and history; no admin password or alert secrets).

### TCPing Latency Targets

Agents run isolated background TCPing probes (up to **8** targets, minimum interval **5s**).

1. Sign in and open **Alerts → TCPing Targets** (`/admin/alerts`).
2. Enter **Name**, **Host**, **Port**, and **Interval**, then click **Add**.
3. The Hub pushes the updated target list to all connected agents automatically via `PING_CONFIG` — no agent restart required.

**Common target examples:**

| Category | Name | Host | TCP Port | Interval |
| --- | --- | --- | --- | --- |
| Global Anycast | `Cloudflare` | `1.1.1.1` | `443` | `45s` |
| Global Anycast | `Google` | `8.8.8.8` | `443` | `45s` |
| Global Anycast | `Quad9` | `9.9.9.9` | `443` | `45s` |
| China Three-Carrier (Zstatic CDN, Zhejiang) | `浙江电信` (CT) | `zj-ct-v4.ip.zstaticcdn.com` | `80` | `46s` |
| China Three-Carrier (Zstatic CDN, Zhejiang) | `浙江联通` (CU) | `zj-cu-v4.ip.zstaticcdn.com` | `80` | `49s` |
| China Three-Carrier (Zstatic CDN, Zhejiang) | `浙江移动` (CM) | `zj-cm-v4.ip.zstaticcdn.com` | `80` | `50s` |

> Slightly staggering intervals (e.g. `46s` / `49s` / `50s`) avoids simultaneous probe bursts. Removing a target also clears its stored latency history; new targets never reuse an ID removed in the same save.

### Local GeoIP (`.mmdb`)

Node regions are resolved strictly from `<data_dir>/geoip.mmdb` (`/var/lib/culse/geoip.mmdb` by default). Without an `.mmdb`, nodes simply omit the region tag and no external GeoIP API is ever called.

- **Web Admin (recommended)**: Open **Settings → Region** (`/admin/settings`), paste a direct `.mmdb` URL into **Download from direct URL**, and click **Download**. The Hub verifies and hot-reloads it in the background.
- **Manual**: Copy any MaxMind-compatible Country/City `.mmdb` file to `/var/lib/culse/geoip.mmdb`.

You can use the weekly-updated [GeoLite.mmdb](https://git.via.moe/dejavu/GeoLite.mmdb) database directly:

```text
https://git.via.moe/dejavu/GeoLite.mmdb/releases/download/latest/GeoLite2-Country.mmdb
```

## Build from Source

```sh
# 1. Typecheck and build embedded Preact frontend -> src/hub/embed_assets.c
pnpm --dir web install --frozen-lockfile
pnpm --dir web typecheck
pnpm --dir web build

# 2. Build, enforce zero-exec agent symbol gate, and run C11 + ASan/UBSan test suites (Linux)
make all check-symbols test
make test-asan

# 3. Build fully static stripped musl binaries (Hub + embedded UI + Agent) via Alpine 3.25 Docker
make static-alpine
```

## Releases & CI/CD

- **CI** ([.github/workflows/ci.yml](.github/workflows/ci.yml)): runs Web build, POSIX shell checks, Debian GCC + ASan/UBSan + `check-symbols`, and native `amd64` & `arm64` Alpine 3.25 static musl builds with live HTTP/SPA smoke tests on every push and PR.
- **Releases** ([.github/workflows/release.yml](.github/workflows/release.yml)): publishing a `v*` GitHub Release runs the full gate, builds static `amd64` and `arm64` binaries, generates `SHA256SUMS`, and uploads those assets to that release. Pushing a tag alone does not build or create a release. Steps are in [docs/ci.md](docs/ci.md).

## License

MIT — see [LICENSE](LICENSE) and [third_party/README.md](third_party/README.md).
