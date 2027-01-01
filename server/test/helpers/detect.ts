import * as fc from 'fast-check';
import path from 'path';
import { expect } from 'vitest';

/**
 * Defect detection: seeded random checks whose failures can be repeated and acted on (docs/DEFECT_DETECTION.md).
 *  DETECT_SEED   seed of the run. Without it a fixed seed is used, so a pull request never fails at random; the scheduled workflow passes a new seed every time.
 *  DETECT_PATH   exact counterexample inside that seed, as printed by a failure.
 *  DETECT_SCALE  multiplies the number of runs of every check (default 1).
 * Randomness must come only from the generated input: an operation that picks its own random amounts cannot be repeated.
 */
export const SEED = Number(process.env['DETECT_SEED'] || 20270101);
export const SCALE = Math.max(1, Number(process.env['DETECT_SCALE'] || 1));
if (!Number.isInteger(SEED) || !Number.isInteger(SCALE)) throw new Error('DETECT_SEED and DETECT_SCALE must be whole numbers');
/** Longest time one check may search, and the test timeout that leaves room for it to report. */
const BUDGET_MS = SCALE === 1 ? 60_000 : 240_000;
export const DETECT_TIMEOUT = BUDGET_MS + 60_000;

const show = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value, (_k, v) => typeof v === 'bigint' ? `${v}` : v);

/** What a check found: the operation, what an independent calculation gives, and what the system answered. */
export class Finding extends Error {
  constructor(readonly operation: string, readonly expected: unknown, readonly actual: unknown) {
    super(`operation: ${operation}\nexpected:  ${show(expected)}\nactual:    ${show(actual)}`);
    this.name = 'Finding';
  }
}
/** Compares by value. `operation` names the request or calculation that gave `actual`. */
export function agree(operation: string, expected: unknown, actual: unknown): void {
  if (show(expected) !== show(actual)) throw new Finding(operation, expected, actual);
}

/** The command that repeats a failure of the running test file. */
export function reproduce(details: { seed: number; path?: string | null } = { seed: SEED }): string {
  const { testPath, currentTestName } = expect.getState(), file = path.basename(testPath ?? '').replace(/\.test\.ts$/, '');
  const name = (currentTestName ?? '').split(' > ').pop()!.replace(/[^\p{L}\p{N} ,_-]/gu, '.');
  return `DETECT_SEED=${details.seed}${details.path ? ` DETECT_PATH=${details.path}` : ''}${SCALE > 1 && !details.path ? ` DETECT_SCALE=${SCALE}` : ''} node tools/verify/with-temp-postgres.js -- npm run test -w server -- ${file} -t "${name}"`;
}

/** Runs `property` on `runs` generated inputs (times DETECT_SCALE), reduces a failing input to a small one, and reports it with its seed. */
export async function detect<T>(input: fc.Arbitrary<T>, runs: number, property: (value: T) => Promise<void> | void): Promise<void> {
  const replay = process.env['DETECT_PATH'];
  const result = await fc.check(fc.asyncProperty(input, async (value) => { await property(value); }), {
    seed: SEED, numRuns: runs * SCALE, interruptAfterTimeLimit: BUDGET_MS, markInterruptAsFailure: false, ...(replay ? { path: replay, endOnFailure: true } : {}),
  });
  if (!result.failed) {
    if (!result.numRuns) throw new Error('The check ran on no input within its time budget, so it proves nothing');
    if (result.interrupted) console.log(`[detect] ${expect.getState().currentTestName}: stopped by the time budget after ${result.numRuns} of ${runs * SCALE} runs`);
    return;
  }
  const error = result.errorInstance as Error | null;
  throw new Error(['DEFECT EVIDENCE', error instanceof Finding ? error.message : `operation: see the stack below\nactual:    ${error?.message ?? 'unknown failure'}`,
    `seed:      ${result.seed} (path ${result.counterexamplePath}, reduced ${result.numShrinks} times)`, `input:     ${show(result.counterexample?.[0])}`,
    `repeat:    ${reproduce({ seed: result.seed, path: result.counterexamplePath })}`].join('\n'), { cause: error });
}

/** For checks that a seed cannot repeat exactly (races): the same evidence, with the seed that gave the inputs. */
export async function evidence(work: () => Promise<void>): Promise<void> {
  try { await work(); } catch (error) {
    if (!(error instanceof Finding)) throw error;
    throw new Error(`DEFECT EVIDENCE\n${error.message}\nseed:      ${SEED} (a race: repeat a few times if it passes)\nrepeat:    ${reproduce()}`, { cause: error });
  }
}
