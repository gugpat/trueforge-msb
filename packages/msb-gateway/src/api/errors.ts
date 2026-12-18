import { z } from 'zod';

export const GatewayErrorCodeSchema = z.enum([
  'validation',
  'unauthorized',
  'not_found',
  'file_not_found',
  'is_directory',
  'too_large',
  'conflict',
  'build_not_ready',
  'secret_not_found',
  'internal',
]);
export type GatewayErrorCode = z.infer<typeof GatewayErrorCodeSchema>;

export type GatewayErrorStatus = 400 | 401 | 404 | 409 | 413 | 422 | 500;

const STATUS_BY_CODE: Record<GatewayErrorCode, GatewayErrorStatus> = {
  validation: 400,
  unauthorized: 401,
  not_found: 404,
  file_not_found: 404,
  is_directory: 409,
  too_large: 413,
  conflict: 409,
  build_not_ready: 409,
  secret_not_found: 422,
  internal: 500,
};

export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  readonly status: GatewayErrorStatus;

  constructor(code: GatewayErrorCode, message: string, options?: { cause: unknown }) {
    super(message, options);
    this.name = 'GatewayError';
    this.code = code;
    this.status = STATUS_BY_CODE[code];
  }
}
