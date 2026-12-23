# Run your own relay

The relay is a small Node.js service. With your own, file contents pass only
through your server. You need a Linux server, a domain name pointing to it, and
Node.js 20.12 or newer. The examples use `agent.example.com`.

## 1. Build and copy

On any machine with the source:

```bash
npm install
npm run build
npm pack
```

On the server, as root:

```bash
useradd --system --home /opt/contextkm-agent-bridge --shell /usr/sbin/nologin contextkm-agent-bridge
mkdir -p /opt/contextkm-agent-bridge/{app,state,worktrees,sample-workspaces}
tar -xzf codexbridge-mcp-*.tgz -C /opt/contextkm-agent-bridge/app --strip-components=1
cd /opt/contextkm-agent-bridge/app && npm install --omit=dev
chown -R contextkm-agent-bridge:contextkm-agent-bridge /opt/contextkm-agent-bridge
```

## 2. Configure

Copy [`deploy/vps-agent-bridge.env.example`](../deploy/vps-agent-bridge.env.example)
to `/etc/contextkm-agent-bridge.env`, make it readable by root only
(`chmod 600`), and set:

| Variable | Value |
| --- | --- |
| `CODEXBRIDGE_PUBLIC_BASE_URL` | `https://agent.example.com` |
| `CODEXBRIDGE_OWNER_TOKEN` | A long random secret, e.g. from `openssl rand -base64 32` |
| `CODEXBRIDGE_GOOGLE_CLIENTS` | What Gemini may do: `off`, `read-only`, `create` (default) or `full` |
| `CODEXBRIDGE_CLIENT_IP_HEADER` | Only behind a CDN; see below |

## 3. Start

Install [`deploy/contextkm-agent-bridge.service`](../deploy/contextkm-agent-bridge.service)
in `/etc/systemd/system/`, and adapt
[`deploy/nginx-agent.contextkm.com.conf`](../deploy/nginx-agent.contextkm.com.conf)
to your domain and TLS certificate. Then:

```bash
systemctl daemon-reload
systemctl enable --now contextkm-agent-bridge
nginx -t && systemctl reload nginx
curl https://agent.example.com/healthz
```

The service listens on `127.0.0.1` only. HTTPS through the reverse proxy is
required: ChatGPT and Gemini do not connect without it.

## 4. Point the app at it

```powershell
codexbridge config set relayUrl https://agent.example.com
codexbridge ui
```

`START_CODEXBRIDGE.bat` sets `CODEXBRIDGE_RELAY_URL` itself; change it there if
you start the app that way. Use `https://agent.example.com/mcp` as the address
in ChatGPT or Gemini.

## Behind Cloudflare or another CDN

Limits on failed pairing attempts and new pairing codes are counted per visitor
IP. Behind a CDN all visitors appear to come from the CDN, so tell the relay
which header carries the real address:

```text
CODEXBRIDGE_CLIENT_IP_HEADER=cf-connecting-ip
```

Set this **only** if your firewall accepts web traffic from the CDN alone.
Otherwise visitors can forge the header and avoid the limits.

Do not put a login wall such as Cloudflare Access in front of `/mcp`,
`/authorize`, `/token`, `/register` or `/.well-known/`. The AI apps cannot get
through it.

## What the relay keeps

In `state/codexbridge.sqlite`: device names, hashes of device, pairing and OAuth
tokens, registered OAuth clients, and an event log. File contents and command
output are passed on from memory and not stored. Restarting the relay does not
disconnect anyone. Pairings that were never finished, and AI apps nobody
approved, are deleted after 7 days.
