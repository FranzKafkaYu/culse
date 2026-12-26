#!/bin/sh
# Exercises packaging/install.sh under a temporary CULSE_PREFIX.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
CTL="$ROOT/packaging/install.sh"
TMP=$(mktemp -d)
trap 'cleanup; rm -rf "$TMP"' EXIT INT TERM

fail() {
    echo "FAIL: $*" >&2
    exit 1
}

cleanup() {
    for pidfile in "$TMP"/run/culse/*.pid; do
        [ -f "$pidfile" ] || continue
        kill "$(cat "$pidfile")" 2>/dev/null || true
    done
}

reset_tree() {
    cleanup
    rm -rf "${TMP:?}/etc" "${TMP:?}/usr" "${TMP:?}/var" "${TMP:?}/run" "${TMP:?}/init.log" "${TMP:?}/ssd.log"
}

BIN_DIR="$TMP/bins"
mkdir -p "$BIN_DIR"
printf 'agent-v1\n' > "$BIN_DIR/agent"
printf 'agent-v2\n' > "$BIN_DIR/agent2"
printf 'hub-v1\n' > "$BIN_DIR/hub"
printf 'old-agent\n' > "$BIN_DIR/old-agent"

cat > "$TMP/ssd" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >> "${CULSE_SSD_LOG:?}"
pidfile=
prev=
start=0
stop=0
for arg in "$@"; do
    if [ "$prev" = "--pidfile" ]; then
        pidfile=$arg
    fi
    if [ "$arg" = "--start" ]; then
        start=1
    fi
    if [ "$arg" = "--stop" ]; then
        stop=1
    fi
    prev=$arg
done
if [ "$start" -eq 1 ]; then
    sleep 300 &
    printf '%s\n' "$!" > "$pidfile"
fi
if [ "$stop" -eq 1 ] && [ -f "$pidfile" ]; then
    kill "$(cat "$pidfile")" 2>/dev/null || true
    rm -f "$pidfile"
fi
exit 0
EOF
chmod 0755 "$TMP/ssd"

cat > "$TMP/download-shim" <<'EOF'
#!/bin/sh
url=$1
dest=$2
case "$url" in
    *SHA256SUMS)
        for name in culse-agent-linux-amd64 culse-agent-linux-arm64 culse-hub-linux-amd64 culse-hub-linux-arm64; do
            printf '0000000000000000000000000000000000000000000000000000000000000000  %s\n' "$name"
        done > "$dest"
        ;;
    *)
        printf 'x\n' > "$dest"
        ;;
esac
EOF
chmod 0755 "$TMP/download-shim"

export CULSE_PREFIX="$TMP"
export CULSE_UID=0
export CULSE_CTL_FILE="$CTL"
export CULSE_SSD="$TMP/ssd"
export CULSE_SSD_LOG="$TMP/ssd.log"

run_ctl() {
    sh "$CTL" "$@"
}

role_state() {
    file="$TMP/etc/culse/roles/$1"
    if [ ! -f "$file" ]; then
        printf 'absent'
        return 0
    fi
    tr -d ' \t\r\n' < "$file"
}

pid_of() {
    cat "$TMP/run/culse/$1.pid"
}

assert_eq() {
    [ "$1" = "$2" ] || fail "$3: got [$1] want [$2]"
}

assert_file() {
    [ -f "$1" ] || fail "missing file $1"
}

assert_absent() {
    [ ! -e "$1" ] || fail "unexpected file $1"
}

install_agent() {
    run_ctl install --role agent --hub wss://hub.example/ws/agent --token secret --binary "$BIN_DIR/agent"
}

install_hub() {
    run_ctl install --role hub --binary "$BIN_DIR/hub"
}

# --- only the agent ---
reset_tree
install_agent
assert_eq "$(role_state agent)" "running" "agent state"
assert_eq "$(role_state hub)" "absent" "hub state"
assert_absent "$TMP/run/culse/hub.pid"
assert_file "$TMP/run/culse/agent.pid"
assert_eq "$(cat "$TMP/etc/culse/agent.token")" "secret" "token"
assert_eq "$(cat "$TMP/etc/culse/agent.env")" "CULSE_HUB=wss://hub.example/ws/agent" "env"
grep -F -x "systemctl enable --now culse" "$TMP/init.log" >/dev/null || fail "manager was not enabled"
assert_file "$TMP/usr/local/bin/culse-ctl"
grep -F -- "--chuid culse:culse" "$TMP/ssd.log" >/dev/null || fail "child was not dropped to culse"
assert_file "$TMP/etc/systemd/system/culse.service"
assert_absent "$TMP/etc/init.d/culse"
mkdir -p "$TMP/etc/init.d"
printf '#!/sbin/openrc-run\n' > "$TMP/etc/init.d/culse"
run_ctl install --role agent --hub wss://hub.example/ws/agent --token secret --binary "$BIN_DIR/agent"
assert_absent "$TMP/etc/init.d/culse"
echo "ok agent-only"

# --- legacy flags are install ---
reset_tree
run_ctl --role agent --hub wss://hub.example/ws/agent --token secret --binary "$BIN_DIR/agent"
assert_eq "$(role_state agent)" "running" "legacy install"
echo "ok legacy-install"

# --- checksum failure keeps the old binary ---
reset_tree
install_agent
cp "$BIN_DIR/old-agent" "$TMP/usr/local/bin/culse-agent"
if CULSE_DOWNLOAD_SHIM="$TMP/download-shim" run_ctl update --role agent; then
    fail "bad checksum should fail"
fi
assert_eq "$(cat "$TMP/usr/local/bin/culse-agent")" "old-agent" "binary after bad checksum"
assert_eq "$(cat "$TMP/etc/culse/agent.token")" "secret" "token after bad checksum"
echo "ok checksum"

# --- update keeps credentials and restarts only the agent ---
reset_tree
install_hub
install_agent
hub_pid=$(pid_of hub)
: > "$TMP/ssd.log"
run_ctl update --role agent --binary "$BIN_DIR/agent2"
assert_eq "$(cat "$TMP/usr/local/bin/culse-agent")" "agent-v2" "updated binary"
assert_eq "$(cat "$TMP/etc/culse/agent.token")" "secret" "token after update"
assert_eq "$(cat "$TMP/etc/culse/agent.env")" "CULSE_HUB=wss://hub.example/ws/agent" "env after update"
assert_eq "$(pid_of hub)" "$hub_pid" "hub pid after agent update"
if grep -F "culse-hub" "$TMP/ssd.log" >/dev/null 2>&1; then
    fail "agent update touched hub"
fi
cp "$CTL" "$TMP/newer-ctl"
printf '\n# newer-manager\n' >> "$TMP/newer-ctl"
CULSE_CTL_FILE="$TMP/newer-ctl" run_ctl update --role agent --binary "$BIN_DIR/agent2"
grep -F -x "# newer-manager" "$TMP/usr/local/libexec/culse/culse-ctl" >/dev/null || fail "update did not replace culse-ctl"
assert_absent "$TMP/usr/local/libexec/culse/culse-ctl.running"
echo "ok update"

# --- stop keeps the installation; start of a missing role fails ---
reset_tree
install_hub
run_ctl stop --role hub
assert_eq "$(role_state hub)" "stopped" "stopped state"
assert_absent "$TMP/run/culse/hub.pid"
assert_file "$TMP/usr/local/bin/culse-hub"
[ -d "$TMP/var/lib/culse" ] || fail "hub data directory was removed"
if grep -F -x "systemctl disable --now culse" "$TMP/init.log" >/dev/null 2>&1; then
    fail "stop disabled the manager"
fi
if run_ctl start --role agent; then
    fail "start of missing agent should fail"
fi
run_ctl start --role hub
assert_eq "$(role_state hub)" "running" "restarted hub"
assert_file "$TMP/run/culse/hub.pid"
echo "ok stop-start"

# --- a dead role is restarted without touching the other ---
reset_tree
install_hub
install_agent
hub_pid=$(pid_of hub)
agent_pid=$(pid_of agent)
kill "$agent_pid" 2>/dev/null || true
# shellcheck disable=SC1090
CULSE_SOURCE_ONLY=1 . "$CTL"
unset CULSE_SOURCE_ONLY
ctl_reconcile
new_agent=$(pid_of agent)
assert_eq "$(pid_of hub)" "$hub_pid" "hub pid after agent exit"
[ "$new_agent" != "$agent_pid" ] || fail "agent was not restarted"
echo "ok restart-one"

# --- agent hub address and hub listen address ---
reset_tree
install_hub
install_agent
hub_pid=$(pid_of hub)
agent_pid=$(pid_of agent)
run_ctl set --role agent --hub wss://other.example/ws/agent
assert_eq "$(cat "$TMP/etc/culse/agent.env")" "CULSE_HUB=wss://other.example/ws/agent" "new hub"
assert_eq "$(cat "$TMP/etc/culse/agent.token")" "secret" "token after set"
assert_eq "$(pid_of hub)" "$hub_pid" "hub pid after agent set"
[ "$(pid_of agent)" != "$agent_pid" ] || fail "agent was not restarted after set"
run_ctl set --role hub --listen 127.0.0.1:9999
grep -F -x "listen_port = 9999" "$TMP/etc/culse/culse.ini" >/dev/null || fail "listen port was not updated"
assert_eq "$(cat "$TMP/etc/culse/agent.env")" "CULSE_HUB=wss://other.example/ws/agent" "env after hub set"
echo "ok settings"

# --- uninstall agent leaves hub; hub data stays unless purged ---
reset_tree
install_hub
install_agent
hub_pid=$(pid_of hub)
printf 'db\n' > "$TMP/var/lib/culse/culse.db"
printf 'secret-ini\n' > "$TMP/etc/culse/secrets.ini"
run_ctl uninstall --role agent
assert_absent "$TMP/usr/local/bin/culse-agent"
assert_absent "$TMP/etc/culse/agent.env"
assert_absent "$TMP/etc/culse/agent.token"
assert_eq "$(pid_of hub)" "$hub_pid" "hub pid after agent uninstall"
assert_eq "$(role_state hub)" "running" "hub still installed"
if grep -F -x "systemctl disable --now culse" "$TMP/init.log" >/dev/null 2>&1; then
    fail "uninstalling agent disabled the manager"
fi
run_ctl uninstall --role hub
assert_absent "$TMP/etc/culse/culse.ini"
assert_file "$TMP/var/lib/culse/culse.db"
assert_file "$TMP/etc/culse/secrets.ini"
echo "ok uninstall-keep-data"

reset_tree
install_hub
printf 'db\n' > "$TMP/var/lib/culse/culse.db"
printf 'secret-ini\n' > "$TMP/etc/culse/secrets.ini"
run_ctl uninstall --role hub --purge-data
assert_absent "$TMP/var/lib/culse/culse.db"
assert_absent "$TMP/etc/culse/secrets.ini"
echo "ok purge"

# --- last role disables the manager ---
reset_tree
install_agent
run_ctl uninstall --role agent
assert_eq "$(role_state agent)" "absent" "agent removed"
grep -F -x "systemctl disable --now culse" "$TMP/init.log" >/dev/null || fail "manager was not disabled"
assert_absent "$TMP/usr/local/bin/culse-ctl"
echo "ok last-role"

# --- non-root changes nothing ---
reset_tree
install_agent
if CULSE_UID=1000 run_ctl update --role agent --binary "$BIN_DIR/agent2"; then
    fail "non-root update should fail"
fi
assert_eq "$(cat "$TMP/usr/local/bin/culse-agent")" "agent-v1" "binary after non-root"
assert_eq "$(cat "$TMP/etc/culse/agent.token")" "secret" "token after non-root"
echo "ok non-root"

# --- legacy unit is removed and config is kept ---
reset_tree
mkdir -p "$TMP/etc/systemd/system" "$TMP/etc/culse" "$TMP/var/lib/culse"
printf 'legacy\n' > "$TMP/etc/systemd/system/culse-hub.service"
cat > "$TMP/etc/culse/culse.ini" <<'EOF'
[hub]
listen_addr = 10.0.0.1
listen_port = 9
marker = KEEP
EOF
printf 'db\n' > "$TMP/var/lib/culse/culse.db"
run_ctl update --role hub --binary "$BIN_DIR/hub"
assert_absent "$TMP/etc/systemd/system/culse-hub.service"
grep -F -x "marker = KEEP" "$TMP/etc/culse/culse.ini" >/dev/null || fail "legacy ini was rewritten"
assert_file "$TMP/var/lib/culse/culse.db"
assert_eq "$(role_state hub)" "running" "legacy hub adopted"
grep -F -x "systemctl disable --now culse-hub" "$TMP/init.log" >/dev/null || fail "legacy unit was not disabled"
echo "ok legacy-unit"

# --- existing ini ignores --listen; OpenRC registers one service ---
reset_tree
mkdir -p "$TMP/etc/culse"
printf 'listen_port = 9\n' > "$TMP/etc/culse/culse.ini"
CULSE_INIT=openrc run_ctl install --role hub --listen 127.0.0.1:28080 --binary "$BIN_DIR/hub"
grep -F -x "listen_port = 9" "$TMP/etc/culse/culse.ini" >/dev/null || fail "install rewrote listen"
grep -F -x "rc-update add culse default" "$TMP/init.log" >/dev/null || fail "openrc service was not registered"
assert_absent "$TMP/etc/init.d/culse-hub"
assert_file "$TMP/etc/init.d/culse"
assert_absent "$TMP/etc/systemd/system/culse.service"
echo "ok keep-listen-openrc"

# Download must not clobber the caller's dest (POSIX sh has no local variables).
printf 'ok\n' > "$TMP/payload"
CULSE_GOOD_SHA=$(sha256sum "$TMP/payload" | awk '{ print $1 }')
export CULSE_GOOD_SHA
cat > "$TMP/good-download" <<'EOF'
#!/bin/sh
url=$1
dest=$2
case "$url" in
    *SHA256SUMS)
        for name in culse-agent-linux-amd64 culse-agent-linux-arm64 culse-hub-linux-amd64 culse-hub-linux-arm64; do
            printf '%s  %s\n' "$CULSE_GOOD_SHA" "$name"
        done > "$dest"
        ;;
    *)
        printf 'ok\n' > "$dest"
        ;;
esac
EOF
chmod 0755 "$TMP/good-download"
reset_tree
# stdin keeps $0 from being the script, so install_self takes the download path.
(
    unset CULSE_CTL_FILE
    CULSE_DOWNLOAD_SHIM="$TMP/good-download" sh -s install --role hub
) < "$CTL"
assert_eq "$(cat "$TMP/usr/local/libexec/culse/culse-ctl")" "ok" "manager script"
assert_absent "$TMP/usr/local/libexec/culse/culse-ctl.tmp"
assert_eq "$(cat "$TMP/usr/local/bin/culse-hub")" "ok" "downloaded hub binary"
assert_absent "$TMP/usr/local/bin/culse-hub.tmp"
echo "ok download-dest"

echo "PASS: culse-ctl"
