---
'@truefoundry/trueforge': patch
'@truefoundry/trueforge-core': patch
---

Harden microsandbox provider handling: reject concurrent rebuilds, bound old-gateway secret deletes during a provider switch, block private-network gateway URLs unless allowlisted, never return raw gateway error text, stop a rebase superseded by a newer save, and clear switch warnings once an environment moves on.
