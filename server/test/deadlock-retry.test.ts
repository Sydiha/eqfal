import { describe, expect, it, vi } from 'vitest';
import { retryOnDeadlock } from '../src/shared/deadlock-retry';

const failure = (code: string) => Object.assign(new Error(code), { code });

describe('retryOnDeadlock', () => {
  it('runs a deadlock victim again and returns its result', async () => {
    const run = vi.fn().mockRejectedValueOnce(failure('40P01')).mockResolvedValueOnce('done');
    await expect(retryOnDeadlock(run)).resolves.toBe('done');
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('gives up after three attempts and never repeats any other error', async () => {
    const deadlock = vi.fn().mockRejectedValue(failure('40P01'));
    await expect(retryOnDeadlock(deadlock)).rejects.toMatchObject({ code: '40P01' });
    expect(deadlock).toHaveBeenCalledTimes(3);
    const guard = vi.fn().mockRejectedValue(failure('23514'));
    await expect(retryOnDeadlock(guard)).rejects.toMatchObject({ code: '23514' });
    expect(guard).toHaveBeenCalledTimes(1);
  });
});
