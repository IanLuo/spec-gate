import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath, sep } from 'node:path';
import { Git, GateError } from './git';

export interface PublishOptions {
  repo: string;
  outDir: string;
  remote?: string;
  branch?: string;
}

export interface PublishReport {
  schema: 'spec-gate/publish/v1';
  result: 'ok' | 'error';
  remote: string;
  branch: string;
  merged_commit: string | null;
  commit: string | null;
  parent: string | null;
  root: boolean | null;
  paths: string[];
  errors: Array<{ code: string; message: string }>;
}

interface EvidenceFile {
  repoPath: string;
  absPath: string;
}

interface LoadedRun {
  mergedCommit: string;
  result: string | null;
  files: EvidenceFile[];
}

const COMMIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'spec-gate',
  GIT_AUTHOR_EMAIL: 'spec-gate@localhost',
  GIT_COMMITTER_NAME: 'spec-gate',
  GIT_COMMITTER_EMAIL: 'spec-gate@localhost',
};

const SHA_RE = /^[0-9a-f]{40,64}$/;

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function validatedRelativePath(rel: string, what: string): void {
  if (rel.length === 0 || rel.includes('\0') || rel.includes('\\') || rel.startsWith('/')) {
    throw new GateError('run_invalid', `${what} must be a relative path: ${JSON.stringify(rel)}`, 2);
  }
  const parts = rel.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new GateError('run_invalid', `${what} must be a clean relative path: ${JSON.stringify(rel)}`, 2);
  }
  if (rel === 'run.json') {
    throw new GateError('run_invalid', `${what} may not overwrite run.json`, 2);
  }
}

function loadRunDir(outDir: string): LoadedRun {
  const dir = resolvePath(outDir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new GateError('run_missing', `run directory not found: ${dir}`, 2);
  }
  const runJsonPath = join(dir, 'run.json');
  if (!existsSync(runJsonPath) || !statSync(runJsonPath).isFile()) {
    throw new GateError('run_missing', `run.json not found in ${dir}`, 2);
  }

  let parsed: any;
  try {
    parsed = JSON.parse(readFileSync(runJsonPath, 'utf8'));
  } catch (err) {
    throw new GateError('run_invalid', `cannot parse run.json: ${String(err)}`, 2);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new GateError('run_invalid', 'run.json must be a JSON object', 2);
  }
  if (parsed.schema !== 'verification-run/v1') {
    throw new GateError(
      'run_invalid',
      `unsupported run schema: ${JSON.stringify(parsed.schema)} (expected "verification-run/v1")`,
      2,
    );
  }
  if (parsed.label !== 'provisional') {
    throw new GateError(
      'run_invalid',
      `unsupported run label: ${JSON.stringify(parsed.label)} (expected "provisional")`,
      2,
    );
  }
  if (typeof parsed.merged_commit !== 'string' || !SHA_RE.test(parsed.merged_commit)) {
    throw new GateError('run_invalid', 'run.json merged_commit must be a full commit SHA', 2);
  }
  if (!Array.isArray(parsed.claims)) {
    throw new GateError('run_invalid', 'run.json claims must be an array', 2);
  }

  const logPaths: string[] = [];
  for (let ci = 0; ci < parsed.claims.length; ci++) {
    const claim = parsed.claims[ci];
    if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
      throw new GateError('run_invalid', `run.json claims[${ci}] must be an object`, 2);
    }
    if (!Array.isArray(claim.checks)) {
      throw new GateError('run_invalid', `run.json claims[${ci}].checks must be an array`, 2);
    }
    for (let ki = 0; ki < claim.checks.length; ki++) {
      const check = claim.checks[ki];
      if (!check || typeof check !== 'object' || Array.isArray(check)) {
        throw new GateError('run_invalid', `run.json claims[${ci}].checks[${ki}] must be an object`, 2);
      }
      for (const field of ['log', 'contract_log'] as const) {
        const value = check[field];
        if (value === null || value === undefined) continue;
        if (typeof value !== 'string' || value.length === 0) {
          throw new GateError(
            'run_invalid',
            `run.json claims[${ci}].checks[${ki}].${field} must be a non-empty string or null`,
            2,
          );
        }
        validatedRelativePath(value, `run.json claims[${ci}].checks[${ki}].${field}`);
        logPaths.push(value);
      }
    }
  }

  const mergedCommit = parsed.merged_commit;
  const prefix = `verification/runs/${mergedCommit}/`;
  const files: EvidenceFile[] = [{ repoPath: `${prefix}run.json`, absPath: runJsonPath }];
  for (const rel of [...new Set(logPaths)].sort()) {
    const abs = resolvePath(dir, rel);
    if (!abs.startsWith(dir + sep)) {
      throw new GateError('run_invalid', `referenced log escapes the run directory: ${rel}`, 2);
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new GateError('log_missing', `referenced log does not exist: ${rel}`, 2);
    }
    files.push({ repoPath: `${prefix}${rel}`, absPath: abs });
  }

  return {
    mergedCommit,
    result: typeof parsed.result === 'string' ? parsed.result : null,
    files,
  };
}

function remoteBranchTip(git: Git, remote: string, branch: string): string | null {
  const ref = `refs/heads/${branch}`;
  const res = git.run(['ls-remote', '--heads', remote, ref]);
  if (res.status !== 0) {
    throw new GateError(
      'remote_failed',
      `git ls-remote ${remote} failed: ${res.stderr.trim()}`,
      2,
    );
  }
  for (const line of decode(res.stdout).split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] === ref && SHA_RE.test(parts[0])) return parts[0];
  }
  return null;
}

function buildEvidenceCommit(
  git: Git,
  tip: string | null,
  loaded: LoadedRun,
): string {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'spec-gate-publish-'));
  const indexPath = join(tmpRoot, 'index');
  try {
    const readTree = tip
      ? git.run(['read-tree', tip], { GIT_INDEX_FILE: indexPath })
      : git.run(['read-tree', '--empty'], { GIT_INDEX_FILE: indexPath });
    if (readTree.status !== 0) {
      throw new GateError('publish_failed', `git read-tree failed: ${readTree.stderr.trim()}`, 2);
    }

    for (const file of loaded.files) {
      const hash = git.run(['hash-object', '-w', '--', file.absPath]);
      const blob = decode(hash.stdout).trim();
      if (hash.status !== 0 || !SHA_RE.test(blob)) {
        throw new GateError(
          'publish_failed',
          `git hash-object failed for ${file.absPath}: ${hash.stderr.trim()}`,
          2,
        );
      }
      const update = git.run(
        ['update-index', '--add', '--cacheinfo', '100644', blob, file.repoPath],
        { GIT_INDEX_FILE: indexPath },
      );
      if (update.status !== 0) {
        throw new GateError(
          'publish_failed',
          `git update-index failed for ${file.repoPath}: ${update.stderr.trim()}`,
          2,
        );
      }
    }

    const writeTree = git.run(['write-tree'], { GIT_INDEX_FILE: indexPath });
    const tree = decode(writeTree.stdout).trim();
    if (writeTree.status !== 0 || !SHA_RE.test(tree)) {
      throw new GateError('publish_failed', `git write-tree failed: ${writeTree.stderr.trim()}`, 2);
    }

    const args = ['commit-tree', tree];
    if (tip) args.push('-p', tip);
    const message =
      `spec-gate: record verification run ${loaded.mergedCommit}\n\n` +
      `label=provisional\n` +
      `result=${loaded.result ?? 'unknown'}\n`;
    args.push('-m', message);
    const commitRes = git.run(args, COMMIT_IDENTITY);
    const commit = decode(commitRes.stdout).trim();
    if (commitRes.status !== 0 || !SHA_RE.test(commit)) {
      throw new GateError(
        'publish_failed',
        `git commit-tree failed: ${commitRes.stderr.trim()}`,
        2,
      );
    }
    return commit;
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

export function publish(opts: PublishOptions): PublishReport {
  const remote = opts.remote ?? 'origin';
  const branch = opts.branch ?? 'verification-records';
  if (remote.length === 0 || remote.startsWith('-') || /[\s\0]/.test(remote)) {
    throw new GateError('usage_error', `invalid remote name: ${JSON.stringify(remote)}`, 2);
  }
  if (branch.length === 0 || branch.startsWith('-') || /[\s\0]/.test(branch)) {
    throw new GateError('usage_error', `invalid branch name: ${JSON.stringify(branch)}`, 2);
  }

  const git = new Git(opts.repo);
  git.verifyRepo();
  const refCheck = git.run(['check-ref-format', `refs/heads/${branch}`]);
  if (refCheck.status !== 0) {
    throw new GateError('usage_error', `invalid branch name: ${JSON.stringify(branch)}`, 2);
  }

  const loaded = loadRunDir(opts.outDir);

  const tip = remoteBranchTip(git, remote, branch);
  if (tip) {
    const fetch = git.run([
      'fetch',
      '--no-tags',
      '--no-write-fetch-head',
      remote,
      `refs/heads/${branch}`,
    ]);
    if (fetch.status !== 0) {
      throw new GateError(
        'remote_failed',
        `git fetch ${remote} refs/heads/${branch} failed: ${fetch.stderr.trim()}`,
        2,
      );
    }
    const haveTip = git.run(['cat-file', '-e', `${tip}^{commit}`]);
    if (haveTip.status !== 0) {
      throw new GateError('remote_failed', `fetched tip ${tip} is not a commit`, 2);
    }
    const existing = git.run([
      'cat-file',
      '-e',
      `${tip}:verification/runs/${loaded.mergedCommit}`,
    ]);
    if (existing.status === 0) {
      throw new GateError(
        'evidence_exists',
        `branch ${branch} on ${remote} already has evidence for ${loaded.mergedCommit}`,
        2,
      );
    }
  }

  const commit = buildEvidenceCommit(git, tip, loaded);

  const push = git.run(['push', remote, `${commit}:refs/heads/${branch}`]);
  if (push.status !== 0) {
    const detail = (push.stderr || decode(push.stdout)).trim().split(/\r?\n/).slice(-4).join(' | ');
    throw new GateError(
      'push_rejected',
      `git push to ${remote} refs/heads/${branch} was rejected (no force push attempted): ${detail}`,
      2,
    );
  }

  return {
    schema: 'spec-gate/publish/v1',
    result: 'ok',
    remote,
    branch,
    merged_commit: loaded.mergedCommit,
    commit,
    parent: tip,
    root: tip === null,
    paths: loaded.files.map((f) => f.repoPath),
    errors: [],
  };
}

export function publishErrorReport(
  code: string,
  message: string,
  remote: string,
  branch: string,
): PublishReport {
  return {
    schema: 'spec-gate/publish/v1',
    result: 'error',
    remote,
    branch,
    merged_commit: null,
    commit: null,
    parent: null,
    root: null,
    paths: [],
    errors: [{ code, message }],
  };
}

export function formatPublishHuman(report: PublishReport): string {
  const parent = report.root
    ? 'root commit'
    : `parent ${report.parent}`;
  const lines = [
    `published ${report.branch} on ${report.remote} (${parent})`,
    `commit ${report.commit}`,
    `merged_commit ${report.merged_commit}`,
    ...report.paths.map((p) => `path ${p}`),
  ];
  return lines.join('\n') + '\n';
}
