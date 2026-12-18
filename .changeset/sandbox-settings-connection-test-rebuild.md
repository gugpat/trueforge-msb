---
'@truefoundry/trueforge': patch
'@truefoundry/trueforge-sdk': patch
'@truefoundry/trueforge-ui': patch
'@truefoundry/trueforge-assistant-ui-runtime': patch
---

Sandbox settings: test a provider connection without saving (`POST /api/v1/settings/sandbox-providers/test`) and show the real status instead of a fixed "Connected". Environments report where they were built (`build`), and a failed environment can be rebuilt (`POST /api/v1/sandbox-environments/{name}/rebuild`). The gateway URL form now follows the server rule: https, or http only for localhost.
