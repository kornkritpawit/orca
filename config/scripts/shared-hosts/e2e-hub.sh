#!/usr/bin/env bash
# The hub half of e2e.sh. Runs as root on a disposable Rocky Linux 9 machine with accounts `hub` and `dev`.
# e2e-hub.sh start <rpm> | link <address> | read | stop
set -euo pipefail
root=/home/hub/e2e
app=/opt/Orca
as_hub() {
  runuser -u hub -- env HOME=$root/home XDG_CONFIG_HOME=$root/home/.config \
    ORCA_USER_DATA_PATH=$root/home/.config/orca PATH=/usr/bin:/bin "$@"
}
rpc() { as_hub env ELECTRON_RUN_AS_NODE=1 timeout 170 $app/orca-ide $root/rpc.cjs "$@"; }
stop() {
  systemctl stop orca-e2e 2>/dev/null || true
  systemctl reset-failed orca-e2e 2>/dev/null || true
  pkill -9 -u hub || true
  pkill -9 -u dev || true
  rm -rf $root /home/dev/.orca /home/dev/.orca-remote /home/dev/.ssh /home/dev/project /home/dev/orca
}

case $1 in
  start)
    stop
    package=$(rpm -qp --qf '%{NAME}-%{VERSION}-%{RELEASE}.%{ARCH}' "$2" 2>/dev/null)
    if rpm -q "$package" >/dev/null; then dnf -y -q reinstall "$2"; else dnf -y -q install "$2"; fi >/dev/null
    install -d -o hub -g hub $root $root/home
    install -d -o hub -g hub -m 700 $root/run
    runuser -u hub -- ssh-keygen -q -t ed25519 -N '' -C orca-e2e -f $root/key
    install -d -o dev -g dev -m 700 /home/dev/.ssh
    install -o dev -g dev -m 600 $root/key.pub /home/dev/.ssh/authorized_keys
    runuser -u dev -- bash -c 'git init -q -b main ~/project && cd ~/project && echo e2e > README.md &&
      git add . && git -c user.name=e2e -c user.email=e2e@localhost commit -qm init'
    cat > $root/run.sh <<RUN
export HOME=$root/home XDG_RUNTIME_DIR=$root/run XDG_CONFIG_HOME=$root/home/.config
cd \$HOME
exec xvfb-run -a -s '-screen 0 1280x800x24' dbus-run-session -- $app/orca-ide --password-store=basic
RUN
    cat > $root/rpc.cjs <<RPC
const { RuntimeClient } = require('$app/resources/app.asar.unpacked/out/cli/runtime/client.js')
new RuntimeClient(process.env.ORCA_USER_DATA_PATH)
  .call(process.argv[2], JSON.parse(process.argv[3]), { timeoutMs: 160000 })
  .then((reply) => { console.log(JSON.stringify(reply.result ?? reply)); process.exit(0) })
  .catch((error) => { console.error(error.code, error.message); process.exit(1) })
RPC
    systemd-run -q --unit=orca-e2e --uid=hub --gid=hub -p RuntimeMaxSec=1800 bash $root/run.sh
    for _ in $(seq 60); do
      if as_hub $app/resources/bin/orca-ide status 2>/dev/null | grep -q 'runtimeReachable: true'; then break; fi
      sleep 1
    done
    target=$(rpc ssh.addTarget "{\"target\":{\"label\":\"vm\",\"host\":\"127.0.0.1\",\"port\":22,\"username\":\"dev\",\"identityFile\":\"$root/key\",\"identitiesOnly\":true}}" |
      python3 -c 'import json,sys; print(json.load(sys.stdin)["target"]["id"])')
    environment=$(rpc ssh.connect "{\"targetId\":\"$target\"}" |
      python3 -c 'import json,sys; print(json.load(sys.stdin)["state"]["managedServer"]["environmentId"])')
    rpc ssh.setTargetSharing "{\"targetId\":\"$target\",\"shared\":true}" >/dev/null
    as_hub $app/resources/bin/orca-ide repo add --environment "$environment" --path /home/dev/project >/dev/null
    ;;
  link)
    as_hub $app/resources/bin/orca-ide pair --address "$2" --json |
      python3 -c 'import json,sys; r=json.load(sys.stdin); r=r.get("result",r); assert r.get("offerExpiresAt"), "the link never expires"; print(r.get("pairingUrl") or r["url"])'
    ;;
  read) cat /home/dev/project/from-laptop.txt ;;
  stop) stop ;;
esac
