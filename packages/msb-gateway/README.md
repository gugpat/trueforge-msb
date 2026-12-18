# msb-gateway

HTTP/WebSocket gateway in front of microsandbox microVMs (private workspace package, no changeset). The wire contract is in
[`docs/msb-provider/gateway-api.md`](../../docs/msb-provider/gateway-api.md) and `src/api/schemas.ts`.

## Configuration

All settings come from environment variables (`src/config.ts` is the only place that reads `process.env`).
Invalid values abort startup with a message that names only the variable names, never the values.

| Variable                               | Required | Default               | Meaning                                                                                                     |
| -------------------------------------- | -------- | --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `MSB_GATEWAY_API_KEY`                  | yes¹     |                       | Bearer token for all routes except `/healthz` (at least 32 characters); for development                     |
| `MSB_GATEWAY_API_KEY_FILE`             | yes¹     |                       | File containing the API key (trimmed); in the service the systemd credential `%d/api_key`                   |
| `MSB_GATEWAY_PUBLIC_URL`               | yes      |                       | Origin reachable by clients (`http:` or `https:`, no path), basis of the NATS URL                           |
| `MSB_GATEWAY_STATE_DB`                 | yes      |                       | Path of the SQLite file (contains secret values, mode 0600); in the service `/var/lib/msb-gateway/state.db` |
| `MSB_GATEWAY_LISTEN_HOST`              | no       | `0.0.0.0`             | Bind address                                                                                                |
| `MSB_GATEWAY_PORT`                     | no       | `8443`                | Port                                                                                                        |
| `MSB_GATEWAY_TLS_CERT_FILE`            | no       |                       | PEM certificate; only together with `MSB_GATEWAY_TLS_KEY_FILE`                                              |
| `MSB_GATEWAY_TLS_KEY_FILE`             | no       |                       | PEM key; only together with `MSB_GATEWAY_TLS_CERT_FILE`                                                     |
| `MSB_GATEWAY_NATS_PORT_RANGE`          | no       | `40000-40999`         | Host ports on which the NATS WebSocket of each sandbox is published                                         |
| `MSB_GATEWAY_NATS_TOKEN_TTL_SECONDS`   | no       | `300`                 | Lifetime of the NATS WS tokens                                                                              |
| `MSB_GATEWAY_FILE_MAX_BYTES`           | no       | `26214400`            | Upper limit for file reads/writes                                                                           |
| `MSB_GATEWAY_REAPER_INTERVAL_SECONDS`  | no       | `30`                  | Reaper interval (reconcile with VM state, idle stop, max duration, orphaned VMs)                            |
| `MSB_GATEWAY_SHUTDOWN_TIMEOUT_SECONDS` | no       | `25`                  | Maximum shutdown duration (integer 1-120); after that open connections are closed                           |
| `MSB_GATEWAY_BACKEND`                  | no       | `microsandbox`        | `microsandbox` (real adapter, default), `boxlite` (full adapter) or `fake` (development only)               |
| `MSB_GATEWAY_BOXLITE_HOME`             | no       |                       | BoxLite data directory; required for `boxlite`                                                              |
| `MSB_GATEWAY_BUILD_TIMEOUT_SECONDS`    | no       | `1800`                | Maximum duration of an image build (`docker build` and export; with `boxlite` also the base pull)           |
| `MSB_GATEWAY_BUILD_NETWORK`            | no       | `none`                | Network of build script steps: `none` (no network) or `default` (the host's network, unfiltered)²           |
| `MSB_HOME`                             | no       | `$HOME/.microsandbox` | microsandbox home (as in microsandbox itself); required for `microsandbox` if `HOME` is missing             |

¹ Exactly one of the two. With the file, the key is in no process environment (not even in child processes); a
directly set `MSB_GATEWAY_API_KEY` is removed from `process.env` by the gateway after loading, but the startup environment of the
process (`/proc/<pid>/environ`) and early-started child processes keep it.

² With `none`, build scripts cannot download anything (package installs, `curl`); the base image is still pulled.
Set `default` only if the tenants' build scripts are trusted: they then reach the host's network (LAN, host services)
without the sandbox egress policy.

Without TLS files the gateway starts over HTTP and logs the warning `no TLS`. Certificate and key paths
are never logged.

## Run locally with the fake backend

```sh
corepack pnpm install
export MSB_GATEWAY_API_KEY=$(head -c 24 /dev/urandom | base64)   # >= 32 characters
export MSB_GATEWAY_PUBLIC_URL=http://localhost:8443
export MSB_GATEWAY_STATE_DB=./state.db
corepack pnpm --filter msb-gateway start:fake                    # = tsx src/main.ts --fake
curl http://localhost:8443/healthz
```

`--fake` overrides `MSB_GATEWAY_BACKEND` with `fake` (local development only). `SIGTERM`/`SIGINT` shut the
gateway down in an orderly way: stop the reaper, close connections (including WebSockets), close the database. Running
builds are not awaited; they and pending builds are set to `failed` on the next start.

## TLS

On the msb host a certificate from a private CA is used (`MSB_GATEWAY_TLS_CERT_FILE`/`_KEY_FILE`; key
`0640 root:msb-gateway`, certificate `0644`, both under `/etc/msb-gateway/tls`). The CA lives on the msb host in `/etc/msb-gateway-ca` (`0700 root:root`); `ca.key` never leaves this directory, only
`ca.crt` is distributed. TrueForge trusts this CA via `NODE_EXTRA_CA_CERTS=/path/to/internal-ca.pem` in the environment of the
TrueForge process; certificate verification is never disabled.

## Running as a systemd service

Installation on the msb host (after `msb-host-setup.sh` and `msb-gateway-ca.sh`, procedure in
[`deploy/pve/README.md`](../../deploy/pve/README.md)):

```sh
sudo bash deploy/pve/install-msb-gateway.sh --checkout /opt/msb-gateway --public-url https://<name>:8443 --cert-dir /etc/msb-gateway-ca         # plan
sudo bash deploy/pve/install-msb-gateway.sh --checkout /opt/msb-gateway --public-url https://<name>:8443 --cert-dir /etc/msb-gateway-ca --yes   # after review
```

The script installs the dependencies (`--ignore-scripts`; `better-sqlite3` and `microsandbox` ship prebuilds,
and the script checks that both load as `msb-gateway`), creates the files below, starts the hook and (re)starts
the gateway. At the end it checks `GET /healthz` with its own CA. It never prints the API key:
`sudo cat /etc/msb-gateway/api_key`. A repeated run (update) resets the permissions of the key and env files to
`0600 root:root` and adjusts `MSB_GATEWAY_PUBLIC_URL`/`MSB_GATEWAY_PORT` to the arguments. The checkout must be owned by
root and must not be group- or world-writable (root runs `pnpm install` in it).

The `gateway listening` log shows the address `127.0.0.1` although the gateway binds to `0.0.0.0` (only the display
is wrong, a known cosmetic bug). Windows `curl` checks the revocation list against the private CA and fails
otherwise; use `--ssl-no-revoke` together with `--cacert ca.crt` there.

Layout:

- `/opt/msb-gateway`: checkout of this repo (root-owned, readable by `msb-gateway`; not under `/home` because
  `ProtectHome=yes`).
- `/etc/msb-gateway/api_key` (0600 root:root; only created if missing): random key (`openssl rand -hex 32`,
  checked for 64 hex characters before writing). The unit passes it to the service via `LoadCredential=api_key:…`
  and sets `MSB_GATEWAY_API_KEY_FILE=%d/api_key`; the key is thus in no process environment.
- `/etc/msb-gateway/env` (0600 root:root, no key): `MSB_GATEWAY_PUBLIC_URL`, `MSB_GATEWAY_PORT`, TLS paths and
  `MSB_GATEWAY_STATE_DB=/var/lib/msb-gateway/state.db`. Because of `ProtectSystem=strict`, `/var/lib` is writable only via
  `StateDirectory=msb-gateway`.
- `/etc/msb-gateway/tls` (0750 root:msb-gateway): `server.crt` (0644) and `server.key` (0640). `ca.key` stays in the
  CA directory and is not copied.
- `/etc/systemd/system/msb-gateway.service` and `msb-sandboxes-shutdown.service`: copies from [`deploy/`](deploy/),
  with `/opt/msb-gateway` replaced by the checkout.

[`msb-gateway.service`](deploy/msb-gateway.service) runs as `msb-gateway:msb-gateway` with `UMask=0077`,
`ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, `ReadWritePaths=/var/lib/msb-gateway-home`
(microsandbox home) and `MSB_SECRET_STORE=file` (the keyring needs a session). `KillMode=process`: only the
gateway process ends, running microVMs survive restarts and deploys. `TimeoutStopSec=30` is above
`MSB_GATEWAY_SHUTDOWN_TIMEOUT_SECONDS` (25 s), so the orderly shutdown is not cut off.

**Group `docker` (deliberate decision):** The service is a member of `docker` and is therefore root-equivalent, because
builds run via `docker build`/`docker save`. Alternative (open): build images without a Docker daemon (e.g. rootless
BuildKit/`buildah`) and remove the group.

[`msb-sandboxes-shutdown.service`](deploy/msb-sandboxes-shutdown.service) stops all gateway-owned sandboxes (label
`owner=msb-gateway`) in parallel when the host shuts down or reboots, each with a 20 s orderly stop, then hard
([`stop-sandboxes.sh`](deploy/stop-sandboxes.sh), at most 60 s). The unit stops after the gateway and before Docker
and the network. Without it the host kills the VMs hard, and guest data written shortly before is lost. Note:
`systemctl stop msb-sandboxes-shutdown` also stops all sandboxes.

For the `boxlite` backend there is a separate unit [`boxlite-gateway.service`](deploy/boxlite-gateway.service)
(installed via `deploy/pve/install-boxlite-gateway.sh`, procedure and open points in
[`deploy/pve/README.md`](../../deploy/pve/README.md#boxlite-host)). BoxLite boxes end with the gateway process.
Therefore with `boxlite` the gateway stops all running boxes in an orderly way on shutdown, uses `KillMode=mixed` instead of
`process`, and needs no shutdown unit of its own.

There is no build step: `ExecStart` runs `node --import tsx src/main.ts`, so `tsx` is a
runtime dependency. A bundled build (e.g. with esbuild) is a possible later improvement.

### `exec.log`

microsandbox 0.8.5 writes the output of every `exec` in plaintext to
`$MSB_HOME/sandboxes/<id>/logs/exec.log` and this cannot be turned off. The running VM keeps the file open and never recreates
it. The gateway therefore **truncates** it (and rotated siblings) after every `exec`, after `writeFile`, create
and start, without deleting it: that way each further truncation also catches the output of later `exec` calls. It is deleted
only after stop and before remove. Between the end of an `exec` and the truncation, its output is briefly on
disk. `readFile` writes nothing to `exec.log` (host test). `logs/` is `0700`, the other logs `0600`
(`UMask=0077`). If truncation fails, the gateway logs `scrubbing exec.log failed`; the operation itself still succeeds.

## Backend `boxlite`: differences and operation

Everything here applies only to `MSB_GATEWAY_BACKEND=boxlite`. Statements marked as unverified have not been run on any host;
see the "E2E" sections and [`deploy/pve/README.md`](../../deploy/pve/README.md#boxlite-host).

### Differences from microsandbox

- **Secrets only in the header:** Only `Authorization: Bearer <placeholder>` is substituted. Placeholders in body,
  query, other headers (`X-Api-Key`), `.netrc`, git credential helpers or files are not substituted and pass through as
  placeholders (no leak, but no substitution). Other schemes (`token <ph>`) are not supported.
- **Secret hosts must be hostnames:** For an IP as secret host no MITM takes place, and the placeholder goes
  unsubstituted to the server. The adapter rejects IP and CIDR. Hostnames that resolve to private addresses are blocked
  by BoxLite (there a `502` from the proxy).
- **Wildcards:** `*.host` does not cover the apex (`host` needs its own entry); `*example.com` is rejected;
  the gateway rejects IP and CIDR in `allow_domains`. Multi-level names (`a.b.host`) are not verified. The adapter passes wildcard secret hosts
  through 1:1; MITM and substitution for them are not measured.
- **Host rules are not port-bound:** Allowed hosts are also reachable on port 80, not only on 443.
- **`none` is emulated:** BoxLite rejects `ports` with `disabled`, but NATS needs the host port. `none` is therefore
  mapped to `allowNet: ['192.0.2.1']` (TEST-NET-1, not routed); every allowlist contains this sentinel so that
  "empty list = open egress" can never occur. An empty host list (environment without domains, without secrets) results only in the sentinel, so no egress.
- **DNS remains an exfiltration channel (residual risk):** BoxLite resolves arbitrary names in the guest, even with `none`. The countermeasure
  is a shared `unbound` filter on the host that answers only the allowed domains. The list applies to all boxes
  together (union including secret hosts); names under allowed domains remain a channel. New domains require
  another run of `install-boxlite-gateway.sh`.
- **CA bundle in the guest:** BoxLite generates a MITM CA per box. `curl` and Python `urllib` trust it via the
  system store; Python `requests` with `certifi` does not. The gateway sets no CA variables (bundle path in the guest
  not verified); images that use `requests` need `REQUESTS_CA_BUNDLE`/`SSL_CERT_FILE` pointing to the system store.
  Node in the guest is untested.
- **Isolation without seccomp:** The jailer runs as non-root with `NoNewPrivs`, empty capabilities and its own
  user/PID/mount namespaces, but **seccomp is not effective in v0.16.4** (`Seccomp: 0`) and cgroup limits are not
  set. Isolation relies on the VM boundary, user namespaces and AppArmor.
- **Build network:** as with microsandbox, build script steps run with `--network=none` unless
  `MSB_GATEWAY_BUILD_NETWORK=default`; the base pull (`docker pull`) runs outside the build and always uses the network.
- **One runtime per home:** A second process on the same `MSB_GATEWAY_BOXLITE_HOME` fails on the lock. The
  BoxLite CLI therefore must not run as `boxlite-gateway` on the service home.
- **Gateway restart stops all boxes:** Boxes are not detached (detach leaks VM processes). On shutdown the
  gateway stops all running boxes in an orderly way; the disk data remains. The reconcile at startup marks them as `stopped`
  and does not start them; only the next access (`start`, `exec`, files, NATS) starts the box again, and its ENTRYPOINT
  then runs anew. This differs from the msb behavior (where VMs survive).

### Operational notes

- **Secret in plaintext in `boxlite.db`:** BoxLite stores the real value in `<home>/db/boxlite.db` (and in the WAL), even
  after `remove`. The home is `0700`, the unit sets `UMask=0077`; the plaintext remains visible to the gateway user and root.
  Backups of the home should exclude it.
- **Purge:** only with the service stopped (one runtime per home, all boxes stop in the process):
  `systemctl stop boxlite-gateway`, `boxlite:purge <home>` as `boxlite-gateway` with `umask 077`
  (`pnpm --filter msb-gateway boxlite:purge`; checkpoint, `secure_delete`, `VACUUM`), `systemctl start
boxlite-gateway`. The exact invocation is in [`deploy/pve/README.md`](../../deploy/pve/README.md#boxlite-host). Secrets
  of boxes that still exist are deliberately kept (resume needs them).
- **Version pin 0.16.4:** `@boxlite-ai/boxlite` is pinned exactly to `0.16.4` in `package.json`, and the host setup
  installs the same CLI version. **On every version bump, re-verify the whole stack before changing the pin:** jailer
  effectiveness, network rules, secret substitution, lifecycle and reconcile behavior (the AppArmor profile is bound to the
  runtime path of the version; seccomp, network rules, secret substitution and lifecycle are version-dependent).

## Known gaps

- **Authentication is a bearer token over TLS only:** no client certificates (mTLS).
- **`resources.disk_gib` has no effect:** The field is validated but not passed on to microsandbox (v0.8.5); the guest gets the default disk of microsandbox.
- **Reflecting upstream:** If an allowed target reflects a secret value back (e.g. an echo service) and the guest prints
  it, the real value is in the `exec` response to TrueForge and briefly in `exec.log` until truncation. The gateway cannot distinguish output from secrets.
- **DNS as an exfiltration channel:** Without `allowDns()`, names that are not allowed do not resolve in the guest and do not reach the upstream;
  but queries for **allowed** names (including arbitrary subdomains for `*.` entries) go to the upstream
  and can carry data in the name.
- **Allowlist names that resolve to loopback/private addresses:** The explicitly set rebind protection suppresses
  such answers (verified for IPv4 A records); host services bound to `127.0.0.1` are never reachable from guests.
  IPv6, CNAME and upstream-resolver variants are unverified.
- **Secret values in plaintext on disk:** in the SQLite file (mode 0600) and additionally in the microsandbox file store
  under `$MSB_HOME/secrets/` (files 0600, unencrypted; removed with the sandbox). Protection only via
  file permissions; backups of the host should exclude both paths.
- No backpressure when forwarding NATS frames; no size limit for JSON bodies (only file uploads).
- No process-wide `unhandledRejection` handler.
- On shutdown (SIGTERM/SIGINT) the gateway waits at most `MSB_GATEWAY_SHUTDOWN_TIMEOUT_SECONDS` for running HTTP requests and the reaper tick, then closes open connections and exits. Running builds are not awaited: their status stays `building` and is set to `failed` on the next start. The reaper stops due sandboxes one after another, each with a 20 s grace period plus a subsequent kill; several or hanging VMs can therefore exceed the budget (default 25 s, `TimeoutStopSec=30` of the unit). Then systemd kills the gateway hard; rows that lag behind the VM state are corrected by the reconcile on the next start.
- Plain HTTP is possible without an explicit opt-in (only the warning `no TLS`).
- No cleanup or rebuild of old images. Environment builds cannot be deleted through the gateway
  (no route); the images (`msb-gateway/trueforge-<id>`) stay on the host and must be removed there by hand.
  With the `boxlite` backend each build lives as an OCI layout under `$MSB_GATEWAY_BOXLITE_HOME/images/msb-gateway-<sha256>`
  (sha256 of the image name), the Docker image under `msb-gateway/<sha256>`; the build needs BuildKit (default).

## E2E against the running gateway

`packages/trueforge/tests/e2e/microsandbox/` drives the TrueForge `MicrosandboxSandboxProvider` against an
installed gateway (tenant `e2e`, fixed build reference `trueforge-e2e`). The suite is not part of `test`, runs
about 20 minutes (idle and max-duration reaper, NATS token TTL of 300 s) and aborts without these variables with a
message that names the missing ones:

| Variable              | Meaning                                                                                        |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| `MSB_E2E_GATEWAY_URL` | `MSB_GATEWAY_PUBLIC_URL` of the gateway                                                        |
| `MSB_E2E_API_KEY`     | API key (only in the environment of the test process; host commands do not receive it)         |
| `MSB_E2E_SSH`         | Command prefix that runs `bash -s` as root on the msb host (script via stdin)                  |
| `NODE_EXTRA_CA_CERTS` | CA of the gateway (`ca.crt`)                                                                   |
| `MSB_E2E_MSB_HOME`    | optional, default `/var/lib/msb-gateway-home/.microsandbox` (microsandbox home of the service) |

`MSB_E2E_SSH` is split on spaces (no quoting): on the msb host `sudo -n`, from outside e.g.
`ssh -i ~/.ssh/<key> -o IdentitiesOnly=yes -o BatchMode=yes <user>@<msb-host> sudo -n`. It is used to run `journalctl`,
`ss -ltnp`, `grep -r` under the microsandbox home and `msb ls`/`msb stop` (as `msb-gateway`).

Preferably on the msb host itself, so that the key never leaves it (checkout as a normal user, e.g. via
`deploy/pve/ship-bundle.sh`):

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @truefoundry/trueforge-core build:gen     # generated sandbox scripts (gitignored)
sudo install -m 0644 /etc/msb-gateway-ca/ca.crt ~/msb-gateway-ca.crt
MSB_E2E_API_KEY="$(sudo cat /etc/msb-gateway/api_key)" MSB_E2E_GATEWAY_URL=https://<host>:8443 \
  MSB_E2E_SSH="sudo -n" NODE_EXTRA_CA_CERTS="$HOME/msb-gateway-ca.crt" \
  corepack pnpm --filter @truefoundry/trueforge test:msb-e2e
```

Each file removes its sandboxes and secrets in `afterAll`, even after failures (providers additionally have a
max duration of at most 30 minutes). The build `trueforge-e2e` is kept: the gateway has no route for
deleting builds, and every run reuses it. The secret value is a random placeholder
(`E2ESENTINEL-…`); the suite deliberately sends it to `api.github.com` (response 401).

### E2E with `MSB_E2E_BACKEND=boxlite`

The same suite with the same test names against a BoxLite gateway (host as in `deploy/pve/README.md`, section
"BoxLite host"). What differs per backend is in the host inspector (`hostInspector.ts`); in addition
`boxlite.e2e.test.ts` runs (AK 1, 3 with echo server, 7), which the msb runs skip.

| Variable                   | Meaning                                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| `MSB_E2E_BACKEND`          | `boxlite`                                                                                 |
| `MSB_GATEWAY_BOXLITE_HOME` | BoxLite home of the service, `/var/lib/boxlite-gateway-home/.boxlite`                     |
| `MSB_E2E_ECHO_HOST`        | optional: hostname of the echo server (secret host and allowlist entry)                   |
| `MSB_E2E_ECHO_URL`         | optional: HTTPS URL that the guest calls; without both variables the echo test is skipped |

Assumptions about the host:

- Service and user `boxlite-gateway`, checkout `/opt/msb-gateway` (as in `install-boxlite-gateway.sh`); `node` and
  `corepack` in root's `PATH`.
- The VM list comes read-only from `<home>/db/boxlite.db` (as `boxlite-gateway`, never via the CLI). The schema of
  v0.16.4 is not documented: the inspector takes the one table with `box` in its name and the columns `id` and `name`
  and otherwise aborts with the schema it found.
- "Out-of-band stop" is a SIGKILL on all processes except the gateway that hold files under `<home>/boxes/<id>/`
  open (simulating a crash).
- Secret purge (AK 5 and AK 6): The suite stops the service, calls `boxlite:purge` and starts it again, i.e.
  twice per run; all boxes stop in the process. Before the purge, secret values are in `boxlite.db`; the check is
  that they are never outside `db/` and, after the purge, nowhere in the home.
- `--dns-allow` of the host contains `api.github.com` and the echo name, not `example.com`. In a
  `network_block_all` sandbox, allowed names therefore resolve (accepted residual risk); the test records this.
- Echo server: it returns the received request including headers in the body, its name points via DNS to a
  non-private address (e.g. `198.51.100.7`), which is redirected to the server via `iptables -t nat OUTPUT`. The
  suite sets up none of this. The test never prints the value, only its sha256.

```sh
MSB_E2E_BACKEND=boxlite MSB_GATEWAY_BOXLITE_HOME=/var/lib/boxlite-gateway-home/.boxlite \
  MSB_E2E_API_KEY="$(sudo cat /etc/boxlite-gateway/api_key)" MSB_E2E_GATEWAY_URL=https://<host>:8443 \
  MSB_E2E_SSH="sudo -n" NODE_EXTRA_CA_CERTS="$HOME/boxlite-gateway-ca.crt" \
  MSB_E2E_ECHO_HOST=echo.e2e.test MSB_E2E_ECHO_URL=https://echo.e2e.test/ \
  corepack pnpm --filter @truefoundry/trueforge test:msb-e2e
```

## Development

```sh
corepack pnpm --filter msb-gateway test
corepack pnpm --filter msb-gateway typecheck
corepack pnpm exec eslint packages/msb-gateway --max-warnings=0
```
