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

The same tunnel also carries the ADS **staging site** (`staging`, `staging-api`, `staging-admin` and
`staging-rescue` on `adoptdontshop.app`). That part is set up and documented in adopt-dont-shop,
`docs/infrastructure/STAGING-SETUP.md` step 7, not here. See
[What the ADS staging site reuses](#what-the-ads-staging-site-reuses) before you change anything below.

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
   Auth policies only, so an Allow policy never lets a wrong token in. To let staff open GlitchTip in a browser,
   don't add an Allow policy here (it would also open Loki): give GlitchTip its own application, see
   [7. Staff browser access to GlitchTip](#7-staff-browser-access-to-glitchtip).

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
idea logs ads --request-id <id>     # one request's events across services (queries Loki with a line filter and `| json | meta_requestId="<id>"`)
idea errors ads                      # the 10 busiest unresolved issues
idea errors ads --frames --limit 5   # with the latest event's stack frames, file:line only
```

| You see | It means |
| --- | --- |
| `ADS logs are not configured` / `ADS errors are not configured` (501) | A var is empty or a secret is missing. Logs need `ADS_LOKI_URL` and both Access secrets; errors need the GlitchTip URL, org, project and token, and both Access secrets. |
| `Loki could not be read` / `GlitchTip could not be read` (502) | The Worker got through to Cloudflare but not to the service: the tunnel is down, Access rejected the service token (check the policy is Service Auth for `agent-idea`), the GlitchTip token or slugs are wrong, or the service is down. Run the `curl` checks above. |
| `You need to be in the ideaSquared/adoptdontshop team` (403) | Your GitHub login is not an active member of the project's team. |

## 7. Staff browser access to GlitchTip

Lets members of the `ideaSquared` / `AdoptDontShop` GitHub team open GlitchTip at
`https://ads-glitchtip.example.com` (staging: `https://ads-glitchtip.adoptdontshop.app`) with a GitHub sign-in,
then their own GlitchTip account. No SSH tunnel. Agent Idea keeps working through its service token.

Step 2 put Loki and GlitchTip in one Access application. An Allow policy there would also let staff query raw Loki,
so GlitchTip moves to its own application.

### 7.1 GitHub as a login method (Cloudflare and GitHub)

1. Zero Trust > Integrations > Identity providers > **Add new** > **GitHub**.
2. Cloudflare offers a guided setup link (`https://<team>.cloudflareaccess.com/cdn-cgi/access/enterprise-setup/…`)
   that creates and authorises the GitHub OAuth app, so there is no Client ID or secret to paste. Open it signed in
   to GitHub as an **owner** of the `ideaSquared` organisation and grant the organisation access. The link holds a
   one-time token: don't share it; start again in Cloudflare if it expired. (Manual alternative: a GitHub OAuth app
   with callback `https://<team>.cloudflareaccess.com/cdn-cgi/access/callback`, its Client ID and secret pasted into
   the identity provider.)
3. **Test** the identity provider. The result must list `ideaSquared` with its teams, including `AdoptDontShop`. If
   no teams are listed, grant organisation access: GitHub > the organisation > Settings > Third-party access.

### 7.2 Take GlitchTip out of the shared application (Cloudflare)

Do 7.2 and 7.3 back to back: in between, GlitchTip is not protected.

1. Access controls > Applications > `ads-staging-observability` > Configure.
2. Under Public hostnames, remove the GlitchTip hostname. Keep Loki. Save.

### 7.3 A GlitchTip-only application (Cloudflare)

1. Applications > **Add an application** > **Self-hosted and private**. Name: `ads-staging-glitchtip`. Session
   duration: 24 hours.
2. **Add public hostname**: subdomain `ads-glitchtip`, domain `example.com` (staging: `adoptdontshop.app`), path
   empty. Check the full hostname reads `ads-glitchtip.example.com`. (On staging the subdomain was first saved as
   `ads-staging`, which protected a hostname that doesn't exist and left GlitchTip public.)
3. Policies (create each with **Create new policy**, then attach with **Select existing policies**):
   - `agent-idea service token`: Action **Service Auth**, Include > Service Token > `agent-idea`. Add
     `ads-ci-sourcemaps` here too once ADS source map upload is set up (ADS
     `docs/runbooks/observability-enable.md` §6b).
   - `AdoptDontShop team`: Action **Allow**, Include > **GitHub organization** > `ideaSquared`, team
     `AdoptDontShop`. Cloudflare matches the team's display name exactly, so type `AdoptDontShop`, not the slug
     `adoptdontshop`.
4. Login methods: untick "Accept all available identity providers", tick **GitHub** only, turn on **Instant
   Auth**. Save.

### 7.4 Tell GlitchTip its public address (ADS server)

GlitchTip builds links and its login's CSRF check from `GLITCHTIP_DOMAIN` (default `http://localhost:8000`):

```bash
sed -i '/^GLITCHTIP_DOMAIN=/d' /opt/ads/staging/.env && echo 'GLITCHTIP_DOMAIN=https://ads-glitchtip.adoptdontshop.app' >> /opt/ads/staging/.env
grep -c '^GLITCHTIP_DOMAIN=' /opt/ads/staging/.env   # must print 1
cd /opt/ads/staging && docker compose -f docker-compose.staging.yml $(bash scripts/deploy-overlay-args.sh) --env-file .env up -d glitchtip-web
```

`docker restart` would keep the old value; `up -d` recreates the container. After this, logging in through the SSH
tunnel (`localhost:8000`) may fail with a CSRF error: use the public URL.

### 7.5 Accounts (GlitchTip)

GlitchTip has no mail server here (emails go to its log) and open sign-up is off. Invite each developer in GlitchTip
> the org > Settings > Members > **Invite member** (role Member), then take the link from the log and send it
privately:

```bash
docker logs staging-glitchtip-web-1 2>&1 | grep -iE 'invit|accept' | tail -10
```

### 7.6 Check

```bash
# Without credentials Access must answer 302 to <team>.cloudflareaccess.com. 200 means GlitchTip is public.
curl -sI https://ads-glitchtip.example.com/ | grep -iE '^(HTTP|location)'
# Windows (PowerShell or cmd):
#   curl.exe -sI https://ads-glitchtip.example.com/ | findstr /i "HTTP location"
idea errors ads   # must still list issues: the Service Auth policy works
```

Then open the URL in a browser: a GitHub sign-in (skipped silently if you are already signed in to GitHub and
authorised the app), then the GlitchTip login. A GitHub account outside `AdoptDontShop` gets an access-denied page.

### 7.7 Removing someone

Remove them from the `AdoptDontShop` team (Cloudflare refuses them at their next sign-in, within the 24-hour
session) and from GlitchTip > Members. To cut access at once: Zero Trust > My Team > Users > the user > **Revoke
session**.

## What the ADS staging site reuses

Staging is not reachable from the internet directly: the tunnel is its only way in, and Cloudflare Access admits
only the `AdoptDontShop` GitHub team. It depends on four things this document sets up, so a change to any of them
changes staging too:

| Set up here | Staging uses it for | If you change it |
| --- | --- | --- |
| Tunnel `ads-staging` (step 1) | Four more routes on the same tunnel, each to `http://ads_gateway:8080`. | Deleting the tunnel takes the staging site offline. Leave routes you did not add. |
| Container `cloudflared-agent-idea` (step 3) | Reaching `ads_gateway`, the edge nginx, on `ads-staging-network`. | While it is stopped, staging is offline as well as `idea logs ads` and `idea errors ads`. Keep it on `ads-staging-network`. |
| GitHub login method (7.1) | The sign-in for the staging site. | Removing it locks everyone out of staging and GlitchTip. |
| Policy `AdoptDontShop team` (7.3) | The Allow policy of the Access application `ads-staging`. | Editing it changes who can open staging. |

Staging adds two Access applications of its own, `ads-staging` and `ads-staging-ops`. Do not add the staging
hostnames to the applications in this document, and do not add the `agent-idea` service token to the staging ones.

## Gotchas

| You see | Cause | Fix |
| --- | --- | --- |
| `curl` returns `error code: 1033` | No cloudflared connector is running for the tunnel. | Start the container (step 3); the tunnel shows Healthy. |
| The Access login page comes back for a request that carries headers | The headers carry a Cloudflare **API token** (`cfat_…`), not a service token. | Use the service token's Client ID (ends in `.access`) and Client Secret. |
| `curl -sI` returns `200` for GlitchTip | No Access application covers the hostname (typo, wrong zone, a path set, or it was removed from one app and not added to the other). | Fix the hostname in 7.3, or put it back on the old application until it is fixed. |
| A hostname is public although it is listed on an application | The **Domain** dropdown in the hostname form starts on another domain of the account, so the application protects a hostname that does not exist. Nothing warns you. | Check the full hostname on every entry before saving, then run the `curl -sI` check. |
| Everyone in the team gets access denied | The Allow policy says `adoptdontshop`. | Use the display name `AdoptDontShop`. |
| "Your browser did something unexpected" after the GitHub step | Access lost its login cookie: a private window or a privacy extension. | Use a normal window or allow `cloudflareaccess.com` and `github.com`. Not a setup fault if a normal window works. |
| An email-code page instead of GitHub | The application accepts the One-time PIN method. | Login methods: GitHub only, Instant Auth on. |
| CSRF error at the GlitchTip login | `GLITCHTIP_DOMAIN` doesn't match the URL you opened. | 7.4, then recreate `glitchtip-web`. |
| `head` / `grep` not recognised (Windows) | PowerShell and cmd don't have them. | `curl.exe … \| findstr /i "HTTP location"`. |
| `idea errors ads` shows only `Error` | By design: only the error type is shown, never the message (it can contain personal data). | Read the message in GlitchTip. |
| `GlitchTip could not be read` | Besides the causes in step 6: the GlitchTip app is missing the `agent-idea` Service Auth policy. | 7.3 step 3. |

## Rotating

- Service token: create a new one, add it to the Access policy, `wrangler secret put` both values, then delete the
  old token.
- GlitchTip token: create a new one, `wrangler secret put ADS_GLITCHTIP_TOKEN`, delete the old one.
- Deploy token for this Worker (GitHub secret `CLOUDFLARE_API_TOKEN`) is a different thing from the service token:
  revoking it makes the deploy fail with `Invalid access token [code: 9109]` until a new one is set.
- Tunnel token: Networking > Tunnels > `ads-staging` > Overview > rotate (refresh) the token, then restart the
  container with the new one. The old token makes no new connections, but the running container stays connected
  until it restarts. The ADS staging site is offline for the few seconds the container takes to restart.
