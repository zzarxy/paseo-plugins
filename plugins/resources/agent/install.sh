#!/bin/sh
# Installs the Paseo Resources agent for this WSL distro: sh install.sh <token>
set -eu
[ $# -eq 1 ] && [ ${#1} -ge 16 ] || { echo "usage: sh install.sh <token of 16+ characters>" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
dest="$HOME/.local/share/paseo-resources"
cfg="$HOME/.config/paseo-resources"
mkdir -p "$dest" "$cfg"
cp "$here/paseo-resources-agent.py" "$dest/agent.py"
(umask 077; printf '%s\n' "$1" > "$cfg/token")
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/paseo-resources.service" <<UNIT
[Unit]
Description=Paseo Resources agent (read-only stats on 127.0.0.1)

[Service]
ExecStart=/usr/bin/python3 $dest/agent.py
Restart=on-failure

[Install]
WantedBy=default.target
UNIT
  if systemctl --user daemon-reload && systemctl --user enable --now paseo-resources.service; then
    echo "Installed and started as a systemd user service."
    exit 0
  fi
fi
pkill -f "$dest/agent.py" 2>/dev/null || true
nohup python3 "$dest/agent.py" >/dev/null 2>&1 &
echo "Started (no systemd user service here). After WSL restarts run: nohup python3 $dest/agent.py >/dev/null 2>&1 &"
