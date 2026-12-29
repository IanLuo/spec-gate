import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  commit,
  claimBlock,
  designDoc,
  git,
  makeRepo,
  runCli,
  sectionSha,
  sha,
  specDoc,
  LOCK_SYSDESIGN,
  LOCK_VISUAL,
} from './helpers';
import { executionArgv, isNixEnvironment } from '../src/verify';

const SYS_DESIGN = designDoc(LOCK_SYSDESIGN, '## Section\n\nv1');
const SYS_SHA = sectionSha(SYS_DESIGN, 'section');
const PTR = `system-design#section @ sha256:${SYS_SHA}`;

const VISUAL_DOC = `${LOCK_VISUAL}

# Visual design

## Rendering environment

environment: chromium-linux
browser: chromium
fonts: inter-4.0
platform: linux

## Tokens

colors
`;

function toml(entries: Array<Record<string, string>>): string {
  return (
    entries
      .map((e) => {
        const lines = ['[[check]]'];
        for (const [k, v] of Object.entries(e)) lines.push(`${k} = ${JSON.stringify(v)}`);
        return lines.join('\n');
      })
      .join('\n\n') + '\n'
  );
}

function check(
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    claim_id: 'SPEC-1',
    scope: 'unit',
    oracle: 'assertion',
    command: 'true',
    tier: 'cheap',
    gate: 'enforce',
    environment: 'local',
    ...overrides,
  };
}

function freshOut(): string {
  return join(mkdtempSync(join(tmpdir(), 'spec-gate-out-')), 'run');
}

function tempFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'spec-gate-file-'));
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
}

function tempMarker(): string {
  return join(mkdtempSync(join(tmpdir(), 'spec-gate-marker-')), 'ran.txt');
}

interface FixtureOpts {
  spec: string;
  manifest: string;
  files?: Record<string, string>;
  headFiles?: Record<string, string>;
}

function setup(opts: FixtureOpts) {
  const repo = makeRepo();
  const base = commit(repo, 'base', {
    'docs/system-design.md': SYS_DESIGN,
    'docs/visual-design.md': VISUAL_DOC,
    'docs/spec.md': specDoc(opts.spec),
    'verifier.toml': opts.manifest,
    ...(opts.files ?? {}),
  });
  git(repo, ['checkout', '-q', '-b', 'feature']);
  const head = commit(repo, 'head', opts.headFiles ?? { 'README.md': '# head\n' });
  return { repo, base, head, out: freshOut() };
}

function verifyCli(
  repo: string,
  base: string,
  head: string,
  out: string,
  extra: string[] = [],
) {
  return runCli(['verify', '--base', base, '--head', head, '--out', out, '--repo', repo, ...extra]);
}

function readRecord(out: string): any {
  return JSON.parse(readFileSync(join(out, 'run.json'), 'utf8'));
}

describe('verify: outcomes', () => {
  test('clean run exits 0, runs the command, writes record and log', () => {
    const { repo, base, head, out } = setup({
      spec: claimBlock('SPEC-1', { pointsTo: 'none' }),
      manifest: toml([check({ command: 'echo hello-out; echo hello-err >&2' })]),
    });
    const res = verifyCli(repo, base, head, out, ['--json']);
    expect(res.exitCode).toBe(0);
    expect(res.json.schema).toBe('verification-run/v1');
    expect(res.json.label).toBe('provisional');
    expect(res.json.clean).toBe(true);
    expect(res.json.result).toBe('clean');
    expect(res.json.claims[0].checks[0]).toMatchObject({
      claim_id: 'SPEC-1',
      scope: 'unit',
      oracle: 'assertion',
      double_allowed: 'n/a',
      gate: 'enforce',
      tier: 'cheap',
      bound: true,
      verdict: 'pass',
      reason: null,
      exit_code: 0,
      log: 'SPEC-1.unit.log',
    });
    const log = readFileSync(join(out, 'SPEC-1.unit.log'), 'utf8');
    expect(log).toContain('hello-out');
    expect(log).toContain('hello-err');
  });

  test('enforced failure exits 1 and records exit code', () => {
    const { repo, base, head, out } = setup({
      spec: claimBlock('SPEC-1', { pointsTo: 'none' }),
      manifest: toml([check({ command: 'echo bad-out; exit 3' })]),
    });
    const res = verifyCli(repo, base, head, out, ['--json']);
    expect(res.exitCode).toBe(1);
    expect(res.json.clean).toBe(false);
    expect(res.json.result).toBe('not_clean');
    expect(res.json.claims[0].checks[0]).toMatchObject({
      verdict: 'fail',
      reason: 'command_failed',
      detail: 'exit_code=3',
      exit_code: 3,
    });
    expect(res.json.claims[0].verdict).toBe('fail');
    expect(res.json.rollups.claims['SPEC-1']).toBe('fail');
    expect(res.json.summary).toMatchObject({ pass: 0, fail: 1, not_run: 0, not_impacted: 0 });
    expect(existsSync(join(out, 'SPEC-1.unit.log'))).toBe(true);
  });

  test('observe failure is reported but stays clean and exits 0', () => {
    const { repo, base, head, out } = setup({
      spec: claimBlock('SPEC-1', { pointsTo: 'none' }),
      manifest: toml([check({ command: 'false', gate: 'observe' })]),
    });
    const res = verifyCli(repo, base, head, out, ['--json']);
    expect(res.exitCode).toBe(0);
    expect(res.json.clean).toBe(true);
    expect(res.json.result).toBe('clean');
    expect(res.json.claims[0].checks[0]).toMatchObject({
      gate: 'observe',
      verdict: 'fail',
      reason: 'command_failed',
      exit_code: 1,
    });
    expect(res.json.claims[0].verdict).toBe('fail');
    expect(res.json.rollups.clean).toBe(true);
    expect(res.json.summary.fail).toBe(1);
  });

  test('missing binding stays not_run and exits 1', () => {
    const { repo, base, head, out } = setup({
      spec: claimBlock('SPEC-1', { pointsTo: 'none' }),
      manifest: toml([]),
    });
    const res = verifyCli(repo, base, head, out, ['--json']);
    expect(res.exitCode).toBe(1);
    expect(res.json.clean).toBe(false);
    expect(res.json.claims[0].checks[0]).toMatchObject({
      bound: false,
      verdict: 'not_run',
      reason: 'manifest_entry_missing',
      exit_code: null,
      log: null,
    });
    expect(res.json.claims[0].verdict).toBe('not_run');
  });

  test('stale pointer blocks even when the command would pass, and never runs it', () => {
    const marker = tempMarker();
    const { repo, base, head, out } = setup({
      spec: claimBlock('SPEC-1', { pointsTo: `system-design#section @ sha256:${'0'.repeat(64)}` }),
      manifest: toml([check({ command: `echo ran >> "${marker}"` })]),
    });
    const res = verifyCli(repo, base, head, out, ['--json']);
    expect(res.exitCode).toBe(1);
    expect(res.json.clean).toBe(false);
    expect(res.json.claims[0].checks[0]).toMatchObject({
      bound: false,
      verdict: 'not_run',
      reason: 'stale_pointer',
      exit_code: null,
    });
    expect(res.json.stale).toMatchObject([
      { claim_id: 'SPEC-1', status: 'current', reasons: ['pointed_section_changed'] },
    ]);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(out, 'SPEC-1.unit.log'))).toBe(false);
  });

  test('merge conflict exits 2 without writing a run record', () => {
    const repo = makeRepo();
    const baseFiles = {
      'docs/system-design.md': SYS_DESIGN,
      'docs/spec.md': specDoc(claimBlock('SPEC-1', { pointsTo: 'none' })),
      'verifier.toml': toml([check()]),
      'shared.txt': 'orig\n',
    };
    commit(repo, 'c0', baseFiles);
    git(repo, ['checkout', '-q', '-b', 'feature']);
    commit(repo, 'head change', { 'shared.txt': 'head\n' });
    git(repo, ['checkout', '-q', 'main']);
    const base = commit(repo, 'base change', { 'shared.txt': 'base\n' });
    const out = freshOut();
    const res = verifyCli(repo, base, 'feature', out, ['--json']);
    expect(res.exitCode).toBe(2);
    expect(res.json.result).toBe('error');
    expect(res.json.errors[0].code).toBe('merge_conflict');
    expect(existsSync(join(out, 'run.json'))).toBe(false);
  });

  test('existing run.json is refused with exit 2 and left untouched', () => {
    const { repo, base, head } = setup({
      spec: claimBlock('SPEC-1', { pointsTo: 'none' }),
      manifest: toml([check()]),
    });
    const out = mkdtempSync(join(tmpdir(), 'spec-gate-out-'));
    writeFileSync(join(out, 'run.json'), '{"old": true}\n');
    const res = verifyCli(repo, base, head, out, ['--json']);
    expect(res.exitCode).toBe(2);
    expect(res.json.errors[0].code).toBe('run_exists');
    expect(readFileSync(join(out, 'run.json'), 'utf8')).toBe('{"old": true}\n');
    expect(existsSync(join(out, 'SPEC-1.unit.log'))).toBe(false);
  });

  test('manifest parse error exits 2 without writing a record', () => {
    const { repo, base, head, out } = setup({
      spec: claimBlock('SPEC-1', { pointsTo: 'none' }),
      manifest: '[[check]\nclaim_id = "SPEC-1"\n',
    });
    const res = verifyCli(repo, base, head, out, ['--json']);
    expect(res.exitCode).toBe(2);
    expect(res.json.result).toBe('error');
    expect(res.json.errors[0].code).toBe('manifest_parse_error');
    expect(existsSync(join(out, 'run.json'))).toBe(false);
  });
});

describe('verify: tiers, worktree and base-only inputs', () => {
  test('runs cheap -> invariant -> e2e; later tiers still run after an early failure', () => {
    const orderFile = tempFile('order.log', '');
    const spec = [
      claimBlock('SPEC-1', { pointsTo: 'none' }), // e2e (first in spec)
      claimBlock('SPEC-2', { pointsTo: 'none' }), // cheap
      claimBlock('SPEC-3', { pointsTo: 'none' }), // invariant
    ].join('\n\n');
    const manifest = toml([
      check({
        claim_id: 'SPEC-1',
        tier: 'e2e',
        command: `echo e2e >> "${orderFile}"; echo e2e-out; true`,
      }),
      check({
        claim_id: 'SPEC-2',
        tier: 'cheap',
        command: `echo cheap >> "${orderFile}"; echo cheap-out; echo cheap-err >&2; false`,
      }),
      check({
        claim_id: 'SPEC-3',
        tier: 'invariant',
        command: `echo invariant >> "${orderFile}"; echo invariant-out; true`,
      }),
    ]);
    const { repo, base, head, out } = setup({ spec, manifest });
    const res = verifyCli(repo, base, head, out, ['--json']);
    expect(res.exitCode).toBe(1);
    const order = readFileSync(orderFile, 'utf8').trim().split('\n');
    expect(order).toEqual(['cheap', 'invariant', 'e2e']);
    expect(readFileSync(join(out, 'SPEC-2.unit.log'), 'utf8')).toContain('cheap-out');
    expect(readFileSync(join(out, 'SPEC-2.unit.log'), 'utf8')).toContain('cheap-err');
    expect(readFileSync(join(out, 'SPEC-3.unit.log'), 'utf8')).toContain('invariant-out');
    expect(readFileSync(join(out, 'SPEC-1.unit.log'), 'utf8')).toContain('e2e-out');
    const byClaim = Object.fromEntries(
      res.json.claims.map((c: any) => [c.claim_id, c.checks[0].verdict]),
    );
    expect(byClaim).toEqual({ 'SPEC-1': 'pass', 'SPEC-2': 'fail', 'SPEC-3': 'pass' });
  });

  test('commands run inside the merged worktree with base and head content, then it is removed', () => {
    const { repo, base, head, out } = setup({
      spec: claimBlock('SPEC-1', { pointsTo: 'none' }),
      manifest: toml([
        check({
          command:
            'test "$(cat base-only.txt)" = from-base && test "$(cat head-only.txt)" = from-head',
        }),
      ]),
      files: { 'base-only.txt': 'from-base\n' },
      headFiles: { 'head-only.txt': 'from-head\n' },
    });
    const res = verifyCli(repo, base, head, out, ['--json']);
    expect(res.exitCode).toBe(0);
    const cwd = res.json.claims[0].checks[0].cwd;
    expect(typeof cwd).toBe('string');
    expect(cwd.startsWith('/')).toBe(true);
    expect(existsSync(cwd)).toBe(false);
    const worktrees = git(repo, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((l) => l.startsWith('worktree '));
    expect(worktrees.length).toBe(1);
  });

  test('base-only inputs: head edits to spec and verifier.toml do not change the matrix or commands', () => {
    const { repo, base, head, out } = setup({
      spec: claimBlock('SPEC-1', { pointsTo: 'none' }),
      manifest: toml([check({ command: 'true' })]),
      headFiles: {
        'verifier.toml': toml([
          check({ command: 'false' }),
          check({ claim_id: 'SPEC-2', command: 'false' }),
        ]),
        'docs/spec.md': specDoc(
          [
            claimBlock('SPEC-1', { pointsTo: 'none' }),
            claimBlock('SPEC-2', { pointsTo: 'none' }),
          ].join('\n\n'),
        ),
      },
    });
    const res = verifyCli(repo, base, head, out, ['--json']);
    expect(res.exitCode).toBe(0);
    expect(res.json.claims.map((c: any) => c.claim_id)).toEqual(['SPEC-1']);
    expect(res.json.claims[0].checks).toHaveLength(1);
    expect(res.json.claims[0].checks[0]).toMatchObject({
      command: 'true',
      verdict: 'pass',
      exit_code: 0,
    });
    expect(res.json.clean).toBe(true);
  });
});

describe('verify: not_impacted', () => {
  const baseSpec = claimBlock('SPEC-1', { pointsTo: 'none' });

  test('valid reason tied to changed path and scope is accepted, command is not run', () => {
    const marker = tempMarker();
    const { repo, base, head, out } = setup({
      spec: baseSpec,
      manifest: toml([check({ command: `echo ran >> "${marker}"; false` })]),
      headFiles: { 'src/a.ts': 'export const a = 1;\n' },
    });
    const ni = tempFile(
      'not-impacted.json',
      JSON.stringify({ 'SPEC-1': 'unit behavior unchanged; only src/a.ts changed' }),
    );
    const res = verifyCli(repo, base, head, out, ['--json', '--not-impacted', ni]);
    expect(res.exitCode).toBe(0);
    expect(res.json.clean).toBe(true);
    expect(res.json.claims[0].checks[0]).toMatchObject({
      verdict: 'not_impacted',
      reason: null,
      not_impacted_reason: 'unit behavior unchanged; only src/a.ts changed',
      exit_code: null,
      log: null,
    });
    expect(res.json.claims[0].verdict).toBe('not_impacted');
    expect(res.json.rollups.claims['SPEC-1']).toBe('not_impacted');
    expect(existsSync(marker)).toBe(false);
  });

  test('per-scope map is accepted', () => {
    const { repo, base, head, out } = setup({
      spec: baseSpec,
      manifest: toml([check({ command: 'false' })]),
      headFiles: { 'src/a.ts': 'x\n' },
    });
    const ni = tempFile(
      'not-impacted.json',
      JSON.stringify({ 'SPEC-1': { unit: 'unit behavior unchanged; src/a.ts' } }),
    );
    const res = verifyCli(repo, base, head, out, ['--json', '--not-impacted', ni]);
    expect(res.exitCode).toBe(0);
    expect(res.json.claims[0].checks[0].verdict).toBe('not_impacted');
  });

  test('untied reason becomes not_run with a reason code and exits 1', () => {
    const { repo, base, head } = setup({
      spec: baseSpec,
      manifest: toml([check({ command: 'false' })]),
      headFiles: { 'src/a.ts': 'x\n' },
    });
    for (const reason of ['not affected', 'unit unaffected in other/file.ts']) {
      const out = freshOut();
      const ni = tempFile('not-impacted.json', JSON.stringify({ 'SPEC-1': reason }));
      const res = verifyCli(repo, base, head, out, ['--json', '--not-impacted', ni]);
      expect(res.exitCode).toBe(1);
      expect(res.json.claims[0].checks[0]).toMatchObject({
        verdict: 'not_run',
        reason: 'not_impacted_reason_invalid',
        exit_code: null,
        log: null,
      });
    }
  });

  test('flat reason must cover each required scope when both are checked', () => {
    const spec = claimBlock('SPEC-1', {
      verify: 'unit, E2E | oracle: assertion | double allowed: n/a',
      pointsTo: 'none',
    });
    const { repo, base, head, out } = setup({
      spec,
      manifest: toml([
        check({ scope: 'unit', claim_id: 'SPEC-1', command: 'false' }),
        check({ scope: 'E2E', claim_id: 'SPEC-1', command: 'false' }),
      ]),
      headFiles: { 'src/a.ts': 'x\n' },
    });
    const ni = tempFile(
      'not-impacted.json',
      JSON.stringify({ 'SPEC-1': 'unit unaffected, only src/a.ts' }),
    );
    const res = verifyCli(repo, base, head, out, ['--json', '--not-impacted', ni]);
    expect(res.exitCode).toBe(1);
    const checks = Object.fromEntries(
      res.json.claims[0].checks.map((c: any) => [c.scope, [c.verdict, c.reason]]),
    );
    expect(checks).toEqual({
      unit: ['not_impacted', null],
      E2E: ['not_run', 'not_impacted_reason_invalid'],
    });
  });

  test('missing or malformed not-impacted file exits 2', () => {
    const { repo, base, head } = setup({
      spec: baseSpec,
      manifest: toml([check()]),
      headFiles: { 'src/a.ts': 'x\n' },
    });
    const cases: Array<[string, string]> = [
      ['malformed JSON', '{not json'],
      ['empty reason', JSON.stringify({ 'SPEC-1': '' })],
      ['wrong shape', JSON.stringify({ 'SPEC-1': 5 })],
    ];
    for (const [, content] of cases) {
      const out = freshOut();
      const ni = tempFile('not-impacted.json', content);
      const res = verifyCli(repo, base, head, out, ['--json', '--not-impacted', ni]);
      expect(res.exitCode).toBe(2);
      expect(res.json.errors[0].code).toBe('not_impacted_invalid');
      expect(existsSync(join(out, 'run.json'))).toBe(false);
    }
    const out = freshOut();
    const missing = verifyCli(repo, base, head, out, [
      '--json',
      '--not-impacted',
      join(tmpdir(), 'spec-gate-does-not-exist.json'),
    ]);
    expect(missing.exitCode).toBe(2);
    expect(missing.json.errors[0].code).toBe('not_impacted_invalid');
  });
});

describe('verify: contract checks and UI environment', () => {
  test('integration double allowed: yes requires the contract check to pass', () => {
    const spec = claimBlock('SPEC-1', {
      verify: 'integration | oracle: differential | double allowed: yes',
      pointsTo: 'none',
    });
    const baseEntry = {
      claim_id: 'SPEC-1',
      scope: 'integration',
      oracle: 'differential',
      command: 'true',
      tier: 'invariant',
      gate: 'enforce',
      environment: 'local',
    };

    const passing = setup({
      spec,
      manifest: toml([{ ...baseEntry, contract_command: 'echo contract-ok; true' }]),
    });
    const passRes = verifyCli(passing.repo, passing.base, passing.head, passing.out, ['--json']);
    expect(passRes.exitCode).toBe(0);
    expect(passRes.json.clean).toBe(true);
    expect(passRes.json.claims[0].checks[0]).toMatchObject({
      verdict: 'pass',
      contract_command: 'echo contract-ok; true',
      contract_exit_code: 0,
      contract_log: 'SPEC-1.integration.contract.log',
    });
    expect(readFileSync(join(passing.out, 'SPEC-1.integration.contract.log'), 'utf8')).toContain(
      'contract-ok',
    );

    const failing = setup({
      spec,
      manifest: toml([{ ...baseEntry, contract_command: 'exit 7' }]),
    });
    const failRes = verifyCli(failing.repo, failing.base, failing.head, failing.out, ['--json']);
    expect(failRes.exitCode).toBe(1);
    expect(failRes.json.clean).toBe(false);
    expect(failRes.json.claims[0].checks[0]).toMatchObject({
      verdict: 'fail',
      reason: 'contract_failed',
      exit_code: 0,
      contract_exit_code: 7,
    });

    const missing = setup({
      spec,
      manifest: toml([baseEntry]),
    });
    const missingRes = verifyCli(missing.repo, missing.base, missing.head, missing.out, ['--json']);
    expect(missingRes.exitCode).toBe(1);
    expect(missingRes.json.claims[0].checks[0]).toMatchObject({
      bound: false,
      verdict: 'not_run',
      reason: 'double_contract_missing',
      exit_code: null,
    });
  });

  const uiSpec = claimBlock('SPEC-1', {
    verify: 'UI | oracle: screenshot | double allowed: n/a',
    pointsTo: 'none',
  });

  test('UI rendering environment mismatch or missing visual design is not_run', () => {
    const mismatch = setup({
      spec: uiSpec,
      manifest: toml([
        check({
          scope: 'UI',
          oracle: 'screenshot',
          environment: 'browser',
          tier: 'invariant',
          visual_design: 'visual-design',
          rendering_environment: 'firefox-mac',
        }),
      ]),
    });
    const mismatchRes = verifyCli(mismatch.repo, mismatch.base, mismatch.head, mismatch.out, [
      '--json',
    ]);
    expect(mismatchRes.exitCode).toBe(1);
    expect(mismatchRes.json.claims[0].checks[0]).toMatchObject({
      bound: false,
      verdict: 'not_run',
      reason: 'ui_rendering_environment_mismatch',
      exit_code: null,
      log: null,
    });
    expect(existsSync(join(mismatch.out, 'SPEC-1.UI.log'))).toBe(false);

    const missing = setup({
      spec: uiSpec,
      manifest: toml([
        check({
          scope: 'UI',
          oracle: 'screenshot',
          environment: 'browser',
          tier: 'invariant',
        }),
      ]),
    });
    const missingRes = verifyCli(missing.repo, missing.base, missing.head, missing.out, ['--json']);
    expect(missingRes.exitCode).toBe(1);
    expect(missingRes.json.claims[0].checks[0]).toMatchObject({
      bound: false,
      verdict: 'not_run',
      reason: 'ui_visual_design_missing',
    });
  });

  test('UI screenshot check in the locked rendering environment records pinned browser/fonts/platform', () => {
    const flake = '{"nodes":{},"root":"root"}\n';
    const { repo, base, head, out } = setup({
      spec: uiSpec,
      manifest: toml([
        check({
          scope: 'UI',
          oracle: 'screenshot',
          environment: 'local',
          tier: 'invariant',
          visual_design: 'visual-design',
          rendering_environment: 'chromium-linux',
          command: 'true',
        }),
      ]),
      files: { 'flake.lock': flake },
    });
    const res = verifyCli(repo, base, head, out, ['--json']);
    expect(res.exitCode).toBe(0);
    expect(res.json.flake_lock_sha256).toBe(sha(flake));
    expect(res.json.claims[0].checks[0]).toMatchObject({
      verdict: 'pass',
      environment: 'local',
      visual_design: 'visual-design',
      rendering_environment: 'chromium-linux',
      pinned_environment: {
        flake_lock_sha256: sha(flake),
        browser: 'chromium',
        fonts: 'inter-4.0',
        platform: 'linux',
      },
    });
  });
});

describe('verify: run record fields and CLI', () => {
  test('run.json carries schema fields, full SHAs, flake.lock hash, log binding and rollups', () => {
    const flake = '{"nodes":{},"root":"root"}\n';
    const { repo, base, head, out } = setup({
      spec: claimBlock('SPEC-1', { pointsTo: 'none' }),
      manifest: toml([check({ command: 'echo stdout-line; echo stderr-line >&2' })]),
      files: { 'flake.lock': flake },
    });
    const res = verifyCli(repo, base, head, out, ['--json']);
    expect(res.exitCode).toBe(0);
    const record = readRecord(out);
    expect(record.schema).toBe('verification-run/v1');
    expect(record.label).toBe('provisional');
    expect(record.tool).toEqual({ name: 'spec-gate', version: '0.1.0' });
    expect(new Date(record.timestamp).toISOString()).toBe(record.timestamp);
    expect(record.base_tip).toBe(base);
    expect(record.head_tip).toBe(head);
    expect(record.merged_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(repo, ['rev-list', '--parents', '-n', '1', record.merged_commit])).toBe(
      `${record.merged_commit} ${base} ${head}`,
    );
    expect(record.flake_lock_sha256).toBe(sha(flake));
    expect(record.clean).toBe(true);
    expect(record.result).toBe('clean');
    expect(record.stale).toEqual([]);
    expect(record.rollups.claims['SPEC-1']).toBe('pass');
    expect(record.rollups.scopes['SPEC-1']).toEqual({ unit: 'pass' });
    expect(record.rollups.clean).toBe(true);
    expect(record.summary).toEqual({
      claims: 1,
      checks: 1,
      pass: 1,
      fail: 0,
      not_run: 0,
      not_impacted: 0,
    });
    const checkRec = record.claims[0].checks[0];
    expect(checkRec).toMatchObject({
      claim_id: 'SPEC-1',
      scope: 'unit',
      oracle: 'assertion',
      double_allowed: 'n/a',
      gate: 'enforce',
      tier: 'cheap',
      bound: true,
      verdict: 'pass',
      reason: null,
      command: 'echo stdout-line; echo stderr-line >&2',
      exit_code: 0,
      log: 'SPEC-1.unit.log',
      pinned_environment: {
        flake_lock_sha256: sha(flake),
        browser: null,
        fonts: null,
        platform: null,
      },
      manifest_line: 1,
    });
    expect(typeof checkRec.duration_ms).toBe('number');
    expect(checkRec.cwd.startsWith('/')).toBe(true);
    expect(checkRec.log.startsWith('/')).toBe(false);
    const logPath = join(out, checkRec.log);
    expect(existsSync(logPath)).toBe(true);
    const logText = readFileSync(logPath, 'utf8');
    expect(logText).toContain('stdout-line');
    expect(logText).toContain('stderr-line');
  });

  test('verify rejects unknown, skip/override and malformed flags with exit 2', () => {
    const { repo, base, head, out } = setup({
      spec: claimBlock('SPEC-1', { pointsTo: 'none' }),
      manifest: toml([check()]),
    });
    const cases = [
      ['verify', '--base', base, '--head', head, '--repo', repo],
      ['verify', '--base', base, '--head', head, '--out', out, '--repo', repo, '--skip'],
      ['verify', '--base', base, '--head', head, '--out', out, '--repo', repo, '--assume-pass'],
      ['verify', '--base', base, '--head', head, '--out', out, '--repo', repo, '--override', 'x'],
      ['verify', '--base', base, '--out', out, '--repo', repo],
      ['verify', '--base', base, '--base', base, '--head', head, '--out', out, '--repo', repo],
      ['verify', '--base', base, '--head', head, '--out', out, '--repo', repo, '--not-impacted'],
    ];
    for (const args of cases) {
      const res = runCli(args);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain('error usage_error:');
    }
    expect(existsSync(join(out, 'run.json'))).toBe(false);
  });
});

describe('verify: --jobs', () => {
  test(
    'runs checks concurrently and matches sequential verdicts, order and exit code',
    () => {
    const spec = [1, 2, 3, 4]
      .map((n) => claimBlock(`SPEC-${n}`, { pointsTo: 'none' }))
      .join('\n\n');
    const manifest = toml(
      [1, 2, 3, 4].map((n) =>
        check({ claim_id: `SPEC-${n}`, command: `sleep 1; echo ok-${n}` }),
      ),
    );
    const repo = makeRepo();
    const base = commit(repo, 'base', {
      'docs/system-design.md': SYS_DESIGN,
      'docs/visual-design.md': VISUAL_DOC,
      'docs/spec.md': specDoc(spec),
      'verifier.toml': manifest,
    });
    git(repo, ['checkout', '-q', '-b', 'feature']);
    const head = commit(repo, 'head', { 'README.md': '# head\n' });
    const outSeq = freshOut();
    const outPar = freshOut();

    const seqStart = performance.now();
    const seq = verifyCli(repo, base, head, outSeq, ['--json', '--jobs', '1']);
    const seqMs = performance.now() - seqStart;
    const parStart = performance.now();
    const par = verifyCli(repo, base, head, outPar, ['--json', '--jobs', '4']);
    const parMs = performance.now() - parStart;

    expect(seq.exitCode).toBe(0);
    expect(par.exitCode).toBe(0);
    expect(par.json.clean).toBe(true);
    expect(parMs).toBeLessThan(seqMs * 0.75);
    expect(seqMs).toBeGreaterThan(3000);

    const simplify = (r: any) => ({
      result: r.result,
      clean: r.clean,
      summary: r.summary,
      rollups: r.rollups,
      claims: r.claims.map((c: any) => ({
        claim_id: c.claim_id,
        verdict: c.verdict,
        checks: c.checks.map((ch: any) => ({
          claim_id: ch.claim_id,
          scope: ch.scope,
          verdict: ch.verdict,
          reason: ch.reason,
          detail: ch.detail,
          exit_code: ch.exit_code,
          log: ch.log,
        })),
      })),
    });
    expect(simplify(par.json)).toEqual(simplify(seq.json));
    expect(par.json.claims.map((c: any) => c.claim_id)).toEqual([
      'SPEC-1',
      'SPEC-2',
      'SPEC-3',
      'SPEC-4',
    ]);
    for (const n of [1, 2, 3, 4]) {
      expect(readFileSync(join(outPar, `SPEC-${n}.unit.log`), 'utf8')).toContain(`ok-${n}`);
    }
    const record = readRecord(outPar);
    expect(record.schema).toBe('verification-run/v1');
    expect(record.summary).toEqual({ claims: 4, checks: 4, pass: 4, fail: 0, not_run: 0, not_impacted: 0 });
    },
    30000,
  );

  test('a failing check in a parallel run rolls up the same and exits 1', () => {
    const spec = [1, 2, 3]
      .map((n) => claimBlock(`SPEC-${n}`, { pointsTo: 'none' }))
      .join('\n\n');
    const manifest = toml([
      check({ claim_id: 'SPEC-1', command: 'sleep 0.3; true' }),
      check({ claim_id: 'SPEC-2', command: 'sleep 0.1; exit 4' }),
      check({ claim_id: 'SPEC-3', command: 'sleep 0.2; true' }),
    ]);
    const repo = makeRepo();
    const base = commit(repo, 'base', {
      'docs/system-design.md': SYS_DESIGN,
      'docs/visual-design.md': VISUAL_DOC,
      'docs/spec.md': specDoc(spec),
      'verifier.toml': manifest,
    });
    git(repo, ['checkout', '-q', '-b', 'feature']);
    const head = commit(repo, 'head', { 'README.md': '# head\n' });

    const outPar = freshOut();
    const par = verifyCli(repo, base, head, outPar, ['--json', '--jobs', '3']);
    const outSeq = freshOut();
    const seq = verifyCli(repo, base, head, outSeq, ['--json', '--jobs', '1']);

    expect(par.exitCode).toBe(1);
    expect(seq.exitCode).toBe(1);
    expect(par.json.clean).toBe(false);
    expect(par.json.result).toBe('not_clean');
    expect(par.json.rollups.claims).toEqual({ 'SPEC-1': 'pass', 'SPEC-2': 'fail', 'SPEC-3': 'pass' });
    expect(par.json.rollups.claims).toEqual(seq.json.rollups.claims);
    expect(par.json.summary).toEqual(seq.json.summary);
    expect(par.json.summary).toMatchObject({ pass: 2, fail: 1 });
    const failed = par.json.claims.find((c: any) => c.claim_id === 'SPEC-2').checks[0];
    expect(failed).toMatchObject({
      verdict: 'fail',
      reason: 'command_failed',
      detail: 'exit_code=4',
      exit_code: 4,
      log: 'SPEC-2.unit.log',
    });
  });

  test('contract_command stays sequential after its main command under --jobs', () => {
    const orderFile = tempFile('order.log', '');
    const spec = [
      claimBlock('SPEC-1', {
        verify: 'integration | oracle: differential | double allowed: yes',
        pointsTo: 'none',
      }),
      claimBlock('SPEC-2', { pointsTo: 'none' }),
      claimBlock('SPEC-3', { pointsTo: 'none' }),
    ].join('\n\n');
    const manifest = toml([
      check({
        claim_id: 'SPEC-1',
        scope: 'integration',
        oracle: 'differential',
        tier: 'invariant',
        command: `sleep 0.4; echo main >> "${orderFile}"; true`,
        contract_command: `sleep 0.1; echo contract >> "${orderFile}"; true`,
      }),
      check({
        claim_id: 'SPEC-2',
        scope: 'unit',
        command: `sleep 0.4; echo spec-2 >> "${orderFile}"; true`,
      }),
      check({
        claim_id: 'SPEC-3',
        scope: 'unit',
        command: `sleep 0.4; echo spec-3 >> "${orderFile}"; true`,
      }),
    ]);
    const { repo, base, head, out } = setup({ spec, manifest });
    const res = verifyCli(repo, base, head, out, ['--json', '--jobs', '3']);
    expect(res.exitCode).toBe(0);
    expect(res.json.claims[0].checks[0]).toMatchObject({
      verdict: 'pass',
      exit_code: 0,
      contract_exit_code: 0,
      log: 'SPEC-1.integration.log',
      contract_log: 'SPEC-1.integration.contract.log',
    });
    const lines = readFileSync(orderFile, 'utf8').trim().split('\n');
    const mainIdx = lines.indexOf('main');
    const contractIdx = lines.indexOf('contract');
    expect(mainIdx).toBeGreaterThanOrEqual(0);
    expect(contractIdx).toBeGreaterThan(mainIdx);
  });

  test('invalid --jobs values exit 2 with the error report shape and no record', () => {
    const { repo, base, head } = setup({
      spec: claimBlock('SPEC-1', { pointsTo: 'none' }),
      manifest: toml([check()]),
    });
    for (const value of ['0', '-1', 'abc', '1.5', '2x']) {
      const out = freshOut();
      const res = verifyCli(repo, base, head, out, ['--json', '--jobs', value]);
      expect(res.exitCode).toBe(2);
      expect(res.json).toMatchObject({
        schema: 'verification-run/v1',
        result: 'error',
        label: 'provisional',
        errors: [{ code: 'usage_error' }],
      });
      expect(res.stderr).toContain('error usage_error:');
      expect(existsSync(join(out, 'run.json'))).toBe(false);
    }
    const matrixRes = runCli(['matrix', '--base', base, '--head', head, '--repo', repo, '--jobs', '2']);
    expect(matrixRes.exitCode).toBe(2);
    expect(matrixRes.stderr).toContain('error usage_error:');
  });

  test('human stdout keeps summary last and run.json matches the record schema', () => {
    const spec = [
      claimBlock('SPEC-1', { pointsTo: 'none' }),
      claimBlock('SPEC-2', { pointsTo: 'none' }),
    ].join('\n\n');
    const manifest = toml([
      check({ claim_id: 'SPEC-1', command: 'sleep 0.2; echo one' }),
      check({ claim_id: 'SPEC-2', command: 'sleep 0.2; echo two' }),
    ]);
    const { repo, base, head, out } = setup({ spec, manifest });
    const res = verifyCli(repo, base, head, out, ['--jobs', '2']);
    expect(res.exitCode).toBe(0);
    const lines = res.stdout.trimEnd().split('\n');
    expect(lines[lines.length - 1]).toBe(
      'clean: 2 claim(s), 2 check(s), 2 pass, 0 fail, 0 not_run, 0 not_impacted; clean=true',
    );
    expect(lines.filter((l) => l.startsWith('pass SPEC-'))).toHaveLength(2);
    const record = readRecord(out);
    expect(record).toMatchObject({
      schema: 'verification-run/v1',
      label: 'provisional',
      tool: { name: 'spec-gate', version: '0.1.0' },
      result: 'clean',
      clean: true,
      summary: { claims: 2, checks: 2, pass: 2, fail: 0, not_run: 0, not_impacted: 0 },
    });
    expect(Object.keys(record.rollups.claims)).toEqual(['SPEC-1', 'SPEC-2']);
    expect(record.claims.map((c: any) => c.claim_id)).toEqual(['SPEC-1', 'SPEC-2']);
    expect(record.claims[0].checks[0].verdict).toBe('pass');
    expect(record.claims[1].checks[0].verdict).toBe('pass');
  });
});

describe('verify: execution backends', () => {
  test('nix environment uses nix develop; other environments use a plain shell', () => {
    expect(isNixEnvironment('nix')).toBe(true);
    expect(isNixEnvironment('local')).toBe(false);
    expect(executionArgv('nix', '/wt', 'cmd')).toEqual({
      backend: 'nix',
      argv: ['nix', 'develop', '/wt', '--command', 'bash', '-lc', 'cmd'],
    });
    expect(executionArgv('local', '/wt', 'cmd')).toEqual({
      backend: 'shell',
      argv: ['bash', '-lc', 'cmd'],
    });
  });
});
