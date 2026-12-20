#!/bin/sh
# Fails when a unit file or init script embedded in packaging/install.sh differs from its
# canonical copy under packaging/. The heredocs appear in install.sh in this order.
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
INSTALL="$ROOT/packaging/install.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM

awk -v dir="$TMP" '
  /^[[:space:]]*cat > "\$(UNIT|SVC)" <<'\''EOF'\''$/ { n++; out = dir "/embedded." n; printf "" > out; inblock = 1; next }
  inblock && /^EOF$/ { inblock = 0; close(out); next }
  inblock { print > out }
' "$INSTALL"

fail=0
n=0
for rel in systemd/culse.service openrc/culse; do
  n=$((n + 1))
  if [ ! -f "$TMP/embedded.$n" ]; then
    echo "check_packaging_sync: install.sh has no embedded copy number $n ($rel)" >&2
    fail=1
    continue
  fi
  if ! diff -u "$ROOT/packaging/$rel" "$TMP/embedded.$n" >&2; then
    echo "check_packaging_sync: packaging/$rel differs from its copy in install.sh" >&2
    fail=1
  fi
done
if [ -f "$TMP/embedded.$((n + 1))" ]; then
  echo "check_packaging_sync: install.sh embeds more files than this script knows about" >&2
  fail=1
fi

[ "$fail" -eq 0 ] && echo "PASS: install.sh heredocs match packaging/."
exit "$fail"
