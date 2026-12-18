---
'@truefoundry/trueforge-core': patch
'@truefoundry/trueforge': patch
---

A microsandbox sandbox environment built at another gateway no longer counts as ready: sessions answer that it is being rebuilt and capabilities report it as still being prepared, instead of using a build the new gateway does not have.
