export class GateError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 2,
    readonly location?: { file?: string; line?: number },
  ) {
    super(message);
    this.name = 'GateError';
  }
}

export interface GitResult {
  status: number;
  stdout: Uint8Array;
  stderr: string;
}

export class Git {
  constructor(readonly repo: string) {}

  run(args: string[], extraEnv?: Record<string, string>): GitResult {
    const proc = Bun.spawnSync({
      cmd: ['git', '-C', this.repo, ...args],
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...(extraEnv ?? {}) },
    });
    return {
      status: proc.exitCode ?? 1,
      stdout: proc.stdout,
      stderr: new TextDecoder().decode(proc.stderr),
    };
  }

  verifyRepo(): void {
    const res = this.run(['rev-parse', '--git-dir']);
    if (res.status !== 0) {
      throw new GateError('not_a_git_repo', `not a git repository: ${this.repo}`);
    }
  }

  resolveCommit(ref: string): string {
    if (!ref || ref.startsWith('-')) {
      throw new GateError('bad_ref', `invalid ref: ${ref}`);
    }
    const res = this.run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    const sha = new TextDecoder().decode(res.stdout).trim();
    if (res.status !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) {
      throw new GateError('bad_ref', `cannot resolve ref '${ref}' in ${this.repo}`);
    }
    return sha;
  }

  /** Raw blob bytes at a commit; null when the path does not exist there. */
  show(commit: string, path: string): Uint8Array | null {
    if (!path || path.startsWith('/') || path.split('/').includes('..')) return null;
    const res = this.run(['show', `${commit}:${path}`]);
    if (res.status !== 0) return null;
    return res.stdout;
  }

  /** Markdown paths at a commit that contain any lock marker text. */
  grepLockedMd(commit: string): string[] {
    const res = this.run([
      'grep', '-l', '-I', '-E',
      '<!-- [A-Za-z][A-Za-z0-9_-]*:locked:',
      commit, '--', '*.md',
    ]);
    if (res.status !== 0) {
      if (res.status === 1) return [];
      throw new GateError('git_failed', `git grep failed: ${res.stderr.trim()}`);
    }
    const prefix = `${commit}:`;
    const out = new TextDecoder().decode(res.stdout);
    return out
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : line))
      .sort();
  }

  /** Commits touching a path at a commit, oldest first. */
  logPath(commit: string, path: string): string[] {
    const res = this.run(['log', '--reverse', '--format=%H', commit, '--', path]);
    if (res.status !== 0) {
      throw new GateError('git_failed', `git log failed: ${res.stderr.trim()}`);
    }
    return new TextDecoder()
      .decode(res.stdout)
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /^[0-9a-f]{40,64}$/.test(line));
  }
}
