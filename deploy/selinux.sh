#!/usr/bin/env bash
# SELinux notes for the gateway (AlmaLinux, enforcing).
# The unit runs a custom binary from /opt and writes /var/lib/zcode-gateway.
set -euo pipefail
[ "$(getenforce 2>/dev/null || echo Disabled)" = "Enforcing" ] || { echo "SELinux not enforcing; nothing to do"; exit 0; }
# 1) Label the state dir so the service can write it.
semanage fcontext -a -t var_lib_t "/var/lib/zcode-gateway(/.*)?" 2>/dev/null || true
restorecon -Rv /var/lib/zcode-gateway 2>/dev/null || true
# 2) Allow binding a non-standard port if 601 is refused.
semanage port -a -t http_port_t -p tcp 601 2>/dev/null || semanage port -m -t http_port_t -p tcp 601 2>/dev/null || true
# 3) If the unit still fails, inspect denials:
echo "check: sudo ausearch -m avc -ts recent"
