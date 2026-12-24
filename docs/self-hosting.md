# Run your own relay

The relay is a small Node.js service. With your own, file contents pass only
through a machine you control, and nobody else's traffic can slow you down.

| | [A. A computer you already have](#a-a-computer-you-already-have) | [B. A Linux server](#b-a-linux-server) |
| --- | --- | --- |
| Good for | Yourself | A team, or always-on use |
| You need | A domain on a free Cloudflare account | A server and a domain |
| Open ports | None | 80 and 443 |
| Works while | That computer is on | Always |

Both need Node.js 20.12 or newer. The examples use `agent.example.com`; use your
own name everywhere.

## A. A computer you already have

The relay runs on your computer and a [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/)
gives it an HTTPS address. It can be the same PC that has the folders.

1. In the source folder, build the relay:

   ```powershell
   npm install
   npm run build
   ```

2. Create `relay.env` next to `package.json`. Make the owner token yourself, at
   least 32 random characters, and never share this file:

   ```text
   HOST=127.0.0.1
   PORT=7677
   CODEXBRIDGE_PUBLIC_BASE_URL=https://agent.example.com
   CODEXBRIDGE_BRIDGE_MODE=relay
   CODEXBRIDGE_AUTH_MODE=oauth
   CODEXBRIDGE_OWNER_TOKEN=your-long-random-secret
   CODEXBRIDGE_CLIENT_IP_HEADER=cf-connecting-ip
   CODEXBRIDGE_PUBLIC_REVIEW_MODE=1
   CODEXBRIDGE_DIRECT_FILE_TOOLS=1
   CODEXBRIDGE_SHELL_TOOL=1
   CODEXBRIDGE_RUNNER=mock
   CODEXBRIDGE_STATE_DIR=./relay-state
   CODEXBRIDGE_ALLOWED_ROOTS=./relay-state
   ```

   `CODEXBRIDGE_SHELL_TOOL=1` only lets the relay pass shell requests on. Whether
   one runs is still decided by the folder rules on your PC.

3. Start it, and leave the window open:

   ```powershell
   node --env-file=relay.env dist/cli.js serve
   ```

4. In the Cloudflare dashboard, open **Networking → Tunnels**, create a tunnel
   and run the install command it shows. Then add a route of the type
   **Published application**: your `agent.example.com` name, with the service URL
   `http://localhost:7677`.

5. Open `https://agent.example.com/healthz`. When it says `"ok":true`,
   [point the app at it](#point-the-app-at-your-relay).

The quick `trycloudflare.com` tunnels do not work here: they do not support the
streamed answers MCP uses, and their address changes every time.

## B. A Linux server

### 1. Build and copy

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

### 2. Configure

Copy [`deploy/vps-agent-bridge.env.example`](../deploy/vps-agent-bridge.env.example)
to `/etc/contextkm-agent-bridge.env`, make it readable by root only
(`chmod 600`), and set:

| Variable | Value |
| --- | --- |
| `CODEXBRIDGE_PUBLIC_BASE_URL` | `https://agent.example.com` |
| `CODEXBRIDGE_OWNER_TOKEN` | A long random secret, e.g. from `openssl rand -base64 32` |
| `CODEXBRIDGE_GOOGLE_CLIENTS` | What Gemini may do: `off`, `read-only`, `create` (default) or `full` |
| `CODEXBRIDGE_CLIENT_IP_HEADER` | Only behind a CDN; see below |

### 3. Start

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

## Point the app at your relay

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

## Limits

One relay on a small server handles many people, so these limits are about
fairness and overload. Everyone over a limit gets a clear "try again" answer.

| Limit | Default |
| --- | --- |
| PCs connected at once | 1000 (`CODEXBRIDGE_MAX_CONNECTED_DEVICES`) |
| Tool requests per PC | 240 a minute, 32 waiting at once |
| Requests waiting, whole relay | 500 |
| AI sessions | 16 per PC, 1000 in total |
| New pairing codes | 10 per visitor in 10 minutes |
| Failed pairing attempts | 20 per visitor in 15 minutes |
| Requests per visitor, in the nginx example | 20 a second, short bursts allowed |

In our load test with 1000 connected PCs, the relay process used about 120 MB of
memory and answered in 5 ms (desktop PC, no internet delay). With nginx, each
connected PC takes two connections: in `/etc/nginx/nginx.conf`, raise
`worker_connections` to 4096 and add `worker_rlimit_nofile 16384;` at the top.

## What the relay keeps

In `state/codexbridge.sqlite`: device names, hashes of device, pairing and OAuth
tokens, registered OAuth clients, and an event log. File contents and command
output are passed on from memory and not stored. Restarting the relay does not
disconnect anyone. Pairings that were never finished, and AI apps nobody
approved, are deleted after 7 days.
