import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, loadConfigFromProcess } from '../src/config';

const valid = {
  MSB_GATEWAY_API_KEY: 'k'.repeat(32),
  MSB_GATEWAY_PUBLIC_URL: 'https://msb.lan:8443',
  MSB_GATEWAY_STATE_DB: '/var/lib/msb-gateway/state.db',
  MSB_GATEWAY_NATS_PORT_RANGE: '40000-40999',
};

describe('loadConfig', () => {
  it('parses a complete env', () => {
    const c = loadConfig(valid);
    expect(c.nats_port_range).toEqual({ from: 40000, to: 40999 });
    expect(c.nats_token_ttl_seconds).toBe(300);
    expect(c.file_max_bytes).toBe(26214400);
    expect(c.reaper_interval_seconds).toBe(30);
    expect(c.shutdown_timeout_seconds).toBe(25);
    expect(c.tls_cert_file).toBeNull();
    expect(c.backend).toBe('microsandbox');
  });

  it('reads numeric overrides', () => {
    const c = loadConfig({ ...valid, MSB_GATEWAY_PORT: '9000', MSB_GATEWAY_NATS_TOKEN_TTL_SECONDS: '60' });
    expect(c.port).toBe(9000);
    expect(c.nats_token_ttl_seconds).toBe(60);
  });

  it('rejects a short api key without echoing it', () => {
    const env = { ...valid, MSB_GATEWAY_API_KEY: 'short-secret' };
    expect(() => loadConfig(env)).toThrow(/MSB_GATEWAY_API_KEY/);
    expect(() => loadConfig(env)).not.toThrow(/short-secret/);
  });

  it('names missing required variables', () => {
    expect(() => loadConfig({ MSB_GATEWAY_API_KEY: 'k'.repeat(32) })).toThrow(
      /MSB_GATEWAY_PUBLIC_URL.*MSB_GATEWAY_STATE_DB/,
    );
  });

  it('rejects a malformed or inverted port range', () => {
    expect(() => loadConfig({ ...valid, MSB_GATEWAY_NATS_PORT_RANGE: '40000' })).toThrow(/NATS_PORT_RANGE/);
    expect(() => loadConfig({ ...valid, MSB_GATEWAY_NATS_PORT_RANGE: '40999-40000' })).toThrow(/NATS_PORT_RANGE/);
  });
});

describe('api key from a file (systemd credential)', () => {
  let dir: string;
  const fileKey = 'f'.repeat(64);
  const { MSB_GATEWAY_API_KEY: _inline, ...withoutKey } = valid;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'msb-config-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function keyFile(content: string): string {
    const path = join(dir, 'secret-dir-api_key');
    writeFileSync(path, content);
    return path;
  }

  it('reads and trims the key from MSB_GATEWAY_API_KEY_FILE', () => {
    expect(loadConfig({ ...withoutKey, MSB_GATEWAY_API_KEY_FILE: keyFile(`${fileKey}\n`) }).api_key).toBe(fileKey);
  });

  it('rejects both variables at once, naming them only', () => {
    const env = { ...valid, MSB_GATEWAY_API_KEY_FILE: keyFile(fileKey) };
    expect(() => loadConfig(env)).toThrow(
      'Invalid gateway configuration: MSB_GATEWAY_API_KEY, MSB_GATEWAY_API_KEY_FILE',
    );
    expect(() => loadConfig(env)).not.toThrow(new RegExp(`${fileKey}|${valid.MSB_GATEWAY_API_KEY}|secret-dir`));
  });

  it.each([
    ['an empty file', () => keyFile('  \n')],
    ['a missing file', () => join(dir, 'secret-dir-missing')],
    ['a too short key', () => keyFile('short-secret\n')],
  ])('rejects %s naming MSB_GATEWAY_API_KEY_FILE without path or content', (_label, path) => {
    const env = { ...withoutKey, MSB_GATEWAY_API_KEY_FILE: path() };
    expect(() => loadConfig(env)).toThrow('Invalid gateway configuration: MSB_GATEWAY_API_KEY_FILE');
    expect(() => loadConfig(env)).not.toThrow(/secret-dir|short-secret/);
  });
});

describe('msb_home', () => {
  it('prefers MSB_HOME, falls back to HOME/.microsandbox, else stays unset', () => {
    expect(loadConfig({ ...valid, MSB_HOME: '/srv/msb', HOME: '/home/x' }).msb_home).toBe('/srv/msb');
    expect(loadConfig({ ...valid, HOME: '/var/lib/msb-gateway-home' }).msb_home).toBe(
      '/var/lib/msb-gateway-home/.microsandbox',
    );
    expect(loadConfig(valid).msb_home).toBeNull();
  });
});

describe('boxlite_home', () => {
  it('is optional for microsandbox and unset by default', () => {
    expect(loadConfig(valid).boxlite_home).toBeNull();
    expect(loadConfig({ ...valid, MSB_GATEWAY_BACKEND: 'boxlite', MSB_GATEWAY_BOXLITE_HOME: '/srv/bl' })).toMatchObject(
      {
        backend: 'boxlite',
        boxlite_home: '/srv/bl',
      },
    );
  });

  it('is required for boxlite, naming the variable only', () => {
    const env = { ...valid, MSB_GATEWAY_BACKEND: 'boxlite', MSB_HOME: '/srv/secret-msb' };
    expect(() => loadConfig(env)).toThrow('Invalid gateway configuration: MSB_GATEWAY_BOXLITE_HOME');
    expect(() => loadConfig(env)).not.toThrow(/secret-msb/);
  });

  it('does not require msb_home for boxlite', () => {
    const c = loadConfig({ ...valid, MSB_GATEWAY_BACKEND: 'boxlite', MSB_GATEWAY_BOXLITE_HOME: '/srv/bl' });
    expect(c.msb_home).toBeNull();
  });
});

describe('shutdown_timeout_seconds', () => {
  it('reads an override within 1-120', () => {
    expect(loadConfig({ ...valid, MSB_GATEWAY_SHUTDOWN_TIMEOUT_SECONDS: '120' }).shutdown_timeout_seconds).toBe(120);
  });

  it.each(['0', '121', '1.5', 'abc'])('rejects %s naming only its variable', raw => {
    expect(() => loadConfig({ ...valid, MSB_GATEWAY_SHUTDOWN_TIMEOUT_SECONDS: raw })).toThrow(
      'Invalid gateway configuration: MSB_GATEWAY_SHUTDOWN_TIMEOUT_SECONDS',
    );
  });
});

describe('build_timeout_seconds', () => {
  it('defaults to 30 minutes and reads an override', () => {
    expect(loadConfig(valid).build_timeout_seconds).toBe(1800);
    expect(loadConfig({ ...valid, MSB_GATEWAY_BUILD_TIMEOUT_SECONDS: '60' }).build_timeout_seconds).toBe(60);
  });

  it.each(['0', '1.5', 'abc'])('rejects %s naming only its variable', raw => {
    expect(() => loadConfig({ ...valid, MSB_GATEWAY_BUILD_TIMEOUT_SECONDS: raw })).toThrow(
      'Invalid gateway configuration: MSB_GATEWAY_BUILD_TIMEOUT_SECONDS',
    );
  });
});

describe('build_network', () => {
  it('defaults to none and accepts default', () => {
    expect(loadConfig(valid).build_network).toBe('none');
    expect(loadConfig({ ...valid, MSB_GATEWAY_BUILD_NETWORK: 'default' }).build_network).toBe('default');
  });

  it('rejects anything else naming only its variable', () => {
    expect(() => loadConfig({ ...valid, MSB_GATEWAY_BUILD_NETWORK: 'host' })).toThrow(
      'Invalid gateway configuration: MSB_GATEWAY_BUILD_NETWORK',
    );
  });
});

describe('loadConfigFromProcess', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, saved);
  });

  it('removes the api key from process.env so VM processes never inherit it', () => {
    Object.assign(process.env, valid);
    const config = loadConfigFromProcess();
    expect(config.api_key).toBe(valid.MSB_GATEWAY_API_KEY);
    expect('MSB_GATEWAY_API_KEY' in process.env).toBe(false);
  });
});

describe('loadConfig hardening', () => {
  it('requires tls cert and key together', () => {
    const certOnly = { ...valid, MSB_GATEWAY_TLS_CERT_FILE: '/etc/secret-path/cert.pem' };
    expect(() => loadConfig(certOnly)).toThrow(/MSB_GATEWAY_TLS_CERT_FILE.*MSB_GATEWAY_TLS_KEY_FILE/);
    expect(() => loadConfig(certOnly)).not.toThrow(/secret-path/);
    expect(() => loadConfig({ ...valid, MSB_GATEWAY_TLS_KEY_FILE: '/k.pem' })).toThrow(/MSB_GATEWAY_TLS_/);
  });

  it('accepts tls cert and key together', () => {
    const c = loadConfig({ ...valid, MSB_GATEWAY_TLS_CERT_FILE: '/c.pem', MSB_GATEWAY_TLS_KEY_FILE: '/k.pem' });
    expect(c.tls_cert_file).toBe('/c.pem');
    expect(c.tls_key_file).toBe('/k.pem');
  });

  it('rejects a public_url that is not http(s)', () => {
    const env = { ...valid, MSB_GATEWAY_PUBLIC_URL: 'ftp://secret-host.lan' };
    expect(() => loadConfig(env)).toThrow(/MSB_GATEWAY_PUBLIC_URL/);
    expect(() => loadConfig(env)).not.toThrow(/secret-host/);
    expect(loadConfig({ ...valid, MSB_GATEWAY_PUBLIC_URL: 'http://msb.lan:8080' }).public_url).toBe(
      'http://msb.lan:8080',
    );
  });

  it('rejects a public_url with a path, since NATS URLs are built from its origin', () => {
    for (const url of ['https://msb.lan:8443/gateway', 'https://msb.lan/a/b/', 'msb.lan']) {
      expect(() => loadConfig({ ...valid, MSB_GATEWAY_PUBLIC_URL: url })).toThrow(/MSB_GATEWAY_PUBLIC_URL/);
    }
    expect(loadConfig({ ...valid, MSB_GATEWAY_PUBLIC_URL: 'https://msb.lan:8443/' }).public_url).toBe(
      'https://msb.lan:8443/',
    );
  });
});

describe('loadConfigFromProcess', () => {
  it('reads process.env', () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, valid);
      expect(loadConfigFromProcess().state_db_path).toBe(valid.MSB_GATEWAY_STATE_DB);
    } finally {
      process.env = saved;
    }
  });
});
