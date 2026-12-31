/**
 * `Promise.all(items.map(work))` with at most `limit` items at a time, in the order of `items`. A screen that checks many months or tax periods must not take every
 * connection of the pool at once: the queries that wait too long for a connection fail.
 */
export async function mapLimited<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await work(items[index]!); }
  }));
  return results;
}
