import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

// AUD-10: the request log line carries the path, never the query string (which can hold search terms, names or tokens).
const logged = vi.hoisted(() => [] as unknown[][]);
vi.mock('../src/shared/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/logger')>();
  return { ...actual, default: { info: (...args: unknown[]) => { logged.push(args); }, warn: () => undefined, error: () => undefined, debug: () => undefined } };
});

describe('request logging', () => {
  it('omits the query string', async () => {
    const { default: app } = await import('../src/app');
    await request(app).get('/api/health?search=Acme%20Ltd&token=abc123');
    const line = logged.find((args) => (args[1] as string) === 'request')?.[0] as { url: string } | undefined;
    expect(line?.url).toBe('/api/health');
    expect(JSON.stringify(logged)).not.toContain('abc123');
    expect(JSON.stringify(logged)).not.toContain('Acme');
  });
});
