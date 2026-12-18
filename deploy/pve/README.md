# Proxmox scripts for TrueForge with microsandbox and BoxLite

For Proxmox VE 8.x on x86_64 nodes with nested virtualization enabled (`nested=1` for `kvm_amd`/`kvm_intel`) and a
storage with content type `snippets`. The gateway VMs need a node whose CPU has `bmi2` and `avx2`. Storage names,
bridge, VLAN and static IP are options (defaults: `vmbr0`, untagged, DHCP); the VM login user defaults to `ubuntu`
(`--user`). All scripts run as root, print only their plan without `--yes`, and check beforehand that the ID is free.
**Review the plan before every run with `--yes`.**

| Script                       | Where               | What                                                                                                 |
| ---------------------------- | ------------------- | ---------------------------------------------------------------------------------------------------- |
| `create-msb-host-vm.sh`      | on the target node  | Ubuntu 24.04 VM with `cpu host` (nested KVM), cloud-init, qemu-guest-agent; for both gateway VMs     |
| `msb-host-setup.sh`          | in the msb host VM  | Docker, Node 22, user `msb-gateway`, microsandbox v0.8.5 (SHA256), `msb doctor`                      |
| `boxlite-host-setup.sh`      | in the BoxLite VM   | like `msb-host-setup.sh`, but BoxLite CLI v0.16.4 (SHA256), unbound, user `boxlite-gateway`          |
| `ship-bundle.sh`             | locally in the repo | code via git bundle + scp to a host, checked out there detached                                      |
| `msb-gateway-ca.sh`          | on each gateway VM  | private CA limited to this host + server certificate (EC P-256) for the gateway TLS                  |
| `install-msb-gateway.sh`     | on the msb host     | gateway service + shutdown hook (systemd), `/etc/msb-gateway`, health check                          |
| `install-boxlite-gateway.sh` | on the BoxLite host | DNS filter, AppArmor profile, boot smoke test, gateway service, `/etc/boxlite-gateway`, health check |
| `create-trueforge-ct.sh`     | on the target node  | unprivileged LXC with Docker, TrueForge via Compose, trusts the gateway CAs                          |

## Target setup and order

Three guests: one VM per gateway backend and one TrueForge container.

| Guest             | Placeholders used below        | Service                                                |
| ----------------- | ------------------------------ | ------------------------------------------------------ |
| VM `msb-host`     | `<msb-id>`, `<msb-ip>`         | `msb-gateway.service`, `https://<msb-ip>:8443`         |
| VM `boxlite-host` | `<boxlite-id>`, `<boxlite-ip>` | `boxlite-gateway.service`, `https://<boxlite-ip>:8443` |
| CT `trueforge`    | `<ct-id>`, `<ct-ip>`           | TrueForge on `http://<ct-ip>:8791`                     |

Order: both VMs, then each gateway (setup, code, CA, service), then the CT, because the CT needs both `ca.crt`
files at creation. Finally register the providers in TrueForge.

Use static addresses (`--ip`/`--gateway`) for the gateways: the server certificate and the CA's name constraint are
bound to the IP, and a DHCP change breaks TLS. Reserve or exclude these addresses in your DHCP server.

Common placeholders: `<node>` the Proxmox node, `<storage>` disk storage, `<snippets>` snippet storage,
`<key>` the SSH key pair for the VM login, `<gw>` the default gateway of the LAN.

## 1. Gateway VMs

Both VMs come from the same script; `--name` also names the node-side working directory and vendor snippet.

```bash
scp deploy/pve/create-msb-host-vm.sh ~/.ssh/<key>.pub root@<node>:/root/
ssh root@<node> 'bash /root/create-msb-host-vm.sh --vmid <msb-id> --name msb-host --cores 8 --memory 12288 --disk 80 \
  --ip <msb-ip>/24 --gateway <gw> --sshkey /root/<key>.pub --storage <storage> --snippets <snippets>'   # plan; add --yes
ssh root@<node> 'bash /root/create-msb-host-vm.sh --vmid <boxlite-id> --name boxlite-host --memory 8192 --disk 40 \
  --ip <boxlite-ip>/24 --gateway <gw> --sshkey /root/<key>.pub --storage <storage> --snippets <snippets>'   # plan; add --yes
```

With a static IP the VM uses the node's DNS settings. At the end the script prints the VM's ED25519 host key read via
the guest agent; compare it with `ssh-keyscan -t ed25519 <ip> | ssh-keygen -lf -` before the first login
(`ubuntu@<ip>`). A reused IP leaves a stale entry in `known_hosts`: remove it with `ssh-keygen -R <ip>` first.

## 2. microsandbox host

```bash
scp deploy/pve/msb-host-setup.sh ubuntu@<msb-ip>:
ssh ubuntu@<msb-ip> 'sudo bash msb-host-setup.sh'          # plan; add --yes
```

`msb-host-setup.sh` aborts if the CPU lacks `bmi2` or `avx2` (the microsandbox guest kernel then does not boot;
`msb doctor` does not notice). It installs Docker, Node 22 (NodeSource, key fingerprint verified, `corepack enable`)
and creates the system user `msb-gateway` (home `/var/lib/msb-gateway-home`, groups `kvm`, `docker`); microsandbox
runs for this user, not for the login user. Finally a smoke test boots an `alpine` sandbox, runs `true` in it, and
removes the sandbox and image again. On ext4 `msb doctor` warns about missing reflink support; that only makes sandbox
creation slower.

Then code, CA and service. `ship-bundle.sh` puts the bundle at `/tmp/trueforge-msb.bundle` and a checkout in `--dest`;
from the bundle the root-owned checkout `/opt/msb-gateway` is created (`msb-gateway` cannot read `/home`):

```bash
SSH_OPTS='-i ~/.ssh/<key> -o IdentitiesOnly=yes' bash deploy/pve/ship-bundle.sh --target ubuntu@<msb-ip> --dest /home/ubuntu/trueforge-msb --yes
ssh ubuntu@<msb-ip> 'sudo bash /home/ubuntu/trueforge-msb/deploy/pve/msb-gateway-ca.sh --out /etc/msb-gateway-ca --cn msb-host --ip <msb-ip> --yes'
ssh ubuntu@<msb-ip> 'sudo git init -q /opt/msb-gateway 2>/dev/null; \
  sudo git -C /opt/msb-gateway fetch -q --force /tmp/trueforge-msb.bundle "+refs/ship/*:refs/ship/*" && \
  sudo git -C /opt/msb-gateway checkout -q --detach <commit>'
ssh ubuntu@<msb-ip> 'sudo bash /opt/msb-gateway/deploy/pve/install-msb-gateway.sh --checkout /opt/msb-gateway \
  --public-url https://<msb-ip>:8443 --cert-dir /etc/msb-gateway-ca'          # plan; add --yes
```

Only `ca.crt` leaves the host (`NODE_EXTRA_CA_CERTS` in TrueForge); `ca.key` stays there. The CA carries a critical
name constraint limited to `--cn` and `--ip` (IPv4), so a leaked key of one gateway cannot mint certificates for another
gateway or any other host. `--public-url` must use a name or IP from the certificate.

`install-msb-gateway.sh` installs the dependencies, copies `server.crt`/`server.key` to `/etc/msb-gateway/tls`
(`ca.key` is left untouched), creates `/etc/msb-gateway/api_key` (0600 root:root, random key, passed to the service via
`LoadCredential`) and `/etc/msb-gateway/env` (0600, no key) only if they are missing, installs `msb-gateway.service`
and `msb-sandboxes-shutdown.service`, starts both and checks `/healthz` with `ca.crt`. It never prints the key
(`sudo cat /etc/msb-gateway/api_key`). The checkout must be owned by root and must not be group- or world-writable.
Details: [`packages/msb-gateway/README.md`](../../packages/msb-gateway/README.md) (operations).

## 3. BoxLite host

The same gateway code with `MSB_GATEWAY_BACKEND=boxlite`, with its own service `boxlite-gateway.service`. The steps
mirror the msb host; the CA gets its own name and IP:

```bash
scp deploy/pve/boxlite-host-setup.sh ubuntu@<boxlite-ip>:
ssh ubuntu@<boxlite-ip> 'sudo bash boxlite-host-setup.sh'          # plan; add --yes
SSH_OPTS='-i ~/.ssh/<key> -o IdentitiesOnly=yes' bash deploy/pve/ship-bundle.sh --target ubuntu@<boxlite-ip> --dest /home/ubuntu/trueforge-msb --yes
ssh ubuntu@<boxlite-ip> 'sudo bash /home/ubuntu/trueforge-msb/deploy/pve/msb-gateway-ca.sh --out /etc/msb-gateway-ca --cn boxlite-host --ip <boxlite-ip> --yes'
# root-owned checkout /opt/msb-gateway from /tmp/trueforge-msb.bundle as for the msb host, then:
ssh ubuntu@<boxlite-ip> 'sudo bash /opt/msb-gateway/deploy/pve/install-boxlite-gateway.sh --checkout /opt/msb-gateway \
  --public-url https://<boxlite-ip>:8443 --cert-dir /etc/msb-gateway-ca \
  --dns-forwarder <resolver-ip> [--dns-forwarder <resolver-ip>] --dns-allow <domain> ...'   # plan; add --yes
```

After the install, `journalctl -u boxlite-gateway` must show `reconciled sandboxes at boot` without
`boot reconciliation failed`.

`boxlite-host-setup.sh` checks `/dev/kvm`, `svm`/`vmx`, `bmi2`/`avx2`, installs Docker, Node 22, `unbound`, `dnsutils`,
the BoxLite CLI (single pin variable `BOXLITE_VERSION`, SHA256 checked against the script and the release `SHA256SUMS`)
and creates `boxlite-gateway` (home `/var/lib/boxlite-gateway-home`, 0700, groups `kvm`, `docker`).
`install-boxlite-gateway.sh` proceeds in this order:

1. Install the dependencies. The SDK version in `packages/msb-gateway/package.json` must be pinned exactly and
   match the CLI.
2. Set up the DNS filter: `unbound` on `127.0.0.1:53` with `/etc/unbound/unbound.conf.d/boxlite-filter.conf`. Only the
   `--dns-allow` domains (including subdomains) resolve; everything else is REFUSED. Inside the service,
   `/run/systemd/resolve` is a private tmpfs, and `/etc/boxlite-resolv.conf` is bind-mounted there read-only as
   `stub-resolv.conf` via `BindReadOnlyPaths`. The `/etc/resolv.conf` link thus points to the filter inside the
   service, and systemd-resolved replacing the stub does not reach the service. The script requires that
   `/etc/resolv.conf` points to this stub. The host keeps resolving normally. The list applies to all
   boxes together. Without `--dns-allow`, no box resolves any name, not even in network mode `allow`.
   Every run rewrites the file from the arguments.
3. Stop the service, always, also during auto-restart (exactly one BoxLite runtime per home). This stops all
   boxes.
4. Install the AppArmor profile. Ubuntu 24.04 restricts unprivileged user namespaces, so the jailer
   (`bwrap`) needs the profile generated by BoxLite. A first boot as `boxlite-gateway` creates the runtime and
   `<home>/apparmor/boxlite-bwrap`; this boot may fail. The script copies the file to
   `/etc/apparmor.d/boxlite-gateway-bwrap` (root, 0644; `apparmor.service` loads it at every boot), loads it and
   checks `aa-status`. The profile is bound to the runtime path (version and hash): after every BoxLite update, run
   the script again.
5. Run the boot smoke test: an `alpine` box without network, `echo`, then remove it. If it fails, the script
   aborts.
6. Create TLS, API key (`/etc/boxlite-gateway/api_key`, 0600 root, via `LoadCredential`) and env file, as for
   msb, then the unit.
7. Run the smoke test a second time under the restrictions of the unit: `systemd-run` with the user,
   hardening and mount settings read from the installed unit. There `/etc/resolv.conf` must be
   `nameserver 127.0.0.1` and a box must boot. The image comes from the cache of step 5; under the filter
   the registry would usually not resolve. If the test fails, the service is not started.
8. Start the service and check `/healthz`, then use `nsenter` on the MainPID to check that the running service
   sees `nameserver 127.0.0.1`.

What persists: the BoxLite home `/var/lib/boxlite-gateway-home/.boxlite` (boxes, disks, images, `boxlite.db`),
the gateway state DB `/var/lib/boxlite-gateway/state.db`, the profile in `/etc/apparmor.d`, filter and resolv files,
`/etc/boxlite-gateway`.

Stop, restart, reboot: the boxes are not detached and end with the gateway process. On SIGTERM, after finishing open
requests, the gateway stops all running boxes in an orderly way (15 s grace period, then hard; in parallel).
`KillMode=mixed` sends the SIGTERM only to the gateway. `TimeoutStopSec=160` covers the maximum of
`MSB_GATEWAY_SHUTDOWN_TIMEOUT_SECONDS` (120 s) plus the box stop. The unit is ordered after
`unbound`, `docker` and the network, so it ends before them on shutdown. After a restart all boxes are
`stopped`. The reconcile at startup sets their rows to `stopped`; the next request starts them again.
Guest data stays on the box disk.

Do not use the BoxLite CLI as `boxlite-gateway`. Its default home is the service's home: it fails on
the service's runtime lock and overwrites `apparmor/boxlite-bwrap` with the profile of its own runtime.

Secret purge (`boxlite.db` keeps secret values of removed boxes in plaintext): only with the service stopped
and as the service user (root would leave root-owned files in the 0700 `db/`):

```bash
sudo systemctl stop boxlite-gateway      # stops all boxes
sudo runuser -u boxlite-gateway -- sh -c 'umask 077; cd /opt/msb-gateway && \
  COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm --filter msb-gateway boxlite:purge /var/lib/boxlite-gateway-home/.boxlite'
sudo systemctl start boxlite-gateway
```

Verified on a fresh host (one full run of the scripts): the whole flow of `install-boxlite-gateway.sh`, the unit with
its hardening (`NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`) and the profile from
`/etc/apparmor.d`, the smoke test under the unit's restrictions, `nameserver 127.0.0.1` inside the running service, and
the profile under `<home>/apparmor/` with the custom home. Still open:

- DNS in the service when resolved replaces the stub: does `nameserver 127.0.0.1` remain? To check:
  `sudo resolvectl domain <if> x.test` or `sudo systemctl restart systemd-resolved`, then
  `sudo nsenter -t $(systemctl show -p MainPID --value boxlite-gateway) -m cat /etc/resolv.conf` (must be
  `nameserver 127.0.0.1`). Finally reset the domain (`resolvectl revert <if>`).
- The orderly box stop when the gateway ends (`KillMode=mixed`) and whether guest data is preserved. Only SIGKILL of
  the process and a reboot without the gateway service were tested.
- cgroup limits for boxes do not exist (BoxLite reports "Cgroup setup failed"); `Delegate=` is untested and not
  set. Seccomp is not effective in v0.16.4.

### Checklist: guest data across an orderly host reboot

Only after this check on the host is guest-data preservation across a reboot considered verified. Every reboot needs
the user's approval. Prerequisite: a running sandbox `<id>`, e.g. from TrueForge.

1. Write a marker without `sync`, so that the test exercises the orderly stop and not an early flush:
   ```bash
   KEY=$(sudo cat /etc/boxlite-gateway/api_key)
   curl -fsS --cacert /etc/msb-gateway-ca/ca.crt -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json'      -d '{"command":"date > /root/reboot-marker","cwd":null,"env":{},"timeout_seconds":30}'      https://<dns-name>:8443/v1/sandboxes/<id>/exec
   ```
2. `sudo systemctl reboot`.
3. After boot: `journalctl -b -1 -u boxlite-gateway` must show `stopped sandboxes at shutdown` with `"failed":0` and
   the expected count. `journalctl -b -u boxlite-gateway` must show `reconciled sandboxes at boot`, without
   `boot reconciliation failed`.
4. `GET /v1/sandboxes/<id>` reports `stopped`. `POST /v1/sandboxes/<id>/start` (or an `exec`) starts the box again.
5. `exec` with `cat /root/reboot-marker` returns the timestamp from step 1.

## 4. TrueForge CT

`create-trueforge-ct.sh` creates the CT from a git bundle (no remote needed) and makes TrueForge trust the gateway
CAs. The bundle contains exactly one temporary ref `refs/ship/<sha>` (like `ship-bundle.sh`). On the admin machine in
the repo:

```bash
COMMIT=$(git rev-parse --verify <ref>^{commit})
git update-ref refs/ship/${COMMIT:0:12} $COMMIT
git bundle create /tmp/trueforge-ct.bundle refs/ship/${COMMIT:0:12}
git update-ref -d refs/ship/${COMMIT:0:12}
scp /tmp/trueforge-ct.bundle root@<node>:/root/
```

Fetch both CAs: only `ca.crt`, never `ca.key` (the script rejects files containing `PRIVATE KEY`). Then create the CT
with `--gateway-ca` once per gateway; the files are concatenated into one PEM:

```bash
ssh ubuntu@<msb-ip> sudo cat /etc/msb-gateway-ca/ca.crt > /tmp/msb-ca.crt
ssh ubuntu@<boxlite-ip> sudo cat /etc/msb-gateway-ca/ca.crt > /tmp/boxlite-ca.crt
scp /tmp/msb-ca.crt root@<node>:/root/msb-gateway-ca.crt
scp /tmp/boxlite-ca.crt root@<node>:/root/boxlite-gateway-ca.crt
scp deploy/pve/create-trueforge-ct.sh root@<node>:/root/
ssh root@<node> 'bash /root/create-trueforge-ct.sh --ctid <ct-id> --hostname trueforge \
  --template <storage>:vztmpl/debian-12-standard_12.12-1_amd64.tar.zst --rootfs <storage> \
  --ip <ct-ip>/24 --gateway <gw> --bundle /root/trueforge-ct.bundle \
  --gateway-ca /root/msb-gateway-ca.crt --gateway-ca /root/boxlite-gateway-ca.crt'   # plan; add --yes (~15 min)
```

`--bundle` and `--repo/--ref` are mutually exclusive. The combined CA file lands in the CT as
`/opt/trueforge/certs/msb-gateway-ca.crt` (0644), and Compose starts with
`deploy/pve/trueforge-msb.compose.override.yml`: `server` and `controller` mount it read-only at
`/etc/trueforge/msb-gateway-ca.crt` and set `NODE_EXTRA_CA_CERTS`. `docker-compose.yml` stays unchanged.

Check from the CT that TLS to both gateways works with that file:

```bash
pct exec <ct-id> -- bash -c 'cd /opt/trueforge && for u in https://<msb-ip>:8443 https://<boxlite-ip>:8443; do
  docker compose exec -T server node -e "fetch(\"$u/healthz\").then(r => r.text()).then(console.log)"; done'
```

Both must answer `{"status":"ok",...}` with `backend` `microsandbox` or `boxlite`.

## 5. Providers in TrueForge

Both gateways speak the same API, so both are used through the `microsandbox` provider; a tenant has one active
provider at a time. In the TrueForge settings choose `microsandbox` with `gateway_url` `https://<msb-ip>:8443` and the
key from `sudo cat /etc/msb-gateway/api_key`, or `https://<boxlite-ip>:8443` and the key from
`sudo cat /etc/boxlite-gateway/api_key`. "Test connection" checks `/healthz` and the key. Switching to the other gateway
is a provider switch (see the notes below).

## Updates

Gateways: ship the new commit with `ship-bundle.sh`, check it out in `/opt/msb-gateway` as above and run the install
script again with `--yes`. Key and env file are kept (permissions are reset, `PUBLIC_URL`/`PORT` adjusted to the
arguments). On the msb host running sandboxes survive the restart (`KillMode=process`); on the BoxLite host the restart
stops all boxes.

CT: build a new bundle as above and copy it to the node, then on the node:

```bash
pct push <ct-id> /root/trueforge-ct.bundle /tmp/trueforge.bundle --perms 0600
pct exec <ct-id> -- bash -euo pipefail -c "
  cd /opt/trueforge
  git for-each-ref --format='%(refname)' refs/ship | xargs -r -n1 git update-ref -d
  git fetch --quiet --force /tmp/trueforge.bundle '+refs/ship/*:refs/ship/*'
  git checkout --quiet --detach \$(git for-each-ref --format='%(objectname)' refs/ship)
  rm -f /tmp/trueforge.bundle
  docker compose -f docker-compose.yml -f deploy/pve/trueforge-msb.compose.override.yml up -d --build
"
```

Notes:

- VMs with nested KVM cannot be live-migrated.
- TrueForge Compose: `NODE_EXTRA_CA_CERTS` and the CA mount come from `trueforge-msb.compose.override.yml` (see above), so that Node trusts the gateway's TLS certificate.
- After a provider switch, environments with secrets end up as `failed`; the secret values must be entered again (TrueForge stores them only redacted).
- Changing `gateway_url` to a different gateway does not rebuild the environments; they must be saved again individually afterwards.
- Without OIDC, the TrueForge CT is reachable on the LAN without login. The provider setting contains the gateway API key: anyone who can reach the CT can use it to control sandboxes on the gateway host. Do not expose it externally.
