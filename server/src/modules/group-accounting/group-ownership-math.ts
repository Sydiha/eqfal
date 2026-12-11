/**
 * Exact ownership arithmetic for group consolidation. No floating point anywhere: percentages are integers in millionths of a percent
 * (6 decimals, the precision stored in the database), holdings along a path multiply exactly as rational numbers, and parallel paths
 * add exactly. Rounding happens once, on the final monetary amount, with one deterministic rule.
 */
export class OwnershipMathError extends Error { constructor(readonly code: string) { super(code); } }

const SCALE = 1_000_000n; // percent micro-units per 1%
const FULL = 100n * SCALE; // 100% in micro-units
const PCT = /^(?:100(?:\.0{1,6})?|\d{1,2}(?:\.\d{1,6})?)$/;
export const MAX_OWNERSHIP_PATHS = 5000;
export const MAX_OWNERSHIP_DEPTH = 12;

/** Exact non-negative rational number. */
export type Frac = { num: bigint; den: bigint };
const gcd = (a: bigint, b: bigint): bigint => { while (b) { [a, b] = [b, a % b]; } return a < 0n ? -a : a; };
export const frac = (num: bigint, den: bigint): Frac => { if (den <= 0n) throw new OwnershipMathError('OWNERSHIP_INVALID_FRACTION'); const g = gcd(num, den) || 1n; return { num: num / g, den: den / g }; };
const add = (a: Frac, b: Frac) => frac(a.num * b.den + b.num * a.den, a.den * b.den);
const mul = (a: Frac, b: Frac) => frac(a.num * b.num, a.den * b.den);
export const ZERO: Frac = { num: 0n, den: 1n };
export const ONE: Frac = { num: 1n, den: 1n };

/** Parses a decimal-string percentage ("25.5", up to 6 decimals, 0..100) into micro-units. Anything else fails closed. */
export function parsePercentage(s: string): bigint {
  if (typeof s !== 'string' || !PCT.test(s)) throw new OwnershipMathError('OWNERSHIP_INVALID_PERCENTAGE');
  const [w, f = ''] = s.split('.');
  return BigInt(w!) * SCALE + BigInt(f.padEnd(6, '0'));
}
/** A percentage of a holding as an exact fraction of the whole (e.g. 25% -> 1/4). */
export const pctToFrac = (micro: bigint): Frac => frac(micro, FULL);

/** Display only (never used in further arithmetic): the fraction as a percentage with 6 decimals, rounded half up. */
export function fracToPercentString(f: Frac): string {
  const scaled = (f.num * FULL * 2n + f.den) / (f.den * 2n); // round half up, in micro-units
  const w = scaled / SCALE, d = scaled % SCALE;
  return `${w}.${d.toString().padStart(6, '0')}`;
}

export type Holding = { owner: string; investee: string; economic: bigint; voting: bigint };
export type Effective = { company: string; economic: Frac; direct_economic: Frac; indirect_economic: Frac; paths: number; direct_voting_micro: bigint };

/**
 * Effective economic interest of `root` in every company it reaches, over all ownership paths (multiplying along a path, adding across paths).
 * Holdings are the ones in force on one date; the caller picks them. A cycle, too many paths or too much depth fails closed.
 * Voting rights are NOT multiplied through chains (control through a chain is a documented judgement, not arithmetic): only the root's direct voting is reported.
 */
export function effectiveInterests(holdings: Holding[], root: string): Map<string, Effective> {
  const out = new Map<string, Effective>();
  const byOwner = new Map<string, Holding[]>();
  for (const h of holdings) {
    if (h.economic <= 0n || h.economic > FULL || h.voting < 0n || h.voting > FULL) throw new OwnershipMathError('OWNERSHIP_INVALID_PERCENTAGE');
    byOwner.set(h.owner, [...(byOwner.get(h.owner) ?? []), h]);
  }
  let paths = 0;
  const walk = (node: string, acc: Frac, depth: number, stack: string[]) => {
    if (depth > MAX_OWNERSHIP_DEPTH) throw new OwnershipMathError('OWNERSHIP_DEPTH_EXCEEDED');
    for (const h of byOwner.get(node) ?? []) {
      if (stack.includes(h.investee) || h.investee === root) throw new OwnershipMathError('OWNERSHIP_CYCLE');
      if (++paths > MAX_OWNERSHIP_PATHS) throw new OwnershipMathError('OWNERSHIP_PATH_LIMIT');
      const f = mul(acc, pctToFrac(h.economic));
      const cur = out.get(h.investee) ?? { company: h.investee, economic: ZERO, direct_economic: ZERO, indirect_economic: ZERO, paths: 0, direct_voting_micro: 0n };
      cur.economic = add(cur.economic, f);
      cur.paths += 1;
      if (node === root) { cur.direct_economic = add(cur.direct_economic, f); cur.direct_voting_micro += h.voting; } else cur.indirect_economic = add(cur.indirect_economic, f);
      out.set(h.investee, cur);
      walk(h.investee, f, depth + 1, [...stack, h.investee]);
    }
  };
  walk(root, ONE, 1, [root]);
  for (const e of out.values()) if (e.economic.num > e.economic.den) throw new OwnershipMathError('OWNERSHIP_ABOVE_100');
  return out;
}

/**
 * Splits a monetary amount (integer halalas, may be negative) between the parent's share and everyone else's share.
 * The non-parent share is rounded half away from zero ONCE from the exact product; the parent receives the remainder,
 * so the two parts always add up to the original amount exactly and the result never depends on evaluation order.
 */
export function splitAmount(amountCents: bigint, parentShare: Frac): { parent: bigint; other: bigint } {
  if (parentShare.num < 0n || parentShare.num > parentShare.den) throw new OwnershipMathError('OWNERSHIP_INVALID_FRACTION');
  const sign = amountCents < 0n ? -1n : 1n;
  const abs = amountCents * sign;
  const otherNum = abs * (parentShare.den - parentShare.num);
  const other = sign * ((otherNum * 2n + parentShare.den) / (parentShare.den * 2n));
  return { parent: amountCents - other, other };
}
