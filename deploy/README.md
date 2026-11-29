# Deploy (AlmaLinux)

1. Build (or take the release artifact):
   ```bash
   bun run build:linux-x64     # -> zcode-proxy-linux-x64, plus sha256
   ```
2. Install:
   ```bash
   sudo useradd --system --home /opt/zcode-gateway --shell /sbin/nologin gateway
   sudo mkdir -p /opt/zcode-gateway /var/lib/zcode-gateway
   sudo install -m 0755 zcode-proxy-linux-x64 /opt/zcode-gateway/gateway
   sudo install -d -m 0750 -o gateway -g gateway /etc/zcode-gateway
   sudo install -m 0640 -o root -g gateway config.example.gateway.yaml /etc/zcode-gateway/config.yaml
   # merge your fork's normal config.yaml keys + the gateway: block; the service reads one file.
   sudo install -m 0644 zcode-gateway.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now zcode-gateway
   ```
3. Open the port: `sudo ./firewalld.sh 601`.
4. SELinux (if enforcing): `sudo ./selinux.sh`.
5. Secrets: put `ZCODE_PROXY_CREDENTIAL_SECRET` (the credential encryption seed) and
   optionally `ZCODE_GATEWAY_TOKEN` (enables `/gateway/status`) in
   `/etc/zcode-gateway/env` (0600, owned by gateway) and uncomment `EnvironmentFile`.

The unit grants `CAP_NET_BIND_SERVICE` so port 601 works without root, and confines writes
to `/var/lib/zcode-gateway` (set `gateway.accounts.root` there).

## Verify

```bash
systemctl status zcode-gateway
ss -ltnp | grep ':601'
journalctl -u zcode-gateway -f
curl -s http://127.0.0.1:601/v1/models | head -c 200
```
