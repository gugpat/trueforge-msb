import { createHmac, timingSafeEqual } from 'node:crypto';
import type { GatewayConfig } from '../config';

const DOMAIN = 'msb-nats-v1';

/** Short-lived, sandbox-bound credentials for the NATS WebSocket, which cannot send headers. */
export class NatsTokens {
  private readonly key: string;
  private readonly ttlSeconds: number;

  constructor({ key, ttl_seconds }: { key: string; ttl_seconds: number }) {
    this.key = key;
    this.ttlSeconds = ttl_seconds;
  }

  issue({ sandbox_id, now }: { sandbox_id: string; now: Date }): { token: string; expires_at: string } {
    const exp = Math.floor(now.getTime() / 1000) + this.ttlSeconds;
    return {
      token: `${String(exp)}.${this.mac({ sandbox_id, exp: String(exp) })}`,
      expires_at: new Date(exp * 1000).toISOString(),
    };
  }

  verify({ sandbox_id, token, now }: { sandbox_id: string; token: string; now: Date }): boolean {
    const parts = token.split('.');
    const [exp, mac] = parts;
    if (parts.length !== 2 || exp === undefined || mac === undefined || !/^\d{1,15}$/.test(exp)) {
      return false;
    }
    if (now.getTime() >= Number(exp) * 1000) {
      return false;
    }
    const expected = Buffer.from(this.mac({ sandbox_id, exp }));
    const actual = Buffer.from(mac);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  private mac({ sandbox_id, exp }: { sandbox_id: string; exp: string }): string {
    return createHmac('sha256', this.key).update(`${DOMAIN}|${sandbox_id}|${exp}`).digest('base64url');
  }
}

export function createNatsTokens(config: Pick<GatewayConfig, 'api_key' | 'nats_token_ttl_seconds'>): NatsTokens {
  return new NatsTokens({ key: config.api_key, ttl_seconds: config.nats_token_ttl_seconds });
}
