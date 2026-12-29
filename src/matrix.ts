import { Git, GateError } from './git';
import { findSection } from './markdown';
import { BaseView } from './lockmarkers';
import type { ParsedClaim } from './claims';
import { evaluateBase, type EvaluatedClaim } from './pointers';
import { readManifest, type ManifestEntry, type ManifestInvalidEntry } from './manifest';
import { rollupClaim, type Verdict } from './rollup';

export interface MatrixCheckReport {
  scope: string;
  oracle: string;
  double_allowed: string;
  bound: boolean;
  verdict: Verdict;
  reason: string | null;
  detail: string | null;
  gate: 'observe' | 'enforce' | null;
  tier: string | null;
  command: string | null;
  contract_command: string | null;
  environment: string | null;
  visual_design: string | null;
  rendering_environment: string | null;
  manifest_line: number | null;
}

export interface MatrixClaimReport {
  spec: string;
  claim_id: string;
  title: string;
  status: 'current' | 'invalid';
  line: number;
  verdict: Verdict;
  reasons: string[];
  pointer_verdict: 'ok' | 'not_run';
  pointer_reasons: string[];
  checks: MatrixCheckReport[];
}

export interface MatrixReport {
  schema: 'spec-gate/matrix/v1';
  base: string;
  base_ref: string;
  head: string;
  head_ref: string;
  result: 'ok' | 'not_clean' | 'error';
  errors: Array<{ code: string; message: string; file?: string; line?: number }>;
  active_specs: string[];
  manifest: {
    path: 'verifier.toml';
    present: boolean;
    entries: number;
    valid_entries: number;
    invalid_entries: number;
  };
  claims: MatrixClaimReport[];
  unparsed: Array<{ file: string; line: number; code: string; message: string }>;
  summary: { claims: number; checks: number; bound: number; unbound: number };
}

type CheckEvaluation = {
  bound: boolean;
  reason: string | null;
  detail: string | null;
};

function keyOf(claimId: string, scope: string): string {
  return `${claimId}\u0000${scope}`;
}

export interface RenderingEnvironment {
  environment: string;
  browser: string | null;
  fonts: string | null;
  platform: string | null;
}

function unquoteEnvValue(raw: string): string {
  let v = raw.trim();
  if (v.startsWith('`') && v.endsWith('`') && v.length >= 2) v = v.slice(1, -1).trim();
  return v;
}

export function extractRenderingEnvironment(
  view: BaseView,
  visualPath: string,
): { ok: true; value: RenderingEnvironment } | { ok: false; detail: string } {
  const sections = view.sections(visualPath);
  const lookup = sections ? findSection(sections, 'rendering-environment') : { ok: false as const, detail: 'not_found' as const };
  if (!lookup.ok) return { ok: false, detail: 'no_rendering_environment_section' };
  const bytes = view.show(visualPath)!;
  const slice = new TextDecoder().decode(
    bytes.subarray(lookup.heading.startByte, lookup.heading.endByte),
  );
  const found: Record<string, string> = {};
  for (const line of slice.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:[-*]\s+)?(?:\*\*)?(environment|browser|fonts|platform)(?:\*\*)?\s*:\s*(.+?)\s*$/i);
    if (m) {
      const key = m[1].toLowerCase();
      if (!(key in found)) found[key] = unquoteEnvValue(m[2]);
    }
  }
  if (!found.environment) return { ok: false, detail: 'no_environment_line' };
  return {
    ok: true,
    value: {
      environment: found.environment,
      browser: found.browser ?? null,
      fonts: found.fonts ?? null,
      platform: found.platform ?? null,
    },
  };
}

function evaluateEntry(
  view: BaseView,
  claim: ParsedClaim,
  scope: string,
  entry: ManifestEntry,
): CheckEvaluation {
  if (entry.oracle !== claim.oracle) {
    return {
      bound: false,
      reason: 'oracle_mismatch',
      detail: `claim oracle=${claim.oracle} entry oracle=${entry.oracle}`,
    };
  }
  if (scope === 'integration' && claim.doubleAllowed === 'yes' && !entry.contract_command) {
    return {
      bound: false,
      reason: 'double_contract_missing',
      detail: 'integration double allowed: yes requires contract_command',
    };
  }
  if (scope === 'UI' && claim.oracle === 'screenshot') {
    if (!entry.visual_design) {
      return { bound: false, reason: 'ui_visual_design_missing', detail: 'field_missing' };
    }
    const resolved = view.resolveDocument(entry.visual_design);
    if (!resolved.ok) {
      return {
        bound: false,
        reason: 'ui_visual_design_missing',
        detail: `${resolved.reason}:${resolved.detail}`,
      };
    }
    if (resolved.doc.lock.type !== 'visual-design') {
      return {
        bound: false,
        reason: 'ui_visual_design_missing',
        detail: `not_type_visual_design:${resolved.doc.lock.type ?? 'untyped'}`,
      };
    }
    if (!entry.rendering_environment) {
      return { bound: false, reason: 'ui_rendering_environment_missing', detail: 'field_missing' };
    }
    const declared = extractRenderingEnvironment(view, resolved.doc.path);
    if (!declared.ok) {
      return { bound: false, reason: 'ui_rendering_environment_missing', detail: declared.detail };
    }
    if (entry.rendering_environment.trim() !== declared.value.environment) {
      return {
        bound: false,
        reason: 'ui_rendering_environment_mismatch',
        detail: `declared=${declared.value.environment}`,
      };
    }
  }
  return { bound: true, reason: 'not_executed', detail: null };
}

export function buildMatrix(opts: {
  repo: string;
  baseRef: string;
  headRef: string;
}): { report: MatrixReport; exitCode: 0 | 1 | 2 } {
  const git = new Git(opts.repo);
  git.verifyRepo();
  const headSha = git.resolveCommit(opts.headRef);
  const base = evaluateBase(opts.repo, opts.baseRef);
  const view = base.view;

  const errors: MatrixReport['errors'] = [...base.report.errors];
  const unparsed: MatrixReport['unparsed'] = [...base.unparsed];

  const manifest = readManifest(view);
  const manifestSummary: MatrixReport['manifest'] = {
    path: 'verifier.toml',
    present: manifest.present,
    entries: 0,
    valid_entries: 0,
    invalid_entries: 0,
  };

  if (manifest.present && 'parseError' in manifest) {
    errors.push({
      code: manifest.parseError.code,
      message: manifest.parseError.message,
      file: 'verifier.toml',
      line: manifest.parseError.line,
    });
    const report: MatrixReport = {
      schema: 'spec-gate/matrix/v1',
      base: base.baseSha,
      base_ref: opts.baseRef,
      head: headSha,
      head_ref: opts.headRef,
      result: 'error',
      errors,
      active_specs: base.activeSpecs,
      manifest: manifestSummary,
      claims: [],
      unparsed,
      summary: { claims: 0, checks: 0, bound: 0, unbound: 0 },
    };
    return { report, exitCode: 2 };
  }

  const validEntries = manifest.present && 'entries' in manifest ? manifest.entries : [];
  const invalidEntries = manifest.present && 'invalidEntries' in manifest ? manifest.invalidEntries : [];
  manifestSummary.entries = manifest.present && 'rawCount' in manifest ? manifest.rawCount : 0;
  manifestSummary.valid_entries = validEntries.length;
  manifestSummary.invalid_entries = invalidEntries.length;

  const entriesByKey = new Map<string, ManifestEntry[]>();
  for (const e of validEntries) {
    const k = keyOf(e.claim_id, e.scope);
    const list = entriesByKey.get(k) ?? [];
    list.push(e);
    entriesByKey.set(k, list);
  }
  const invalidByKey = new Map<string, ManifestInvalidEntry>();
  for (const inv of invalidEntries) {
    unparsed.push({
      file: 'verifier.toml',
      line: inv.line,
      code: 'manifest_entry_invalid',
      message: inv.message,
    });
    if (inv.claim_id && inv.scope) {
      const k = keyOf(inv.claim_id, inv.scope);
      if (!invalidByKey.has(k)) invalidByKey.set(k, inv);
    }
  }
  if (!manifest.present) {
    errors.push({
      code: 'manifest_missing',
      message: 'verifier.toml not found at the base ref root',
      file: 'verifier.toml',
    });
  }

  const claimsOut: MatrixClaimReport[] = [];

  for (const ev of base.evaluated) {
    if (ev.error || !ev.claim) {
      const report = ev.report;
      claimsOut.push({
        spec: report.spec,
        claim_id: report.claim_id,
        title: report.title,
        status: 'invalid',
        line: report.line,
        verdict: 'not_run',
        reasons: [...report.reasons],
        pointer_verdict: 'not_run',
        pointer_reasons: [...report.reasons],
        checks: [],
      });
      continue;
    }

    const claim = ev.claim;
    const pointerOk = ev.report.verdict === 'ok';
    const pointerReasons = [...ev.report.reasons];
    const checks: MatrixCheckReport[] = [];
    const reasons: string[] = [...pointerReasons];

    for (const scope of claim.scopes) {
      const k = keyOf(claim.claim_id, scope);
      const found = entriesByKey.get(k) ?? [];
      const invalid = invalidByKey.get(k);
      const entry = found.length === 1 ? found[0] : null;

      const baseCheck: MatrixCheckReport = {
        scope,
        oracle: claim.oracle,
        double_allowed: claim.doubleAllowed,
        bound: false,
        verdict: 'not_run',
        reason: null,
        detail: null,
        gate: entry?.gate ?? null,
        tier: entry?.tier ?? null,
        command: entry?.command ?? null,
        contract_command: entry?.contract_command ?? null,
        environment: entry?.environment ?? null,
        visual_design: entry?.visual_design ?? null,
        rendering_environment: entry?.rendering_environment ?? null,
        manifest_line: entry?.line ?? invalid?.line ?? null,
      };

      if (!pointerOk) {
        baseCheck.reason = 'stale_pointer';
        baseCheck.detail = pointerReasons.join(',') || null;
      } else if (!manifest.present) {
        baseCheck.reason = 'manifest_missing';
      } else if (invalid) {
        baseCheck.reason = 'manifest_entry_invalid';
        baseCheck.detail = invalid.message;
        baseCheck.manifest_line = invalid.line;
      } else if (found.length > 1) {
        baseCheck.reason = 'manifest_entry_duplicate';
        baseCheck.detail = `lines ${found.map((e) => e.line).join(', ')}`;
        baseCheck.manifest_line = found[0].line;
      } else if (found.length === 0) {
        baseCheck.reason = 'manifest_entry_missing';
      } else if (entry) {
        const res = evaluateEntry(view, claim, scope, entry);
        baseCheck.bound = res.bound;
        baseCheck.reason = res.reason;
        baseCheck.detail = res.detail;
      }

      if (!baseCheck.bound && baseCheck.reason) {
        if (!reasons.includes(baseCheck.reason)) reasons.push(baseCheck.reason);
      }
      checks.push(baseCheck);
    }

    const verdict = rollupClaim(
      checks.map((c) => ({
        claim_id: claim.claim_id,
        scope: c.scope,
        gate: (c.gate ?? 'enforce') as 'observe' | 'enforce',
        verdict: c.verdict,
        reason: c.detail,
        stale: !pointerOk,
      })),
    );

    claimsOut.push({
      spec: claim.spec,
      claim_id: claim.claim_id,
      title: claim.title,
      status: 'current',
      line: claim.line,
      verdict,
      reasons,
      pointer_verdict: pointerOk ? 'ok' : 'not_run',
      pointer_reasons: pointerReasons,
      checks,
    });
  }

  const summary = {
    claims: claimsOut.length,
    checks: claimsOut.reduce((n, c) => n + c.checks.length, 0),
    bound: claimsOut.reduce((n, c) => n + c.checks.filter((ch) => ch.bound).length, 0),
    unbound: claimsOut.reduce((n, c) => n + c.checks.filter((ch) => !ch.bound).length, 0),
  };

  const allChecksBound = claimsOut.every((c) => c.checks.every((ch) => ch.bound));
  const allClaimsCurrent = claimsOut.every((c) => c.status === 'current');
  const ok =
    errors.length === 0 &&
    unparsed.length === 0 &&
    claimsOut.length > 0 &&
    allChecksBound &&
    allClaimsCurrent;

  const report: MatrixReport = {
    schema: 'spec-gate/matrix/v1',
    base: base.baseSha,
    base_ref: opts.baseRef,
    head: headSha,
    head_ref: opts.headRef,
    result: ok ? 'ok' : 'not_clean',
    errors,
    active_specs: base.activeSpecs,
    manifest: manifestSummary,
    claims: claimsOut,
    unparsed,
    summary,
  };
  return { report, exitCode: ok ? 0 : 1 };
}

export function formatMatrixHuman(report: MatrixReport): string {
  const lines: string[] = [];
  lines.push(
    `spec-gate matrix base=${report.base.slice(0, 12)} (${report.base_ref}) head=${report.head.slice(0, 12)} (${report.head_ref})`,
  );
  lines.push(
    `active specs: ${report.active_specs.length === 0 ? '(none)' : report.active_specs.join(', ')}`,
  );
  lines.push(
    `manifest: verifier.toml ${report.manifest.present ? `present (${report.manifest.valid_entries} valid, ${report.manifest.invalid_entries} invalid)` : 'missing'}`,
  );
  for (const c of report.claims) {
    if (c.status === 'invalid') {
      lines.push(`not_run ${c.claim_id} (${c.spec}:${c.line}): ${c.reasons.join(', ')}`);
      continue;
    }
    for (const ch of c.checks) {
      const state = ch.bound ? 'bound' : 'unbound';
      const where = ch.manifest_line
        ? `verifier.toml:${ch.manifest_line}`
        : `${c.spec}:${c.line}`;
      lines.push(
        `${ch.verdict} ${c.claim_id}/${ch.scope} [${state}${ch.gate ? ` ${ch.gate}` : ''}${ch.tier ? ` ${ch.tier}` : ''}] (${where})${ch.reason ? `: ${ch.reason}` : ''}${ch.detail ? ` (${ch.detail})` : ''}`,
      );
    }
    if (c.checks.length === 0) {
      lines.push(`not_run ${c.claim_id} (${c.spec}:${c.line}): ${c.reasons.join(', ')}`);
    }
  }
  for (const e of report.errors) {
    lines.push(`error ${e.code}${e.file ? ` (${e.file}${e.line ? `:${e.line}` : ''})` : ''}: ${e.message}`);
  }
  for (const u of report.unparsed) {
    lines.push(`unparsed ${u.file}:${u.line}: ${u.code}: ${u.message}`);
  }
  lines.push(
    `${report.result}: ${report.summary.claims} claim(s), ${report.summary.checks} check(s), ${report.summary.bound} bound, ${report.summary.unbound} unbound (commands not executed in matrix)`,
  );
  return lines.join('\n') + '\n';
}

export function matrixErrorReport(
  code: string,
  message: string,
  baseRef: string,
  headRef: string,
): MatrixReport {
  return {
    schema: 'spec-gate/matrix/v1',
    base: '',
    base_ref: baseRef,
    head: '',
    head_ref: headRef,
    result: 'error',
    errors: [{ code, message }],
    active_specs: [],
    manifest: { path: 'verifier.toml', present: false, entries: 0, valid_entries: 0, invalid_entries: 0 },
    claims: [],
    unparsed: [],
    summary: { claims: 0, checks: 0, bound: 0, unbound: 0 },
  };
}
