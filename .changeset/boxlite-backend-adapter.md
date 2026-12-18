---
'@truefoundry/trueforge': patch
---

Add a BoxLite backend to the sandbox gateway (`MSB_GATEWAY_BACKEND=boxlite`): lifecycle, exec and file I/O, fail-closed network policy with header-only secret substitution, image builds from OCI layouts, a host install script with a DNS filter, and an E2E acceptance suite. Secret residue in the BoxLite database is purged with `boxlite:purge`.
