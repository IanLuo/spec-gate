import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  commit,
  claimBlock,
  designDoc,
  makeRepo,
  runCli,
  sectionSha,
  specDoc,
  LOCK_SYSDESIGN,
} from './helpers';

function cleanRepo() {
  const repo = makeRepo();
  const design = designDoc(LOCK_SYSDESIGN, '## Section\n\nv1');
  const sha = sectionSha(design, 'section');
  commit(repo, 'base', {
    'docs/system-design.md': design,
    'docs/spec.md': specDoc(claimBlock('SPEC-1', { pointsTo: `system-design#section @ sha256:${sha}` })),
    'verifier.toml': [
      '[[check]]',
      'claim_id = "SPEC-1"',
      'scope = "unit"',
      'oracle = "assertion"',
      'command = "bun test"',
      'tier = "cheap"',
      'gate = "enforce"',
      'environment = "local"',
      '',
    ].join('\n'),
  });
  return repo;
}

describe('cli: version and argument validation', () => {
  test('--version prints version and exits 0', () => {
    const res = runCli(['--version']);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe('0.1.0\n');
  });

  test('missing command, unknown command and skip/override flags exit 2', () => {
    for (const args of [
      [],
      ['pointers'],
      ['matrix', '--base', 'HEAD'],
      ['pointers', '--base', 'HEAD', '--head', 'HEAD'],
      ['pointers', '--base', 'HEAD', '--skip'],
      ['pointers', '--base', 'HEAD', '--override', 'x'],
      ['pointers', '--base', 'HEAD', '--assume-clean'],
      ['pointers', '--base', 'HEAD', 'extra'],
      ['nope', '--base', 'HEAD'],
      ['pointers', '--base'],
    ]) {
      const res = runCli(args);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain('error usage_error:');
      expect(res.stdout).toBe('');
    }
  });
});

describe('cli: pointers', () => {
  test('--json emits spec-gate/pointers/v1 and exits 0 when clean', () => {
    const repo = cleanRepo();
    const res = runCli(['pointers', '--base', 'HEAD', '--repo', repo, '--json']);
    expect(res.exitCode).toBe(0);
    expect(res.json.schema).toBe('spec-gate/pointers/v1');
    expect(res.json.result).toBe('clean');
    expect(res.json.base_ref).toBe('HEAD');
    expect(res.json.summary).toEqual({ active_specs: 1, claims: 1, ok: 1, not_run: 0 });
  });

  test('human summary on stdout and exit 1 when not clean', () => {
    const repo = cleanRepo();
    commit(repo, 'break pointer', {
      'docs/system-design.md': designDoc(LOCK_SYSDESIGN, '## Section\n\nv2'),
    });
    const res = runCli(['pointers', '--base', 'HEAD', '--repo', repo]);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toBe('');
    expect(res.stdout).toContain('spec-gate pointers base=');
    expect(res.stdout).toContain('not_run SPEC-1 (docs/spec.md:5): pointed_section_changed');
    expect(res.stdout).toContain('not_clean: 1 claim(s), 0 ok, 1 not_run');
  });

  test('default repo is the current working directory', () => {
    const repo = cleanRepo();
    const res = runCli(['pointers', '--base', 'HEAD', '--json'], { cwd: repo });
    expect(res.exitCode).toBe(0);
    expect(res.json.result).toBe('clean');
  });

  test('bad ref and non-repo exit 2 with JSON error report', () => {
    const repo = cleanRepo();
    const badRef = runCli(['pointers', '--base', 'no-such-ref', '--repo', repo, '--json']);
    expect(badRef.exitCode).toBe(2);
    expect(badRef.json).toMatchObject({
      schema: 'spec-gate/pointers/v1',
      result: 'error',
      base_ref: 'no-such-ref',
      errors: [{ code: 'bad_ref' }],
    });
    const badRefHuman = runCli(['pointers', '--base', 'no-such-ref', '--repo', repo]);
    expect(badRefHuman.exitCode).toBe(2);
    expect(badRefHuman.stderr).toContain('error bad_ref:');

    const notRepo = mkdtempSync(join(tmpdir(), 'spec-gate-notrepo-'));
    const res = runCli(['pointers', '--base', 'HEAD', '--repo', notRepo, '--json']);
    expect(res.exitCode).toBe(2);
    expect(res.json.errors).toMatchObject([{ code: 'not_a_git_repo' }]);
  });

  test('--base=ref inline syntax works', () => {
    const repo = cleanRepo();
    const res = runCli(['pointers', '--base=HEAD', `--repo=${repo}`, '--json']);
    expect(res.exitCode).toBe(0);
    expect(res.json.result).toBe('clean');
  });
});

describe('cli: matrix', () => {
  test('clean matrix exits 0 and emits spec-gate/matrix/v1', () => {
    const repo = cleanRepo();
    const res = runCli(['matrix', '--base', 'HEAD', '--head', 'HEAD', '--repo', repo, '--json']);
    expect(res.exitCode).toBe(0);
    expect(res.json.schema).toBe('spec-gate/matrix/v1');
    expect(res.json.result).toBe('ok');
    expect(res.json.summary).toEqual({ claims: 1, checks: 1, bound: 1, unbound: 0 });
    expect(res.json.claims[0].checks[0]).toMatchObject({
      bound: true,
      verdict: 'not_run',
      reason: 'not_executed',
    });
  });

  test('matrix exit 1 when built with a missing manifest', () => {
    const repo = cleanRepo();
    commit(repo, 'remove manifest', { 'verifier.toml': null });
    const res = runCli(['matrix', '--base', 'HEAD', '--head', 'HEAD', '--repo', repo, '--json']);
    expect(res.exitCode).toBe(1);
    expect(res.json.result).toBe('not_clean');
    expect(res.json.errors).toMatchObject([{ code: 'manifest_missing', file: 'verifier.toml' }]);
  });

  test('matrix exit 2 on manifest parse error and bad ref', () => {
    const repo = cleanRepo();
    commit(repo, 'bad manifest', { 'verifier.toml': '[[check]\n' });
    const parseErr = runCli(['matrix', '--base', 'HEAD', '--head', 'HEAD', '--repo', repo, '--json']);
    expect(parseErr.exitCode).toBe(2);
    expect(parseErr.json.result).toBe('error');
    expect(parseErr.json.errors).toMatchObject([{ code: 'manifest_parse_error' }]);

    const badHead = runCli(['matrix', '--base', 'HEAD', '--head', 'nope', '--repo', repo, '--json']);
    expect(badHead.exitCode).toBe(2);
    expect(badHead.json.errors).toMatchObject([{ code: 'bad_ref' }]);
  });

  test('matrix human summary includes checks and result line', () => {
    const repo = cleanRepo();
    const res = runCli(['matrix', '--base', 'HEAD', '--head', 'HEAD', '--repo', repo]);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('spec-gate matrix base=');
    expect(res.stdout).toContain('manifest: verifier.toml present (1 valid, 0 invalid)');
    expect(res.stdout).toContain('not_run SPEC-1/unit [bound enforce cheap] (verifier.toml:1): not_executed');
    expect(res.stdout).toContain('ok: 1 claim(s), 1 check(s), 1 bound, 0 unbound');
  });
});
