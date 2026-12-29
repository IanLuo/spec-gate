import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import { Git, GateError } from './git';
import { sha256Hex } from './hash';
import { BaseView } from './lockmarkers';
import {
  buildMatrix,
  extractRenderingEnvironment,
  type MatrixCheckReport,
} from './matrix';
import { isRunnableOracle } from './claims';
import {
  isClean,
  isNotImpactedReasonValid,
  rollupClaim,
  type Gate,
  type ScoredCheck,
  type Verdict,
} from './rollup';
import { lookupNotImpacted, readNotImpactedFile, type NotImpactedMap } from './notimpacted';
import { VERSION } from './version';

export interface PinnedEnvironment {
  flake_lock_sha256: string | null;
  browser: string | null;
  fonts: string | null;
  platform: string | null;
}

export interface RunCheck {
  spec: string;
  claim_id: string;
  scope: string;
  oracle: string;
  double_allowed: string;
  gate: 'observe' | 'enforce' | null;
  tier: string | null;
  bound: boolean;
  verdict: Verdict;
  reason: string | null;
  detail: string | null;
  not_impacted_reason: string | null;
  environment: string | null;
  pinned_environment: PinnedEnvironment;
  command: string | null;
  cwd: string | null;
  exit_code: number | null;
  duration_ms: number | null;
  log: string | null;
  contract_command: string | null;
  contract_exit_code: number | null;
  contract_duration_ms: number | null;
  contract_log: string | null;
  visual_design: string | null;
  rendering_environment: string | null;
  manifest_line: number | null;
}

export interface RunClaim {
  spec: string;
  claim_id: string;
  title: string;
  status: 'current' | 'invalid';
  line: number;
  verdict: Verdict;
  reasons: string[];
  pointer_verdict: 'ok' | 'not_run';
  pointer_reasons: string[];
  stale: boolean;
  checks: RunCheck[];
}

export interface StaleEntry {
  spec: string;
  claim_id: string;
  status: 'current' | 'invalid';
  reasons: string[];
}

export interface RunRecord {
  schema: 'verification-run/v1';
  label: 'provisional';
  tool: { name: 'spec-gate'; version: string };
  timestamp: string;
  base_ref: string;
  head_ref: string;
  base_tip: string;
  head_tip: string;
  merged_commit: string;
  flake_lock_sha256: string | null;
  result: 'clean' | 'not_clean';
  clean: boolean;
  stale: StaleEntry[];
  errors: Array<{ code: string; message: string; file?: string; line?: number }>;
  unparsed: Array<{ file: string; line: number; code: string; message: string }>;
  active_specs: string[];
  manifest: {
    path: 'verifier.toml';
    present: boolean;
    entries: number;
    valid_entries: number;
    invalid_entries: number;
  };
  claims: RunClaim[];
  rollups: {
    claims: Record<string, Verdict>;
    scopes: Record<string, Record<string, Verdict>>;
    clean: boolean;
  };
  summary: {
    claims: number;
    checks: number;
    pass: number;
    fail: number;
    not_run: number;
    not_impacted: number;
  };
}

export interface VerifyErrorReport {
  schema: 'verification-run/v1';
  result: 'error';
  label: 'provisional';
  tool: { name: 'spec-gate'; version: string };
  timestamp: string;
  base_ref: string;
  head_ref: string;
  errors: Array<{ code: string; message: string }>;
}

export interface VerifyOptions {
  repo: string;
  baseRef: string;
  headRef: string;
  outDir: string;
  notImpactedPath?: string;
  jobs?: number;
}

const TIER_ORDER: Record<string, number> = { cheap: 0, invariant: 1, e2e: 2 };

function tierRank(tier: string | null): number {
  if (!tier) return 99;
  return TIER_ORDER[tier] ?? 99;
}

export function isNixEnvironment(environment: string | null): boolean {
  if (!environment) return false;
  const v = environment.trim().toLowerCase();
  return v === 'nix' || v.startsWith('nix:') || v.startsWith('nix-') || v.startsWith('nix ');
}

export function executionArgv(
  environment: string | null,
  worktree: string,
  command: string,
): { argv: string[]; backend: 'nix' | 'shell' } {
  if (isNixEnvironment(environment)) {
    return {
      argv: ['nix', 'develop', worktree, '--command', 'bash', '-lc', command],
      backend: 'nix',
    };
  }
  return { argv: ['bash', '-lc', command], backend: 'shell' };
}

interface ExecResult {
  exitCode: number;
  durationMs: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

async function execCommand(argv: string[], cwd: string): Promise<ExecResult> {
  const start = performance.now();
  try {
    const proc = Bun.spawn({
      cmd: argv,
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
      env: process.env,
    });
    const [stdoutBuf, stderrBuf, code] = await Promise.all([
      new Response(proc.stdout as ReadableStream<Uint8Array>).arrayBuffer(),
      new Response(proc.stderr as ReadableStream<Uint8Array>).arrayBuffer(),
      proc.exited,
    ]);
    const stdout = new Uint8Array(stdoutBuf);
    const stderr = new Uint8Array(stderrBuf);
    let exitCode: number;
    if (typeof proc.exitCode === 'number') exitCode = proc.exitCode;
    else if (typeof code === 'number') exitCode = code;
    else exitCode = proc.signalCode ? 128 : 1;
    return {
      exitCode,
      durationMs: Math.max(0, Math.round(performance.now() - start)),
      stdout,
      stderr,
    };
  } catch (err) {
    const msg = new TextEncoder().encode(`spec-gate: failed to spawn command: ${String(err)}\n`);
    return {
      exitCode: 127,
      durationMs: Math.max(0, Math.round(performance.now() - start)),
      stdout: new Uint8Array(),
      stderr: msg,
    };
  }
}

interface MergedWorktree {
  mergedCommit: string;
  worktreePath: string;
  tmpRoot: string;
}

const COMMIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'spec-gate',
  GIT_AUTHOR_EMAIL: 'spec-gate@localhost',
  GIT_COMMITTER_NAME: 'spec-gate',
  GIT_COMMITTER_EMAIL: 'spec-gate@localhost',
};

function createMergedWorktree(git: Git, baseTip: string, headTip: string): MergedWorktree {
  const mergeTree = git.run(['merge-tree', '--write-tree', baseTip, headTip]);
  const mtOut = new TextDecoder().decode(mergeTree.stdout);
  if (mergeTree.status !== 0) {
    const detail = (mergeTree.stderr || mtOut).trim().split(/\r?\n/)[0] ?? '';
    if (mergeTree.status === 1) {
      throw new GateError(
        'merge_conflict',
        `merge-tree reported a conflict between ${baseTip} and ${headTip}${detail ? `: ${detail}` : ''}`,
        2,
      );
    }
    throw new GateError(
      'merge_failed',
      `git merge-tree failed: ${mergeTree.stderr.trim() || mtOut.trim()}`,
      2,
    );
  }
  const tree =
    mtOut
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^[0-9a-f]{40,64}$/.test(l)) ?? '';
  if (!tree) {
    throw new GateError('merge_failed', 'git merge-tree did not return a tree id', 2);
  }
  const commitRes = git.run(
    ['commit-tree', tree, '-p', baseTip, '-p', headTip, '-m', 'spec-gate merged result'],
    COMMIT_IDENTITY,
  );
  const mergedCommit = new TextDecoder().decode(commitRes.stdout).trim();
  if (commitRes.status !== 0 || !/^[0-9a-f]{40,64}$/.test(mergedCommit)) {
    throw new GateError(
      'merge_failed',
      `git commit-tree failed: ${commitRes.stderr.trim()}`,
      2,
    );
  }
  const tmpRoot = mkdtempSync(join(tmpdir(), 'spec-gate-verify-'));
  const worktreePath = join(tmpRoot, 'merged');
  const addRes = git.run(['worktree', 'add', '--detach', worktreePath, mergedCommit]);
  if (addRes.status !== 0) {
    try {
      git.run(['worktree', 'prune']);
    } catch {
      // best effort
    }
    rmSync(tmpRoot, { recursive: true, force: true });
    throw new GateError('merge_failed', `git worktree add failed: ${addRes.stderr.trim()}`, 2);
  }
  return { mergedCommit, worktreePath, tmpRoot };
}

function cleanupMergedWorktree(git: Git, merged: MergedWorktree): void {
  try {
    git.run(['worktree', 'remove', '--force', merged.worktreePath]);
  } catch {
    // best effort; prune below
  }
  try {
    git.run(['worktree', 'prune']);
  } catch {
    // best effort
  }
  try {
    rmSync(merged.tmpRoot, { recursive: true, force: true });
  } catch {
    // best effort
  }
}

function writeLog(outDir: string, name: string, res: ExecResult): void {
  const data = Buffer.concat([Buffer.from(res.stdout), Buffer.from(res.stderr)]);
  try {
    writeFileSync(join(outDir, name), data);
  } catch (err) {
    throw new GateError('run_write_failed', `cannot write log ${name}: ${String(err)}`, 2);
  }
}

function pinnedEnvironmentFor(
  getView: () => BaseView,
  check: MatrixCheckReport,
  flakeLockSha256: string | null,
): PinnedEnvironment {
  const out: PinnedEnvironment = {
    flake_lock_sha256: flakeLockSha256,
    browser: null,
    fonts: null,
    platform: null,
  };
  if (check.scope === 'UI' && check.oracle === 'screenshot' && check.visual_design) {
    const view = getView();
    const resolved = view.resolveDocument(check.visual_design);
    if (resolved.ok && resolved.doc.lock.type === 'visual-design') {
      const env = extractRenderingEnvironment(view, resolved.doc.path);
      if (env.ok) {
        out.browser = env.value.browser;
        out.fonts = env.value.fonts;
        out.platform = env.value.platform;
      }
    }
  }
  return out;
}

export async function verify(opts: VerifyOptions): Promise<{ record: RunRecord; exitCode: 0 | 1 }> {
  const jobs = opts.jobs ?? 1;
  if (!Number.isInteger(jobs) || jobs < 1) {
    throw new GateError('usage_error', `invalid --jobs value: ${opts.jobs} (expected integer >= 1)`, 2);
  }
  const outDir = resolvePath(opts.outDir);
  const git = new Git(opts.repo);
  git.verifyRepo();

  if (existsSync(outDir) && !statSync(outDir).isDirectory()) {
    throw new GateError('run_write_failed', `--out path is not a directory: ${outDir}`, 2);
  }
  if (existsSync(join(outDir, 'run.json'))) {
    throw new GateError('run_exists', `run record already exists: ${join(outDir, 'run.json')}`, 2);
  }

  const notImpacted: NotImpactedMap = opts.notImpactedPath
    ? readNotImpactedFile(opts.notImpactedPath)
    : new Map();

  const { report: matrix, exitCode: matrixExit } = buildMatrix({
    repo: opts.repo,
    baseRef: opts.baseRef,
    headRef: opts.headRef,
  });
  if (matrixExit === 2 || matrix.result === 'error') {
    const err =
      matrix.errors.find((e) => e.code === 'manifest_parse_error' || e.code === 'manifest_invalid') ??
      matrix.errors[0];
    throw new GateError(
      err?.code ?? 'manifest_invalid',
      err?.message ?? 'verification matrix could not be built',
      2,
      { file: err?.file, line: err?.line },
    );
  }

  const baseTip = matrix.base;
  const headTip = matrix.head;
  const merged = createMergedWorktree(git, baseTip, headTip);

  try {
    const flakeBytes = git.show(baseTip, 'flake.lock');
    const flakeLockSha256 = flakeBytes ? sha256Hex(flakeBytes) : null;

    let diffFiles: string[] = [];
    if (notImpacted.size > 0) {
      const diffRes = git.run(['diff', '--name-only', baseTip, merged.mergedCommit]);
      if (diffRes.status !== 0) {
        throw new GateError('merge_failed', `git diff failed: ${diffRes.stderr.trim()}`, 2);
      }
      diffFiles = new TextDecoder()
        .decode(diffRes.stdout)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
    }

    let baseView: BaseView | null = null;
    const getView = (): BaseView => {
      if (!baseView) baseView = new BaseView(new Git(opts.repo), baseTip);
      return baseView;
    };

    const claims: RunClaim[] = [];
    type PlanItem = { check: RunCheck; order: number };
    const plan: PlanItem[] = [];
    let order = 0;

    for (const mc of matrix.claims) {
      const stale = mc.status === 'invalid' || mc.pointer_verdict !== 'ok';
      const claim: RunClaim = {
        spec: mc.spec,
        claim_id: mc.claim_id,
        title: mc.title,
        status: mc.status,
        line: mc.line,
        verdict: 'not_run',
        reasons: [...mc.reasons],
        pointer_verdict: mc.pointer_verdict,
        pointer_reasons: [...mc.pointer_reasons],
        stale,
        checks: [],
      };

      for (const mchk of mc.checks) {
        const check: RunCheck = {
          spec: mc.spec,
          claim_id: mc.claim_id,
          scope: mchk.scope,
          oracle: mchk.oracle,
          double_allowed: mchk.double_allowed,
          gate: mchk.gate,
          tier: mchk.tier,
          bound: mchk.bound,
          verdict: mchk.verdict,
          reason: mchk.reason,
          detail: mchk.detail,
          not_impacted_reason: null,
          environment: mchk.environment,
          pinned_environment: pinnedEnvironmentFor(getView, mchk, flakeLockSha256),
          command: mchk.command,
          cwd: null,
          exit_code: null,
          duration_ms: null,
          log: null,
          contract_command: mchk.contract_command,
          contract_exit_code: null,
          contract_duration_ms: null,
          contract_log: null,
          visual_design: mchk.visual_design,
          rendering_environment: mchk.rendering_environment,
          manifest_line: mchk.manifest_line,
        };

        if (mchk.bound) {
          const reason = lookupNotImpacted(notImpacted, mc.claim_id, mchk.scope);
          if (reason !== undefined) {
            if (isNotImpactedReasonValid(reason, diffFiles, mchk.scope)) {
              check.verdict = 'not_impacted';
              check.reason = null;
              check.detail = null;
              check.not_impacted_reason = reason;
            } else {
              check.verdict = 'not_run';
              check.reason = 'not_impacted_reason_invalid';
              check.detail = reason;
            }
          } else if (isRunnableOracle(mchk.oracle) && mchk.command) {
            plan.push({ check, order: order++ });
          } else {
            check.verdict = 'not_run';
            check.reason = 'not_executed';
            check.detail = null;
          }
        }

        claim.checks.push(check);
      }
      claims.push(claim);
    }

    try {
      mkdirSync(outDir, { recursive: true });
    } catch (err) {
      throw new GateError('run_write_failed', `cannot create --out directory ${outDir}: ${String(err)}`, 2);
    }

    const sorted = [...plan].sort((a, b) => {
      const ta = tierRank(a.check.tier);
      const tb = tierRank(b.check.tier);
      if (ta !== tb) return ta - tb;
      return a.order - b.order;
    });

    const runCheck = async (item: PlanItem): Promise<void> => {
      const check = item.check;
      const mainArgv = executionArgv(check.environment, merged.worktreePath, check.command!).argv;
      const main = await execCommand(mainArgv, merged.worktreePath);
      const mainLog = `${check.claim_id}.${check.scope}.log`;
      writeLog(outDir, mainLog, main);
      check.cwd = merged.worktreePath;
      check.exit_code = main.exitCode;
      check.duration_ms = main.durationMs;
      check.log = mainLog;

      let contractFailed = false;
      if (check.contract_command) {
        const contractArgv = executionArgv(
          check.environment,
          merged.worktreePath,
          check.contract_command,
        ).argv;
        const contract = await execCommand(contractArgv, merged.worktreePath);
        const contractLog = `${check.claim_id}.${check.scope}.contract.log`;
        writeLog(outDir, contractLog, contract);
        check.contract_exit_code = contract.exitCode;
        check.contract_duration_ms = contract.durationMs;
        check.contract_log = contractLog;
        if (contract.exitCode !== 0) contractFailed = true;
      }

      if (main.exitCode !== 0) {
        check.verdict = 'fail';
        check.reason = 'command_failed';
        check.detail = contractFailed
          ? `exit_code=${main.exitCode} contract_exit_code=${check.contract_exit_code}`
          : `exit_code=${main.exitCode}`;
      } else if (contractFailed) {
        check.verdict = 'fail';
        check.reason = 'contract_failed';
        check.detail = `contract_exit_code=${check.contract_exit_code}`;
      } else {
        check.verdict = 'pass';
        check.reason = null;
        check.detail = null;
      }
    };

    let nextIndex = 0;
    let firstError: unknown = null;
    const worker = async (): Promise<void> => {
      while (firstError === null) {
        const index = nextIndex++;
        if (index >= sorted.length) return;
        try {
          await runCheck(sorted[index]);
        } catch (err) {
          if (firstError === null) firstError = err;
        }
      }
    };
    const workerCount = Math.min(jobs, sorted.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (firstError !== null) throw firstError;

    const allScored: ScoredCheck[] = [];
    for (const claim of claims) {
      const scored: ScoredCheck[] = claim.checks.map((ch) => ({
        claim_id: claim.claim_id,
        scope: ch.scope,
        gate: (ch.gate ?? 'enforce') as Gate,
        verdict: ch.verdict,
        reason: ch.verdict === 'not_impacted' ? ch.not_impacted_reason : null,
        stale: claim.stale,
        diffFiles,
      }));
      claim.verdict = rollupClaim(scored);
      allScored.push(...scored);
    }

    const rollupClaims: Record<string, Verdict> = {};
    const rollupScopes: Record<string, Record<string, Verdict>> = {};
    for (const claim of claims) {
      rollupClaims[claim.claim_id] = claim.verdict;
      const scopes: Record<string, Verdict> = {};
      for (const check of claim.checks) scopes[check.scope] = check.verdict;
      rollupScopes[claim.claim_id] = scopes;
    }

    const anyStale = claims.some((c) => c.stale);
    const clean =
      matrix.errors.length === 0 &&
      matrix.unparsed.length === 0 &&
      claims.length > 0 &&
      isClean(allScored, { stale: anyStale });

    const stale: StaleEntry[] = claims
      .filter((c) => c.stale)
      .map((c) => ({
        spec: c.spec,
        claim_id: c.claim_id,
        status: c.status,
        reasons: [...c.pointer_reasons],
      }));

    const summary = {
      claims: claims.length,
      checks: allScored.length,
      pass: allScored.filter((c) => c.verdict === 'pass').length,
      fail: allScored.filter((c) => c.verdict === 'fail').length,
      not_run: allScored.filter((c) => c.verdict === 'not_run').length,
      not_impacted: allScored.filter((c) => c.verdict === 'not_impacted').length,
    };

    const record: RunRecord = {
      schema: 'verification-run/v1',
      label: 'provisional',
      tool: { name: 'spec-gate', version: VERSION },
      timestamp: new Date().toISOString(),
      base_ref: opts.baseRef,
      head_ref: opts.headRef,
      base_tip: baseTip,
      head_tip: headTip,
      merged_commit: merged.mergedCommit,
      flake_lock_sha256: flakeLockSha256,
      result: clean ? 'clean' : 'not_clean',
      clean,
      stale,
      errors: matrix.errors,
      unparsed: matrix.unparsed,
      active_specs: matrix.active_specs,
      manifest: matrix.manifest,
      claims,
      rollups: { claims: rollupClaims, scopes: rollupScopes, clean },
      summary,
    };

    try {
      writeFileSync(join(outDir, 'run.json'), JSON.stringify(record, null, 2) + '\n', {
        flag: 'wx',
      });
    } catch (err: any) {
      if (err?.code === 'EEXIST') {
        throw new GateError('run_exists', `run record already exists: ${join(outDir, 'run.json')}`, 2);
      }
      throw new GateError('run_write_failed', `cannot write run.json: ${String(err)}`, 2);
    }

    return { record, exitCode: clean ? 0 : 1 };
  } finally {
    cleanupMergedWorktree(git, merged);
  }
}

export function formatVerifyHuman(record: RunRecord): string {
  const lines: string[] = [];
  lines.push(
    `spec-gate verify base=${record.base_tip.slice(0, 12)} (${record.base_ref}) head=${record.head_tip.slice(0, 12)} (${record.head_ref}) merged=${record.merged_commit.slice(0, 12)}`,
  );
  lines.push(`label: ${record.label} (not a signed receipt)`);
  for (const c of record.claims) {
    if (c.status === 'invalid') {
      lines.push(`not_run ${c.claim_id} (${c.spec}:${c.line}): ${c.reasons.join(', ')}`);
      continue;
    }
    if (c.checks.length === 0) {
      lines.push(`not_run ${c.claim_id} (${c.spec}:${c.line}): ${c.reasons.join(', ')}`);
      continue;
    }
    for (const ch of c.checks) {
      const parts = [
        `${ch.verdict} ${c.claim_id}/${ch.scope}`,
        `[${ch.gate ?? 'enforce'}${ch.tier ? ` ${ch.tier}` : ''}]`,
      ];
      if (ch.exit_code !== null) parts.push(`exit=${ch.exit_code}`);
      if (ch.log) parts.push(`log=${ch.log}`);
      if (ch.reason) parts.push(`reason=${ch.reason}`);
      if (ch.detail) parts.push(`(${ch.detail})`);
      lines.push(parts.join(' '));
    }
  }
  for (const e of record.errors) {
    lines.push(`error ${e.code}${e.file ? ` (${e.file}${e.line ? `:${e.line}` : ''})` : ''}: ${e.message}`);
  }
  for (const u of record.unparsed) {
    lines.push(`unparsed ${u.file}:${u.line}: ${u.code}: ${u.message}`);
  }
  lines.push(
    `${record.result}: ${record.summary.claims} claim(s), ${record.summary.checks} check(s), ${record.summary.pass} pass, ${record.summary.fail} fail, ${record.summary.not_run} not_run, ${record.summary.not_impacted} not_impacted; clean=${record.clean}`,
  );
  return lines.join('\n') + '\n';
}

export function verifyErrorReport(
  code: string,
  message: string,
  baseRef: string,
  headRef: string,
): VerifyErrorReport {
  return {
    schema: 'verification-run/v1',
    result: 'error',
    label: 'provisional',
    tool: { name: 'spec-gate', version: VERSION },
    timestamp: new Date().toISOString(),
    base_ref: baseRef,
    head_ref: headRef,
    errors: [{ code, message }],
  };
}
