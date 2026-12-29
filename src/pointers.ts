import { Git } from './git';
import { BaseView, parseLockInfo } from './lockmarkers';
import { findSection } from './markdown';
import {
  type ParsedClaim,
  type Pointer,
  pointerDocSection,
  pointerKey,
  parseSpecClaims,
  type ParsedSpecClaims,
  type ClaimParseError,
} from './claims';
import { parseRecheckRecords, type ParsedRecords, type RecheckRecord } from './records';

export interface PointersReport {
  schema: 'spec-gate/pointers/v1';
  base: string;
  base_ref: string;
  result: 'clean' | 'not_clean' | 'error';
  errors: Array<{ code: string; message: string; file?: string; line?: number }>;
  active_specs: string[];
  claims: PointerClaimReport[];
  unparsed: Array<{ file: string; line: number; code: string; message: string }>;
  summary: { active_specs: number; claims: number; ok: number; not_run: number };
}

export interface PointerReport {
  document: string;
  section: string;
  recorded_sha256: string;
  resolved_path: string | null;
  current_sha256: string | null;
  verdict: 'ok' | 'stale';
  reasons: string[];
  detail: string | null;
  line: number;
}

export interface HistoryEventReport {
  commit: string;
  kind: 'updated' | 'removed';
  pointer_before: string;
  pointer_after: string;
  new_sha256: string;
  cleared: boolean;
  reason: string | null;
}

export interface PointerClaimReport {
  spec: string;
  claim_id: string;
  title: string;
  status: 'current' | 'invalid';
  line: number;
  verdict: 'ok' | 'not_run';
  reasons: string[];
  pointers: PointerReport[];
  history_events: HistoryEventReport[];
}

export interface EvaluatedClaim {
  spec: string;
  claim: ParsedClaim | null;
  error: ClaimParseError | null;
  report: PointerClaimReport;
}

interface SpecHistoryVersion {
  commit: string;
  parsed: ParsedSpecClaims;
  claimById: Map<string, ParsedClaim>;
}

function buildSpecHistory(git: Git, baseSha: string, specPath: string): SpecHistoryVersion[] {
  const versions: SpecHistoryVersion[] = [];
  for (const commit of git.logPath(baseSha, specPath)) {
    const bytes = git.show(commit, specPath);
    if (!bytes) continue;
    const lock = parseLockInfo(bytes, specPath);
    if (!lock.locked || lock.type !== 'spec') continue;
    const parsed = parseSpecClaims(bytes, specPath);
    const claimById = new Map<string, ParsedClaim>();
    for (const c of parsed.claims) claimById.set(c.claim_id, c);
    versions.push({ commit, parsed, claimById });
  }
  return versions;
}

function evaluateHistory(
  claim: ParsedClaim,
  versions: SpecHistoryVersion[],
  records: ParsedRecords,
): { events: HistoryEventReport[]; reasons: string[] } {
  const events: HistoryEventReport[] = [];
  const reasons: string[] = [];

  let introIdx = -1;
  let recordsIdx = -1;
  for (let i = 0; i < versions.length; i++) {
    if (introIdx === -1 && versions[i].claimById.has(claim.claim_id)) introIdx = i;
    if (recordsIdx === -1 && versions[i].parsed.hasRecordsSection) recordsIdx = i;
  }
  if (introIdx === -1) {
    reasons.push('history_unavailable');
    return { events, reasons };
  }
  const baselineIdx = recordsIdx === -1 ? introIdx : Math.max(introIdx, recordsIdx);
  if (baselineIdx >= versions.length - 1) return { events, reasons };

  const claimRecords = records.records.filter((r) => r.claim_id === claim.claim_id);
  const claimRecordErrors = records.errors.filter((e) => e.claim_id === claim.claim_id);
  const used = new Set<number>();

  const pushReason = (code: string) => {
    if (!reasons.includes(code)) reasons.push(code);
  };

  const diagnoseUpdated = (beforeKeys: string[], ds: string, sha: string): string => {
    const beforeSet = new Set(beforeKeys);
    for (const r of claimRecords) {
      if (beforeSet.has(r.pointer_before) && r.pointer_after === ds) {
        if (r.new_sha256 === 'not_found') return 'record_unresolved';
        if (r.meaning_unchanged !== 'yes') return 'record_meaning_changed';
        if (!r.approved) return 'record_not_approved';
        if (r.new_sha256 !== sha) return 'record_sha_mismatch';
        if (r.clearing) return 'pointer_update_unrecorded';
      }
    }
    for (const r of claimRecords) {
      if (
        beforeSet.has(r.pointer_before) &&
        (r.pointer_after === 'not_found' || r.new_sha256 === 'not_found')
      ) {
        return 'record_unresolved';
      }
    }
    for (const r of claimRecords) {
      if (r.pointer_after === ds && r.new_sha256 === sha) {
        if (r.meaning_unchanged !== 'yes') return 'record_meaning_changed';
        if (!r.approved) return 'record_not_approved';
      }
    }
    if (claimRecordErrors.length > 0) return 'record_malformed';
    return 'pointer_update_unrecorded';
  };

  const diagnoseRemoval = (beforeKey: string): string => {
    for (const r of claimRecords) {
      if (r.pointer_before === beforeKey && r.pointer_after === 'none') {
        if (r.new_sha256 === 'not_found') return 'record_unresolved';
        if (r.meaning_unchanged !== 'yes') return 'record_meaning_changed';
        if (!r.approved) return 'record_not_approved';
        if (r.new_sha256 !== 'n/a') return 'record_sha_mismatch';
      }
    }
    for (const r of claimRecords) {
      if (
        r.pointer_before === beforeKey &&
        (r.pointer_after === 'not_found' || r.new_sha256 === 'not_found')
      ) {
        return 'record_unresolved';
      }
    }
    if (claimRecordErrors.length > 0) return 'record_malformed';
    return 'pointer_removal_unrecorded';
  };

  const takeClearing = (
    predicate: (r: RecheckRecord) => boolean,
  ): { record: RecheckRecord; index: number } | null => {
    for (let i = 0; i < claimRecords.length; i++) {
      if (used.has(i)) continue;
      const r = claimRecords[i];
      if (r.clearing && predicate(r)) return { record: r, index: i };
    }
    return null;
  };

  for (let k = baselineIdx + 1; k < versions.length; k++) {
    const prevClaim = versions[k - 1].claimById.get(claim.claim_id);
    const currClaim = versions[k].claimById.get(claim.claim_id);
    if (!prevClaim || !currClaim) continue;
    const commit = versions[k].commit;

    const prevByKey = new Map(prevClaim.pointers.map((p) => [pointerKey(p), p]));
    const currByKey = new Map(currClaim.pointers.map((p) => [pointerKey(p), p]));
    const removed = prevClaim.pointers.filter((p) => !currByKey.has(pointerKey(p)));
    const added = currClaim.pointers.filter((p) => !prevByKey.has(pointerKey(p)));

    const pairedAdded = new Set<Pointer>();
    const remLeft: Pointer[] = [];
    const structural: Array<{ before: Pointer; after: Pointer }> = [];

    for (const p of removed) {
      const c = added.find(
        (a) => !pairedAdded.has(a) && pointerDocSection(a) === pointerDocSection(p),
      );
      if (c) {
        pairedAdded.add(c);
        structural.push({ before: p, after: c });
      } else {
        remLeft.push(p);
      }
    }
    const addLeft = added.filter((a) => !pairedAdded.has(a));

    for (const pair of structural) {
      const beforeKey = pointerKey(pair.before);
      const ds = pointerDocSection(pair.after);
      const sha = pair.after.sha256;
      const hit = takeClearing(
        (r) =>
          r.pointer_before === beforeKey &&
          r.pointer_after === ds &&
          r.new_sha256 === sha,
      );
      if (hit) {
        used.add(hit.index);
        events.push({
          commit,
          kind: 'updated',
          pointer_before: beforeKey,
          pointer_after: ds,
          new_sha256: sha,
          cleared: true,
          reason: null,
        });
      } else {
        const reason = diagnoseUpdated([beforeKey], ds, sha);
        pushReason(reason);
        events.push({
          commit,
          kind: 'updated',
          pointer_before: beforeKey,
          pointer_after: ds,
          new_sha256: sha,
          cleared: false,
          reason,
        });
      }
    }

    const remCovered = new Set<Pointer>();
    for (const c of addLeft) {
      const ds = pointerDocSection(c);
      const sha = c.sha256;
      let hit = null as { record: RecheckRecord; index: number; before: Pointer } | null;
      for (const p of remLeft) {
        if (remCovered.has(p)) continue;
        const h = takeClearing(
          (r) =>
            r.pointer_before === pointerKey(p) &&
            r.pointer_after === ds &&
            r.new_sha256 === sha,
        );
        if (h) {
          hit = { ...h, before: p };
          break;
        }
      }
      if (!hit) {
        const h = takeClearing(
          (r) => r.pointer_before === 'none' && r.pointer_after === ds && r.new_sha256 === sha,
        );
        if (h) hit = { ...h, before: null as any };
      }
      if (hit) {
        used.add(hit.index);
        if (hit.before) remCovered.add(hit.before);
        events.push({
          commit,
          kind: 'updated',
          pointer_before: hit.before ? pointerKey(hit.before) : 'none',
          pointer_after: ds,
          new_sha256: sha,
          cleared: true,
          reason: null,
        });
      } else {
        const beforeKeys = ['none', ...remLeft.map((p) => pointerKey(p))];
        const reason = diagnoseUpdated(beforeKeys, ds, sha);
        pushReason(reason);
        events.push({
          commit,
          kind: 'updated',
          pointer_before: 'none',
          pointer_after: ds,
          new_sha256: sha,
          cleared: false,
          reason,
        });
      }
    }

    for (const p of remLeft) {
      if (remCovered.has(p)) continue;
      const beforeKey = pointerKey(p);
      const hit = takeClearing(
        (r) =>
          r.pointer_before === beforeKey &&
          r.pointer_after === 'none' &&
          r.new_sha256 === 'n/a',
      );
      if (hit) {
        used.add(hit.index);
        events.push({
          commit,
          kind: 'removed',
          pointer_before: beforeKey,
          pointer_after: 'none',
          new_sha256: 'n/a',
          cleared: true,
          reason: null,
        });
      } else {
        const reason = diagnoseRemoval(beforeKey);
        pushReason(reason);
        events.push({
          commit,
          kind: 'removed',
          pointer_before: beforeKey,
          pointer_after: 'none',
          new_sha256: 'n/a',
          cleared: false,
          reason,
        });
      }
    }
  }

  return { events, reasons };
}

export interface EvaluateBaseResult {
  report: PointersReport;
  evaluated: EvaluatedClaim[];
  view: BaseView;
  git: Git;
  baseSha: string;
  activeSpecs: string[];
  unparsed: Array<{ file: string; line: number; code: string; message: string }>;
}

export function evaluateBase(repo: string, baseRef: string): EvaluateBaseResult {
  const git = new Git(repo);
  git.verifyRepo();
  const baseSha = git.resolveCommit(baseRef);
  const view = new BaseView(git, baseSha);
  const activeSpecs = view.activeSpecs().map((d) => d.path);
  const evaluated: EvaluatedClaim[] = [];
  const unparsed: PointerReportUnparsed[] = [];
  const errors: PointersReport['errors'] = [];
  const historyCache = new Map<string, SpecHistoryVersion[]>();

  if (activeSpecs.length === 0) {
    errors.push({
      code: 'no_active_specs',
      message: 'no active locked type=spec document on the base ref',
    });
    return {
      report: {
        schema: 'spec-gate/pointers/v1',
        base: baseSha,
        base_ref: baseRef,
        result: 'not_clean',
        errors,
        active_specs: [],
        claims: [],
        unparsed: [],
        summary: { active_specs: 0, claims: 0, ok: 0, not_run: 0 },
      },
      evaluated,
      view,
      git,
      baseSha,
      activeSpecs,
      unparsed,
    };
  }

  let currentClaimCount = 0;
  let parseErrorCount = 0;

  for (const specPath of activeSpecs) {
    const bytes = view.show(specPath)!;
    const parsed = parseSpecClaims(bytes, specPath);
    const records = parseRecheckRecords(bytes, specPath);
    for (const re of records.errors) {
      unparsed.push({ file: re.file, line: re.line, code: re.code, message: re.message });
    }

    type Entry =
      | { kind: 'claim'; line: number; claim: ParsedClaim }
      | { kind: 'error'; line: number; error: ClaimParseError };
    const entries: Entry[] = [];
    for (const c of parsed.claims) entries.push({ kind: 'claim', line: c.line, claim: c });
    for (const e of parsed.errors) entries.push({ kind: 'error', line: e.line, error: e });
    entries.sort((a, b) => a.line - b.line);

    for (const entry of entries) {
      if (entry.kind === 'error') {
        const err = entry.error;
        parseErrorCount++;
        unparsed.push({
          file: err.spec,
          line: err.line,
          code: err.reason,
          message: err.detail,
        });
        const report: PointerClaimReport = {
          spec: err.spec,
          claim_id: err.claim_id ?? '(unparsed)',
          title: err.title,
          status: 'invalid',
          line: err.line,
          verdict: 'not_run',
          reasons: [err.reason],
          pointers: [],
          history_events: [],
        };
        evaluated.push({ spec: err.spec, claim: null, error: err, report });
        continue;
      }

      const claim = entry.claim;
      currentClaimCount++;
      const pointerReports: PointerReport[] = [];
      const reasons: string[] = [];

      for (const p of claim.pointers) {
        const pr: PointerReport = {
          document: p.document,
          section: p.section,
          recorded_sha256: p.sha256,
          resolved_path: null,
          current_sha256: null,
          verdict: 'ok',
          reasons: [],
          detail: null,
          line: p.line,
        };
        const res = view.resolveDocument(p.document);
        if (!res.ok) {
          pr.verdict = 'stale';
          pr.reasons.push(res.reason);
          pr.detail = res.detail;
        } else {
          pr.resolved_path = res.doc.path;
          const sections = view.sections(res.doc.path);
          const lookup = sections ? findSection(sections, p.section) : { ok: false as const, detail: 'not_found' as const };
          if (!lookup.ok) {
            pr.verdict = 'stale';
            pr.reasons.push('pointed_section_not_found');
            pr.detail = lookup.detail;
          } else {
            pr.current_sha256 = lookup.heading.sha256;
            if (lookup.heading.sha256 !== p.sha256) {
              pr.verdict = 'stale';
              pr.reasons.push('pointed_section_changed');
              pr.detail = `recorded=${p.sha256} current=${lookup.heading.sha256}`;
            }
          }
        }
        pointerReports.push(pr);
        for (const r of pr.reasons) {
          if (!reasons.includes(r)) reasons.push(r);
        }
      }

      let history = historyCache.get(specPath);
      if (!history) {
        history = buildSpecHistory(git, baseSha, specPath);
        historyCache.set(specPath, history);
      }
      const hist = evaluateHistory(claim, history, records);
      for (const r of hist.reasons) {
        if (!reasons.includes(r)) reasons.push(r);
      }

      const report: PointerClaimReport = {
        spec: claim.spec,
        claim_id: claim.claim_id,
        title: claim.title,
        status: 'current',
        line: claim.line,
        verdict: reasons.length === 0 ? 'ok' : 'not_run',
        reasons,
        pointers: pointerReports,
        history_events: hist.events,
      };
      evaluated.push({ spec: claim.spec, claim, error: null, report });
    }
  }

  if (currentClaimCount === 0 && parseErrorCount === 0) {
    errors.push({
      code: 'no_claims_found',
      message: `no claim blocks (### <ID>: <title>) found in active spec(s): ${activeSpecs.join(', ')}`,
    });
  }

  const ok = evaluated.filter((e) => e.report.verdict === 'ok').length;
  const notRun = evaluated.length - ok;
  const result: 'clean' | 'not_clean' =
    errors.length === 0 && unparsed.length === 0 && evaluated.length > 0 && notRun === 0
      ? 'clean'
      : 'not_clean';

  const report: PointersReport = {
    schema: 'spec-gate/pointers/v1',
    base: baseSha,
    base_ref: baseRef,
    result,
    errors,
    active_specs: activeSpecs,
    claims: evaluated.map((e) => e.report),
    unparsed,
    summary: {
      active_specs: activeSpecs.length,
      claims: evaluated.length,
      ok,
      not_run: notRun,
    },
  };

  return { report, evaluated, view, git, baseSha, activeSpecs, unparsed };
}

type PointerReportUnparsed = { file: string; line: number; code: string; message: string };

export function evaluatePointers(repo: string, baseRef: string): PointersReport {
  return evaluateBase(repo, baseRef).report;
}

export function formatPointersHuman(report: PointersReport): string {
  const lines: string[] = [];
  lines.push(`spec-gate pointers base=${report.base.slice(0, 12)} (${report.base_ref})`);
  lines.push(`active specs: ${report.active_specs.length === 0 ? '(none)' : report.active_specs.join(', ')}`);
  for (const c of report.claims) {
    if (c.verdict === 'ok') {
      lines.push(`ok ${c.claim_id} (${c.spec}:${c.line})`);
    } else {
      lines.push(`not_run ${c.claim_id} (${c.spec}:${c.line}): ${c.reasons.join(', ')}`);
    }
    for (const p of c.pointers) {
      if (p.verdict === 'stale') {
        lines.push(
          `  stale pointer ${p.document}#${p.section} (${c.spec}:${p.line}): ${p.reasons.join(', ')}${p.detail ? ` (${p.detail})` : ''}`,
        );
      }
    }
  }
  for (const e of report.errors) {
    lines.push(`error ${e.code}${e.file ? ` (${e.file}${e.line ? `:${e.line}` : ''})` : ''}: ${e.message}`);
  }
  for (const u of report.unparsed) {
    lines.push(`unparsed ${u.file}:${u.line}: ${u.code}: ${u.message}`);
  }
  lines.push(
    `${report.result}: ${report.summary.claims} claim(s), ${report.summary.ok} ok, ${report.summary.not_run} not_run`,
  );
  return lines.join('\n') + '\n';
}
