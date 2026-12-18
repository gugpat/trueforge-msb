---
'@truefoundry/trueforge': patch
'@truefoundry/trueforge-sdk': patch
---

Microsandbox: secret calls wait for the gateway's own 30 s limit instead of abandoning secrets after 5 s; `gateway_url` must use https (http only for localhost); a provider switch no longer overwrites an environment saved or deleted while it ran. Capabilities report a failed rebuild for a new provider as "not configured" instead of "being prepared" forever.
