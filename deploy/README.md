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
   sudo install -m 0640 -o root -g gateway /path/to/your-config.yaml /etc/zcode-gateway/config.yaml
   # IMPORTANT: set `gateway.accounts.root: /var/lib/zcode-gateway` in that file (the
   # unit can only write there), and create the account store owned by the service:
   sudo install -d -m 0700 -o gateway -g gateway /var/lib/zcode-gateway/accounts
   sudo install -m 0644 zcode-gateway.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now zcode-gateway
   ```
   The configured file must be a **complete** fork config (it is loaded by the normal loader
   first, so `server:`, `provider:` and `identity:` need to be valid or present as defaults),
   plus the `gateway:` block. `config.example.gateway.yaml` in this directory shows the
   gateway section only; merge it into your existing `config.yaml`. The service runs
   `gateway /etc/zcode-gateway/config.yaml` — the headless gateway entry, **not** `serve`.
3. Open the port: `sudo ./firewalld.sh 601`.
4. SELinux (if enforcing): `sudo ./selinux.sh`.
5. Secrets: put `ZCODE_PROXY_CREDENTIAL_SECRET` (the credential encryption seed) and
   optionally `ZCODE_GATEWAY_TOKEN` (enables `/gateway/status`) in
   `/etc/zcode-gateway/env` (0600, owned by gateway) and uncomment `EnvironmentFile`.

6. Accounts: the first start imports `~/.zcode-proxy/credentials.json` for the `gateway`
   service user if present (its HOME is `/opt/zcode-gateway`). Otherwise onboard accounts
   with the same subcommand the unit uses, as the service user so files stay owned by it:
   ```bash
   sudo -u gateway /opt/zcode-gateway/gateway gateway accounts add acc1
   sudo -u gateway /opt/zcode-gateway/gateway gateway accounts import acc1 /path/to/cred.json
   sudo -u gateway /opt/zcode-gateway/gateway gateway accounts list
   sudo systemctl restart zcode-gateway
   ```
   `ZCODE_PROXY_CREDENTIAL_SECRET` must be present for these commands too, or the store
   will not decrypt under the service's seed.

The unit grants `CAP_NET_BIND_SERVICE` so port 601 works without root, and confines writes
to `/var/lib/zcode-gateway` (set `gateway.accounts.root` there).

## Verify

```bash
systemctl status zcode-gateway
ss -ltnp | grep ':601'
journalctl -u zcode-gateway -f
curl -s http://127.0.0.1:601/v1/models | head -c 200
```
