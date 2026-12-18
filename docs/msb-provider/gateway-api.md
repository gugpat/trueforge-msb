# msb-gateway API contract

HTTP/WebSocket gateway in front of microsandbox microVMs. Wire format is JSON with `snake_case` fields. The zod schemas in `packages/msb-gateway/src/api/schemas.ts` are the executable form of this document.

## Conventions

- Every route except `GET /healthz` requires `Authorization: Bearer <GATEWAY_API_KEY>`; otherwise `401 unauthorized`. The NATS WebSocket endpoint instead requires `?token=` (see below).
- Errors always have the shape `{ "error": { "code": string, "message": string } }`. Messages never contain secret values or request bodies.
- `tenant` matches `^[a-z0-9][a-z0-9-]{0,62}$`. Sandbox ids and secret ids have the form `<tenant>.<uuid>`. `build_ref` is at most 128 characters and matches `^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$` (a Docker repository path component, e.g. `trueforge-<uuid>`).
- Records are looked up by full id (the bearer token carries no tenant); an unknown id resolves to `404 not_found`.
- Hostnames (`network.allow_domains`, secret `hosts`) are letters, digits and hyphens in dot-separated labels of 1–63 characters, at most 253 characters in total, optionally prefixed by `*.` (any subdomain); the last label starts with a letter. A bare `*`, a scheme, a port, a path, spaces, `=`, NUL, an IP address in any spelling (`1.2.3.4`, `2130706433`, `0x7f000001`) or a CIDR range: `400 validation`.
- Environment variable names (keys of `environment_variables`, `mounted_secrets` and exec `env`) match `^[A-Za-z_][A-Za-z0-9_]*$`; values must not contain NUL. Violations: `400 validation`.

### Error codes

| code               | HTTP | meaning                                     |
| ------------------ | ---- | ------------------------------------------- |
| `validation`       | 400  | Malformed request (paths and codes only)    |
| `unauthorized`     | 401  | Missing or wrong bearer / NATS token        |
| `not_found`        | 404  | Unknown route, sandbox, secret or build     |
| `file_not_found`   | 404  | File path does not exist in the sandbox     |
| `is_directory`     | 409  | File path is a directory                    |
| `too_large`        | 413  | File exceeds `file_max_bytes`               |
| `conflict`         | 409  | Duplicate secret name; NATS port range full |
| `build_not_ready`  | 409  | Build is not in state `ready`               |
| `secret_not_found` | 422  | A mounted secret name is unknown for tenant |
| `internal`         | 500  | Unexpected failure                          |

## Backend differences

Behavior that depends on the gateway backend (`microsandbox` or `boxlite`). The `boxlite` rows were verified on a test host; operations notes are in `packages/msb-gateway/README.md`.

| Topic               | `boxlite` behavior                                                                                                                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Secret substitution | Only the `Authorization: Bearer` header is substituted. A placeholder in a body, query string, other header, `.netrc` or git credential helper is passed through unchanged.              |
| Secret `hosts`      | Hostnames only. IP addresses and CIDR ranges are rejected (`400 validation`).                                                                                                            |
| Wildcards           | `*.host` does not cover `host` itself; list both. `*host` (no dot) is rejected.                                                                                                          |
| Ports               | Allowed hosts are reachable on ports 80 and 443, not only 443.                                                                                                                           |
| `network.block_all` | TCP egress is blocked, but name resolution of operator-allowed names still works (documented residual risk).                                                                             |
| Guest TLS           | Secret hosts are served with a per-sandbox CA. `curl` and Python `urllib` trust it; Python `requests` (certifi) needs `REQUESTS_CA_BUNDLE`/`SSL_CERT_FILE` pointing to the system store. |
| Gateway restart     | All sandboxes are stopped (disk data kept) and report `state: "stopped"`; the next start, exec or file access resumes them and re-runs the image entrypoint.                             |

## Health

### `GET /healthz` (no auth)

`200` `{ "status": "ok", "gateway_version": string, "backend": "microsandbox" | "boxlite" | "fake", "backend_version": string, "microsandbox_version": string }`

`microsandbox_version` repeats `backend_version` for older readers; a client must treat a missing `backend` as unknown.

## Sandboxes

### `POST /v1/sandboxes`

Request:

```json
{
  "tenant": "acme",
  "build_ref": "trueforge-<uuid>",
  "resources": { "cpu": 2, "memory_gib": 4, "disk_gib": 10 },
  "environment_variables": { "KEY": "value" },
  "network": { "block_all": false, "allow_domains": ["api.github.com"] },
  "mounted_secrets": { "GH_TOKEN": "github-token" },
  "idle_timeout_minutes": 30,
  "max_duration_minutes": 240
}
```

- All fields are required. `resources.cpu` is an integer 1–64; `resources.memory_gib` is a number ≤ 256 that rounds to at least 1 MiB; `resources.disk_gib` is a positive number ≤ 2048 (`disk_gib` is validated but not applied by the microsandbox backend, v0.8.5: the guest gets microsandbox's default disk); `idle_timeout_minutes` and `max_duration_minutes` are integers ≥ 0.
- `mounted_secrets` maps an environment variable name to a secret name of the same tenant.
- `idle_timeout_minutes` / `max_duration_minutes`: `0` means never.
- `network.block_all: true` blocks all traffic and requires empty `allow_domains` and `mounted_secrets` (else `400 validation`). Otherwise only TCP 443 to `allow_domains` plus the hosts of all mounted secrets is allowed (HTTP/1.1, TLS terminated by the egress proxy); on microsandbox only those names resolve in the sandbox and `*.x.y` also admits `x.y`; BoxLite differs (see Backend differences). An empty list means no egress on both backends.

Response `201` `{ "sandbox_id": "<tenant>.<uuid>" }`.

Errors: `400 validation` (malformed body), `404 not_found` (build missing or owned by another tenant), `409 build_not_ready`, `409 conflict` (NATS port range full), `422 secret_not_found` (message names the env variable, never a value), `500 internal` (backend failure; the gateway removes the half-created sandbox, best effort).

### `GET /v1/sandboxes/{id}`

`200` `{ "sandbox_id", "tenant", "state": "running" | "stopped", "build_ref", "created_at", "last_activity_at" }` (ISO 8601). Unknown id: `404 not_found`.

A sandbox can disappear without a client `DELETE`: the reaper removes it after `max_duration_minutes`, and reconciliation (every reaper interval and at gateway start) deletes the record of a sandbox whose VM no longer exists (host reboot, VM crash). Every sandbox route then answers `404 not_found`; clients treat that as "sandbox gone" and create a new one.

### `POST /v1/sandboxes/{id}/start`

Idempotent. `200` with the `Sandbox` object above. A stopped sandbox is resumed and its image entrypoint is started again.

### `DELETE /v1/sandboxes/{id}`

`200` `{}`. Unknown id: `404 not_found`; after a reaper removal or reconciliation this means "already gone" and can be treated as success.

### `POST /v1/sandboxes/{id}/exec`

Request `{ "command": string, "cwd": string | null, "env": { ... }, "timeout_seconds": number }`. `cwd` is `null` or an absolute path; `timeout_seconds` is an integer from 1 to 3600. Violations: `400 validation`.
Response `200` `{ "exit_code": number, "output": string, "timed_out": boolean }`. A non-zero `exit_code` is not an HTTP error. A stopped sandbox is started first. `output` is stdout followed by stderr (not interleaved). On timeout the guest process is killed and `output` is empty (partial output is lost), `exit_code` is `124` and `timed_out` is `true`.

### `PUT /v1/sandboxes/{id}/files?path=<absolute path>`

Body `application/octet-stream` (any other `Content-Type`: `400 validation`). `200` `{}`. A missing, relative or NUL-containing `path`: `400 validation`; body above `file_max_bytes` (checked against the bytes actually received): `413 too_large`. A stopped sandbox is started first.

### `GET /v1/sandboxes/{id}/files?path=<absolute path>`

`200` `application/octet-stream` with the raw bytes. Errors: `400 validation` (missing or non-absolute `path`), `404 file_not_found`, `409 is_directory`, `413 too_large` (file above `file_max_bytes`). A stopped sandbox is started first.

### `POST /v1/sandboxes/{id}/nats-token`

`200` `{ "url": "<ws(s)://public_url>/v1/sandboxes/{id}/nats?token=<token>", "expires_at": ISO 8601 }`. `https` maps to `wss`, `http` to `ws`. The token is bound to the sandbox id and expires after `nats_token_ttl_seconds`.

### `GET /v1/sandboxes/{id}/nats?token=<token>` (WebSocket upgrade)

Authenticated by `token` only. Otherwise frames (text and binary) are proxied to the sandbox NATS endpoint in both directions; closing either side closes the other.

Rejections happen before the upgrade, as a bare HTTP status with an empty body (not the error envelope):

- `400`: not a valid WebSocket handshake.
- `401`: invalid, expired or foreign token, or unknown sandbox (also a sandbox removed since the token was issued).
- `404`: path is not `/v1/sandboxes/{id}/nats`.
- `502`: the sandbox could not be resumed or its NATS endpoint is not reachable yet; retryable.

## Secrets

Secret values are write-only; no endpoint returns them. Deleting or rotating a secret does not affect existing sandboxes (bindings live in the VM); a change applies to newly created sandboxes only.

### `POST /v1/secrets`

Request `{ "tenant", "name", "value", "hosts": string[] (min 1) }`. `201` `{ "id", "name" }`. Duplicate name within the tenant: `409 conflict`.

### `PATCH /v1/secrets/{id}`

Request `{ "hosts": string[] (min 1), "value"?: string }`. `200` `{ "id", "name" }`. Unknown id: `404 not_found`.

### `DELETE /v1/secrets/{id}`

`200` `{}`. Unknown id: `404 not_found`.

## Environment builds

### `POST /v1/environments/{build_ref}/build`

Request `{ "tenant", "image_uri": string, "build_script": string | null }`. `202` `{ "build_ref", "status", "reason" }`.

- A `build_ref` that exists for another tenant: `404 not_found`.
- An `image_uri` naming a gateway-built image (`msb-gateway/…`, also behind `docker.io/` or `index.docker.io/`): `400 validation`.
- Build script steps run without network unless the operator sets `MSB_GATEWAY_BUILD_NETWORK=default`; the base image is still pulled.
- Repeating the request while `pending`, `building` or `ready` returns the current status without a second build; after `failed` a new build starts with the new `image_uri` / `build_script`.
- Builds run one at a time in submission order; queued builds stay `pending`. The image name is fixed as `msb-gateway/<build_ref>`.
- The queue is in memory: on gateway restart every `pending` or `building` build becomes `failed` with reason `Gateway restarted during build`; repeat the request to rebuild.

### `GET /v1/environments/{build_ref}/build`

`200` `{ "build_ref", "status": "pending" | "building" | "ready" | "failed", "reason": string | null }`. Unknown: `404 not_found`. `reason` is the backend message (max 2000 characters) when `failed`.
