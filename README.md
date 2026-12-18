# TrueForge with self-hosted microVM sandboxes

This repository is an **unofficial fork** of [TrueForge](https://github.com/truefoundry/trueforge), the open-source agent harness by TrueFoundry. It is not affiliated with or endorsed by TrueFoundry.

The fork adds a way to run TrueForge's sandbox on **your own hardware** instead of a hosted sandbox service. A small gateway service runs agent sandboxes as microVMs on a Linux host, and TrueForge talks to it like any other sandbox provider.

Everything else is upstream TrueForge. For general use (models, MCP servers, skills, agents, SDK, deployment), read the [upstream documentation](https://trueforge.dev).

## What this fork adds

- **`msb-gateway`** ([`packages/msb-gateway`](packages/msb-gateway)): an HTTP/WebSocket service that creates, runs and deletes sandboxes on one Linux host. It has two backends:
  - [`microsandbox`](https://github.com/superradcompany/microsandbox) microVMs,
  - [`BoxLite`](https://github.com/boxlite-ai/boxlite) microVMs.

  Both backends can build a custom image from a base image plus a build script (using `docker build` on the host).

  A `fake` backend runs without any VM runtime for local development. The wire contract is in [`docs/msb-provider/gateway-api.md`](docs/msb-provider/gateway-api.md).

- **A `microsandbox` sandbox provider** in the TrueForge server. It connects to the gateway with a URL, an API key and a tenant name. Secrets stay on the gateway. The sandbox only sees placeholders, which are swapped for the real value on outgoing HTTPS requests to the allowed hosts.
- **Sandbox environments with versions.** An environment is an image plus network and secret settings. Each change builds a new version (`pending`, `ready` or `failed`), and a failed build can be rebuilt from the UI.
- **Network rules per environment.** You can block all outbound traffic, or allow HTTPS to a list of domains. An empty list means no outbound access.
- **Sandbox settings UI.** Pick the provider, test the connection before saving, and see which agents use an environment. Switching the provider rebuilds all environments on the new one.
- **Deploy scripts for Proxmox VE** ([`deploy/pve`](deploy/pve)): create the gateway VM, install the gateway as a systemd service, create a TLS CA, and run TrueForge in a container that uses the gateway.
- **A comparison of the sandbox backends** ([`docs/sandbox-comparison.md`](docs/sandbox-comparison.md)): the local SRT sandbox, microsandbox and BoxLite compared on isolation, features and measured timings.

## Quick start (local, no VMs)

You need Node.js 22.14 or newer and pnpm (via `corepack enable`).

```sh
pnpm install
export MSB_GATEWAY_API_KEY=$(head -c 24 /dev/urandom | base64)   # at least 32 characters
export MSB_GATEWAY_PUBLIC_URL=http://localhost:8443
export MSB_GATEWAY_STATE_DB=./state.db
pnpm --filter msb-gateway start:fake
```

This starts the gateway with the `fake` backend on port 8443. Then run TrueForge from this repository (see [CONTRIBUTING.md](CONTRIBUTING.md)) and open **Settings → Sandbox providers**. Choose `microsandbox`, enter the gateway URL `http://localhost:8443` (plain `http` is allowed only for localhost; anything else must be `https`), the API key and a tenant name, and click **Test connection**.

All gateway settings are environment variables. They are listed in [`packages/msb-gateway/README.md`](packages/msb-gateway/README.md).

## Running on a real host

The gateway needs a Linux host with KVM (bare metal or a VM with nested virtualization). [`deploy/pve/README.md`](deploy/pve/README.md) walks through a Proxmox VE setup step by step:

1. create the host VM and install microsandbox or BoxLite,
2. install `msb-gateway` as a systemd service with TLS,
3. point a TrueForge instance at it.

The scripts only print what they would do unless you pass `--yes`.

## Security notes

- Put the gateway behind TLS. The API key must be at least 32 characters. It is never returned by the TrueForge API.
- The gateway state database holds secret values. The service keeps it at mode `0600`.
- Backends differ in what they enforce (for example, which headers get secret substitution, or DNS behavior when all traffic is blocked). See the "Backend differences" table in [`docs/msb-provider/gateway-api.md`](docs/msb-provider/gateway-api.md).
- Image builds run without network by default (`MSB_GATEWAY_BUILD_NETWORK=none`), so a build script cannot download anything. Set it to `default` only if you trust everyone who can write build scripts: the build then runs in a normal `docker build` on the gateway host with the host's network, outside the environment's network rules.
- A `gateway_url` on a loopback, private or link-local address is accepted only in standalone mode (no SSO). Elsewhere set `SANDBOX_GATEWAY_ALLOW_PRIVATE_NETWORK=true` or list the host in `OUTBOUND_URL_ALLOWED_HOSTS`. The Proxmox compose override sets the flag, because its gateway sits on the LAN.
- This fork has been run on a single host with a handful of tenants. It has not been load-tested or security-audited by a third party.

Known limits:

- **One API key per gateway, no client certificates (mTLS).** The gateway does not separate tenants by key. Tenant isolation is the job of the TrueForge server in front of it.
- **The gateway address is checked only on save and on Test connection.** A DNS name that later resolves to an internal address is not re-checked on each call.

## Development

```sh
pnpm --filter msb-gateway test        # gateway unit tests
pnpm --filter msb-gateway typecheck
pnpm test:trueforge                   # TrueForge server tests
```

`pnpm --filter msb-gateway test:host` runs the backend tests against a real microsandbox or BoxLite install; it needs a prepared host.

Repository rules for contributors (and coding agents) are in [AGENTS.md](AGENTS.md).

## Upstream

This fork tracks [`truefoundry/trueforge`](https://github.com/truefoundry/trueforge). Bug reports about the gateway, the `microsandbox` provider or the deploy scripts belong to this fork. Everything else should go to the upstream project.

## License

MIT, like upstream. See [LICENSE](LICENSE). The original code is copyright TrueFoundry. The changes in this fork are released under the same license.
