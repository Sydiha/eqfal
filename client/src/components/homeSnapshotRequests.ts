// EQFAL-PERF-001: read-only, in-flight de-duplication for GET /api/manager-financial-snapshot.
// Identical concurrent requests (the KPI cards and the selected month's chart column, or a remounted effect) share
// ONE network call. Nothing is kept after the call settles, so every later read is fresh (no TTL, no stale data after
// a mutation). The key includes the active company so a response can never be handed to another company's screen.
// The shared call is aborted only when every consumer that joined it has gone away.
export type SnapshotReply = { status: number; ok: boolean; payload: unknown };

type Shared = { promise: Promise<SnapshotReply>; consumers: number; controller: AbortController };
const inFlight = new Map<string, Shared>();

export function fetchManagerSnapshot(companyId: string, query: string, signal?: AbortSignal): Promise<SnapshotReply> {
  const key = `${companyId}|${query}`;
  let shared = inFlight.get(key);
  if (!shared || shared.controller.signal.aborted) {
    const controller = new AbortController();
    const promise = (async (): Promise<SnapshotReply> => {
      const response = await fetch(`/api/manager-financial-snapshot${query ? `?${query}` : ""}`, { credentials: "same-origin", signal: controller.signal });
      let payload: unknown = null;
      if (response.ok) payload = await response.json();
      return { status: response.status, ok: response.ok, payload };
    })();
    const created: Shared = { promise, consumers: 0, controller };
    shared = created;
    inFlight.set(key, created);
    const release = () => { if (inFlight.get(key) === created) inFlight.delete(key); };
    promise.then(release, release);
  }
  const current = shared;
  current.consumers++;
  // Deferred one task: an effect that is cleaned up and immediately re-run (React StrictMode) re-joins instead of re-fetching.
  signal?.addEventListener("abort", () => {
    current.consumers--;
    setTimeout(() => { if (current.consumers <= 0) current.controller.abort(); }, 0);
  }, { once: true });
  return current.promise;
}
