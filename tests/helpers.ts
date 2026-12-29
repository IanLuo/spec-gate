import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { extractSections, findSection } from '../src/markdown';
import { sha256Hex } from '../src/hash';

export function git(repo: string, args: string[]): string {
  const res = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

export function makeRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'spec-gate-test-'));
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'user.name', 'Test']);
  return repo;
}

export type FileMap = Record<string, string | Uint8Array | null>;

export function writeFiles(repo: string, files: FileMap): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repo, rel);
    if (content === null) {
      rmSync(abs, { force: true });
      continue;
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

export function commit(repo: string, message: string, files?: FileMap): string {
  if (files) {
    writeFiles(repo, files);
    const names = Object.keys(files);
    for (const n of names) {
      if (files[n] === null) git(repo, ['rm', '-q', '--', n]);
      else git(repo, ['add', '--', n]);
    }
  }
  git(repo, ['commit', '-q', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']);
}

export function sectionSha(content: string, slug: string): string {
  const parsed = extractSections(new TextEncoder().encode(content));
  if (!parsed.ok) throw new Error('unclosed front matter in fixture');
  const found = findSection(parsed, slug);
  if (!found.ok) throw new Error(`section not found: ${slug}`);
  return found.heading.sha256;
}

export function sha(data: string | Uint8Array): string {
  return sha256Hex(typeof data === 'string' ? new TextEncoder().encode(data) : data);
}

export const LOCK_SPEC = '<!-- specs:locked:abcdef1 2026-01-01 type=spec -->';
export const LOCK_SYSDESIGN = '<!-- specs:locked:1234567 2026-01-01 type=system-design -->';
export const LOCK_ARCH = '<!-- specs:locked:89abcde 2026-01-01 type=architecture -->';
export const LOCK_VISUAL = '<!-- specs:locked:fedcba9 2026-01-01 type=visual-design -->';

export function designDoc(lock: string, body: string): string {
  return `${lock}\n\n# Design\n\n${body}\n`;
}

export function specDoc(body: string, lock = LOCK_SPEC): string {
  return `${lock}\n\n# Spec\n\n${body}\n`;
}

export function claimBlock(
  id: string,
  opts: {
    title?: string;
    pointsTo?: string;
    verify?: string;
    status?: string;
    from?: string;
    rule?: string;
    extraLines?: string[];
  } = {},
): string {
  const lines = [
    `### ${id}: ${opts.title ?? 'Claim title'}`,
    '',
    `- **Rule**: ${opts.rule ?? 'rule text'}`,
    '- **Pass**: pass text',
    '- **Reject**: reject text',
    `- **Verify**: ${opts.verify ?? 'unit | oracle: assertion | double allowed: n/a'}`,
    `- **Points to**: ${opts.pointsTo ?? 'none'}`,
    `- **From**: ${opts.from ?? 'docs/spec.md'}`,
    `- **Status**: ${opts.status ?? 'current'}`,
    ...(opts.extraLines ?? []),
  ];
  return lines.join('\n');
}

export function recordLine(rec: {
  claim_id: string;
  pointer_before: string;
  pointer_after: string;
  new_sha256: string;
  meaning_unchanged?: string;
  owner_approval?: string;
}): string {
  return `- claim_id: ${rec.claim_id}; pointer_before: ${rec.pointer_before}; pointer_after: ${rec.pointer_after}; new_sha256: ${rec.new_sha256}; meaning_unchanged: ${rec.meaning_unchanged ?? 'yes'}; owner_approval: ${rec.owner_approval ?? 'alice'}`;
}

export function recordsSection(records: string[]): string {
  return ['## Recheck and resolution records', '', ...records].join('\n');
}

export function runCli(
  args: string[],
  opts: { cwd?: string; cliPath?: string[] } = {},
): { stdout: string; stderr: string; exitCode: number; json: any } {
  const cliPath = opts.cliPath ?? [join(import.meta.dir, '..', 'src', 'cli.ts')];
  const res = spawnSync(process.execPath, [...cliPath, ...args], {
    cwd: opts.cwd ?? process.cwd(),
    encoding: 'utf8',
  });
  let json: any = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    // not JSON
  }
  return { stdout: res.stdout, stderr: res.stderr, exitCode: res.status ?? -1, json };
}
