---
"@truefoundry/trueforge-ui": patch
"@truefoundry/trueforge-assistant-ui-runtime": patch
"@truefoundry/trueforge": patch
"@truefoundry/trueforge-sdk": patch
---

Add microsandbox as a sandbox provider in Settings → Sandbox, including switching the active provider.

API changes for consumers: the SDK's `SandboxProviderManifest` is now a union of the Daytona and microsandbox manifests (narrow on `type`). `DaytonaSandboxConfig` now requires `type: 'daytona'`, and trueforge-ui renamed `isDaytonaSandboxConfig` to `isSandboxProviderConfig` and `DaytonaSandboxCatalogServer` to `SandboxProviderCatalogServer`.
