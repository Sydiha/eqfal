/**
 * Re-runs a self-contained database transaction that PostgreSQL chose as a deadlock victim (40P01). The victim is fully rolled back, so running it again is safe;
 * the second run reads what the winner committed and answers with the normal business result instead of an internal error. The callback must open and close its
 * own transaction and have no effect outside it.
 */
export async function retryOnDeadlock<T>(transaction: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try { return await transaction(); }
    catch (error) {
      if ((error as { code?: string } | null)?.code !== '40P01' || attempt >= attempts) throw error;
    }
  }
}
