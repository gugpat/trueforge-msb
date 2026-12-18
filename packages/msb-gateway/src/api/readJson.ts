import { GatewayError } from './errors';

export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch (error) {
    throw new GatewayError('validation', 'Request body is not valid JSON', { cause: error });
  }
}
