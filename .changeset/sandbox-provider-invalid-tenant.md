---
'@truefoundry/trueforge': patch
'@truefoundry/trueforge-core': patch
'@truefoundry/trueforge-sdk': patch
'@truefoundry/trueforge-ui': patch
'@truefoundry/trueforge-assistant-ui-runtime': patch
---

The sandbox provider connection test reports a tenant ID the microsandbox gateway would reject as `invalid_tenant` instead of unreachable, and saving such a provider fails with a clear message.
