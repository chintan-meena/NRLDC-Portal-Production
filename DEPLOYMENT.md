# Deploying to production

This is the short runbook for putting the portal in front of real users. It
covers only what is different about a live server; the day-to-day operational
commands it refers to live in `nrldc.sh`, and orientation for the codebase is in
[CLAUDE.md](CLAUDE.md).

Work through it in order. The ordering matters in three places, all noted below.

---

## 1. Prepare the machine

```bash
git clone <your-production-repo> nrldc-portal
cd nrldc-portal
npm install && (cd server && npm install)
```

PostgreSQL 14+ must be running and reachable. Create an empty database:

```bash
createdb nrldc_db
```

---

## 2. Configure `server/.env`

Copy `server/.env.example` to `server/.env` and fill it in. Three entries decide
whether the deployment is safe:

```bash
NODE_ENV=production
SESSION_SECRET=$(openssl rand -hex 32)
TRUST_PROXY_HOPS=1
```

**`NODE_ENV=production` is not cosmetic.** It turns on the Content-Security-Policy
and HSTS, makes a missing `SESSION_SECRET` a refusal to start rather than a
warning, and makes the destructive seeders refuse to run at all.

**`SESSION_SECRET` must be identical on every process.** Behind a load balancer
each process otherwise invents its own and rejects tokens issued by its
siblings, signing users out at random with nothing in the log to explain it.

---

## 3. Create the schema and the first accounts

```bash
NODE_ENV= node server/seed.js     # first time only — this DROPS everything
./nrldc.sh migrate                # every time after that; keeps all data
```

`seed.js` and `demo_seed.js` refuse to run when `NODE_ENV=production`, because
both drop real data and recreate accounts sharing one password with OTP
switched off. The `NODE_ENV=` prefix above is the deliberate override, and it is
correct only on an empty database.

Never run `./nrldc.sh demo` on the production machine. It exists to make the
portal feel populated while you are evaluating it.

---

## 4. Put HTTPS in front

The server listens on plain HTTP. Passwords, OTP codes and eight-hour session
tokens all cross the network, so terminate TLS at a reverse proxy or the load
balancer and stop exposing port 8102 directly.

The application already expects this: HSTS is enabled under `NODE_ENV=production`,
and `TRUST_PROXY_HOPS` tells the rate limiter how many proxies sit in front so it
throttles the real client rather than the proxy.

### Harden the proxy too

Several findings in the September 2026 security audit came from the proxies in
front of the app, not from the app: the `Server: nginx` banner, `X-Powered-By:
ARR/3.0` from IIS, nginx's own 404 page for an `OPTIONS` request, and security
headers sent twice with conflicting values. The application cannot remove
headers that something in front of it adds, so these have to be fixed there.

**nginx** (inside the `server` block for the portal):

```nginx
server_tokens off;                      # no version in the banner or error pages
more_clear_headers Server;              # no banner at all — needs the headers-more module
proxy_hide_header X-Powered-By;         # drops ARR/3.0 if IIS sits behind nginx

# Only the methods the portal uses. Everything else — OPTIONS, TRACE, PUT,
# PATCH, DELETE — is refused here, before it reaches anything.
if ($request_method !~ ^(GET|HEAD|POST)$) { return 405; }

# nginx's built-in error pages name the server. Answer with a plain one.
error_page 400 403 404 405 500 502 503 504 /error.html;
location = /error.html { internal; default_type text/html; return 200 '<!doctype html><title>Error</title><p>The request could not be completed.</p>'; }
```

**IIS / ARR** (if it is in the chain), in `web.config` or at server level:

```xml
<system.webServer>
  <security>
    <requestFiltering removeServerHeader="true">
      <verbs allowUnlisted="false">
        <add verb="GET" allowed="true" /><add verb="HEAD" allowed="true" />
        <add verb="POST" allowed="true" />
      </verbs>
    </requestFiltering>
  </security>
  <httpProtocol>
    <customHeaders>
      <remove name="X-Powered-By" />
    </customHeaders>
  </httpProtocol>
</system.webServer>
```

**Do not add security headers at the proxy.** The app already sends CSP,
`X-Frame-Options: DENY`, `X-XSS-Protection: 1; mode=block`,
`X-Content-Type-Options` and (with `BEHIND_TLS=true`) HSTS. The audit saw each
of these twice, once from the app and once from the proxy, with different
values. Remove the proxy's copies. The exception is a proxy that serves the
built frontend itself instead of passing it to Node: it must then send the same
headers for those files. The built `index.html` carries its own CSP as a
`<meta>` tag either way.

**Count the proxies.** nginx in front of IIS/ARR in front of Node is two hops, so
set `TRUST_PROXY_HOPS=2`. With the wrong number, the sign-in limiter either sees
every user as the proxy's address (one person's failed logins block everyone) or
lets a client pick its own address. From the server itself,
`curl http://localhost:3001/api/health` shows `trustProxyHops`. A request routed
through the proxies with `EXPOSE_NODE_ID=true` set temporarily shows the
`clientIp` the app derived. It should be the caller's real address.

---

## 5. Make mail actually deliver

This is the step most likely to be skipped, and the one whose failure is
hardest to see: the portal reports a message as *sent* once the provider accepts
it, which is not the same as the recipient receiving it.

The **From** address must be on a domain whose DNS authorises your mail
provider. That means two records on that domain:

1. The provider's SPF entry added to the domain's `TXT` record.
2. The provider's DKIM public key published as a `TXT` record.

Without both, the message fails SPF and is unaligned for DKIM, and receiving
servers quarantine it as spoofing — correctly, because that is what it looks
like. A `@gmail.com` From relayed through another provider fails for exactly
this reason.

Check what a domain currently publishes:

```bash
dig +short TXT your-domain.example | grep spf
dig +short TXT _dmarc.your-domain.example
```

If the domain publishes `p=quarantine` or `p=reject` and does not list your
provider, mail will be actively quarantined. Fix the DNS before go-live rather
than after the first person cannot log in.

Prove it end to end before continuing: send yourself a real OTP and confirm it
arrives in an inbox, not a spam folder.

---

## 6. Set up the regions

Skip this if only one despatch centre uses the portal — everything defaults to
NRLDC and needs no setup.

Otherwise, promote one account to national administrator first. Only that role
can create administrators, so without it there is no way to make the first one:

```bash
./nrldc.sh promote admin@nrldc
./nrldc.sh regions              # accounts, plants and admins per region
```

Then sign in as that account, and for each new centre add a user with role
**ADMIN** and that centre's region. It becomes their first administrator and
runs the region from there, adding its own stations, QCAs and further admins.

Every admin — the national one included — sees only its own region. The national
role adds exactly two things: it can create an admin elsewhere, and it owns the
settings shared by all regions (SMTP, the mail allowance, the OTP trust window).

Note the mail allowance is **shared across regions**: adding a region adds users
drawing on the same daily total, without adding headroom.

Give every region an administrator. Because nobody can see across the boundary,
a region without one is a region nobody can manage — `./nrldc.sh harden` reports
this.

## 7. Harden, then open the doors

```bash
./nrldc.sh harden          # report what is still wrong
./nrldc.sh harden --fix    # turn OTP on for every account, clear stale lockouts
```

`--fix` deliberately does not touch passwords. Setting them all to another
shared value solves nothing, and randomising them locks everyone out with no way
to tell them. Accounts still on the default are listed so you can deal with them
deliberately — **change every admin password first.**

**Do steps 5 and 6 before this step.** Turning OTP on while mail is broken locks out the
entire user base at once, including you.

If you do lock yourself out, the way back is on the server:

```bash
./nrldc.sh unlock admin@nrldc
```

That clears the lockout and switches OTP off for that one account. It exists
because both switches that disable OTP otherwise live behind a login — so if the
last admin turns their own OTP on and the code never arrives, nobody left in the
portal can undo it.

---

## 8. Start it

For a quick single-box start:

```bash
./nrldc.sh start
./nrldc.sh status
```

**In production, run it under a supervisor** so a crash, an OOM kill or a reboot
brings the portal straight back instead of leaving it down. The server exits
cleanly on an uncaught exception on purpose (see the handler in
`server/index.js`) — that is only safe if something restarts it. A ready-made
systemd unit is provided:

```bash
# build the frontend first — systemd runs the server, not the build
npm run build

sudo cp deploy/nrldc-portal.service /etc/systemd/system/
sudoedit /etc/systemd/system/nrldc-portal.service   # set User, WorkingDirectory
sudo systemctl daemon-reload
sudo systemctl enable --now nrldc-portal
systemctl status nrldc-portal                        # expect "active (running)"
journalctl -u nrldc-portal -f                        # follow the log
```

Run the portal under **either** the systemd unit **or** `./nrldc.sh` — not both,
or two processes fight over the port. Behind a load balancer, run
`node server/index.js` with `NODE_ENV=production` and the **same
`SESSION_SECRET`** on every instance (see `deploy/nrldc-portal.service` for a
per-node template).

---

## Day-to-day

| Command | What it tells you |
| --- | --- |
| `./nrldc.sh status` | What is running, on which port, and whether it is healthy |
| `./nrldc.sh mail` | Today's email usage against the daily cap |
| `./nrldc.sh harden` | Whether the live settings are still correct |
| `./nrldc.sh regions` | Accounts, plants and admins in each region |
| `./nrldc.sh logs` | The server log, followed |

The mail allowance is the tightest resource the portal has. `./nrldc.sh mail`
shows usage against the cap; held-back messages mean the cap was reached, and
the counter resets at midnight. The arithmetic behind the default cap is in the
comments on the mail settings (`mailDailyCap`, `otpTrustDays`) in
[server/schema.sql](server/schema.sql).

---

## Upgrading

```bash
git pull
npm install && (cd server && npm install)
./nrldc.sh migrate      # applies schema changes, keeps all data
./nrldc.sh restart      # rebuilds the frontend and restarts
./nrldc.sh harden       # confirm nothing regressed
```

`migrate` is additive and never drops data. The server refuses to start against
a schema older than the code, and says which command to run.

### The security-audit release (October 2026)

This release closes the September 2026 VAPT findings and the ones a re-audit
was likely to raise. What changes for users the first time it is deployed:

- **Everyone signs in again.** Sessions moved from a token in browser storage
  to an HttpOnly cookie backed by the new `sessions` table, so earlier sign-ins
  are not recognised.
- **A CAPTCHA** appears on sign-in, registration and both password-recovery
  forms: a distorted picture of six characters, drawn on the server, plus a
  proof of work the browser solves unseen in about a second. Nothing is
  fetched from outside. `CAPTCHA_POW_MAX` in `server/.env` sets the work.
- **There is no default password any more.** Creating an account, resetting
  one and approving a reset request all ask the administrator to type a
  temporary password; it is never emailed. Whoever is on a password someone
  else set is taken straight to a "Choose your own password" screen and can do
  nothing else until they do.
- **The old default, `Password@123`, stops working.** It was in the frontend
  bundle, so anyone could read it. Sign-in refuses it, for every account.
  Run `./nrldc.sh harden` before deploying: it lists the accounts still on it.
  Their owners use *Forgot password?* (emailed code); an administrator can set
  a temporary password; and `./nrldc.sh set-password <user>` on the server
  prints a one-off password — use that for any administrator still on it.
- **The SMTP password is write-only.** System Parameters shows whether one is
  stored, never the password itself; leave the box blank to keep it.
- **Sessions end** after 30 minutes without activity, and when the same account
  signs in from another browser.
- **Passwords** now also need a lowercase letter, may not contain the username,
  and may not repeat one of the last four.
- **Only GET, HEAD and POST** reach the API. Edits and deletions are POSTs to
  `…/update`, `…/delete` and so on.

Set `BEHIND_TLS=true` once the portal is reached over HTTPS: it marks the
session cookie `Secure` as well as turning on HSTS. Then run
`./nrldc.sh harden`. Its "Security audit settings" section must show no
failures before go-live.

---

## Backups

Nothing here backs the database up for you.

```bash
pg_dump nrldc_db > nrldc_$(date +%F).sql
```

Uploaded attachments live in `server/upload/` and are **not** in the database —
back that directory up alongside the dump, or restoring will leave every
attachment link broken.

Test a restore before you need one.

---

## Known advisories

`npm audit` reports **0 vulnerabilities** in both `server/` and the frontend
(checked 18 Dec 2026). Run it again before every release: new advisories land
against unchanged code.

`exceljs@4.4.0` (last released Dec 2024) pins old versions of several
dependencies, so `server/package.json` carries `overrides` that lift them to
patched releases:

| Override | Advisory | Notes |
|---|---|---|
| `uuid` → `^11.1.1` | GHSA-w5hq-g745-h8pq | exceljs calls only `uuid.v4()` |
| `readdir-glob` → `minimatch ^11.0.10` | minimatch ReDoS | via exceljs → archiver@5 |
| `exceljs` → `unzipper ^0.12.5` | GHSA-2756-j7rr-9464 (Zip Slip, high) | also drops `fstream`/`rimraf@2` |
| `exceljs` → `glob ^14.0.9` | GHSA-c6wh-w8c3-cv3g (moderate) | `archiver-utils` calls only `glob.sync` |

None of these were reachable from the portal: it uses the in-memory
`Workbook` (`xlsx.writeBuffer`, `xlsx.write`, `xlsx.readFile`), which zips with
JSZip. `unzipper` and `archiver` are loaded only by exceljs's streaming
`WorkbookReader`/`WorkbookWriter`. Both of those were still tested with the
overrides in place, as well as the `Workbook` round trip. **Do not run
`npm audit fix --force`.** It "fixes" these by downgrading exceljs to 1.x, a
breaking change to the WBES bulk upload and the export templates. Drop the
overrides when exceljs ships a release on patched dependencies.
