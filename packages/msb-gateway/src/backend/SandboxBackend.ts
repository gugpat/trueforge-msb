export interface BackendSandboxSpec {
  /** Equals the sandbox id. */
  name: string;
  /** Loaded image produced by a build. */
  image: string;
  cpu: number;
  memory_mib: number;
  disk_gib: number;
  env: Record<string, string>;
  network: BackendNetwork;
  secrets: BackendSecretBinding[];
  nats_publish: { host_ip: '127.0.0.1'; host_port: number; guest_port: 4444 };
}

/** `allow`: TCP 443 to the listed domains only; names outside the list do not resolve. */
export type BackendNetwork = { mode: 'none' } | { mode: 'allow'; tcp443_hosts: string[] };

export interface BackendSecretBinding {
  env: string;
  /** Never enters the guest environment: the guest sees a placeholder the egress proxy substitutes for `hosts`. */
  value: string;
  hosts: string[];
}

export type BackendSandboxState = 'running' | 'stopped';

/**
 * Seam between the gateway and an isolation backend. The gateway relies on every contract stated
 * below; each adapter must honour them and documents its backend-specific guarantees itself.
 */
export interface SandboxBackend {
  /** Called on every unauthenticated /healthz, so it must be cheap (cached). */
  version(): Promise<string>;
  /** Creates and boots the VM. Secret bindings must survive later stop/start: start receives no spec. */
  createSandbox(spec: BackendSandboxSpec): Promise<void>;
  /**
   * Called after create and again on every resume. An adapter whose runtime already starts the image
   * entrypoint on every boot may ignore `command` and resolve; it documents that guarantee itself.
   */
  startDetached(params: { name: string; command: string[] }): Promise<void>;
  /** Runs a command in the running VM; output belongs to the guest and is never logged. */
  exec(params: {
    name: string;
    command: string;
    cwd: string | null;
    env: Record<string, string>;
    timeout_ms: number;
  }): Promise<{ exit_code: number; output: string; timed_out: boolean }>;
  /** Throws BackendFileError, whose message reaches API clients verbatim (no guest content, no secrets). */
  readFile(params: { name: string; path: string; max_bytes: number }): Promise<Buffer>;
  /** Writes into the running VM, creating or replacing the file. */
  writeFile(params: { name: string; path: string; content: Buffer }): Promise<void>;
  /** Idempotent: stopping a stopped VM resolves. */
  stop(name: string): Promise<void>;
  /** Idempotent: starting a running VM resolves. Must restore the VM's secret bindings without a spec. */
  start(name: string): Promise<void>;
  /** Idempotent: removing an absent sandbox resolves. */
  remove(name: string): Promise<void>;
  /** Only gateway-owned VMs; the gateway additionally ignores names not shaped `<tenant>.<uuid>`. */
  list(): Promise<{ name: string; state: BackendSandboxState }[]>;
  /** State of one sandbox, undefined when it does not exist. */
  state(name: string): Promise<BackendSandboxState | undefined>;
  /** A failure message reaches API clients verbatim as the build reason (no secrets, no guest content). */
  buildImage(params: {
    image: string;
    image_uri: string;
    build_script: string | null;
  }): Promise<{ entrypoint: string[] }>;
}

export class BackendFileError extends Error {
  readonly kind: 'not_found' | 'is_directory' | 'too_large';

  constructor(kind: 'not_found' | 'is_directory' | 'too_large', message: string) {
    super(message);
    this.name = 'BackendFileError';
    this.kind = kind;
  }
}
