import { describe, expect, test } from 'bun:test';
import {
  isClean,
  isNotImpactedReasonValid,
  normalizeVerdict,
  rollupClaim,
  type ScoredCheck,
} from '../src/rollup';

const check = (over: Partial<ScoredCheck> = {}): ScoredCheck => ({
  claim_id: 'SPEC-1',
  scope: 'unit',
  gate: 'enforce',
  verdict: 'pass',
  ...over,
});

describe('not_impacted reason validation', () => {
  test('requires scope token and a diff path or basename', () => {
    const diff = ['src/math/helpers.ts'];
    expect(isNotImpactedReasonValid('unit tests not touched', diff, 'unit')).toBe(false);
    expect(isNotImpactedReasonValid('no unit behavior in src/math/helpers.ts', diff, 'unit')).toBe(true);
    expect(isNotImpactedReasonValid('scope unit unaffected by helpers.ts', diff, 'unit')).toBe(true);
    expect(isNotImpactedReasonValid('unit tests only; helpers.ts renamed', diff, 'unit')).toBe(true);
    expect(isNotImpactedReasonValid('E2E tests not affected by helpers.ts', diff, 'E2E')).toBe(true);
    expect(isNotImpactedReasonValid('unitary change in helpers.ts', diff, 'unit')).toBe(false);
    expect(isNotImpactedReasonValid('', diff, 'unit')).toBe(false);
    expect(isNotImpactedReasonValid(null, diff, 'unit')).toBe(false);
    expect(isNotImpactedReasonValid('unit unaffected', [], 'unit')).toBe(false);
    expect(isNotImpactedReasonValid('UI screenshot not affected by app.css', ['ui/app.css'], 'UI')).toBe(true);
  });

  test('normalizeVerdict turns invalid not_impacted into not_run', () => {
    expect(
      normalizeVerdict(check({ verdict: 'not_impacted', reason: 'unit not impacted by src/a.ts', diffFiles: ['src/a.ts'] })),
    ).toBe('not_impacted');
    expect(
      normalizeVerdict(check({ verdict: 'not_impacted', reason: 'unrelated', diffFiles: ['src/a.ts'] })),
    ).toBe('not_run');
    expect(
      normalizeVerdict(
        check({ verdict: 'not_impacted', reason: 'unit a.ts', diffFiles: ['src/a.ts'], stale: true }),
      ),
    ).toBe('not_run');
    expect(normalizeVerdict(check({ verdict: 'fail' }))).toBe('fail');
  });
});

describe('rollupClaim priority', () => {
  test('fail > not_run > not_impacted > pass', () => {
    expect(rollupClaim([])).toBe('not_run');
    expect(rollupClaim([check(), check({ verdict: 'fail' }), check({ verdict: 'not_run' })])).toBe('fail');
    expect(rollupClaim([check(), check({ verdict: 'not_run' }), check({ verdict: 'fail' })])).toBe('fail');
    expect(rollupClaim([check(), check({ verdict: 'not_impacted', reason: 'unit a.ts', diffFiles: ['a.ts'] }), check({ verdict: 'not_run' })])).toBe('not_run');
    expect(rollupClaim([check({ verdict: 'not_impacted', reason: 'unit a.ts', diffFiles: ['a.ts'] })])).toBe('not_impacted');
    expect(rollupClaim([check(), check({ verdict: 'not_impacted', reason: 'unit a.ts', diffFiles: ['a.ts'] })])).toBe('pass');
  });

  test('stale or invalid not_impacted reason becomes not_run', () => {
    expect(rollupClaim([check({ stale: true })])).toBe('not_run');
    expect(
      rollupClaim([check({ verdict: 'not_impacted', reason: 'unit a.ts', diffFiles: ['a.ts'], stale: true })]),
    ).toBe('not_run');
    expect(rollupClaim([check({ verdict: 'not_impacted', reason: 'nope' })])).toBe('not_run');
  });
});

describe('isClean', () => {
  test('every enforced check must pass or be valid not_impacted', () => {
    expect(isClean([])).toBe(false);
    expect(isClean([check()])).toBe(true);
    expect(isClean([check(), check({ verdict: 'fail' })])).toBe(false);
    expect(isClean([check({ verdict: 'not_run' })])).toBe(false);
    expect(
      isClean([check({ verdict: 'not_impacted', reason: 'unit a.ts', diffFiles: ['a.ts'] })]),
    ).toBe(true);
    expect(
      isClean([check({ verdict: 'not_impacted', reason: 'unit a.ts', diffFiles: ['a.ts'] })]),
    ).toBe(true);
    expect(isClean([check({ verdict: 'not_impacted', reason: 'no reason' })])).toBe(false);
  });

  test('observe failures do not block; stale always blocks', () => {
    expect(isClean([check(), check({ gate: 'observe', verdict: 'fail' })])).toBe(true);
    expect(isClean([check({ gate: 'observe', verdict: 'fail' })])).toBe(true);
    expect(isClean([check(), check({ gate: 'observe', verdict: 'fail', stale: true })])).toBe(false);
    expect(isClean([check({ gate: 'observe', verdict: 'pass' })], { stale: true })).toBe(false);
  });
});
