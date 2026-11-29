# adopt-dont-shop: Loki and GlitchTip through a Cloudflare Tunnel

`idea logs ads` reads adopt-dont-shop's **staging** Loki, and `idea errors ads` reads its GlitchTip. Both run on the
ADS staging server and are not public: Loki is only on the Docker network (`loki:3100`), and GlitchTip is on the
server's loopback (`127.0.0.1:8000`, `glitchtip-web:8080` on the Docker network). Agent Idea reaches them through a
Cloudflare Tunnel, and Cloudflare Access lets through only requests that carry Agent Idea's service token.

```
Agent Idea Worker ──CF-Access-Client-Id/Secret──▶ Cloudflare Access ──▶ Tunnel ──▶ cloudflared (on the ADS server)
                                                                                     ├─▶ http://loki:3100
                                                                                     └─▶ http://glitchtip-web:8080
```

Until every step is done, both commands answer `501` ("ADS logs are not configured" / "ADS errors are not
configured"). Nothing in the adopt-dont-shop repo changes.

Below, `example.com` stands for a domain on the ideaSquared Cloudflare account. Pick two hostnames, for example
`ads-loki.example.com` and `ads-glitchtip.example.com`.

## 0. Check Loki and GlitchTip are running on the server

They are opt-in overlays in adopt-dont-shop, off by default. On the ADS staging server:

```bash
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Networks}}' | grep -E 'loki|glitchtip-web'
```

You need `staging-loki-1` `Up` and `staging-glitchtip-web-1` `Up (healthy)`, both on `ads-staging-network`. If
they are missing, turn the overlays on first with adopt-dont-shop's `docs/runbooks/observability-enable.md`. That
runbook's pre-flight test matters: one unhealthy overlay container stops the whole deploy and leaves ADS down
(`docs/runbooks/deploy-stack-down.md`).

## 1. Create the tunnel (Cloudflare dashboard)

1. Networking > Tunnels > **Create a tunnel** > Cloudflared. Name it `ads-staging`.
2. Copy the tunnel token from the install command it shows (the long string after `--token`). Treat it as a secret.
3. Add two routes to the tunnel. Open the tunnel > **Routes** > **Add route** > **Published application**, and fill
   in the form once per hostname:

   | Field | Loki | GlitchTip |
   | --- | --- | --- |
   | Subdomain | `ads-loki` | `ads-glitchtip` |
   | Domain | `example.com` | `example.com` |
   | Path | leave empty | leave empty |
   | Service URL | `http://loki:3100` | `http://glitchtip-web:8080` |

   - Check that **Full hostname** reads `ads-loki.example.com` (or `ads-glitchtip.example.com`) before you save.
   - Use one level of subdomain (`ads-loki`, not `loki.ads`). A multi-level subdomain needs Advanced Certificate
     Manager.
   - Leave Path empty so that the route covers the whole host.
   - The Service URL starts with `http://`, not `https://`. Loki and GlitchTip serve plain HTTP inside Docker, and
     Cloudflare still serves HTTPS to the outside. The form's placeholder (`https://localhost:8080`) is only an
     example.
   - The service names are Docker names, because cloudflared runs on the same Docker network (step 3).
   - Saving creates the DNS record for the hostname. You do not need to add one yourself.

## 2. Protect both hostnames with Cloudflare Access (before anything runs)

Do this before starting cloudflared. ADS's Loki has `auth_enabled: false`, so once the tunnel connects, the
hostname would serve raw logs to anyone until Access is in front of it.


1. Zero Trust > Access controls > Service credentials > Service Tokens > **Create service token**. Name it
   `agent-idea` and set **Duration** to **Non-expiring**. A token with an expiry stops working on that date, and
   `idea logs ads` then fails with `Loki could not be read`. Copy the **Client ID** and **Client Secret** now: the
   secret is shown once.

   This is a service token, not an API token (My Profile > API Tokens). Tell them apart by shape: a service
   token's Client ID ends in `.access`, while an API token starts `cfat_`. Sending an API token as
   `CF-Access-Client-Id`/`-Secret` gets Access's HTML error page, not Loki. Never paste either into a chat or an
   issue; if you do, rotate it.
2. Zero Trust > Access controls > Applications > **Add an application** > **Self-hosted and private**, then choose
   **Public DNS** (not Private destinations, Workers or Service auth). Name it `ads-staging-observability`. Add both
   hostnames (`ads-loki.example.com`, `ads-glitchtip.example.com`), with no path, so the whole host is covered.
3. Add one policy: Action **Service Auth**, Include > Service Token > `agent-idea`. Add no Allow or Bypass policies:
   then nothing but that token gets through. A request that carries a service token is checked against Service
   Auth policies only, so an Allow policy never lets a wrong token in. (If staff should open GlitchTip in a browser
   through this hostname, add a separate Allow policy for their emails, and accept that it widens the door.)

Check it from any machine:

```bash
# Without the token: Access refuses (401 or 403, or a redirect to its login page).
curl -si https://ads-loki.example.com/loki/api/v1/labels | head -1

# With the token: Loki answers with its label names.
curl -s https://ads-loki.example.com/loki/api/v1/labels \
  -H "CF-Access-Client-Id: <client id>" -H "CF-Access-Client-Secret: <client secret>"
```

The second command should print JSON like this (the order can differ, and Loki may add labels of its own, such as
`service_name`):

```json
{ "status": "success", "data": ["env", "level", "service"] }
```

Anything else means a step is not finished:

| You get | It means |
| --- | --- |
| `error code: 1033` | No cloudflared is connected to the tunnel. Do step 3, and check the tunnel shows **Healthy**. |
| `502 Bad Gateway` | cloudflared is connected but cannot reach `loki:3100`: it is not on Loki's Docker network (step 3). |
| An HTML login page, 401 or 403 | Access did not accept the token: check both headers and that the policy is Service Auth for `agent-idea`. |

On Windows PowerShell, run `curl.exe` instead of `curl`, and put the command on one line without the `\`.

## 3. Run cloudflared on the ADS staging server

Only after step 2: check that opening the Loki hostname in a browser shows the Access login page, not Loki.


Run it as a container on the stack's Docker network, so it can reach `loki` and `glitchtip-web` by name. Loki has no
host port, so a cloudflared installed on the host could not reach it.

```bash
# Find the network the stack runs on (the one loki is attached to):
docker inspect "$(docker ps -qf name=loki)" -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}'

# Run cloudflared on it. Pin the image to a current release tag rather than latest.
docker run -d --name cloudflared-agent-idea --restart unless-stopped \
  --network <network from above> \
  cloudflare/cloudflared:<version> tunnel --no-autoupdate run --token <tunnel token>
```

The tunnel shows as **Healthy** in the dashboard once it connects. If GlitchTip is on a different network from Loki,
connect the container to that one too: `docker network connect <network> cloudflared-agent-idea`.

## 4. A GlitchTip API token

1. Open GlitchTip (for example over the existing SSH tunnel to `127.0.0.1:8000`) as a staff user.
2. Profile > Auth Tokens > **Create**. Give it `event:read` and `project:read` only, nothing that writes.
3. Note the **organization slug** and the **project slug** of the ADS staging project (Settings > Projects; both
   appear in the project's URL).

Check it through the tunnel:

```bash
curl -s "https://ads-glitchtip.example.com/api/0/projects/<org>/<project>/issues/?query=is:unresolved" \
  -H "CF-Access-Client-Id: <client id>" -H "CF-Access-Client-Secret: <client secret>" \
  -H "Authorization: Bearer <glitchtip token>" | head -c 300
```

## 5. Give Agent Idea the secrets and settings

The secrets, from a checkout of agent-idea (each command prompts for the value):

```bash
pnpm wrangler secret put ADS_ACCESS_CLIENT_ID       # the service token's Client ID
pnpm wrangler secret put ADS_ACCESS_CLIENT_SECRET   # the service token's Client Secret
pnpm wrangler secret put ADS_GLITCHTIP_TOKEN        # the GlitchTip API token
```

The hostnames and slugs are not secret. Set them in `wrangler.jsonc` and merge to `main` (a deploy replaces vars set
in the dashboard, so they must live in the file):

```jsonc
"vars": {
  "CF_ACCOUNT_ID": "…",
  "ADS_LOKI_URL": "https://ads-loki.example.com",
  "ADS_GLITCHTIP_URL": "https://ads-glitchtip.example.com",
  "ADS_GLITCHTIP_ORG": "<org slug>",
  "ADS_GLITCHTIP_PROJECT": "<project slug>"
}
```

## 6. Try it

```bash
idea logs ads --since 24             # the last day of staging logs, sanitised
idea logs ads --level error          # errors in the last hour
idea errors ads                      # the 10 busiest unresolved issues
idea errors ads --frames --limit 5   # with the latest event's stack frames, file:line only
```

| You see | It means |
| --- | --- |
| `ADS logs are not configured` / `ADS errors are not configured` (501) | A var is empty or a secret is missing. Logs need `ADS_LOKI_URL` and both Access secrets; errors need the GlitchTip URL, org, project and token, and both Access secrets. |
| `Loki could not be read` / `GlitchTip could not be read` (502) | The Worker got through to Cloudflare but not to the service: the tunnel is down, Access rejected the service token (check the policy is Service Auth for `agent-idea`), the GlitchTip token or slugs are wrong, or the service is down. Run the `curl` checks above. |
| `You need to be in the ideaSquared/adoptdontshop team` (403) | Your GitHub login is not an active member of the project's team. |

## Rotating

- Service token: create a new one, add it to the Access policy, `wrangler secret put` both values, then delete the
  old token.
- GlitchTip token: create a new one, `wrangler secret put ADS_GLITCHTIP_TOKEN`, delete the old one.
- Tunnel token: Networking > Tunnels > `ads-staging` > Overview > rotate (refresh) the token, then restart the
  container with the new one. The old token makes no new connections, but the running container stays connected
  until it restarts.
