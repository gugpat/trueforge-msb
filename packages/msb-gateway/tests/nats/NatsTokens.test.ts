import { NatsTokens } from '../../src/nats/NatsTokens';

const NOW = new Date('2026-01-01T00:00:00.000Z');
const later = (seconds: number): Date => new Date(NOW.getTime() + seconds * 1000);

function makeTokens(key = 'k'.repeat(32)): NatsTokens {
  return new NatsTokens({ key, ttl_seconds: 60 });
}

describe('NatsTokens', () => {
  it('issues a token that verifies for its sandbox until expiry', () => {
    const tokens = makeTokens();
    const { token, expires_at } = tokens.issue({ sandbox_id: 'acme.a', now: NOW });
    expect(expires_at).toBe(later(60).toISOString());
    expect(tokens.verify({ sandbox_id: 'acme.a', token, now: NOW })).toBe(true);
    expect(tokens.verify({ sandbox_id: 'acme.a', token, now: later(59) })).toBe(true);
  });

  it('rejects a token at and after its expiry', () => {
    const tokens = makeTokens();
    const { token } = tokens.issue({ sandbox_id: 'acme.a', now: NOW });
    expect(tokens.verify({ sandbox_id: 'acme.a', token, now: later(60) })).toBe(false);
    expect(tokens.verify({ sandbox_id: 'acme.a', token, now: later(3600) })).toBe(false);
  });

  it('rejects a token for another sandbox', () => {
    const tokens = makeTokens();
    const { token } = tokens.issue({ sandbox_id: 'acme.a', now: NOW });
    expect(tokens.verify({ sandbox_id: 'acme.b', token, now: NOW })).toBe(false);
  });

  it('rejects a token signed with another key', () => {
    const { token } = makeTokens('x'.repeat(32)).issue({ sandbox_id: 'acme.a', now: NOW });
    expect(makeTokens().verify({ sandbox_id: 'acme.a', token, now: NOW })).toBe(false);
  });

  it('rejects tampered expiry or signature', () => {
    const tokens = makeTokens();
    const { token } = tokens.issue({ sandbox_id: 'acme.a', now: NOW });
    const [exp = '', mac = ''] = token.split('.');
    const extended = `${String(Number(exp) + 1000)}.${mac}`;
    const flipped = `${exp}.${mac.slice(0, -1)}${mac.endsWith('A') ? 'B' : 'A'}`;
    expect(tokens.verify({ sandbox_id: 'acme.a', token: extended, now: NOW })).toBe(false);
    expect(tokens.verify({ sandbox_id: 'acme.a', token: flipped, now: NOW })).toBe(false);
  });

  it.each(['', 'abc', '.', 'a.b.c', '1.2.3', '1e9.AAAA', '-5.AAAA', '1.5.AAAA', '9999999999.short', '9999999999.'])(
    'rejects malformed token %j without throwing',
    token => {
      expect(makeTokens().verify({ sandbox_id: 'acme.a', token, now: NOW })).toBe(false);
    },
  );
});
