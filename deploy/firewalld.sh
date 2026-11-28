#!/usr/bin/env bash
# Open the gateway port in firewalld (AlmaLinux).
# Usage: sudo ./firewalld.sh [port] [zone]
set -euo pipefail
PORT="${1:-601}"
ZONE="${2:-public}"
if ! command -v firewall-cmd >/dev/null; then
  echo "firewalld not installed; open port $PORT/tcp in your firewall of choice" >&2
  exit 0
fi
firewall-cmd --permanent --zone="$ZONE" --add-port="${PORT}/tcp"
firewall-cmd --reload
firewall-cmd --zone="$ZONE" --list-ports | tr ' ' '\n' | grep -qx "${PORT}/tcp" && echo "port ${PORT}/tcp open in zone ${ZONE}"
