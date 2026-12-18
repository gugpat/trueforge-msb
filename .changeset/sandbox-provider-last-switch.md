---
'@truefoundry/trueforge': patch
'@truefoundry/trueforge-sdk': patch
'@truefoundry/trueforge-ui': patch
'@truefoundry/trueforge-assistant-ui-runtime': patch
---

Sandbox provider settings remember the result of the last provider switch (`last_switch` on `GET /api/v1/settings/sandbox-providers`) and warn about environments that are still failed. Adds a `last_switch` column to `sandbox_provider`.
