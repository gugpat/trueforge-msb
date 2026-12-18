# Sandbox gateway

The gateway gives TrueForge isolated sandboxes through a fixed HTTP/WS API; the isolation runtime behind it is swappable.

## Language

**Backend**:
The isolation runtime behind the gateway (`microsandbox`, `boxlite` or `fake`), chosen by configuration.
_Avoid_: Provider, Runtime, Engine

**Adapter**:
The class that connects a backend to the seam (e.g. `SdkMicrosandboxBackend`, `BoxliteBackend`).
_Avoid_: Driver, Wrapper

**Seam**:
The `SandboxBackend` interface that the gateway core requires from every backend.
_Avoid_: Port, abstraction layer

**Provider**:
The TrueForge-side client that talks to the gateway through its API.
_Avoid_: Backend
