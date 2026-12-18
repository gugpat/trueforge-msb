---
'@truefoundry/trueforge': patch
---

Prepare the sandbox gateway for a second backend: the gateway accepts `MSB_GATEWAY_BACKEND=boxlite` and the msb E2E suites inspect the host through a swappable inspector selected by `MSB_E2E_BACKEND`.
