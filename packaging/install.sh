#!/bin/sh
# CULSE_CTL_SCRIPT=1
# culse host manager — POSIX sh, no bash.
# One `culse` service supervises culse-hub and culse-agent. They are not init services.
set -eu


PREFIX=${CULSE_PREFIX:-/}
if [ -z "$PREFIX" ]; then
    PREFIX=/
fi

CTL_VERSION=0.0.1
REPO="FranzKafkaYu/culse"
COMMAND="install"
ROLE=""
HUB_URL=""
TOKEN=""
LISTEN=""
INIT_SYS="auto"
BINARY_SRC=""
VERSION="latest"
PURGE=0
LISTEN_ADDR=""
LISTEN_PORT=""
CTL_EXIT=0

ctl_p() {
    case "$PREFIX" in
        /) printf '/%s' "$1" ;;
        */) printf '%s%s' "$PREFIX" "$1" ;;
        *) printf '%s/%s' "$PREFIX" "$1" ;;
    esac
}

ctl_die() {
    echo "culse: $*" >&2
    exit 1
}

ctl_usage() {
    cat <<EOF
Usage: $0 <install|update|start|stop|uninstall|set|info|run> [OPTIONS]
       $0 [OPTIONS]                 same as install

  install      Install one role and start it under the culse service
  update       Replace that role's binary and restart it when it is running
  start        Start an installed role
  stop         Stop one role and keep its binary, config, and data
  uninstall    Remove one role (--purge-data also deletes hub data)
  set          Change agent --hub/--token or hub --listen
  info         Show installed roles, versions, and role login details
  run          Supervise installed roles (the culse service entrypoint)

  --role <agent|hub>         Role to operate on
  --hub <ws://|wss://url>    Hub WebSocket URL (agent install, or set)
  --token <token>            Node bearer token (agent install, or set)
  --listen <addr:port>       Hub listen address (install default: 127.0.0.1:28080)
  --init <auto|systemd|openrc> Service manager (default: auto)
  --binary <local-path>      Use a local binary instead of a GitHub Release
  --version <tag|latest>     GitHub release tag (default: latest)
  --purge-data               With uninstall of hub, delete /var/lib/culse and secrets.ini
  -h, --help                 Show this help
EOF
}

ctl_require_root() {
    uid=${CULSE_UID:-$(id -u)}
    if [ "$uid" -ne 0 ]; then
        echo "Please run as root (needed to manage the culse service)." >&2
        exit 1
    fi
}

ctl_validate_version() {
    case "$VERSION" in
        latest) ;;
        ''|*[!A-Za-z0-9._-]*) ctl_die "Invalid --version: $VERSION (expected a release tag such as v0.2.0, or latest)" ;;
    esac
}

ctl_validate_role() {
    if [ "$ROLE" != "agent" ] && [ "$ROLE" != "hub" ]; then
        ctl_die "Invalid --role: ${ROLE:-<empty>} (expected agent or hub)"
    fi
}

ctl_validate_hub() {
    case "$HUB_URL" in
        ws://?*|wss://?*) ;;
        *) ctl_die "Invalid --hub: $HUB_URL (expected ws://... or wss://...)" ;;
    esac
    case "$HUB_URL" in
        *[!A-Za-z0-9._~:/?@%+=,-]*) ctl_die "Invalid --hub: unsupported characters in $HUB_URL" ;;
    esac
}

ctl_validate_listen() {
    LISTEN_ADDR="${LISTEN%:*}"
    LISTEN_PORT="${LISTEN##*:}"
    case "$LISTEN_PORT" in
        ''|*[!0-9]*) ctl_die "Invalid --listen: $LISTEN (expected addr:port, e.g. 127.0.0.1:28080)" ;;
    esac
    if [ "$LISTEN_ADDR" = "$LISTEN" ] || [ -z "$LISTEN_ADDR" ] || [ "$LISTEN_PORT" -lt 1 ] || [ "$LISTEN_PORT" -gt 65535 ]; then
        ctl_die "Invalid --listen: $LISTEN (expected addr:port, e.g. 127.0.0.1:28080)"
    fi
}

ctl_arch() {
    arch_raw=$(uname -m)
    case "$arch_raw" in
        x86_64|amd64) printf 'amd64' ;;
        aarch64|arm64) printf 'arm64' ;;
        *) ctl_die "Unsupported architecture: $arch_raw" ;;
    esac
}

ctl_detect_init() {
    case "$INIT_SYS" in
        systemd|openrc) return 0 ;;
        auto) ;;
        *) ctl_die "Invalid --init: $INIT_SYS (expected auto, systemd, or openrc)" ;;
    esac
    if [ "$PREFIX" != "/" ]; then
        INIT_SYS=${CULSE_INIT:-systemd}
        return 0
    fi
    if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
        INIT_SYS="systemd"
    elif command -v rc-service >/dev/null 2>&1; then
        INIT_SYS="openrc"
    else
        ctl_die "Could not detect systemd or OpenRC; specify --init explicitly."
    fi
}

ctl_log() {
    printf '%s\n' "$*" >> "$(ctl_p init.log)"
}

ctl_sha256() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | awk '{ print $1 }'
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | awk '{ print $1 }'
    else
        return 1
    fi
}

ctl_verify_sums() {
    sums=$1
    asset=$2
    file=$3
    expected=$(awk -v f="$asset" '$2 == f || $2 == ("*" f) { print $1; exit }' "$sums")
    if [ -z "$expected" ]; then
        echo "No SHA-256 entry for ${asset} in SHA256SUMS." >&2
        return 1
    fi
    actual=$(ctl_sha256 "$file") || {
        echo "Neither sha256sum nor shasum is available; cannot verify the download." >&2
        return 1
    }
    if [ "$actual" != "$expected" ]; then
        echo "SHA-256 mismatch for ${asset} (expected ${expected}, got ${actual})." >&2
        return 1
    fi
}

ctl_download() {
    # Names stay private: this shell has no local variables, and callers keep using dest.
    dl_url=$1
    dl_dest=$2
    if [ -n "${CULSE_DOWNLOAD_SHIM:-}" ]; then
        "$CULSE_DOWNLOAD_SHIM" "$dl_url" "$dl_dest"
        return
    fi
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL "$dl_url" -o "$dl_dest"
    elif command -v wget >/dev/null 2>&1; then
        wget -qO "$dl_dest" "$dl_url"
    else
        echo "Need curl or wget to download $dl_url" >&2
        return 1
    fi
}

ctl_download_verified() {
    v_role=$1
    v_dest=$2
    v_asset="culse-${v_role}-linux-$(ctl_arch)"
    if [ "$VERSION" = "latest" ]; then
        v_base="https://github.com/${REPO}/releases/latest/download"
    else
        v_base="https://github.com/${REPO}/releases/download/${VERSION}"
    fi
    v_sums="${v_dest}.sha256"
    echo "Downloading ${v_base}/${v_asset} ..."
    if ! ctl_download "${v_base}/${v_asset}" "$v_dest"; then
        rm -f "$v_dest" "$v_sums"
        ctl_die "Download failed for ${v_asset}."
    fi
    if ! ctl_download "${v_base}/SHA256SUMS" "$v_sums"; then
        rm -f "$v_dest" "$v_sums"
        ctl_die "Could not download ${v_base}/SHA256SUMS; refusing to install an unverified binary."
    fi
    if ! ctl_verify_sums "$v_sums" "$v_asset" "$v_dest"; then
        rm -f "$v_dest" "$v_sums"
        ctl_die "Refusing to install an unverified binary."
    fi
    rm -f "$v_sums"
    echo "Verified SHA-256 checksum for ${v_asset}."
}

ctl_place_binary() {
    role=$1
    dest=$(ctl_p "usr/local/bin/culse-${role}")
    mkdir -p "$(dirname "$dest")"
    tmp="${dest}.tmp"
    if [ -n "$BINARY_SRC" ]; then
        cp "$BINARY_SRC" "$tmp"
    else
        ctl_download_verified "$role" "$tmp"
    fi
    chmod 0755 "$tmp"
    mv "$tmp" "$dest"
}

ctl_script_is_self() {
    [ -f "$1" ] || return 1
    awk 'index($0, "CULSE_CTL_SCRIPT=1") { ok = 1; exit } END { exit ok ? 0 : 1 }' "$1"
}

ctl_install_self() {
    dest=$(ctl_p usr/local/libexec/culse/culse-ctl)
    mkdir -p "$(dirname "$dest")"
    if [ -n "${CULSE_CTL_FILE:-}" ]; then
        cp "${CULSE_CTL_FILE}" "$dest"
    elif ctl_script_is_self "$0"; then
        cp "$0" "$dest"
    else
        if [ "$VERSION" = "latest" ]; then
            url="https://raw.githubusercontent.com/${REPO}/develop/packaging/install.sh"
        else
            url="https://raw.githubusercontent.com/${REPO}/${VERSION}/packaging/install.sh"
        fi
        echo "Downloading ${url} ..."
        self_tmp="${dest}.tmp"
        if ! ctl_download "$url" "$self_tmp"; then
            rm -f "$self_tmp"
            ctl_die "Could not download the manager script."
        fi
        mv "$self_tmp" "$dest"
    fi
    chmod 0755 "$dest"
    ctl_link_command
}

ctl_link_command() {
    dest=$(ctl_p usr/local/libexec/culse/culse-ctl)
    link=$(ctl_p usr/local/bin/culse-ctl)
    [ -f "$dest" ] || return 0
    mkdir -p "$(dirname "$link")"
    rm -f "$link"
    ln -sfn "$dest" "$link"
}

ctl_same_file() {
    [ -e "$1" ] && [ -e "$2" ] && [ "$1" -ef "$2" ]
}

ctl_refresh_manager() {
    dest=$(ctl_p usr/local/libexec/culse/culse-ctl)
    staged="${dest}.tmp"
    mkdir -p "$(dirname "$dest")"
    if [ -n "${CULSE_CTL_FILE:-}" ]; then
        cp "${CULSE_CTL_FILE}" "$staged"
    elif [ -n "${CULSE_CTL_SOURCE:-}" ] && ctl_script_is_self "$CULSE_CTL_SOURCE" \
        && ! ctl_same_file "$CULSE_CTL_SOURCE" "$dest"; then
        cp "$CULSE_CTL_SOURCE" "$staged"
    else
        if [ "$VERSION" = "latest" ]; then
            url="https://raw.githubusercontent.com/${REPO}/develop/packaging/install.sh"
        else
            url="https://raw.githubusercontent.com/${REPO}/${VERSION}/packaging/install.sh"
        fi
        echo "Downloading ${url} ..."
        if ! ctl_download "$url" "$staged"; then
            rm -f "$staged"
            ctl_die "Could not download the manager script."
        fi
    fi
    if ! ctl_script_is_self "$staged" || ! sh -n "$staged"; then
        rm -f "$staged"
        ctl_die "Downloaded manager script is not usable."
    fi
    if [ -f "$dest" ] && cmp -s "$staged" "$dest"; then
        rm -f "$staged"
    else
        mv "$staged" "$dest"
        chmod 0755 "$dest"
    fi
    ctl_link_command
}

ctl_write_units() {
    UNIT=$(ctl_p etc/systemd/system/culse.service)
    SVC=$(ctl_p etc/init.d/culse)
    mkdir -p "$(ctl_p run/culse)"
    # Debian's systemctl enable also runs update-rc.d when /etc/init.d/culse exists.
    # The OpenRC script has no LSB Default-Start, so that sync aborts the install.
    if [ "$INIT_SYS" = "openrc" ]; then
        rm -f "$UNIT"
    else
        rm -f "$SVC"
        mkdir -p "$(dirname "$UNIT")"
    fi
    if [ "$INIT_SYS" != "openrc" ]; then
    cat > "$UNIT" <<'EOF'
[Unit]
Description=culse service manager
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/libexec/culse/culse-ctl run
Restart=on-failure
RestartSec=3s

# The manager is root so it can install binaries and drop children to the culse user.
# Limits apply to both children: keep NETLINK for the agent, and do not set MemoryMax
# (the old per-role caps cannot both apply to one unit).
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
LockPersonality=yes
RestrictSUIDSGID=yes
SystemCallArchitectures=native
UMask=0077
# start-stop-daemon --chuid needs SETUID/SETGID; stopping the child needs KILL.
CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_KILL
ReadWritePaths=/var/lib/culse /etc/culse /run/culse
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
RuntimeDirectory=culse

[Install]
WantedBy=multi-user.target
EOF
    fi
    if [ "$INIT_SYS" = "openrc" ]; then
        mkdir -p "$(dirname "$SVC")"
    cat > "$SVC" <<'EOF'
#!/sbin/openrc-run

name="culse"
description="culse service manager"
command="/usr/local/libexec/culse/culse-ctl"
command_args="run"
pidfile="/run/culse/manager.pid"
# Child stderr is inherited, so the hub's one-time admin password lands here.
output_log="/var/log/culse.log"
error_log="/var/log/culse.log"

if command -v supervise-daemon >/dev/null 2>&1; then
    supervisor="supervise-daemon"
    respawn_delay=5
else
    command_background="yes"
fi

depend() {
    need net
    after firewall
}

start_pre() {
    checkpath --directory --mode 0755 /run/culse
    checkpath --file --mode 0640 /var/log/culse.log
}
EOF
        chmod 0755 "$SVC"
    fi
}

ctl_ensure_user() {
    [ "$PREFIX" = "/" ] || return 0
    if id culse >/dev/null 2>&1; then
        return 0
    fi
    if command -v useradd >/dev/null 2>&1; then
        useradd --system --no-create-home --shell /sbin/nologin culse
    elif command -v adduser >/dev/null 2>&1; then
        addgroup -S culse 2>/dev/null || true
        adduser -S -D -H -s /sbin/nologin -G culse culse
    else
        ctl_die "Neither useradd nor adduser found."
    fi
}

ctl_own() {
    [ "$PREFIX" = "/" ] || return 0
    chown root:culse "$1" 2>/dev/null || chown root "$1" || true
    chmod 0640 "$1"
}

ctl_role_file() {
    ctl_p "etc/culse/roles/$1"
}

ctl_role_state() {
    file=$(ctl_role_file "$1")
    if [ ! -f "$file" ]; then
        printf 'absent'
        return 0
    fi
    tr -d ' \t\r\n' < "$file"
}

ctl_write_role() {
    file=$(ctl_role_file "$1")
    mkdir -p "$(dirname "$file")"
    printf '%s\n' "$2" > "$file"
    ctl_own "$file"
}

ctl_require_installed() {
    if [ "$(ctl_role_state "$ROLE")" = "absent" ]; then
        ctl_die "${ROLE} is not installed."
    fi
}

ctl_migrate_legacy() {
    found=0
    for name in culse-hub culse-agent; do
        unit=$(ctl_p "etc/systemd/system/${name}.service")
        if [ -f "$unit" ]; then
            found=1
            if [ "$PREFIX" = "/" ]; then
                systemctl disable --now "$name" || true
                rm -f "$unit"
                systemctl daemon-reload || true
            else
                ctl_log "systemctl disable --now ${name}"
                rm -f "$unit"
                ctl_log "systemctl daemon-reload"
            fi
        fi
        legacy_svc=$(ctl_p "etc/init.d/${name}")
        if [ -f "$legacy_svc" ]; then
            found=1
            if [ "$PREFIX" = "/" ]; then
                rc-service "$name" stop || true
                rc-update del "$name" default || true
                rm -f "$legacy_svc"
            else
                ctl_log "rc-service ${name} stop"
                ctl_log "rc-update del ${name} default"
                rm -f "$legacy_svc"
            fi
        fi
    done
    if [ "$found" -eq 1 ]; then
        if [ ! -f "$(ctl_role_file hub)" ] && [ -f "$(ctl_p etc/culse/culse.ini)" ]; then
            ctl_write_role hub running
        fi
        if [ ! -f "$(ctl_role_file agent)" ] && [ -f "$(ctl_p etc/culse/agent.env)" ] && [ -f "$(ctl_p etc/culse/agent.token)" ]; then
            ctl_write_role agent running
        fi
    fi
}

ctl_read_hub() {
    envfile=$(ctl_p etc/culse/agent.env)
    url=$(sed -n 's/^CULSE_HUB=//p' "$envfile" 2>/dev/null | head -n 1)
    case "$url" in
        ws://?*|wss://?*) ;;
        *) return 1 ;;
    esac
    case "$url" in
        *[!A-Za-z0-9._~:/?@%+=,-]*) return 1 ;;
    esac
    printf '%s' "$url"
}

ctl_ssd() {
    if [ -n "${CULSE_SSD:-}" ]; then
        "$CULSE_SSD" "$@"
        return
    fi
    start-stop-daemon "$@"
}

ctl_role_alive() {
    pidfile=$(ctl_p "run/culse/$1.pid")
    [ -f "$pidfile" ] || return 1
    pid=$(cat "$pidfile")
    [ -n "$pid" ] || return 1
    kill -0 "$pid" 2>/dev/null
}

ctl_stop_role() {
    pidfile=$(ctl_p "run/culse/$1.pid")
    if [ -f "$pidfile" ]; then
        pid=$(cat "$pidfile")
        if [ -n "$pid" ]; then
            kill "$pid" 2>/dev/null || true
        fi
    fi
    if [ -n "${CULSE_SSD:-}" ] || command -v start-stop-daemon >/dev/null 2>&1; then
        ctl_ssd --stop --pidfile "$pidfile" --retry 5 || true
    fi
    rm -f "$pidfile"
}

ctl_start_role() {
    role=$1
    bin=$(ctl_p "usr/local/bin/culse-${role}")
    pidfile=$(ctl_p "run/culse/${role}.pid")
    if [ ! -f "$bin" ]; then
        echo "culse: missing ${bin}" >&2
        return 1
    fi
    if ctl_role_alive "$role"; then
        return 0
    fi
    rm -f "$pidfile"
    mkdir -p "$(dirname "$pidfile")"
    if [ -z "${CULSE_SSD:-}" ] && ! command -v start-stop-daemon >/dev/null 2>&1; then
        echo "culse: start-stop-daemon is required" >&2
        return 1
    fi
    if [ "$role" = "hub" ]; then
        ini=$(ctl_p etc/culse/culse.ini)
        ctl_ssd --start --chuid culse:culse --background --make-pidfile \
            --pidfile "$pidfile" --exec "$bin" -- -c "$ini"
    else
        url=$(ctl_read_hub) || {
            echo "culse: CULSE_HUB in agent.env is missing or not a ws:// or wss:// URL" >&2
            return 1
        }
        token=$(ctl_p etc/culse/agent.token)
        ctl_ssd --start --chuid culse:culse --background --make-pidfile \
            --pidfile "$pidfile" --exec "$bin" -- --hub "$url" --token-file "$token"
    fi
}

ctl_reconcile() {
    for role in hub agent; do
        state=$(ctl_role_state "$role")
        if [ "$state" = "running" ]; then
            if ! ctl_role_alive "$role"; then
                ctl_start_role "$role" || echo "culse: failed to start ${role}" >&2
            fi
        elif ctl_role_alive "$role"; then
            ctl_stop_role "$role" || true
        fi
    done
}

# Called from install/update/start, before the sandboxed service starts.
# The service capability set cannot chown or chmod a directory owned by culse.
ctl_ensure_data_dir() {
    mkdir -p "$(ctl_p var/lib/culse)"
    if [ "$PREFIX" = "/" ]; then
        chown culse:culse "$(ctl_p var/lib/culse)" 2>/dev/null || true
        chmod 0750 "$(ctl_p var/lib/culse)" || true
    fi
}

ctl_ensure_service() {
    # systemd ReadWritePaths requires this directory even on agent-only hosts.
    ctl_ensure_data_dir
    ctl_write_units
    if [ "$PREFIX" != "/" ]; then
        if [ "$INIT_SYS" = "openrc" ]; then
            ctl_log "rc-update add culse default"
            ctl_log "rc-service culse start"
        else
            ctl_log "systemctl daemon-reload"
            ctl_log "systemctl enable --now culse"
        fi
        ctl_reconcile || true
        return 0
    fi
    if [ "$INIT_SYS" = "openrc" ]; then
        rc-update add culse default
        if ! rc-service culse status >/dev/null 2>&1; then
            rc-service culse start
        else
            kill -HUP "$(cat "$(ctl_p run/culse/manager.pid)")" 2>/dev/null || true
        fi
    else
        systemctl daemon-reload
        systemctl enable --now culse
        if [ -f "$(ctl_p run/culse/manager.pid)" ]; then
            kill -HUP "$(cat "$(ctl_p run/culse/manager.pid)")" 2>/dev/null || true
        fi
    fi
}

ctl_disable_service() {
    ctl_stop_role hub || true
    ctl_stop_role agent || true
    if [ "$PREFIX" != "/" ]; then
        if [ "$INIT_SYS" = "openrc" ]; then
            ctl_log "rc-service culse stop"
            ctl_log "rc-update del culse default"
        else
            ctl_log "systemctl disable --now culse"
        fi
        rm -f "$(ctl_p etc/systemd/system/culse.service)" "$(ctl_p etc/init.d/culse)"
        rm -f "$(ctl_p usr/local/bin/culse-ctl)"
        return 0
    fi
    if [ "$INIT_SYS" = "systemd" ] || { [ "$INIT_SYS" = "auto" ] && command -v systemctl >/dev/null 2>&1; }; then
        systemctl disable --now culse || true
        rm -f /etc/systemd/system/culse.service
        systemctl daemon-reload || true
    fi
    if [ -f /etc/init.d/culse ]; then
        rc-service culse stop || true
        rc-update del culse default || true
        rm -f /etc/init.d/culse
    fi
    rm -f /usr/local/bin/culse-ctl
}

ctl_notify() {
    ctl_ensure_data_dir
    if [ "$PREFIX" != "/" ]; then
        ctl_reconcile || true
        return 0
    fi
    pidfile=$(ctl_p run/culse/manager.pid)
    if [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
        kill -HUP "$(cat "$pidfile")" || true
        return 0
    fi
    ctl_ensure_service
}

ctl_any_role() {
    [ -f "$(ctl_role_file hub)" ] || [ -f "$(ctl_role_file agent)" ]
}

ctl_write_agent_files() {
    token_file=$(ctl_p etc/culse/agent.token)
    env_file=$(ctl_p etc/culse/agent.env)
    mkdir -p "$(dirname "$token_file")"
    old_umask=$(umask)
    umask 077
    printf '%s\n' "$TOKEN" > "$token_file"
    printf 'CULSE_HUB=%s\n' "$HUB_URL" > "$env_file"
    umask "$old_umask"
    ctl_own "$token_file"
    ctl_own "$env_file"
}

ctl_write_hub_ini() {
    ini=$(ctl_p etc/culse/culse.ini)
    ctl_ensure_data_dir
    mkdir -p "$(dirname "$ini")"
    if [ -f "$ini" ]; then
        echo "Keeping existing ${ini} (--listen is not applied to it)."
        LISTEN_ADDR=""
        LISTEN_PORT=""
        return 0
    fi
    ctl_validate_listen
    cat > "$ini" <<EOF
[hub]
listen_addr = ${LISTEN_ADDR}
listen_port = ${LISTEN_PORT}
sqlite_path = /var/lib/culse/culse.db
secrets_file = /etc/culse/secrets.ini
EOF
    ctl_own "$ini"
}

ctl_set_listen() {
    ini=$(ctl_p etc/culse/culse.ini)
    if [ ! -f "$ini" ]; then
        ctl_die "No ${ini}; install hub first."
    fi
    ctl_validate_listen
    tmp="${ini}.tmp"
    awk -v a="$LISTEN_ADDR" -v p="$LISTEN_PORT" '
        /^listen_addr[[:space:]]*=/ { print "listen_addr = " a; next }
        /^listen_port[[:space:]]*=/ { print "listen_port = " p; next }
        { print }
    ' "$ini" > "$tmp"
    mv "$tmp" "$ini"
    ctl_own "$ini"
}

ctl_hub_notes() {
    [ "$ROLE" = "hub" ] || return 0
    if [ -n "$LISTEN_ADDR" ]; then
        echo "culse-hub listens on http://${LISTEN_ADDR}:${LISTEN_PORT}; put a TLS reverse proxy in front of it"
        echo "(examples: packaging/reverse-proxy/). To change the address: $0 set --role hub --listen <addr:port>"
    fi
    echo "First sign-in: user \"admin\"; the generated password is printed once in the culse service log"
    if [ "$INIT_SYS" = "systemd" ]; then
        echo "  journalctl -u culse | grep 'initial admin login'"
    else
        echo "  grep 'initial admin login' /var/log/culse.log"
    fi
}

ctl_cmd_install() {
    ctl_validate_role
    if [ "$ROLE" = "agent" ]; then
        if [ -z "$HUB_URL" ] || [ -z "$TOKEN" ]; then
            ctl_die "Agent installation requires --hub and --token."
        fi
        ctl_validate_hub
    else
        if [ -z "$LISTEN" ]; then
            LISTEN="127.0.0.1:28080"
        fi
    fi
    ctl_ensure_user
    mkdir -p "$(ctl_p etc/culse)"
    ctl_migrate_legacy
    ctl_install_self
    if [ "$ROLE" = "agent" ]; then
        ctl_write_agent_files
    else
        ctl_write_hub_ini
    fi
    ctl_place_binary "$ROLE"
    ctl_write_role "$ROLE" running
    ctl_ensure_service
    echo "Installed ${ROLE} under the culse service (${INIT_SYS})."
    ctl_hub_notes
}

ctl_cmd_update() {
    ctl_validate_role
    ctl_migrate_legacy
    ctl_require_installed
    ctl_refresh_manager
    ctl_ensure_data_dir
    ctl_place_binary "$ROLE"
    if [ "$(ctl_role_state "$ROLE")" = "running" ]; then
        ctl_stop_role "$ROLE" || true
        ctl_notify
    fi
    rm -f "$(ctl_p usr/local/libexec/culse/culse-ctl.running)"
    echo "Updated ${ROLE}."
}

ctl_cmd_start() {
    ctl_validate_role
    ctl_require_installed
    ctl_write_role "$ROLE" running
    ctl_ensure_service
    echo "Started ${ROLE}."
}

ctl_cmd_stop() {
    ctl_validate_role
    ctl_require_installed
    ctl_write_role "$ROLE" stopped
    ctl_stop_role "$ROLE" || true
    ctl_notify
    echo "Stopped ${ROLE}."
}

ctl_cmd_uninstall() {
    ctl_validate_role
    if [ "$PURGE" -eq 1 ] && [ "$ROLE" != "hub" ]; then
        ctl_die "--purge-data applies only to hub."
    fi
    ctl_require_installed
    ctl_stop_role "$ROLE" || true
    rm -f "$(ctl_p "usr/local/bin/culse-${ROLE}")"
    rm -f "$(ctl_role_file "$ROLE")"
    if [ "$ROLE" = "agent" ]; then
        rm -f "$(ctl_p etc/culse/agent.env)" "$(ctl_p etc/culse/agent.token)"
    else
        rm -f "$(ctl_p etc/culse/culse.ini)"
        if [ "$PURGE" -eq 1 ]; then
            rm -rf "$(ctl_p var/lib/culse)"
            rm -f "$(ctl_p etc/culse/secrets.ini)"
        fi
    fi
    if ctl_any_role; then
        ctl_notify
        echo "Uninstalled ${ROLE}."
    else
        ctl_disable_service
        echo "Uninstalled ${ROLE} and disabled the culse service."
    fi
}

ctl_ini_value() {
    awk -v key="$2" '
        $0 ~ "^" key "[[:space:]]*=" {
            sub("^" key "[[:space:]]*=[[:space:]]*", "")
            print
            exit
        }
    ' "$1" 2>/dev/null
}

ctl_cmd_info() {
    printf '########################################################\n'
    printf '#################### culse-ctl info ####################\n'
    printf '########################################################\n'
    printf 'manager: %s\n' "$CTL_VERSION"
    printf '########################################################\n'
    printf '#################### culse-hub info ####################\n'
    printf '########################################################\n'
    printf 'hub: '
    if [ "$(ctl_role_state hub)" = "absent" ]; then
        printf 'not installed\n'
    else
        if ctl_role_alive hub; then
            printf 'running\n'
        else
            printf 'stopped\n'
        fi
        hub_bin=$(ctl_p usr/local/bin/culse-hub)
        hub_ver=""
        if [ -x "$hub_bin" ]; then
            hub_ver=$( "$hub_bin" --version 2>/dev/null | head -n 1 || true)
        fi
        if [ -z "$hub_ver" ]; then
            hub_ver="unknown"
        fi
        printf 'version: %s\n' "$hub_ver"
        ini=$(ctl_p etc/culse/culse.ini)
        addr=$(ctl_ini_value "$ini" listen_addr)
        port=$(ctl_ini_value "$ini" listen_port)
        printf 'listen: %s:%s\n' "$addr" "$port"
        secrets=$(ctl_p etc/culse/secrets.ini)
        user=$(ctl_ini_value "$secrets" admin_user)
        pw=$(ctl_ini_value "$secrets" admin_password)
        printf 'admin_user: %s\n' "$user"
        if [ -n "$pw" ]; then
            printf 'admin_password: %s\n' "$pw"
        else
            printf 'admin_password: unavailable\n'
        fi
    fi
    printf '########################################################\n'
    printf '#################### culse-agent info###################\n'
    printf '########################################################\n'
    printf 'agent: '
    if [ "$(ctl_role_state agent)" = "absent" ]; then
        printf 'not installed\n'
    else
        if ctl_role_alive agent; then
            printf 'running\n'
        else
            printf 'stopped\n'
        fi
        agent_bin=$(ctl_p usr/local/bin/culse-agent)
        agent_ver=""
        if [ -x "$agent_bin" ]; then
            agent_ver=$( "$agent_bin" --version 2>/dev/null | head -n 1 || true)
        fi
        if [ -z "$agent_ver" ]; then
            agent_ver="unknown"
        fi
        printf 'version: %s\n' "$agent_ver"
        url=$(ctl_ini_value "$(ctl_p etc/culse/agent.env)" CULSE_HUB)
        token=""
        if [ -f "$(ctl_p etc/culse/agent.token)" ]; then
            token=$(tr -d ' \t\r\n' < "$(ctl_p etc/culse/agent.token)")
        fi
        printf 'hub: %s\n' "$url"
        printf 'token: %s\n' "$token"
    fi
}

ctl_cmd_set() {
    ctl_validate_role
    ctl_require_installed
    state=$(ctl_role_state "$ROLE")
    if [ "$ROLE" = "agent" ]; then
        if [ -z "$HUB_URL" ] && [ -z "$TOKEN" ]; then
            ctl_die "set agent requires --hub or --token."
        fi
        if [ -n "$HUB_URL" ]; then
            ctl_validate_hub
            printf 'CULSE_HUB=%s\n' "$HUB_URL" > "$(ctl_p etc/culse/agent.env)"
            ctl_own "$(ctl_p etc/culse/agent.env)"
        fi
        if [ -n "$TOKEN" ]; then
            old_umask=$(umask)
            umask 077
            printf '%s\n' "$TOKEN" > "$(ctl_p etc/culse/agent.token)"
            umask "$old_umask"
            ctl_own "$(ctl_p etc/culse/agent.token)"
        fi
    else
        if [ -z "$LISTEN" ]; then
            ctl_die "set hub requires --listen."
        fi
        ctl_set_listen
    fi
    if [ "$state" = "running" ]; then
        ctl_stop_role "$ROLE" || true
        ctl_notify
    fi
    echo "Updated ${ROLE} settings."
}

ctl_on_term() {
    CTL_EXIT=1
}

ctl_run() {
    # systemd starts this inside the unit sandbox. Only ensure the directory exists.
    mkdir -p "$(ctl_p var/lib/culse)"
    mkdir -p "$(ctl_p run/culse)"
    printf '%s\n' "$$" > "$(ctl_p run/culse/manager.pid)"
    trap ctl_on_term TERM INT
    trap ctl_reconcile HUP
    while [ "$CTL_EXIT" -eq 0 ]; do
        ctl_reconcile || true
        if [ "$CTL_EXIT" -eq 0 ]; then
            sleep 1 || true
        fi
    done
    ctl_stop_role hub || true
    ctl_stop_role agent || true
    rm -f "$(ctl_p run/culse/manager.pid)"
}

ctl_main() {
    while [ "$#" -gt 0 ]; do
        case "$1" in
            --role) ROLE=${2:-}; shift 2 ;;
            --hub) HUB_URL=${2:-}; shift 2 ;;
            --token) TOKEN=${2:-}; shift 2 ;;
            --listen) LISTEN=${2:-}; shift 2 ;;
            --init) INIT_SYS=${2:-}; shift 2 ;;
            --binary) BINARY_SRC=${2:-}; shift 2 ;;
            --version) VERSION=${2:-}; shift 2 ;;
            --purge-data) PURGE=1; shift ;;
            -h|--help) ctl_usage; exit 0 ;;
            *) echo "Unknown option: $1" >&2; ctl_usage >&2; exit 2 ;;
        esac
    done
    ctl_require_root
    ctl_validate_version
    if [ -n "$BINARY_SRC" ] && [ ! -f "$BINARY_SRC" ]; then
        ctl_die "Binary not found: $BINARY_SRC"
    fi
    if [ -n "$LISTEN" ]; then
        ctl_validate_listen
    fi
    ctl_detect_init
    case "$COMMAND" in
        run) ctl_run ;;
        install) ctl_cmd_install ;;
        update) ctl_cmd_update ;;
        start) ctl_cmd_start ;;
        stop) ctl_cmd_stop ;;
        uninstall) ctl_cmd_uninstall ;;
        set) ctl_cmd_set ;;
        info) ctl_cmd_info ;;
        *) ctl_die "Unknown command: $COMMAND" ;;
    esac
}

if [ "${CULSE_SOURCE_ONLY:-}" != "1" ]; then
    # Replacing the installed script while this shell is still reading it can
    # make the shell resume at the wrong line. Run update from a copy instead.
    if [ "${1:-}" = "update" ] && [ "${CULSE_CTL_REEXEC:-}" != "1" ] \
        && [ -f "$0" ] && ctl_script_is_self "$0"; then
        ctl_require_root
        run_copy=$(ctl_p usr/local/libexec/culse/culse-ctl.running)
        mkdir -p "$(dirname "$run_copy")"
        cp "$0" "$run_copy"
        chmod 0755 "$run_copy"
        case "$0" in
            /*) CULSE_CTL_SOURCE=$0 ;;
            *) CULSE_CTL_SOURCE=$(pwd)/$0 ;;
        esac
        CULSE_CTL_REEXEC=1
        export CULSE_CTL_SOURCE CULSE_CTL_REEXEC
        exec sh "$run_copy" "$@"
    fi
    if [ "$#" -gt 0 ]; then
        case "$1" in
            install|update|start|stop|uninstall|set|info|run)
                COMMAND=$1
                shift
                ;;
        esac
    fi
    ctl_main "$@"
fi
