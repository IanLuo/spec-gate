export type Verdict = 'pass' | 'fail' | 'not_run' | 'not_impacted';
export type Gate = 'observe' | 'enforce';

export interface ScoredCheck {
  claim_id?: string;
  scope: string;
  gate: Gate;
  verdict: Verdict;
  reason?: string | null;
  stale?: boolean;
  diffFiles?: string[];
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A valid not_impacted reason is stated and tied to both the merged diff
 * (names a changed path or its basename) and the claim's scope.
 */
export function isNotImpactedReasonValid(
  reason: string | null | undefined,
  diffFiles: string[],
  scope: string,
): boolean {
  if (!reason || reason.trim() === '') return false;
  const scopeOk = new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(scope)}([^A-Za-z0-9]|$)`, 'i').test(reason);
  if (!scopeOk) return false;
  const diffOk = diffFiles.some((file) => {
    if (!file) return false;
    if (reason.includes(file)) return true;
    const base = file.split('/').pop() ?? file;
    return base !== '' && reason.includes(base);
  });
  return diffOk;
}

/** not_impacted with a missing or invalid reason becomes not_run. */
export function normalizeVerdict(check: ScoredCheck): Verdict {
  if (check.stale) return 'not_run';
  if (check.verdict !== 'not_impacted') return check.verdict;
  if (!isNotImpactedReasonValid(check.reason, check.diffFiles ?? [], check.scope)) {
    return 'not_run';
  }
  return 'not_impacted';
}

/**
 * Per-claim rollup across all required scopes:
 * fail > not_run > not_impacted > pass.
 */
export function rollupClaim(checks: ScoredCheck[]): Verdict {
  if (checks.length === 0) return 'not_run';
  const verdicts = checks.map(normalizeVerdict);
  if (verdicts.includes('fail')) return 'fail';
  if (verdicts.includes('not_run')) return 'not_run';
  if (verdicts.every((v) => v === 'not_impacted')) return 'not_impacted';
  return 'pass';
}

export interface CleanOptions {
  /** A stale or unresolvable pointer on any claim. Always blocks. */
  stale?: boolean;
}

/**
 * Clean verdict: every enforced (claim_id, scope) check is pass or valid
 * not_impacted. Observed results are reported but do not block. A stale
 * pointer blocks regardless of gate mode.
 */
export function isClean(checks: ScoredCheck[], opts: CleanOptions = {}): boolean {
  if (opts.stale) return false;
  if (checks.some((c) => c.stale)) return false;
  if (checks.length === 0) return false;
  return checks
    .filter((c) => c.gate === 'enforce')
    .every((c) => {
      const v = normalizeVerdict(c);
      return v === 'pass' || v === 'not_impacted';
    });
}
