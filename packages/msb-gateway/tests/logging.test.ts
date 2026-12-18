import { createCaptureTransport, createLogger } from '../src/logging';

describe('createLogger', () => {
  it('drops sensitive fields from every transport', async () => {
    const lines: string[] = [];
    const logger = createLogger({ transports: [createCaptureTransport(lines)] });
    logger.info('event', { value: 'v1', secret: 's1', output: 'o1', content: 'c1', env: { A: 'e1' }, kept: 'ok' });
    await new Promise(resolve => setImmediate(resolve));
    const text = lines.join('');
    expect(text).toContain('"kept":"ok"');
    for (const leaked of ['v1', 's1', 'o1', 'c1', 'e1']) {
      expect(text).not.toContain(leaked);
    }
  });

  async function logOnce(meta: Record<string, unknown>): Promise<string> {
    const lines: string[] = [];
    createLogger({ transports: [createCaptureTransport(lines)] }).info('event', meta);
    await new Promise(resolve => setImmediate(resolve));
    return lines.join('');
  }

  it('drops sensitive fields at any depth, including inside arrays', async () => {
    const text = await logOnce({
      request: { headers: { value: 'deep1' }, items: [{ secret: 'deep2', ok: 'kept-a' }, [{ env: { A: 'deep3' } }]] },
      kept: 'kept-b',
    });
    expect(text).toContain('kept-a');
    expect(text).toContain('kept-b');
    for (const leaked of ['deep1', 'deep2', 'deep3']) {
      expect(text).not.toContain(leaked);
    }
  });

  it('does not mutate the caller object', async () => {
    const meta = { nested: { value: 'keep-me', list: [{ output: 'o' }] } };
    await logOnce(meta);
    expect(meta).toEqual({ nested: { value: 'keep-me', list: [{ output: 'o' }] } });
  });

  it('survives cyclic metadata', async () => {
    const cyclic: Record<string, unknown> = { name: 'loop', value: 'cyc1' };
    cyclic['self'] = cyclic;
    const text = await logOnce({ cyclic });
    expect(text).toContain('loop');
    expect(text).not.toContain('cyc1');
  });
});
