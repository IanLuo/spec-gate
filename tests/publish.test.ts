import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { commit, git, makeRepo, runCli, writeFiles } from './helpers';

const BRANCH = 'verification-records';
const MERGED_A = 'a'.repeat(40);
const MERGED_B = 'b'.repeat(40);

function setup(): { repo: string; remote: string } {
  const remote = mkdtempSync(join(tmpdir(), 'spec-gate-remote-'));
  git(remote, ['init', '--bare', '-q']);
  const repo = makeRepo();
  commit(repo, 'init', { 'README.md': '# target\n' });
  git(repo, ['remote', 'add', 'origin', remote]);
  return { repo, remote };
}

function runDir(opts: {
  merged?: string;
  schema?: string;
  label?: string;
  result?: string;
  logs?: Record<string, string>;
  checks?: unknown[];
  claims?: unknown;
  raw?: string;
} = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'spec-gate-rundir-'));
  const logs = opts.logs ?? { 'SPEC-1.unit.log': 'ok\n' };
  for (const [rel, content] of Object.entries(logs)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  if (opts.raw !== undefined) {
    writeFileSync(join(dir, 'run.json'), opts.raw);
    return dir;
  }
  const checks = opts.checks ?? [
    { claim_id: 'SPEC-1', scope: 'unit', log: 'SPEC-1.unit.log', contract_log: null },
  ];
  const claims = opts.claims ?? [{ claim_id: 'SPEC-1', checks }];
  const record = {
    schema: opts.schema ?? 'verification-run/v1',
    label: opts.label ?? 'provisional',
    merged_commit: opts.merged ?? MERGED_A,
    result: opts.result ?? 'clean',
    clean: opts.result !== 'not_clean',
    claims,
  };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(record, null, 2) + '\n');
  return dir;
}

function publishCli(repo: string, out: string, extra: string[] = []) {
  return runCli(['publish', '--repo', repo, '--out', out, ...extra]);
}

function branchExists(remote: string, branch = BRANCH): boolean {
  return spawnSync('git', ['-C', remote, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]).status === 0;
}

function shQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

describe('publish: evidence branch', () => {
  test('creates an orphan branch with a root commit and the expected paths', () => {
    const { repo, remote } = setup();
    const dir = runDir({
      merged: MERGED_A,
      logs: {
        'SPEC-1.unit.log': 'hello log\n',
        'nested/SPEC-1.unit.contract.log': 'contract ok\n',
      },
      checks: [
        {
          claim_id: 'SPEC-1',
          scope: 'unit',
          log: 'SPEC-1.unit.log',
          contract_log: 'nested/SPEC-1.unit.contract.log',
        },
      ],
    });

    const res = publishCli(repo, dir, ['--json']);
    expect(res.exitCode).toBe(0);
    expect(res.json.schema).toBe('spec-gate/publish/v1');
    expect(res.json.result).toBe('ok');
    expect(res.json.root).toBe(true);
    expect(res.json.parent).toBeNull();
    expect(res.json.remote).toBe('origin');
    expect(res.json.branch).toBe(BRANCH);
    expect(res.json.merged_commit).toBe(MERGED_A);
    expect(res.json.commit).toMatch(/^[0-9a-f]{40}$/);
    const expectedPaths = [
      `verification/runs/${MERGED_A}/run.json`,
      `verification/runs/${MERGED_A}/SPEC-1.unit.log`,
      `verification/runs/${MERGED_A}/nested/SPEC-1.unit.contract.log`,
    ];
    expect(res.json.paths).toEqual(expectedPaths);

    const tip = git(remote, ['rev-parse', `refs/heads/${BRANCH}`]);
    expect(tip).toBe(res.json.commit);
    expect(git(remote, ['rev-list', '--count', BRANCH])).toBe('1');
    expect(git(remote, ['rev-list', '--parents', '-n', '1', BRANCH]).split(' ')).toHaveLength(1);
    const tree = git(remote, ['ls-tree', '-r', '--name-only', BRANCH]).split('\n').sort();
    expect(tree).toEqual([...expectedPaths].sort());
    expect(
      git(remote, ['show', `${BRANCH}:verification/runs/${MERGED_A}/SPEC-1.unit.log`]),
    ).toBe('hello log');
    expect(
      git(remote, ['show', `${BRANCH}:verification/runs/${MERGED_A}/nested/SPEC-1.unit.contract.log`]),
    ).toBe('contract ok');
    expect(
      git(remote, ['show', `${BRANCH}:verification/runs/${MERGED_A}/run.json`]),
    ).toBe(readFileSync(join(dir, 'run.json'), 'utf8').trim());
    // The branch is an orphan: no files from the code branch are present.
    expect(tree.some((p) => p.startsWith('README'))).toBe(false);
  });

  test('a second merged commit adds a child commit and keeps the first run intact', () => {
    const { repo, remote } = setup();
    const dirA = runDir({ merged: MERGED_A, logs: { 'SPEC-1.unit.log': 'first run\n' } });
    const first = publishCli(repo, dirA, ['--json']);
    expect(first.exitCode).toBe(0);

    const dirB = runDir({ merged: MERGED_B, logs: { 'SPEC-1.unit.log': 'second run\n' } });
    const second = publishCli(repo, dirB, ['--json']);
    expect(second.exitCode).toBe(0);
    expect(second.json.root).toBe(false);
    expect(second.json.parent).toBe(first.json.commit);
    expect(git(remote, ['rev-parse', BRANCH])).toBe(second.json.commit);
    expect(git(remote, ['rev-parse', `${BRANCH}~1`])).toBe(first.json.commit);
    expect(git(remote, ['rev-list', '--count', BRANCH])).toBe('2');

    expect(
      git(remote, ['show', `${BRANCH}:verification/runs/${MERGED_A}/SPEC-1.unit.log`]),
    ).toBe('first run');
    expect(
      git(remote, ['show', `${BRANCH}:verification/runs/${MERGED_B}/SPEC-1.unit.log`]),
    ).toBe('second run');
  });

  test('refuses a second publish for the same merged commit and leaves the tip unchanged', () => {
    const { repo, remote } = setup();
    const dirA = runDir({ merged: MERGED_A, logs: { 'SPEC-1.unit.log': 'first\n' } });
    const first = publishCli(repo, dirA, ['--json']);
    expect(first.exitCode).toBe(0);
    const tipBefore = git(remote, ['rev-parse', BRANCH]);

    const dirAgain = runDir({ merged: MERGED_A, logs: { 'SPEC-1.unit.log': 'changed\n' } });
    const second = publishCli(repo, dirAgain, ['--json']);
    expect(second.exitCode).toBe(2);
    expect(second.json.result).toBe('error');
    expect(second.json.errors[0].code).toBe('evidence_exists');
    expect(git(remote, ['rev-parse', BRANCH])).toBe(tipBefore);
    expect(git(remote, ['rev-list', '--count', BRANCH])).toBe('1');

    const human = publishCli(repo, dirAgain);
    expect(human.exitCode).toBe(2);
    expect(human.stderr).toContain('evidence_exists');
    expect(git(remote, ['rev-parse', BRANCH])).toBe(tipBefore);
  });

  test('supports --remote and --branch and prints commit SHA and written paths', () => {
    const { repo, remote } = setup();
    git(repo, ['remote', 'add', 'upstream', remote]);
    const dir = runDir({ merged: MERGED_A });
    const res = runCli([
      'publish',
      '--repo',
      repo,
      '--out',
      dir,
      '--remote',
      'upstream',
      '--branch',
      'evidence',
    ]);
    expect(res.exitCode).toBe(0);
    const tip = git(remote, ['rev-parse', 'refs/heads/evidence']);
    expect(res.stdout).toContain(tip);
    expect(res.stdout).toContain(`verification/runs/${MERGED_A}/run.json`);
    expect(res.stdout).toContain(`verification/runs/${MERGED_A}/SPEC-1.unit.log`);
    expect(branchExists(remote, BRANCH)).toBe(false);
  });
});

describe('publish: run directory validation', () => {
  test('missing or invalid run dirs and referenced logs exit 2 and change nothing', () => {
    const { repo, remote } = setup();
    const outside = mkdtempSync(join(tmpdir(), 'spec-gate-outside-'));
    writeFileSync(join(outside, 'escape.log'), 'outside\n');

    const cases: Array<{ name: string; out: string; code: string }> = [
      { name: 'nonexistent dir', out: join(outside, 'missing'), code: 'run_missing' },
      { name: 'empty dir', out: mkdtempSync(join(tmpdir(), 'spec-gate-empty-')), code: 'run_missing' },
      { name: 'malformed JSON', out: runDir({ raw: '{not json' }), code: 'run_invalid' },
      { name: 'wrong schema', out: runDir({ schema: 'spec-gate/other/v1' }), code: 'run_invalid' },
      { name: 'receipt label', out: runDir({ label: 'receipt' }), code: 'run_invalid' },
      { name: 'short merged sha', out: runDir({ merged: 'abc123' }), code: 'run_invalid' },
      { name: 'claims not array', out: runDir({ claims: {} as unknown }), code: 'run_invalid' },
      {
        name: 'missing log',
        out: runDir({
          logs: {},
          checks: [{ claim_id: 'SPEC-1', scope: 'unit', log: 'SPEC-1.unit.log', contract_log: null }],
        }),
        code: 'log_missing',
      },
      {
        name: 'missing contract log',
        out: runDir({
          checks: [{ claim_id: 'SPEC-1', scope: 'unit', log: 'SPEC-1.unit.log', contract_log: 'gone.log' }],
        }),
        code: 'log_missing',
      },
      {
        name: 'traversal log path',
        out: runDir({
          logs: {},
          checks: [{ claim_id: 'SPEC-1', scope: 'unit', log: '../escape.log', contract_log: null }],
        }),
        code: 'run_invalid',
      },
      {
        name: 'absolute log path',
        out: runDir({
          logs: {},
          checks: [{ claim_id: 'SPEC-1', scope: 'unit', log: '/etc/hosts', contract_log: null }],
        }),
        code: 'run_invalid',
      },
      {
        name: 'log named run.json',
        out: runDir({
          logs: {},
          checks: [{ claim_id: 'SPEC-1', scope: 'unit', log: 'run.json', contract_log: null }],
        }),
        code: 'run_invalid',
      },
    ];

    for (const c of cases) {
      const res = publishCli(repo, c.out, ['--json']);
      expect({ name: c.name, exitCode: res.exitCode }).toEqual({ name: c.name, exitCode: 2 });
      expect({ name: c.name, result: res.json?.result }).toEqual({ name: c.name, result: 'error' });
      expect({ name: c.name, code: res.json?.errors?.[0]?.code }).toEqual({ name: c.name, code: c.code });
    }
    expect(branchExists(remote)).toBe(false);
  });
});

describe('publish: target repo state', () => {
  test('leaves working tree, index, and checked-out branch unchanged', () => {
    const { repo, remote } = setup();
    writeFiles(repo, { 'staged.txt': 'staged change\n' });
    git(repo, ['add', 'staged.txt']);
    writeFiles(repo, { 'untracked.txt': 'not staged\n' });

    const beforeHead = git(repo, ['rev-parse', 'HEAD']);
    const beforeBranch = git(repo, ['symbolic-ref', '--short', 'HEAD']);
    const beforeStatus = git(repo, ['status', '--porcelain']);
    const beforeIndex = readFileSync(join(repo, '.git', 'index'));
    const beforeHeads = git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']);

    const dir = runDir({ merged: MERGED_A });
    const res = publishCli(repo, dir, ['--json']);
    expect(res.exitCode).toBe(0);

    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(beforeHead);
    expect(git(repo, ['symbolic-ref', '--short', 'HEAD'])).toBe(beforeBranch);
    expect(git(repo, ['status', '--porcelain'])).toBe(beforeStatus);
    expect(readFileSync(join(repo, '.git', 'index')).equals(beforeIndex)).toBe(true);
    expect(git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'])).toBe(
      beforeHeads,
    );
    expect(existsSync(join(repo, 'verification'))).toBe(false);
    expect(git(remote, ['rev-parse', BRANCH])).toBe(res.json.commit);
  });
});

describe('publish: rejected push', () => {
  test('a concurrent remote advance rejects the push with exit 2 and no force', () => {
    const { repo, remote } = setup();
    const dirA = runDir({ merged: MERGED_A });
    const first = publishCli(repo, dirA, ['--json']);
    expect(first.exitCode).toBe(0);
    const firstTip = first.json.commit;

    // Build a diverging commit in the remote without moving the branch yet.
    const work = mkdtempSync(join(tmpdir(), 'spec-gate-racy-'));
    const clone = spawnSync('git', ['clone', '-q', '-b', BRANCH, remote, work], {
      encoding: 'utf8',
    });
    expect(clone.status).toBe(0);
    git(work, ['config', 'user.email', 'racy@example.com']);
    git(work, ['config', 'user.name', 'Racy']);
    writeFiles(work, { 'racy.txt': 'concurrent advance\n' });
    git(work, ['add', 'racy.txt']);
    git(work, ['commit', '-q', '-m', 'concurrent advance']);
    const racy = git(work, ['rev-parse', 'HEAD']);
    git(work, ['push', '-q', 'origin', `${racy}:refs/heads/racy-holder`]);
    git(remote, ['update-ref', '-d', 'refs/heads/racy-holder']);
    expect(git(remote, ['rev-parse', BRANCH])).toBe(firstTip);

    // Advance the remote concurrently right before the push is sent.
    const hook = [
      '#!/bin/sh',
      'cat >/dev/null || true',
      `git --git-dir=${shQuote(remote)} update-ref refs/heads/${BRANCH} ${shQuote(racy)}`,
      'exit 0',
      '',
    ].join('\n');
    mkdirSync(join(repo, '.git', 'hooks'), { recursive: true });
    const hookPath = join(repo, '.git', 'hooks', 'pre-push');
    writeFileSync(hookPath, hook);
    chmodSync(hookPath, 0o755);

    const dirB = runDir({ merged: MERGED_B });
    const res = publishCli(repo, dirB, ['--json']);
    expect(res.exitCode).toBe(2);
    expect(res.json.result).toBe('error');
    expect(res.json.errors[0].code).toBe('push_rejected');
    expect(res.json.errors[0].message).toContain('rejected');

    // The remote keeps the concurrent commit; no force push overwrote it.
    expect(git(remote, ['rev-parse', BRANCH])).toBe(racy);
    expect(git(remote, ['rev-list', '--count', BRANCH])).toBe('2');
    expect(
      spawnSync('git', [
        '-C',
        remote,
        'cat-file',
        '-e',
        `${BRANCH}:verification/runs/${MERGED_B}/run.json`,
      ]).status,
    ).not.toBe(0);
    expect(branchExists(repo, BRANCH)).toBe(false);
  });
});

describe('publish: flags', () => {
  test('unknown and skip/force/overwrite flags exit 2', () => {
    const { repo, remote } = setup();
    const dir = runDir({ merged: MERGED_A });
    for (const flag of ['--force', '--skip', '--overwrite', '--no-verify', '--assume-pass']) {
      const res = publishCli(repo, dir, [flag, '--json']);
      expect({ flag, exitCode: res.exitCode }).toEqual({ flag, exitCode: 2 });
      expect({ flag, code: res.json?.errors?.[0]?.code }).toEqual({ flag, code: 'usage_error' });
      expect({ flag, result: res.json?.result }).toEqual({ flag, result: 'error' });
    }
    const missingOut = runCli(['publish', '--repo', repo]);
    expect(missingOut.exitCode).toBe(2);
    expect(missingOut.stderr).toContain('--out');
    expect(branchExists(remote)).toBe(false);

    const badBranch = publishCli(repo, dir, ['--branch', 'bad name']);
    expect(badBranch.exitCode).toBe(2);
    expect(badBranch.stderr).toContain('usage_error');
  });
});
