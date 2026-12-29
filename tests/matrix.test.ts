import { describe, expect, test } from 'bun:test';
import { buildMatrix } from '../src/matrix';
import {
  commit,
  claimBlock,
  designDoc,
  makeRepo,
  sectionSha,
  specDoc,
  LOCK_SYSDESIGN,
  LOCK_VISUAL,
  specDoc as lockedSpec,
} from './helpers';

const sysDesign = designDoc(LOCK_SYSDESIGN, '## Section\n\nv1');
const SYS_SHA = sectionSha(sysDesign, 'section');
const PTR = `system-design#section @ sha256:${SYS_SHA}`;

const visualDoc = `${LOCK_VISUAL}

# Visual design

## Rendering environment

environment: chromium-linux

## Tokens

colors
`;

function toml(entries: Array<Record<string, string>>): string {
  return entries
    .map((e) => {
      const lines = ['[[check]]'];
      for (const [k, v] of Object.entries(e)) lines.push(`${k} = ${JSON.stringify(v)}`);
      return lines.join('\n');
    })
    .join('\n\n') + '\n';
}

function fixture(opts: { spec: string; manifest?: string; files?: Record<string, string> }) {
  const repo = makeRepo();
  const files: Record<string, string> = {
    'docs/system-design.md': sysDesign,
    'docs/visual-design.md': visualDoc,
    'docs/spec.md': specDoc(opts.spec),
    ...(opts.files ?? {}),
  };
  if (opts.manifest !== undefined) files['verifier.toml'] = opts.manifest;
  commit(repo, 'base', files);
  return repo;
}

function matrix(repo: string, baseRef = 'HEAD', headRef = 'HEAD') {
  return buildMatrix({ repo, baseRef, headRef });
}

describe('matrix: binding and success', () => {
  test('full clean matrix across scopes and oracles exits 0 with bound not_run checks', () => {
    const spec = [
      claimBlock('SPEC-1', { pointsTo: PTR }),
      claimBlock('SPEC-2', {
        verify: 'UI | oracle: screenshot | double allowed: n/a',
        pointsTo: 'none',
      }),
      claimBlock('SPEC-3', {
        verify: 'integration | oracle: differential | double allowed: yes',
        pointsTo: 'none',
      }),
      claimBlock('SPEC-4', { verify: 'unit | oracle: review | double allowed: n/a', pointsTo: 'none' }),
    ].join('\n\n');
    const manifest = toml([
      {
        claim_id: 'SPEC-1',
        scope: 'unit',
        oracle: 'assertion',
        command: 'bun test',
        tier: 'cheap',
        gate: 'enforce',
        environment: 'local',
      },
      {
        claim_id: 'SPEC-2',
        scope: 'UI',
        oracle: 'screenshot',
        command: 'playwright test',
        tier: 'invariant',
        gate: 'enforce',
        environment: 'browser',
        visual_design: 'visual-design',
        rendering_environment: 'chromium-linux',
      },
      {
        claim_id: 'SPEC-3',
        scope: 'integration',
        oracle: 'differential',
        command: 'bun run diff',
        contract_command: 'bun run contract',
        tier: 'e2e',
        gate: 'enforce',
        environment: 'docker',
      },
      {
        claim_id: 'SPEC-4',
        scope: 'unit',
        oracle: 'review',
        tier: 'invariant',
        gate: 'observe',
      },
    ]);
    const repo = fixture({ spec, manifest });
    const { report, exitCode } = matrix(repo);
    expect(exitCode).toBe(0);
    expect(report.schema).toBe('spec-gate/matrix/v1');
    expect(report.result).toBe('ok');
    expect(report.errors).toEqual([]);
    expect(report.unparsed).toEqual([]);
    expect(report.active_specs).toEqual(['docs/spec.md']);
    expect(report.manifest).toEqual({
      path: 'verifier.toml',
      present: true,
      entries: 4,
      valid_entries: 4,
      invalid_entries: 0,
    });
    expect(report.summary).toEqual({ claims: 4, checks: 4, bound: 4, unbound: 0 });
    expect(report.claims.map((c) => [c.claim_id, c.verdict, c.reasons])).toEqual([
      ['SPEC-1', 'not_run', []],
      ['SPEC-2', 'not_run', []],
      ['SPEC-3', 'not_run', []],
      ['SPEC-4', 'not_run', []],
    ]);
    expect(report.claims[0].checks[0]).toEqual({
      scope: 'unit',
      oracle: 'assertion',
      double_allowed: 'n/a',
      bound: true,
      verdict: 'not_run',
      reason: 'not_executed',
      detail: null,
      gate: 'enforce',
      tier: 'cheap',
      command: 'bun test',
      contract_command: null,
      environment: 'local',
      visual_design: null,
      rendering_environment: null,
      manifest_line: 1,
    });
    expect(report.claims[2].checks[0].contract_command).toBe('bun run contract');
    expect(report.claims[3].checks[0]).toMatchObject({ gate: 'observe', bound: true, reason: 'not_executed' });
  });

  test('head ref is resolved and recorded independently of base', () => {
    const repo = fixture({
      spec: claimBlock('SPEC-1', { pointsTo: PTR }),
      manifest: toml([
        {
          claim_id: 'SPEC-1',
          scope: 'unit',
          oracle: 'assertion',
          command: 'true',
          tier: 'cheap',
          gate: 'enforce',
          environment: 'local',
        },
      ]),
    });
    const base = commit(repo, 'base', { 'README.md': '# hi\n' });
    const head = commit(repo, 'head', { 'README.md': '# bye\n' });
    const { report, exitCode } = matrix(repo, base, head);
    expect(exitCode).toBe(0);
    expect(report.base).toBe(base);
    expect(report.base_ref).toBe(base);
    expect(report.head).toBe(head);
    expect(report.head_ref).toBe(head);
  });
});

describe('matrix: manifest failures', () => {
  test('missing manifest is a defect (exit 1) and every check is unbound', () => {
    const repo = fixture({ spec: claimBlock('SPEC-1', { pointsTo: PTR }) });
    const { report, exitCode } = matrix(repo);
    expect(exitCode).toBe(1);
    expect(report.result).toBe('not_clean');
    expect(report.errors).toEqual([
      {
        code: 'manifest_missing',
        message: 'verifier.toml not found at the base ref root',
        file: 'verifier.toml',
      },
    ]);
    expect(report.manifest).toEqual({
      path: 'verifier.toml',
      present: false,
      entries: 0,
      valid_entries: 0,
      invalid_entries: 0,
    });
    expect(report.claims[0].checks[0]).toMatchObject({
      bound: false,
      verdict: 'not_run',
      reason: 'manifest_missing',
    });
    expect(report.claims[0].reasons).toEqual(['manifest_missing']);
    expect(report.summary).toEqual({ claims: 1, checks: 1, bound: 0, unbound: 1 });
  });

  test('manifest parse error exits 2 with result error', () => {
    const repo = fixture({
      spec: claimBlock('SPEC-1', { pointsTo: PTR }),
      manifest: '[[check]\nclaim_id = "SPEC-1"\n',
    });
    const { report, exitCode } = matrix(repo);
    expect(exitCode).toBe(2);
    expect(report.result).toBe('error');
    expect(report.errors).toMatchObject([
      { code: 'manifest_parse_error', file: 'verifier.toml', line: 1 },
    ]);
    expect(report.claims).toEqual([]);
  });

  test('manifest structural error exits 2', () => {
    const repo = fixture({
      spec: claimBlock('SPEC-1', { pointsTo: PTR }),
      manifest: 'skip = true\n',
    });
    const { report, exitCode } = matrix(repo);
    expect(exitCode).toBe(2);
    expect(report.result).toBe('error');
    expect(report.errors).toEqual([
      {
        code: 'manifest_invalid',
        message: 'unknown top-level key(s): skip',
        file: 'verifier.toml',
        line: 1,
      },
    ]);
  });

  test('missing, duplicate and invalid entries', () => {
    const spec = [
      claimBlock('SPEC-1', { pointsTo: 'none' }),
      claimBlock('SPEC-2', { pointsTo: 'none' }),
      claimBlock('SPEC-3', { pointsTo: 'none' }),
    ].join('\n\n');
    const manifest = [
      // SPEC-1 duplicate entries
      toml([
        { claim_id: 'SPEC-1', scope: 'unit', oracle: 'assertion', command: 'a', tier: 'cheap', gate: 'enforce', environment: 'local' },
        { claim_id: 'SPEC-1', scope: 'unit', oracle: 'assertion', command: 'b', tier: 'cheap', gate: 'enforce', environment: 'local' },
      ]).trim(),
      // malformed SPEC-2 entry: missing environment; SPEC-3 has no entry
      '',
      '[[check]]',
      'claim_id = "SPEC-2"',
      'scope = "unit"',
      'oracle = "assertion"',
      'command = "a"',
      'tier = "cheap"',
      'gate = "enforce"',
      '',
    ].join('\n');
    const repo = fixture({ spec, manifest });
    const { report, exitCode } = matrix(repo);
    expect(exitCode).toBe(1);
    expect(report.result).toBe('not_clean');
    expect(report.claims[0].checks[0]).toMatchObject({
      bound: false,
      reason: 'manifest_entry_duplicate',
      detail: 'lines 1, 10',
      manifest_line: 1,
    });
    expect(report.claims[1].checks[0]).toMatchObject({
      bound: false,
      reason: 'manifest_entry_invalid',
      detail: 'runnable oracle requires environment',
      manifest_line: 19,
    });
    expect(report.claims[2].checks[0]).toMatchObject({
      bound: false,
      reason: 'manifest_entry_missing',
      manifest_line: null,
    });
    expect(report.claims.map((c) => c.reasons)).toEqual([
      ['manifest_entry_duplicate'],
      ['manifest_entry_invalid'],
      ['manifest_entry_missing'],
    ]);
    expect(report.unparsed).toMatchObject([
      { file: 'verifier.toml', line: 19, code: 'manifest_entry_invalid' },
    ]);
    expect(report.manifest).toEqual({
      path: 'verifier.toml',
      present: true,
      entries: 3,
      valid_entries: 2,
      invalid_entries: 1,
    });
  });

  test('oracle mismatch and integration double contract requirement', () => {
    const spec = [
      claimBlock('SPEC-1', {
        verify: 'unit | oracle: assertion | double allowed: n/a',
        pointsTo: 'none',
      }),
      claimBlock('SPEC-2', {
        verify: 'integration | oracle: differential | double allowed: yes',
        pointsTo: 'none',
      }),
    ].join('\n\n');
    const manifest = toml([
      {
        claim_id: 'SPEC-1',
        scope: 'unit',
        oracle: 'metric',
        command: 'x',
        tier: 'cheap',
        gate: 'enforce',
        environment: 'local',
      },
      {
        claim_id: 'SPEC-2',
        scope: 'integration',
        oracle: 'differential',
        command: 'x',
        tier: 'e2e',
        gate: 'enforce',
        environment: 'docker',
      },
    ]);
    const repo = fixture({ spec, manifest });
    const { report, exitCode } = matrix(repo);
    expect(exitCode).toBe(1);
    expect(report.claims[0].checks[0]).toMatchObject({
      bound: false,
      reason: 'oracle_mismatch',
      detail: 'claim oracle=assertion entry oracle=metric',
    });
    expect(report.claims[1].checks[0]).toMatchObject({
      bound: false,
      reason: 'double_contract_missing',
      detail: 'integration double allowed: yes requires contract_command',
    });
    expect(report.claims.map((c) => c.reasons)).toEqual([
      ['oracle_mismatch'],
      ['double_contract_missing'],
    ]);
  });
});

describe('matrix: UI visual design binding', () => {
  const uiSpec = claimBlock('SPEC-1', {
    verify: 'UI | oracle: screenshot | double allowed: n/a',
    pointsTo: 'none',
  });

  function uiResult(entryOverrides: Record<string, string>, files?: Record<string, string>) {
    const entry: Record<string, string> = {
      claim_id: 'SPEC-1',
      scope: 'UI',
      oracle: 'screenshot',
      command: 'shot',
      tier: 'invariant',
      gate: 'enforce',
      environment: 'browser',
      ...entryOverrides,
    };
    return matrix(fixture({ spec: uiSpec, manifest: toml([entry]), files }));
  }

  test('missing visual_design or rendering_environment fields', () => {
    const a = uiResult({});
    expect(a.exitCode).toBe(1);
    expect(a.report.claims[0].checks[0]).toMatchObject({
      bound: false,
      reason: 'ui_visual_design_missing',
      detail: 'field_missing',
    });
    const b = uiResult({ visual_design: 'visual-design' });
    expect(b.report.claims[0].checks[0]).toMatchObject({
      bound: false,
      reason: 'ui_rendering_environment_missing',
      detail: 'field_missing',
    });
  });

  test('visual_design must resolve to an active locked type=visual-design doc', () => {
    const missing = uiResult({ visual_design: 'docs/nope.md', rendering_environment: 'chromium-linux' });
    expect(missing.report.claims[0].checks[0]).toMatchObject({
      bound: false,
      reason: 'ui_visual_design_missing',
      detail: 'pointed_document_not_found:missing:docs/nope.md',
    });
    const wrongType = uiResult({ visual_design: 'system-design', rendering_environment: 'chromium-linux' });
    expect(wrongType.report.claims[0].checks[0]).toMatchObject({
      bound: false,
      reason: 'ui_visual_design_missing',
      detail: 'not_type_visual_design:system-design',
    });
  });

  test('rendering environment section and equality checks', () => {
    const noSection = uiResult(
      { visual_design: 'visual-design', rendering_environment: 'chromium-linux' },
      { 'docs/visual-design.md': `${LOCK_VISUAL}\n\n# Visual design\n\n## Tokens\n\ncolors\n` },
    );
    expect(noSection.report.claims[0].checks[0]).toMatchObject({
      bound: false,
      reason: 'ui_rendering_environment_missing',
      detail: 'no_rendering_environment_section',
    });
    const noLine = uiResult(
      { visual_design: 'visual-design', rendering_environment: 'chromium-linux' },
      { 'docs/visual-design.md': `${LOCK_VISUAL}\n\n# Visual design\n\n## Rendering environment\n\nTBD\n` },
    );
    expect(noLine.report.claims[0].checks[0]).toMatchObject({
      bound: false,
      reason: 'ui_rendering_environment_missing',
      detail: 'no_environment_line',
    });
    const mismatch = uiResult({ visual_design: 'visual-design', rendering_environment: 'firefox-mac' });
    expect(mismatch.report.claims[0].checks[0]).toMatchObject({
      bound: false,
      reason: 'ui_rendering_environment_mismatch',
      detail: 'declared=chromium-linux',
    });
    const ok = uiResult({ visual_design: 'visual-design', rendering_environment: 'chromium-linux' });
    expect(ok.exitCode).toBe(0);
    expect(ok.report.claims[0].checks[0]).toMatchObject({
      bound: true,
      reason: 'not_executed',
      visual_design: 'visual-design',
      rendering_environment: 'chromium-linux',
    });
  });

  test('explicit path to the visual design doc also binds', () => {
    const res = uiResult({ visual_design: 'docs/visual-design.md', rendering_environment: 'chromium-linux' });
    expect(res.exitCode).toBe(0);
    expect(res.report.claims[0].checks[0].bound).toBe(true);
  });
});

describe('matrix: pointer and parse defects', () => {
  test('stale pointer makes checks unbound with stale_pointer and exit 1', () => {
    const repo = fixture({
      spec: claimBlock('SPEC-1', { pointsTo: `system-design#section @ sha256:${'0'.repeat(64)}` }),
      manifest: toml([
        {
          claim_id: 'SPEC-1',
          scope: 'unit',
          oracle: 'assertion',
          command: 'true',
          tier: 'cheap',
          gate: 'enforce',
          environment: 'local',
        },
      ]),
    });
    const { report, exitCode } = matrix(repo);
    expect(exitCode).toBe(1);
    expect(report.result).toBe('not_clean');
    expect(report.errors).toEqual([]);
    expect(report.claims[0].pointer_verdict).toBe('not_run');
    expect(report.claims[0].pointer_reasons).toEqual(['pointed_section_changed']);
    expect(report.claims[0].checks[0]).toMatchObject({
      bound: false,
      verdict: 'not_run',
      reason: 'stale_pointer',
      detail: 'pointed_section_changed',
    });
    expect(report.claims[0].reasons).toEqual(['pointed_section_changed', 'stale_pointer']);
  });

  test('unrecorded pointer history makes checks stale_pointer', () => {
    const repo = makeRepo();
    const recSpec = (sha: string) =>
      specDoc(
        claimBlock('SPEC-1', { pointsTo: `system-design#section @ sha256:${sha}` }) +
          '\n\n## Recheck and resolution records\n',
      );
    const v1 = sectionSha(sysDesign, 'section');
    commit(repo, 'c1', {
      'docs/system-design.md': sysDesign,
      'docs/spec.md': recSpec(v1),
      'verifier.toml': toml([
        {
          claim_id: 'SPEC-1',
          scope: 'unit',
          oracle: 'assertion',
          command: 'true',
          tier: 'cheap',
          gate: 'enforce',
          environment: 'local',
        },
      ]),
    });
    const ds2 = designDoc(LOCK_SYSDESIGN, '## Section\n\nv2');
    const v2 = sectionSha(ds2, 'section');
    commit(repo, 'c2', {
      'docs/system-design.md': ds2,
      'docs/spec.md': recSpec(v2),
    });
    const { report, exitCode } = matrix(repo);
    expect(exitCode).toBe(1);
    expect(report.claims[0].pointer_reasons).toEqual(['pointer_update_unrecorded']);
    expect(report.claims[0].checks[0]).toMatchObject({
      reason: 'stale_pointer',
      detail: 'pointer_update_unrecorded',
      bound: false,
    });
  });

  test('invalid claim appears with status invalid and exit 1', () => {
    const repo = fixture({
      spec: claimBlock('SPEC-1', { status: 'open', pointsTo: 'none' }),
      manifest: toml([]),
    });
    const { report, exitCode } = matrix(repo);
    expect(exitCode).toBe(1);
    expect(report.claims).toMatchObject([
      { claim_id: 'SPEC-1', status: 'invalid', verdict: 'not_run', reasons: ['claim_status_open'], checks: [] },
    ]);
    expect(report.unparsed).toMatchObject([
      { file: 'docs/spec.md', line: 5, code: 'claim_status_open' },
    ]);
    expect(report.summary).toEqual({ claims: 1, checks: 0, bound: 0, unbound: 0 });
  });

  test('no active specs or no claims propagate as errors with exit 1', () => {
    const repo = makeRepo();
    commit(repo, 'c1', { 'README.md': '# x\n' });
    const noSpecs = matrix(repo, 'HEAD');
    expect(noSpecs.exitCode).toBe(1);
    expect(noSpecs.report.result).toBe('not_clean');
    expect(noSpecs.report.errors).toMatchObject([
      { code: 'no_active_specs' },
      { code: 'manifest_missing', file: 'verifier.toml' },
    ]);

    const repo2 = makeRepo();
    commit(repo2, 'c1', {
      'docs/spec.md': lockedSpec('No claims here\n'),
      'verifier.toml': toml([]),
    });
    const noClaims = matrix(repo2, 'HEAD');
    expect(noClaims.exitCode).toBe(1);
    expect(noClaims.report.errors).toMatchObject([{ code: 'no_claims_found' }]);
    expect(noClaims.report.claims).toEqual([]);
  });
});
