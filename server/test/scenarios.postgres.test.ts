import { afterAll, beforeAll, describe, it } from 'vitest';
import { DETECT_TIMEOUT, evidence } from './helpers/detect';
import { startHarness } from './helpers/http-pg';
import { SCENARIOS, verifyCheckpoint } from './helpers/scenarios';

// The reusable end-to-end scenarios (helpers/scenarios.ts) through the real API, against balances worked out by hand. Requires a disposable DATABASE_URL.
const describeDatabase = process.env['DATABASE_URL'] ? describe : describe.skip;

describeDatabase('end-to-end accounting scenarios (PostgreSQL)', () => {
  let h: Awaited<ReturnType<typeof startHarness>>;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(() => h.close());

  for (const [index, scenario] of SCENARIOS.entries()) {
    it(scenario.name, () => evidence(async () => {
      const { co, checkpoints } = await scenario.run(h, `sc${index}`);
      for (const checkpoint of checkpoints) await verifyCheckpoint(co, checkpoint);
    }), DETECT_TIMEOUT);
  }
});
