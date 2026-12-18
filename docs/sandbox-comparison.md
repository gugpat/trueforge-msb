# Sandbox backends compared: local (SRT), microsandbox, BoxLite

As of 2026-12-18. Sections 1–3 and 5–7 are derived from the code and READMEs; section 4 was measured.
Sources: `packages/trueforge/src/runtime/sessionResources.ts`, `packages/trueforge/src/sandbox/local/core/hostRun.ts`,
`packages/trueforge/src/config.ts`, `packages/trueforge/catalog/sandbox-catalog.yaml`, `packages/msb-gateway/README.md`.

## 1. How the sandbox is selected

`resolveSandboxProvider` (`sessionResources.ts`) works in this order:

1. The tenant has a configured provider in the store (Daytona or Microsandbox, set via
   `PUT /api/v1/settings/sandbox-providers`): it is used.
2. Otherwise, only in standalone mode (`STANDALONE`) and if the host check passes: `LocalSandboxProvider`.
3. Otherwise there is no sandbox.

A shared provider for all tenants can also be set via `TRUEFOUNDRY_SANDBOX_ENABLED=true` with
`TRUEFOUNDRY_SANDBOX_PROVIDER` (`daytona` or `truefoundry`). The catalog offers `daytona` and `microsandbox` as
presets (discovery only).

## 2. Local (SRT, out of the box in standalone mode)

Technology: `@anthropic-ai/sandbox-runtime` (SRT), i.e. OS-level sandboxing on the host, not a VM.

- **Platforms:** Linux (`bwrap`, `socat`, `rg` must be installed) and macOS (Seatbelt). Not Windows.
- **Working directory:** `<app-data>/sandboxes/<sessionId>`, with `.tmp`, `.home` and `.venv`.
- **Environment:** curated (`HOME`/`TMPDIR` inside the sandbox root, fixed `PATH`), never the full host `process.env`.

### Filesystem (deny-by-default)

- Write: only the sandbox root. SRT's default write paths (except `/dev/*`) are blocked via `denyWrite`.
- Read: `denyRead: ['/']`. Allowed are the sandbox root, the Code Mode socket directory and system paths
  (Linux: `/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`, `/lib`, `/lib64`, `/usr/lib`, `/usr/lib64`, `/usr/local`, `/etc`, `/dev`,
  `/proc`, `/sys`, SRT `vendor`; macOS: Homebrew, `/usr/*`, `/System/Library`, `/Library`, `/etc` and others).

### Network

Domain allowlist through a local proxy, hardcoded (`LOCAL_SANDBOX_ALLOWED_DOMAINS`), `deniedDomains` empty:

- PyPI: `pypi.org`, `*.pypi.org`, `pythonhosted.org`, `files.pythonhosted.org`, `*.pythonhosted.org`
- GitHub: `github.com`, `api.github.com`, `codeload.github.com`, `*.github.com`, `githubusercontent.com`,
  `raw.githubusercontent.com`, `objects.githubusercontent.com`, `*.githubusercontent.com`

Unix sockets: Linux `allowAllUnixSockets: true` (access is gated by `allowRead`); macOS only sandbox roots and the
Code Mode socket directory.

### Observations

- The allowlist is not configurable.
- `*.github.com` and `*.githubusercontent.com` are broad (subdomains with user-generated content).
- `/etc`, `/proc`, `/sys` are readable on Linux.
- Clients that cannot use a proxy fail on network access.

## 3. Comparison

|                         | Local (SRT)                    | microsandbox                      | BoxLite                                          |
| ----------------------- | ------------------------------ | --------------------------------- | ------------------------------------------------ |
| Isolation boundary      | Host kernel (bwrap/Seatbelt)   | microVM with its own guest kernel | microVM with its own guest kernel                |
| Kernel exploit in guest | hits the host                  | stays in the VM                   | stays in the VM, but no seccomp                  |
| Network                 | fixed domain allowlist         | configurable per environment      | configurable per environment, `none` is emulated |
| Secrets                 | no substitution seen           | placeholder, proxy substitutes    | only in the `Authorization: Bearer` header       |
| Operations              | nothing besides bwrap/socat/rg | dedicated host plus gateway       | dedicated host plus gateway                      |
| Multi-tenant            | no, standalone only            | yes                               | yes                                              |
| State                   | folder per session             | VMs survive gateway restarts      | boxes stop with the gateway                      |

## 4. Measurements (2026-12-18)

Setup: both gateway VMs (Ubuntu 24.04, `cpu host`, nested KVM) on the same Proxmox node, freshly installed with
`deploy/pve`; TrueForge in an LXC on another node. Sandboxes from the TrueForge default sandbox image (171 MiB),
1 vCPU, 1 GiB, `block_all`. Measured on the gateway host against its own API (`curl`, TLS), 30 warm `exec true` per
run, two runs per backend. No agent run (no LLM access), idle hosts otherwise.

|                                                 | microsandbox 0.8.5         | BoxLite 0.16.4                           |
| ----------------------------------------------- | -------------------------- | ---------------------------------------- |
| Environment build after save (incl. image pull) | 61 s first, then 32 s each | 45–49 s                                  |
| Rebuild after re-saving (image cached)          | –                          | 11 s                                     |
| Create sandbox (cold start)                     | 1.13 s / 1.13 s            | 9.7 s first box of an image, then 1.04 s |
| First `exec`                                    | 65 / 66 ms                 | 51 / 39 ms                               |
| Warm `exec` median / p95                        | 49 / 61 ms and 53 / 62 ms  | 32 / 37 ms and 31 / 40 ms                |
| Delete sandbox                                  | 92 / 220 ms                | 70 / 70 ms                               |
| RAM per running sandbox (host view)             | ~70–80 MB                  | ~70 MB                                   |
| Host RAM used, idle (gateway, Docker)           | ~0.9 GB                    | ~0.7 GB                                  |

Provider switch microsandbox → BoxLite (one tenant, three environments):

- Saving the new `gateway_url` rebuilt both environments without secrets on BoxLite (`ready` after about 45 s); the
  one with a secret went to `failed` with "re-enter TEST_DUMMY and save the environment again". After re-saving with
  the value it was `ready` in 11 s.
- On the old gateway the secret was deleted, but the three builds and their images stay (no cleanup on switch).
- The microsandbox gateway stores secret values in plaintext in its `state.db` as well.

Limits: all numbers under nested virtualization and without load; one host each, so no parallel or long-running
measurements. The BoxLite cold start of 9.7 s is a one-off per image (rootfs preparation), not per sandbox.

## 5. Known weaknesses per backend

### microsandbox

- The gateway service is in the `docker` group and therefore effectively root (deliberate decision, alternative open).
- microsandbox 0.8.5 writes `exec` output in plaintext to `exec.log`; the gateway only truncates the file.
- `resources.disk_gib` is validated but not passed on.
- Secret values sit in plaintext in the SQLite file and under `$MSB_HOME/secrets/` (mode 0600).

### BoxLite (v0.16.4, pinned)

- Seccomp is not effective and cgroup limits are not set. Isolation relies on the VM boundary, user namespaces and AppArmor.
- Secret substitution only in the Bearer header; secret hosts must be hostnames; plaintext lives in `boxlite.db`, even after `remove`.
- `none` network is emulated via a sentinel IP; DNS remains an exfiltration channel (the `unbound` filter only mitigates).
- One runtime per home; a gateway restart stops all boxes.
- Every version bump requires re-running the whole spike G1 to G8.

## 6. Assessment

- **Untrusted code in a multi-tenant setup:** microsandbox is the first choice.
- **BoxLite:** usable, but the weaker compromise because of the gaps above.
- **Local (SRT):** convenience sandbox for single-user and development, not a security boundary for foreign code.

## 7. Not verified

- Whether the VM isolation of microsandbox and BoxLite holds in practice (only the existing spike findings were available, not re-assessed).
- The actual strength of SRT/bwrap and bypasses of the network allowlist (subdomains, DNS).
- The core providers for Daytona and TrueFoundry.
