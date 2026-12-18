---
'@truefoundry/trueforge': patch
---

Saving a microsandbox provider with a different `gateway_url` now requires the API key again instead of sending the stored key to the new URL, and rebuilds every sandbox environment (builds and secrets) on the new gateway. Environment versions record their gateway, so saving the provider again finishes a move that failed part-way, and saving an environment that was built at another gateway starts it over there.
