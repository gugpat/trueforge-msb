import {
  configureOutboundUrlGuard,
  MICROSANDBOX_INVALID_TENANT_MESSAGE,
  MicrosandboxGatewayError,
  MicrosandboxSandboxProvider,
  OutboundUrlBlockedError,
} from '@truefoundry/trueforge-core/core';
import { createLogger } from 'winston';
import configuration, { getTrueForgeAuthMode, TrueForgeAuthMode } from '../../../src/config';
import {
  getSandboxBuildFailureMessage,
  getSandboxProviderAuthorizationErrorMessage,
  isEnvCapableProviderType,
  isSandboxProviderNotFoundError,
  SandboxGatewayUnreachableError,
  testSandboxProviderAccess,
  validateSandboxProviderAccess,
} from '../../../src/sandbox/providerUtils';

jest.mock('../../../src/config', () => {
  const actual = jest.requireActual<typeof import('../../../src/config')>('../../../src/config');
  return { __esModule: true, ...actual, getTrueForgeAuthMode: jest.fn(() => actual.TrueForgeAuthMode.Standalone) };
});

const logger = createLogger({ silent: true });

const manifest = {
  type: 'microsandbox' as const,
  gateway_url: 'https://msb-gateway.example.com',
  auth: { api_key: 'msb-test' },
  exec_timeout_ms: 60_000,
  idle_timeout_minutes: 30,
  max_duration_minutes: 240,
};

function gatewayError(status: number): MicrosandboxGatewayError {
  return new MicrosandboxGatewayError(status, 'code', { message: undefined, cause: undefined });
}

// Allowlisted so the guard never resolves the fixture host through real DNS.
const guardDefaults = { allowedHosts: ['msb-gateway.example.com'], blockedHosts: [] };
beforeEach(() => configureOutboundUrlGuard(guardDefaults));
afterAll(() => configureOutboundUrlGuard({ allowedHosts: [], blockedHosts: [] }));

describe('gateway URL guard (microsandbox)', () => {
  const PRIVATE_GATEWAYS = ['https://10.0.0.5', 'http://127.0.0.1:4444', 'https://169.254.169.254', 'https://[::1]'];
  const validate = (gateway_url: string) =>
    validateSandboxProviderAccess({ manifest: { ...manifest, gateway_url }, tenant_id: 't', logger });

  beforeEach(() => jest.mocked(getTrueForgeAuthMode).mockReturnValue(TrueForgeAuthMode.Oidc));
  afterEach(() => {
    jest.restoreAllMocks();
    jest.mocked(getTrueForgeAuthMode).mockReturnValue(TrueForgeAuthMode.Standalone);
  });

  it.each(PRIVATE_GATEWAYS)('refuses %s on a shared server before any request goes out', async gateway_url => {
    const validateAccess = jest.spyOn(MicrosandboxSandboxProvider.prototype, 'validateAccess');
    await expect(validate(gateway_url)).rejects.toBeInstanceOf(OutboundUrlBlockedError);
    await expect(
      testSandboxProviderAccess({ manifest: { ...manifest, gateway_url }, tenant_id: 't', logger }),
    ).rejects.toBeInstanceOf(OutboundUrlBlockedError);
    expect(validateAccess).not.toHaveBeenCalled();
  });

  it('refuses a private gateway even when the general network policy is off', async () => {
    configureOutboundUrlGuard({ enabled: false, allowedHosts: [], blockedHosts: [] });
    await expect(validate('https://10.0.0.5')).rejects.toBeInstanceOf(OutboundUrlBlockedError);
  });

  it('allows a private gateway the operator allowlisted', async () => {
    configureOutboundUrlGuard({ allowedHosts: ['10.0.0.5'], blockedHosts: [] });
    const validateAccess = jest.spyOn(MicrosandboxSandboxProvider.prototype, 'validateAccess').mockResolvedValue(null);
    await validate('https://10.0.0.5');
    expect(validateAccess).toHaveBeenCalledTimes(1);
  });

  it('allows a private gateway on a standalone server, unless the operator forbids it', async () => {
    jest.mocked(getTrueForgeAuthMode).mockReturnValue(TrueForgeAuthMode.Standalone);
    jest.spyOn(MicrosandboxSandboxProvider.prototype, 'validateAccess').mockResolvedValue(null);
    await expect(validate('http://localhost:4444')).resolves.toBeNull();

    jest.replaceProperty(configuration, 'SANDBOX_GATEWAY_ALLOW_PRIVATE_NETWORK', false);
    await expect(validate('http://localhost:4444')).rejects.toBeInstanceOf(OutboundUrlBlockedError);
  });

  it('allows a private gateway on a shared server when the operator opts in', async () => {
    jest.replaceProperty(configuration, 'SANDBOX_GATEWAY_ALLOW_PRIVATE_NETWORK', true);
    jest.spyOn(MicrosandboxSandboxProvider.prototype, 'validateAccess').mockResolvedValue(null);
    await expect(validate('https://10.0.0.5')).resolves.toBeNull();
  });
});

describe('validateSandboxProviderAccess (microsandbox)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('wraps transport failures as SandboxGatewayUnreachableError with the cause', async () => {
    const cause = new Error('fetch failed');
    jest.spyOn(MicrosandboxSandboxProvider.prototype, 'validateAccess').mockRejectedValue(cause);
    const rejection: unknown = await validateSandboxProviderAccess({ manifest, tenant_id: 't', logger }).catch(
      (error: unknown) => error,
    );
    expect(rejection).toBeInstanceOf(SandboxGatewayUnreachableError);
    expect(rejection).toMatchObject({ cause });
  });

  it('treats a gateway 5xx (unhealthy) as not reachable', async () => {
    const error = gatewayError(503);
    jest.spyOn(MicrosandboxSandboxProvider.prototype, 'validateAccess').mockRejectedValue(error);
    const rejection: unknown = await validateSandboxProviderAccess({ manifest, tenant_id: 't', logger }).catch(
      (caught: unknown) => caught,
    );
    expect(rejection).toBeInstanceOf(SandboxGatewayUnreachableError);
    expect(rejection).toMatchObject({ cause: error });
  });

  it('treats a gateway redirect as not reachable', async () => {
    jest.spyOn(MicrosandboxSandboxProvider.prototype, 'validateAccess').mockRejectedValue(gatewayError(302));
    await expect(validateSandboxProviderAccess({ manifest, tenant_id: 't', logger })).rejects.toBeInstanceOf(
      SandboxGatewayUnreachableError,
    );
  });

  it('passes gateway answers through unchanged', async () => {
    const error = gatewayError(401);
    jest.spyOn(MicrosandboxSandboxProvider.prototype, 'validateAccess').mockRejectedValue(error);
    await expect(validateSandboxProviderAccess({ manifest, tenant_id: 't', logger })).rejects.toBe(error);
  });
});

describe('testSandboxProviderAccess (microsandbox)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('reports a working gateway with an unknown backend as reachable with an accepted key and no backend', async () => {
    jest.spyOn(MicrosandboxSandboxProvider.prototype, 'validateAccess').mockResolvedValue(null);
    await expect(testSandboxProviderAccess({ manifest, tenant_id: 't', logger })).resolves.toEqual({
      reachable: true,
      auth_ok: true,
    });
  });

  it('reports the backend the gateway names', async () => {
    jest
      .spyOn(MicrosandboxSandboxProvider.prototype, 'validateAccess')
      .mockResolvedValue({ name: 'boxlite', version: '0.16.4' });
    await expect(testSandboxProviderAccess({ manifest, tenant_id: 't', logger })).resolves.toEqual({
      reachable: true,
      auth_ok: true,
      backend: { name: 'boxlite', version: '0.16.4' },
    });
  });

  it('reports a rejected key as reachable but not authorized', async () => {
    jest.spyOn(MicrosandboxSandboxProvider.prototype, 'validateAccess').mockRejectedValue(gatewayError(401));
    await expect(testSandboxProviderAccess({ manifest, tenant_id: 't', logger })).resolves.toEqual({
      reachable: true,
      auth_ok: false,
      error_code: 'key_rejected',
    });
  });

  it('reports an invalid tenant id as its own error, not as unreachable or a bad key', async () => {
    jest
      .spyOn(MicrosandboxSandboxProvider.prototype, 'validateAccess')
      .mockRejectedValue(
        new MicrosandboxGatewayError(400, 'invalid_tenant', { message: 'bad tenant', cause: undefined }),
      );
    await expect(testSandboxProviderAccess({ manifest, tenant_id: 'Acme_Corp', logger })).resolves.toEqual({
      reachable: false,
      auth_ok: false,
      error_code: 'invalid_tenant',
    });
  });

  it('reports transport failures and gateway 5xx as unreachable without leaking the cause', async () => {
    for (const failure of [new Error('connect ECONNREFUSED 10.0.0.9:4444'), gatewayError(503)]) {
      jest.spyOn(MicrosandboxSandboxProvider.prototype, 'validateAccess').mockRejectedValueOnce(failure);
      const result = await testSandboxProviderAccess({ manifest, tenant_id: 't', logger });
      expect(result).toEqual({ reachable: false, auth_ok: false, error_code: 'unreachable' });
      expect(JSON.stringify(result)).not.toContain('10.0.0.9');
    }
  });
});

describe('provider helpers', () => {
  it('isSandboxProviderNotFoundError matches microsandbox 404 only', () => {
    expect(isSandboxProviderNotFoundError(gatewayError(404))).toBe(true);
    expect(isSandboxProviderNotFoundError(gatewayError(500))).toBe(false);
    expect(isSandboxProviderNotFoundError(new Error('x'))).toBe(false);
  });

  it('isEnvCapableProviderType', () => {
    expect(isEnvCapableProviderType('daytona')).toBe(true);
    expect(isEnvCapableProviderType('microsandbox')).toBe(true);
    expect(isEnvCapableProviderType('truefoundry')).toBe(false);
    expect(isEnvCapableProviderType(undefined)).toBe(false);
  });

  it('getSandboxBuildFailureMessage fails on microsandbox 4xx except 429 with a fixed message', () => {
    expect(getSandboxBuildFailureMessage(gatewayError(422))).toBe('Sandbox gateway rejected the request (code)');
    const untrusted = new MicrosandboxGatewayError(400, '<b>x</b>', { message: 'gateway-text', cause: undefined });
    expect(getSandboxBuildFailureMessage(untrusted)).toBe('Sandbox gateway rejected the request (unknown)');
    expect(getSandboxBuildFailureMessage(gatewayError(429))).toBeUndefined();
    expect(getSandboxBuildFailureMessage(gatewayError(503))).toBeUndefined();
  });

  it('reports an invalid tenant with the fixed message, not the gateway text', () => {
    const error = new MicrosandboxGatewayError(400, 'invalid_tenant', { message: 'gateway-text', cause: undefined });
    expect(getSandboxProviderAuthorizationErrorMessage(error)).toBe(MICROSANDBOX_INVALID_TENANT_MESSAGE);
  });
});
