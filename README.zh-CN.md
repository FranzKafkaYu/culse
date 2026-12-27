# culse

[English](README.md) | **简体中文**

[![CI](https://github.com/FranzKafkaYu/culse/actions/workflows/ci.yml/badge.svg)](https://github.com/FranzKafkaYu/culse/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/FranzKafkaYu/culse?display_name=tag)](https://github.com/FranzKafkaYu/culse/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

使用纯 **C11** 编写的超轻量 Linux VPS 服务器探针。单一仓库构建出两个零外部运行时依赖的静态 `musl` 二进制文件（支持 `amd64` / `arm64`）。

| 二进制 | 静态体积（musl） | 职责 |
| --- | --- | --- |
| `culse-hub` | ~2.7 MiB | `epoll` HTTP/WS 服务端、内嵌 gzip 压缩 Preact 前端（~64 KiB）、SQLite WAL（配置 + 366 天分级时序）、可选 `libmaxminddb` mmap 地区库、出站 `mbedTLS` 告警与 `.mmdb` 下载 |
| `culse-agent` | ~811 KiB | 极简 Linux 内核采集器（`/proc`、cgroup v2/v1、ZRAM、`NETLINK_SOCK_DIAG`、后台异步 TCPing），经 `mbedTLS` 二进制 WebSocket 单向上报；不链接 SQLite 或 JSON 解析器 |

## 核心特性

- **严格零控制面**：`culse-agent` 不监听任何端口，不包含 WebShell、文件管理、远程命令执行或自动更新；除握手 `ACK` 外，Hub → Agent 唯一允许下发的载荷仅为只读 `PING_CONFIG`（最多 8 个 TCPing 目标）。`make check-symbols` 强制门禁禁止 `system`/`popen`/`exec*`/`fork`/`vfork`/`posix_spawn` 符号进入 `culse-agent`。
- **直接内核采集**：采集 CPU（识别 cgroup v2/v1 配额）、RAM、磁盘 SWAP、**ZRAM**（读取 `/sys/block/zram*/mm_stat` 原始/压缩体积与压缩比，与磁盘 SWAP 拆分）、磁盘、负载、实时上下行、TCP/UDP 连接数（`NETLINK_SOCK_DIAG` 优先，回退 `/proc/net`）、运行时间、系统/架构/虚拟化及独立后台线程的 TCPing 延迟与丢包。
- **清晰的存储与配置分离**：
  - `culse.ini` — 仅含 4 个安装期启动项（`listen_addr`、`listen_port`、`sqlite_path`、`secrets_file`），启动时只读一次，绝不回写。
  - `secrets.ini`（`0600`）— 管理员用户名、Argon2id 密码哈希、一份仅 root 可读的当前管理员明文密码、Telegram Bot Token 与 Webhook Secret，永不入库。登录仍只校验哈希。
  - `culse.db`（`0600`，SQLite WAL）— 站点设置、节点（含 Token 的 BLAKE2b 哈希）、TCPing 目标、366 天三层历史（`1m/7d`、`10m/30d`、`1h/366d`）、跨重启三模式计费流量账本（`both` / `outbound` / `max`）与累计总流量，支持流式 `VACUUM INTO` 热备份。
- **服务端访客/管理员白名单投影**：字段裁剪均在 `culse-hub` 服务端完成（HTTP 与 `/ws/live` 一致）。访客可见公开节点的实时指标、账单概览与 `1h`–`1y` 图表；隐藏节点、IP 地址、内核/Agent 版本、私有备注、分方向计数、告警渠道与后台路由直接省略。
- **零外部运行时依赖的界面与地区识别**：内置 Preact + TypeScript 界面，提供简体中文与英文（默认跟随浏览器，可在页头切换），支持浅色 / 深色 / 跟随系统、可收起 Canvas 点阵地球、实时迷你折线、TCPing 条带、按需加载 `uPlot` 图表及全路由后台（`/login`、`/admin/*`）。节点地区仅来自本地 `<data_dir>/geoip.mmdb`，不请求外部 GeoIP API。
- **告警与账单续期**：支持 Telegram Bot 与 Webhook（`X-Culse-Secret`）出站告警，覆盖离线宽限、周期流量比例及到期提醒（`expiry_warn_days`）；在线续费节点到期后自动按周期顺延。

## 快速安装

[packaging/install.sh](packaging/install.sh) 为纯 POSIX `sh` 脚本（无 `bash` 依赖）。它拉取 GitHub Releases 时校验 `SHA256SUMS`，自动识别 **Debian/Ubuntu（`systemd`）** 与 **Alpine（`OpenRC`）**，并只注册一个 `culse` 服务。该服务以 root 运行，再以非特权用户 `culse` 拉起 `culse-hub` / `culse-agent`。这两个程序不再各自成为 init 服务。

### 1. 安装 Hub

```sh
curl -fsSL https://raw.githubusercontent.com/FranzKafkaYu/culse/develop/packaging/install.sh \
  | sudo sh -s -- --role hub
```

`culse-hub` 默认仅监听 `127.0.0.1:28080`（可通过 `--listen <addr:port>` 修改），建议配合 Nginx 或 Caddy 反代终结 TLS/WSS（示例见 [packaging/reverse-proxy/](packaging/reverse-proxy/)）。在本地回环反代后部署时，Hub 取 `X-Forwarded-For` 的最后一跳（反代必须覆盖该头，示例已如此配置）做按客户端 IP 限流，并在检测到 `X-Forwarded-Proto: https` 时为会话 Cookie 附加 `Secure` 属性。

首次启动时会创建管理员账号（默认 `admin` 或 `$CULSE_ADMIN_USER`），使用 `$CULSE_ADMIN_PASSWORD` 或自动生成随机密码并仅在日志中打印一次。该密码也会写入 `secrets.ini`，之后可用 `sudo culse-ctl info` 以 root 读取：

```sh
# Debian / Ubuntu (systemd)
journalctl -u culse | grep 'initial admin login'

# Alpine (OpenRC)
grep 'initial admin login' /var/log/culse.log
```

访问 `/login` 登录后，在 **节点** 页面添加节点即可获得包含一次性 Token 的 Agent 安装命令。

### 2. 安装 Agent

```sh
curl -fsSL https://raw.githubusercontent.com/FranzKafkaYu/culse/develop/packaging/install.sh \
  | sudo sh -s -- \
    --role agent \
    --hub wss://probe.example.com/ws/agent \
    --token culse_tk_...
```

如需把脚本与二进制固定到同一版本，请从对应 tag 获取脚本并传入相同的 tag：`curl -fsSL https://raw.githubusercontent.com/FranzKafkaYu/culse/v0.2.0/packaging/install.sh | sudo sh -s -- --version v0.2.0 ...`。无法下载或校验 `SHA256SUMS` 时安装会中止。

如需直接安装本地编译产物，可追加 `--binary dist/culse-hub` 或 `--binary dist/culse-agent`。

安装完成后，同一脚本会复制到 `/usr/local/libexec/culse/culse-ctl`，并在 `/usr/local/bin/culse-ctl` 提供同名命令。用它（需要 root）查看、更新、停止或卸载角色，不会动到另一侧。`update` 会先换成对应版本的 `culse-ctl`，再替换该角色的二进制，并且只在该角色正在运行时重启它，不需要再次提供 token。`--version` 同时指定二进制和脚本的版本。

`sudo culse-ctl info` 先打印管理器版本，再打印已安装角色是否在运行，以及对应二进制的版本。Hub 还会给出监听地址、管理员用户名和当前明文密码；没有保存明文时会标明无法读取。Agent 会给出 hub 地址和 token。`update` 之后再执行一次 `sudo culse-ctl info`，用 `manager:` 行确认管理脚本已换成新版本。

```sh
sudo culse-ctl info
sudo culse-ctl update --role agent
sudo culse-ctl stop --role hub
sudo culse-ctl start --role hub
sudo culse-ctl set --role agent --hub wss://probe.example.com/ws/agent
sudo culse-ctl set --role hub --listen 127.0.0.1:28080
sudo culse-ctl uninstall --role agent
sudo culse-ctl uninstall --role hub --purge-data   # 同时删除 /var/lib/culse
```

### 3. 从按角色拆分的服务迁移

旧版本为 `culse-hub` 和 `culse-agent` 各注册一个 systemd 或 OpenRC 服务。第一次换到当前管理器时用 `install`，不要用 `update`：只有 `install` 会把管理脚本装到 `/usr/local/libexec/culse/culse-ctl`。旧服务会被停止并删除。`/etc/culse/culse.ini`、`/var/lib/culse` 和 `/etc/culse/secrets.ini` 保留，Hub 已有的监听地址也不会被改写。

只运行 Hub 的机器：

```sh
curl -fsSL https://raw.githubusercontent.com/FranzKafkaYu/culse/develop/packaging/install.sh \
  | sudo sh -s -- install --role hub
```

只运行 Agent 的机器要先读出现有的 hub 地址和 token，再原样传回去（`install` 会重写这两个文件）：

```sh
sudo sed -n 's/^CULSE_HUB=//p' /etc/culse/agent.env
sudo cat /etc/culse/agent.token
```

```sh
curl -fsSL https://raw.githubusercontent.com/FranzKafkaYu/culse/develop/packaging/install.sh \
  | sudo sh -s -- install --role agent \
    --hub '上面读到的地址' \
    --token '上面读到的 token'
```

同一台机器上两者都有时，先执行 Hub 的 `install`。这一步会按现有配置接管 Agent，但不会替换 Agent 二进制。随后执行：

```sh
sudo culse-ctl update --role agent
```

切换期间对应进程会短暂停止，再由 `culse` 拉起。之后用 `journalctl -u culse` 或 `/var/log/culse.log` 查看日志。

## 配置与运维说明

### 安装期配置文件 `culse.ini`

`/etc/culse/culse.ini` 仅保留四个启动前必需字段：

```ini
[hub]
listen_addr = 127.0.0.1
listen_port = 28080
sqlite_path = /var/lib/culse/culse.db
secrets_file = /etc/culse/secrets.ini
```

其余配置（站点标题、配色、地球默认状态、节点与排序、账单、流量校正、TCPing 目标、告警渠道与阈值等）均在后台管理并同步事务写入 SQLite（配置写入启用 `synchronous=FULL`）。

- 在后台删除节点会通过单事务一并清理其 Token 哈希、流量账本及所有指标/延迟历史。
- `GET /api/admin/backup` 流式导出 `VACUUM INTO` 一致性备份，包含配置、节点 Token 哈希与历史数据（不含管理员密码及告警密钥）。

### 添加 TCPing 延迟监测点

Agent 通过独立后台线程执行 TCPing 探测（最多 **8** 个目标，探测间隔不少于 **5 秒**）。

1. 登录后台并进入 **告警 → TCPing 目标**（`/admin/alerts`）。
2. 填写 **名称**、**主机**、**端口** 与 **间隔**，点击 **添加**。
3. 保存后 Hub 会自动通过 `PING_CONFIG` 下发至全部在线 Agent，无需重启 Agent。

**常用监测点参考：**

| 分类 | 名称 | 主机 | TCP 端口 | 建议间隔 |
| --- | --- | --- | --- | --- |
| 国际 Anycast | `Cloudflare` | `1.1.1.1` | `443` | `45 秒` |
| 国际 Anycast | `Google` | `8.8.8.8` | `443` | `45 秒` |
| 国际 Anycast | `Quad9` | `9.9.9.9` | `443` | `45 秒` |
| 国内三网（以 Zstatic CDN 浙江节点为例） | `浙江电信` | `zj-ct-v4.ip.zstaticcdn.com` | `80` | `46 秒` |
| 国内三网（以 Zstatic CDN 浙江节点为例） | `浙江联通` | `zj-cu-v4.ip.zstaticcdn.com` | `80` | `49 秒` |
| 国内三网（以 Zstatic CDN 浙江节点为例） | `浙江移动` | `zj-cm-v4.ip.zstaticcdn.com` | `80` | `50 秒` |

> 将各目标间隔略微错开（如 `46` / `49` / `50` 秒）可避免同时并发探测；其他省市节点可按需从 Zstatic CDN 节点目录选取。移除 TCPing 目标会同步清理对应延迟历史，且同次保存新增的目标不会复用刚移除的 ID。

### 本地地区库（`.mmdb`）

节点地区仅由 `<data_dir>/geoip.mmdb`（默认 `/var/lib/culse/geoip.mmdb`）解析。未放置地区库时节点仅不显示地区标签，不会发起任何外部 GeoIP 查询。

- **后台直链下载（推荐）**：进入 **设置 → 地区识别**（`/admin/settings`），在 **从直链下载** 中填入 `.mmdb` 直链并点击 **下载**，Hub 会在后台校验文件并热加载。
- **手动放置**：将任意兼容 MaxMind 格式的国家/城市 `.mmdb` 文件复制到 `/var/lib/culse/geoip.mmdb`。

可直接使用每周自动更新的 [GeoLite.mmdb](https://git.via.moe/dejavu/GeoLite.mmdb) 数据库直链：

```text
https://git.via.moe/dejavu/GeoLite.mmdb/releases/download/latest/GeoLite2-Country.mmdb
```

## 从源码构建

```sh
# 1. 类型检查并打包内嵌 Preact 前端 -> src/hub/embed_assets.c
pnpm --dir web install --frozen-lockfile
pnpm --dir web typecheck
pnpm --dir web build

# 2. 编译、执行零进程调用符号门禁，并运行 C11 全量单测与 ASan/UBSan（Linux）
make all check-symbols test
make test-asan

# 3. 通过 Alpine 3.25 Docker 构建全静态 musl 二进制（含内嵌前端、SQLite、mbedTLS、libmaxminddb）
make static-alpine
```

## CI/CD 与自动发布

- **CI**（[.github/workflows/ci.yml](.github/workflows/ci.yml)）：每次推送或 PR 自动运行前端构建、POSIX 脚本检查、Debian GCC + ASan/UBSan + `check-symbols`，以及原生 `amd64` / `arm64` Alpine 3.25 静态构建与实时 HTTP/SPA 冒烟测试。
- **自动发布**（[.github/workflows/release.yml](.github/workflows/release.yml)）：在 GitHub 上发布 `v*` release 后，自动通过完整测试门禁、构建 `amd64` / `arm64` 静态二进制、生成并校验 `SHA256SUMS`，并把产物上传到这个 release。只推送标签不会编译，也不会创建 release。步骤见 [docs/ci.md](docs/ci.md)。

## 开源许可

MIT — 详见 [LICENSE](LICENSE) 与 [third_party/README.md](third_party/README.md)。
