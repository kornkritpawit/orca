#!/usr/bin/env bash
# Proves the feature with the built apps: this Mac pairs with a hub and types on a host only the hub knows.
# ORCA_E2E_SSH holds the ssh arguments that reach the test machine as root.
# e2e.sh <rpm> <mac zip>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
rpm=$1
zip=$2
port=16790
read -r -a target <<< "${ORCA_E2E_SSH:?set ORCA_E2E_SSH to the ssh arguments of the test machine}"
remote() { ssh -o BatchMode=yes -o LogLevel=ERROR "${target[@]}" "$@"; }

work=$(mktemp -d)
forward=
cleanup() {
  [ -z "$forward" ] || kill "$forward" 2>/dev/null || true
  remote 'bash /root/e2e-hub.sh stop; rm -f /root/e2e-hub.sh /root/e2e.rpm' || true
  rm -rf "$work"
}
trap cleanup EXIT

remote 'cat > /root/e2e-hub.sh' < "$here/e2e-hub.sh"
remote 'cat > /root/e2e.rpm' < "$rpm"
remote 'bash /root/e2e-hub.sh start /root/e2e.rpm'

link=$(remote "bash /root/e2e-hub.sh link 127.0.0.1:$port")
# Pairing for the first time is what makes the hub listen beyond loopback.
hub_port=$(remote "for i in \$(seq 30); do
  port=\$(ss -ltnpH | sed -n 's/.*0\.0\.0\.0:\([0-9]*\) .*orca-ide.*/\1/p' | head -1)
  if [ -n \"\$port\" ]; then echo \$port; break; fi
  sleep 1
done")
[ -n "$hub_port" ] || { echo "The hub never opened its port" >&2; exit 1; }
ssh -o BatchMode=yes -o LogLevel=ERROR -o ExitOnForwardFailure=yes -N \
  -L "127.0.0.1:$port:127.0.0.1:$hub_port" "${target[@]}" &
forward=$!
for _ in $(seq 30); do nc -z 127.0.0.1 "$port" 2>/dev/null && break; sleep 0.5; done

ditto -x -k "$zip" "$work"
marker=e2e-$(date +%s)
node "$here/e2e-laptop.mjs" "$work/Orca.app" "$link" "$marker"
[ "$(remote 'bash /root/e2e-hub.sh read')" = "$marker" ] || { echo "The laptop's text did not reach the host" >&2; exit 1; }
echo "[shared-hosts] laptop -> hub -> SSH host works, and a used pairing link is refused"
