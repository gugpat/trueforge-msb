import { Writable } from 'node:stream';
import winston from 'winston';

const REDACTED_FIELDS = new Set(['value', 'secret', 'output', 'content', 'env']);

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Returns a copy without sensitive keys at any depth; the caller's object is never mutated.
function sanitize({ value, seen }: { value: unknown; seen: WeakSet<object> }): unknown {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  if (value instanceof Error) {
    return { name: value.name };
  }
  if (!Array.isArray(value) && !isPlainObject(value)) {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item: unknown) => sanitize({ value: item, seen }));
    }
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !REDACTED_FIELDS.has(key))
        .map(([key, item]) => [key, sanitize({ value: item, seen })]),
    );
  } finally {
    seen.delete(value);
  }
}

// Drops sensitive metadata fields at any depth before any transport writes them.
const redact = winston.format(info => {
  const seen = new WeakSet<object>();
  for (const key of Object.keys(info)) {
    if (REDACTED_FIELDS.has(key)) {
      Reflect.deleteProperty(info, key);
    } else if (key !== 'level' && key !== 'message') {
      Reflect.set(info, key, sanitize({ value: info[key], seen }));
    }
  }
  return info;
});

export type Logger = winston.Logger;

/** Error class name only: messages may carry secrets or paths. */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

export function createLogger(options?: { transports?: winston.transport[] }): Logger {
  return winston.createLogger({
    level: 'info',
    format: winston.format.combine(redact(), winston.format.timestamp(), winston.format.json()),
    transports: options?.transports ?? [new winston.transports.Console()],
  });
}

/** Transport that appends each serialized log line to `lines`. */
export function createCaptureTransport(lines: string[]): winston.transport {
  return new winston.transports.Stream({
    stream: new Writable({
      write(chunk: Buffer | string, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    }),
  });
}
